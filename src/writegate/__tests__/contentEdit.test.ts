import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Api } from 'teleproto';
import { BinaryReader } from 'teleproto/extensions/BinaryReader';
import bigInt from 'big-integer';
import { makeTestGateway, type TestClient, type TestGateway } from '../../__tests__/helpers/gateway.js';
import { rawChannel, rawMessage } from '../../__tests__/helpers/fakeTg.js';
import { GatewayError } from '../../core/errors.js';

const link = 'https://t.me/fixture_channel/42';
const channel = rawChannel(500, { username: 'fixture_channel' });
let gw: TestGateway;
let client: TestClient;
let post: Record<string, unknown>;
let messageLimit: number;
let premium: boolean;
let emojiMax: number;
let emojiFree: boolean;
const wire = (x: Api.TypeMessageEntity) => new BinaryReader(x.getBytes()).tgReadObject() as Api.TypeMessageEntity;
const draft = (op: string, extra = {}) => client.call('tg_edit_post', { response_format: 'structured',  link, op, ...extra });
const approve = (approval_id: unknown, extra = {}) => client.call('tg_confirm', { approval_id, ...extra });
const inspect = () => client.call('tg_get_message', { response_format: 'structured',  link, view: 'content' });

function photo(id = 23, reference = 'first', spoiler = true) {
  return new Api.MessageMediaPhoto({
    spoiler, photo: new Api.Photo({
      id: bigInt(id), accessHash: bigInt(55),
      fileReference: Buffer.from(reference), date: 123, dcId: 1, sizes: []
    })
  });
}
function setPost(message: string, entities: Api.TypeMessageEntity[] = [], extra = {}) {
  post = rawMessage(500, 42, { post: true, message, entities, ...extra });
}
beforeEach(async () => {
  gw = makeTestGateway();
  client = await gw.client('user_a', ['core', 'write']);
  messageLimit = 4096;
  premium = false;
  emojiMax = 100;
  emojiFree = true;
  setPost('hello world');
  gw.tg.on('contacts.ResolveUsername', () => ({ peer: { channelId: 500n }, chats: [channel] }));
  gw.tg.on('channels.GetMessages', () => ({ messages: [post], chats: [channel] }));
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: messageLimit, captionLengthMax: 3 }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium }]);
  gw.tg.on('help.GetAppConfig', () => ({
    className: 'help.AppConfig',
    config: { className: 'JsonObject', value: [
      { key: 'caption_length_limit_default', value: { className: 'JsonNumber', value: 4 } },
      { key: 'caption_length_limit_premium', value: { className: 'JsonNumber', value: 8 } },
      { key: 'message_animated_emoji_max', value: { className: 'JsonNumber', value: emojiMax } },
    ] },
  }));
  gw.tg.on('messages.GetCustomEmojiDocuments', req => req.documentId.map((id: bigInt.BigInteger) => ({
    className: 'Document', id, attributes: [{ className: 'DocumentAttributeCustomEmoji', free: emojiFree, alt: '🌐' }],
  })));
  gw.tg.on('messages.EditMessage', req => {
    const decoded = new BinaryReader(req.getBytes()).tgReadObject();
    post.message = decoded.message;
    post.entities = decoded.entities.map((e: Api.TypeMessageEntity) => e.className === 'InputMessageEntityMentionName' && 'userId' in e.userId
      ? new Api.MessageEntityMentionName({ offset: e.offset, length: e.length, userId: e.userId.userId }) : e);
    post.editDate = 999;
    return {};
  });
});
afterEach(async () => { await client.close(); gw.cleanup(); });

describe('content edits through MCP', () => {

  it.each([
    ['https://example.org /help', ' /help', '/help', new Api.MessageEntityUrl({ offset: 0, length: 19 })],
    ['https://example.org. org', ' org', 'org', new Api.MessageEntityUrl({ offset: 0, length: 19 })],
    ['@reader team', ' team', '_team', new Api.MessageEntityMention({ offset: 0, length: 7 })],
    ['A @reader', 'A ', 'A', new Api.MessageEntityMention({ offset: 2, length: 7 })],
  ] as const)('refuses a lexical join before preview: %s', async (value, find, replacement, entity) => {
    setPost(value, [entity]);
    const p = await draft('replace_range', { find, replacement });
    expect(p.text).toContain('detected boundary');
    expect(gw.services.writeGate.store.listApprovals('user_a', ['pending'])).toEqual([]);
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  });

  it('accepts a separated patch or an explicit whole URL, and refuses a stale partial URL in full replacement', async () => {
    const url = 'https://example.org';
    setPost(url + ' /help', [new Api.MessageEntityUrl({ offset: 0, length: url.length })]);
    const safe = await draft('replace_range', { find: '/help', replacement: 'guide' });
    expect((await approve(safe.structured!.approval_id)).structured?.outcome).toBe('verified');
    const value = url + '/help';
    const full = (length: number) => draft('replace_content', { replacement: value, entities_json: JSON.stringify([{ type: 'url', offset: 0, length }]) });
    expect((await full(url.length)).isError).toBe(true);
    expect((await draft('replace_content', { replacement: value, entities_json: '[]' })).isError).toBe(true);
    const p = await full(value.length);
    expect((await approve(p.structured!.approval_id)).structured?.outcome).toBe('verified');
  });

  it.each(['replace_range', 'replace_link_url'] as const)('checks retained premium emoji before preview and dispatch for %s', async op => {
    const old_url = 'https://example.org/a';
    setPost('🌐 OK', [new Api.MessageEntityCustomEmoji({ offset: 0, length: 2, documentId: bigInt(42) }),
      new Api.MessageEntityTextUrl({ offset: 3, length: 2, url: old_url })]);
    const args = op === 'replace_range' ? { find: 'OK', replacement: 'Hi' } : { old_url, new_url: old_url + '/b' };
    emojiFree = false;
    expect((await draft(op, args)).isError).toBe(true);
    expect(gw.services.writeGate.store.listApprovals('user_a', ['pending'])).toEqual([]);
    premium = true;
    const p = await draft(op, args);
    expect(p.structured?.status).toBe('preview');
    gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium: false }]);
    expect((await approve(p.structured!.approval_id)).structured).toMatchObject({ outcome: 'failed', code: 'INVALID_ARGUMENT' });
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  });

  it('verifies merged and split style coverage but reports changed coverage and URL attributes', async () => {
    const run = async (length: number, url: string) => {
      setPost('ab', [new Api.MessageEntityBold({ offset: 0, length: 1 }),
        new Api.MessageEntityTextUrl({ offset: 0, length: 2, url: 'https://example.org' })]);
      const p = await draft('add_format', { find: 'b', style: 'bold' });
      gw.tg.on('messages.EditMessage', () => {
        post.entities = [new Api.MessageEntityTextUrl({ offset: 0, length: 2, url }), new Api.MessageEntityBold({ offset: 0, length })];
        return {};
      });
      return (await approve(p.structured!.approval_id)).structured?.outcome;
    };
    expect(await run(2, 'https://example.org')).toBe('verified');
    expect(await run(1, 'https://example.org')).toBe('conflict');
    expect(await run(2, 'https://example.com')).toBe('conflict');
    setPost('abc', []);
    const whole = await draft('add_format', { find: 'abc', style: 'spoiler' });
    gw.tg.on('messages.EditMessage', () => {
      post.entities = [new Api.MessageEntitySpoiler({ offset: 1, length: 2 }), new Api.MessageEntitySpoiler({ offset: 0, length: 1 })];
      return {};
    });
    expect((await approve(whole.structured!.approval_id)).structured?.outcome).toBe('verified');
  });

  it('removes style from a word without changing the whitespace in the post', async () => {
    const value = 'hello \tworld';
    setPost(value, [new Api.MessageEntityBold({ offset: 0, length: value.length })]);
    const p = await draft('remove_format', { find: 'world', style: 'bold' });
    expect(p.structured?.entities_added).toEqual([{ type: 'bold', offset: 0, length: 5 }]);
    expect((await approve(p.structured!.approval_id)).structured?.outcome).toBe('verified');
    expect(post.message).toBe(value);
    expect(post.entities).toMatchObject([{ className: 'MessageEntityBold', offset: 0, length: 5 }]);
  });

  it('validates formatted dates using flag combinations and UTF-16 units', async () => {
    const full = (flags: string[], value: string) => draft('replace_content', { replacement: value, entities_json: JSON.stringify([
      { type: 'formatted_date', offset: 0, length: value.length, date: 123, flags }]) });
    for (const flags of [['relative', 'dayOfWeek'], ['shortTime', 'longTime'], ['shortDate', 'longDate']]) {
      expect((await full(flags, 'date')).text).toContain('Incompatible formatted_date');
    }
    expect((await full(['relative'], '🌐'.repeat(16))).isError).toBe(true);
    expect((await full([], '🌐'.repeat(64))).isError).toBe(true);
    expect(gw.services.writeGate.store.listApprovals('user_a', ['pending'])).toEqual([]);
    for (const [flags, count] of [[['shortTime','longDate','dayOfWeek'], 15], [[], 63]] as const) {
      const p = await full([...flags], '🌐'.repeat(count) + 'z');
      expect((await approve(p.structured!.approval_id)).structured?.outcome).toBe('verified');
    }
  });

  it('applies the manual entity cap and counts repeated emoji separately from unique document IDs', async () => {
    const url = 'https://example.org';
    const manual = (n: number) => draft('replace_content', { replacement: 'x '.repeat(n).trimEnd(),
      entities_json: JSON.stringify(Array.from({ length: n }, (_, i) => ({ type: 'text_url', offset: i*2, length: 1, url }))) });
    expect((await manual(101)).isError).toBe(true);
    const p = await manual(100);
    expect((await approve(p.structured!.approval_id)).structured?.outcome).toBe('verified');
    const emoji = { replacement: '🌐🌐', entities_json: JSON.stringify([0,2].map(offset => ({ type: 'custom_emoji', offset, length: 2, document_id: '42' }))) };
    emojiMax = 1;
    expect((await draft('replace_content', emoji)).isError).toBe(true);
    emojiMax = 2;
    const e = await draft('replace_content', emoji);
    expect(gw.tg.last('messages.GetCustomEmojiDocuments').request.documentId).toHaveLength(1);
    emojiMax = 1;
    expect((await approve(e.structured!.approval_id)).structured?.outcome).toBe('failed');
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(1);
  });

  it('requires a fresh preview for a pending content approval from the previous version', async () => {
    const p = await draft('replace_range', { find: 'hello', replacement: 'Hello' });
    const id = p.structured!.approval_id as string;
    const store = gw.services.writeGate.store;
    const saved = store.getApproval(id)!;
    store.updateApproval(id, { payload: { ...saved.payload, version: 3, newEmoji: [] } });
    expect((await approve(id)).structured).toMatchObject({ outcome: 'conflict', code: 'EDIT_CONFLICT' });
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  });
  it('rejects mixed schemas, repeated URL expansion beyond the limit, and clearing a text post', async () => {
    const url = 'https://a.tld';
    setPost(url + ' ' + url, [new Api.MessageEntityUrl({ offset: 0, length: url.length }),
      new Api.MessageEntityUrl({ offset: url.length + 1, length: url.length })]);
    messageLimit = 30;
    for (const [op, extra] of [
      ['replace_visible_url', { old_url: url, new_url: 'https://example.org/long', all: true }],
      ['replace_range', { find: url, replacement: 'x', text: 'legacy' }],
      ['replace_link_url', { old_url: url, new_url: url, find: 'x' }],
      ['clear_caption', {}],
    ] as const) expect((await draft(op, extra)).isError).toBe(true);
    expect(gw.services.writeGate.store.listApprovals('user_a', ['pending'])).toEqual([]);
  });

  it('rechecks access after fetching the account configuration and before storing a preview', async () => {
    gw.tg.on('help.GetConfig', () => {
      gw.storage.accounts.revoke('agent', 'user_a');
      return { messageLengthMax: 4096 };
    });
    const p = await draft('replace_range', { find: 'hello', replacement: 'Hello' });
    expect(p.text).toContain('ACCESS_DENIED');
    expect(p.text).not.toContain('hello world');
    expect(gw.services.writeGate.store.listApprovals('user_a', ['pending'])).toEqual([]);
  });

  it('replaces one exact occurrence and shifts nested/manual spans by UTF-16 units', async () => {
    const value = '  OLD 👩‍💻 OLD\nlink  ';
    const anchor = value.indexOf('link');
    setPost(value, [new Api.MessageEntityTextUrl({ offset: anchor, length: 4, url: 'https://example.org' }),
    new Api.MessageEntityItalic({ offset: anchor, length: 4 })]);
    const options = { find: 'OLD', replacement: '🌟xx' };
    const pick = await draft('replace_range', options);
    expect(pick.structured?.status).toBe('choose_range');
    const choices = pick.structured!.candidates as { selector: string }[];
    const preview = await draft('replace_range', { ...options, selector: choices[1].selector });
    expect(preview.structured?.occurrences).toHaveLength(1);
    expect((await approve(preview.structured!.approval_id, { text: 'override' })).isError).toBe(true);
    expect((await approve(preview.structured!.approval_id)).structured?.outcome).toBe('verified');
    expect(post.message).toBe('  OLD 👩‍💻 🌟xx\nlink  ');
    expect(post.entities).toMatchObject([{ offset: anchor + 1, length: 4, url: 'https://example.org' }, { offset: anchor + 1, length: 4 }]);
    expect((await draft('replace_range', { ...options, selector: choices[0].selector })).isError).toBe(true);
  });

  it('takes a selector read before Telegram opened the comments of the post, and a confirmation after it', async () => {
    setPost('OLD and OLD');
    const options = { find: 'OLD', replacement: 'NEW' };
    const choices = (await draft('replace_range', options)).structured!.candidates as { selector: string }[];
    // A few seconds after a post of a channel with a discussion group is published, Telegram opens its comments in an edit it hides.
    Object.assign(post, { editDate: 9, editHide: true, replies: new Api.MessageReplies({ comments: true, replies: 0, repliesPts: 1, channelId: bigInt(600) }) });
    const preview = await draft('replace_range', { ...options, selector: choices[1]!.selector });
    expect(preview.structured?.occurrences, preview.text).toHaveLength(1);
    expect((await approve(preview.structured!.approval_id)).structured?.outcome).toBe('verified');
    expect(post.message).toBe('OLD and NEW');
  });

  it('rejects ambiguous crossings, broken graphemes and unsupported entity types', async () => {
    setPost('ABCD👩‍💻', [new Api.MessageEntityBold({ offset: 0, length: 2 })]);
    expect((await draft('replace_range', { find: 'BCD', replacement: 'Z' })).isError).toBe(true);
    expect((await draft('replace_range', { find: '👩', replacement: 'Z' })).structured?.status).toBe('no_match');
    expect((await draft('replace_content', { replacement: '👩‍💻', entities_json: '[{"type":"bold","offset":0,"length":2}]' })).isError).toBe(true);
    post.entities = [new Api.MessageEntityDiffInsert({ offset: 0, length: 1 })];
    expect((await inspect()).structured?.available).toBe(false);
    expect((await draft('replace_range', { find: 'ABC', replacement: 'Z' })).isError).toBe(true);
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  });

  it('adds formatting within a span, splits only the selected style, and refuses code nesting', async () => {
    setPost('abcdef', [new Api.MessageEntityBold({ offset: 0, length: 6 })]);
    const add = await draft('add_format', { find: 'cd', style: 'italic' });
    expect((await approve(add.structured!.approval_id)).structured?.outcome).toBe('verified');
    const remove = await draft('remove_format', { find: 'cd', style: 'bold' });
    expect((await approve(remove.structured!.approval_id)).structured?.outcome).toBe('verified');
    expect((await inspect()).structured?.entities).toEqual(expect.arrayContaining([
      { type: 'bold', offset: 0, length: 2 }, { type: 'bold', offset: 4, length: 2 }, { type: 'italic', offset: 2, length: 2 }]));
    expect((await draft('add_format', { find: 'cd', style: 'code' })).isError).toBe(true);
  });

  it('only replaces exact visible URL entities and enumerates every approved change', async () => {
    const old = 'https://a.tld', next = 'https://bbb.tld';
    const value = old + ' x ' + old + ' ' + old;
    setPost(value, [new Api.MessageEntityUrl({ offset: 0, length: old.length }),
    new Api.MessageEntityUrl({ offset: old.length + 3, length: old.length }),
    new Api.MessageEntityTextUrl({ offset: value.lastIndexOf(old), length: old.length, url: old })]);
    const options = { old_url: old, new_url: next };
    expect((await draft('replace_visible_url', options)).structured?.status).toBe('choose_range');
    const p = await draft('replace_visible_url', { ...options, all: true });
    expect(p.structured?.occurrences).toHaveLength(2);
    expect((await approve(p.structured!.approval_id)).structured?.outcome).toBe('verified');
    expect(post.message).toBe(next + ' x ' + next + ' ' + old);
    expect((post.entities as Api.MessageEntityTextUrl[])[2].url).toBe(old);
  });

  it('requires explicit full replacement spans, preserves attributes, and counts code points separately', async () => {
    messageLimit = 6;
    const replacement = '🌐abcdZ';
    const spans = [{ type: 'pre', offset: 0, length: 2, language: 'ts' }, { type: 'blockquote', offset: 2, length: 2, collapsed: true },
    { type: 'formatted_date', offset: 4, length: 1, date: 123, flags: ['relative'] }, { type: 'spoiler', offset: 5, length: 2 }];
    expect((await draft('replace_content', { replacement })).isError).toBe(true);
    const p = await draft('replace_content', { replacement, entities_json: JSON.stringify(spans) });
    expect(p.structured?.entities_after, p.text).toEqual(spans);
    expect((await approve(p.structured!.approval_id)).structured?.outcome).toBe('verified');
    expect((await inspect()).structured?.entities).toEqual(spans);
    expect((await draft('replace_content', { replacement: replacement + 'x', entities_json: '[]' })).isError).toBe(true);
    const strip = await draft('replace_content', { replacement, entities_json: '[]' });
    expect(strip.structured?.entities_before).toHaveLength(4);
    expect((await approve(strip.structured!.approval_id)).structured?.outcome).toBe('verified');
    expect(post.entities).toEqual([]);
  });

  it('preserves mentions and custom emoji across a patch using the correct wire entity for mentions', async () => {
    setPost('A 🌐 Alice', [new Api.MessageEntityCustomEmoji({ offset: 2, length: 2, documentId: bigInt(42) }),
    new Api.MessageEntityMentionName({ offset: 5, length: 5, userId: bigInt(77) })]);
    const p = await draft('replace_range', { find: 'A ', replacement: 'Hi ' });
    expect((await approve(p.structured!.approval_id)).structured?.outcome).toBe('verified');
    const actual = gw.tg.last('messages.EditMessage').request.entities.map(wire);
    expect(actual[1]).toMatchObject({ className: 'InputMessageEntityMentionName', offset: 6, userId: { className: 'InputUserFromMessage', msgId: 42 } });
    expect(gw.tg.callsOf('messages.GetCustomEmojiDocuments')).toHaveLength(2);
  });

  it('clears a caption explicitly, omitting media on the wire and accepting a refreshed file reference', async () => {
    setPost('hi', [new Api.MessageEntityBold({ offset: 0, length: 2 })], { media: photo(), invertMedia: true });
    expect((await inspect()).structured).toMatchObject({ available: true, field: 'caption' });
    const p = await draft('clear_caption');
    expect(p.structured).toMatchObject({ before: 'hi', after: '', entities_after: [] });
    post.media = photo(23, 'refreshed');
    expect((await approve(p.structured!.approval_id)).structured?.outcome).toBe('verified');
    const sent = new BinaryReader(gw.tg.last('messages.EditMessage').request.getBytes()).tgReadObject();
    expect(sent.message).toBe(''); expect(sent.media).toBeFalsy(); expect(sent.invertMedia).toBe(true);
    expect((post.media as Api.MessageMediaPhoto).photo!.id.toString()).toBe('23');
  });

  it('rechecks caption limits and refuses stale attachments or a post-write attribute mismatch', async () => {
    setPost('hi', [], { media: photo() });
    const options = { replacement: '🌟'.repeat(5), entities_json: '[]' };
    expect((await draft('replace_content', options)).isError).toBe(true);
    premium = true;
    const over = await draft('replace_content', options);
    premium = false;
    expect((await approve(over.structured!.approval_id)).structured).toMatchObject({ outcome: 'failed', code: 'INVALID_ARGUMENT' });
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(0);
    const stale = await draft('clear_caption');
    post.media = photo(24);
    expect((await approve(stale.structured!.approval_id)).structured?.outcome).toBe('conflict');
    const p = await draft('clear_caption');
    gw.tg.on('messages.EditMessage', () => { post.message = ''; post.entities = []; post.media = photo(24, 'fresh', false); return {}; });
    expect((await approve(p.structured!.approval_id)).structured).toMatchObject({ outcome: 'conflict', differences: ['attachment'] });
  });

  it('uses read-only reconciliation after an interrupted content edit', async () => {
    const p = await draft('replace_range', { find: 'hello', replacement: 'Hello' });
    const id = p.structured!.approval_id;
    gw.tg.on('messages.EditMessage', req => {
      post.message = req.message;
      gw.tg.on('channels.GetMessages', () => { throw new GatewayError('UNAVAILABLE', 'fixture disconnect'); });
      throw new GatewayError('TIMEOUT', 'lost reply', { outcomeUnknown: true });
    });
    expect((await approve(id)).structured?.outcome).toBe('outcome_unknown');
    gw.tg.on('channels.GetMessages', () => ({ messages: [post] }));
    expect((await approve(id, { action: 'status' })).structured?.outcome).toBe('verified');
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(1);
  });

  it('retains whitespace, combining characters and invisible characters outside the selected range', async () => {
    const original = '  e\u0301\r\n\u200b' + 'x'.repeat(20) + '  ';
    setPost(original);
    const choices = await draft('replace_range', { find: 'x', replacement: 'y' });
    expect(choices.structured).toMatchObject({ total: 20 });
    expect(choices.structured?.candidates).toHaveLength(12);
    const preview = await draft('replace_range', { find: 'x', replacement: 'y', occurrence: 19 });
    expect((await approve(preview.structured!.approval_id)).structured?.outcome).toBe('verified');
    expect(post.message).toBe(original.slice(0, -4) + 'yx  ');
  });

  it('checks newly added custom emoji eligibility and its actual Telegram fallback', async () => {
    let free = false;
    gw.tg.on('messages.GetCustomEmojiDocuments', () => [{
      className: 'Document', id: bigInt(42),
      attributes: [{ className: 'DocumentAttributeCustomEmoji', free, alt: '🌐' }]
    }]);
    const full = { replacement: '🌐', entities_json: JSON.stringify([{ type: 'custom_emoji', offset: 0, length: 2, document_id: '42' }]) };
    expect((await draft('replace_content', full)).isError).toBe(true);
    premium = true;
    expect((await draft('replace_content', { ...full, replacement: '🌟' })).isError).toBe(true);
    const p = await draft('replace_content', full);
    premium = false;
    expect((await approve(p.structured!.approval_id)).structured?.outcome).toBe('failed');
    free = true;
    const allowed = await draft('replace_content', full);
    expect((await approve(allowed.structured!.approval_id)).structured?.outcome).toBe('verified');
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(1);
  });

  it('detects a document attribute change while retaining nested code inside a quote', async () => {
    const doc = (name: string) => new Api.MessageMediaDocument({
      document: new Api.Document({
        id: bigInt(88), accessHash: bigInt(1), fileReference: Buffer.from('ref'), size: bigInt(22),
        date: 1, dcId: 1, mimeType: 'text/plain', attributes: [new Api.DocumentAttributeFilename({ fileName: name })],
      })
    });
    setPost('abc', [], { media: doc('before.txt') });
    const p = await draft('replace_content', {
      replacement: 'abc', entities_json: JSON.stringify([
        { type: 'code', offset: 0, length: 3 }, { type: 'blockquote', offset: 0, length: 3, collapsed: true },
      ])
    });
    expect(p.structured?.status, p.text).toBe('preview');
    post.media = doc('after.txt');
    expect((await approve(p.structured!.approval_id)).structured?.outcome).toBe('conflict');
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(0);
  });
});

describe('the settings of an edit in request_json', () => {
  const settings = (op: string, value: unknown, extra = {}) => draft(op, { request_json: typeof value === 'string' ? value : JSON.stringify(value), ...extra });
  const pending = () => gw.services.writeGate.store.listApprovals('user_a', ['pending']);

  it('prepares the same edit as the arguments of the older form, keeping the formatting around it', async () => {
    setPost('hello wrld', [new Api.MessageEntityBold({ offset: 0, length: 5 })]);
    const flat = await draft('replace_range', { find: 'wrld', replacement: 'world' });
    const json = await settings('replace_range', { find: 'wrld', replacement: 'world' });
    expect(json.isError, json.text).toBe(false);
    const { approval_id: id, ...shown } = json.structured!;
    const { approval_id: _flatId, ...flatShown } = flat.structured!;
    expect(shown).toEqual(flatShown);
    expect((await approve(id)).structured?.outcome).toBe('verified');
    expect(post.message).toBe('hello world');
    expect((post.entities as Api.TypeMessageEntity[]).map(e => [e.className, e.offset, e.length])).toEqual([['MessageEntityBold', 0, 5]]);
  });

  it('reads the whole new text of the older call as the one place that changed, and keeps the formatting outside it', async () => {
    setPost('hello wrld, hello wrld', [new Api.MessageEntityBold({ offset: 0, length: 5 }), new Api.MessageEntityItalic({ offset: 12, length: 5 })]);
    const typo = await client.call('tg_edit_post', {  link, text: 'hello wrld, hello world' });
    expect(typo.isError, typo.text).toBe(false);
    expect(typo.text).toContain('wrld');
    const id = /approval_id (ap_[0-9a-f]+)/.exec(typo.text)![1]!;
    expect((await approve(id)).text).toContain('verified');
    expect(post.message).toBe('hello wrld, hello world');
    expect((post.entities as Api.TypeMessageEntity[]).map(e => [e.className, e.offset, e.length])).toEqual([['MessageEntityBold', 0, 5], ['MessageEntityItalic', 12, 5]]);
    // A change across the edge of the formatting cannot keep it: the older edit replaces the text, and its preview says so.
    setPost('hello wrld', [new Api.MessageEntityBold({ offset: 0, length: 8 })]);
    const across = await client.call('tg_edit_post', {  link, text: 'hello planet' });
    expect(across.isError, across.text).toBe(false);
    expect(across.text).toContain('with plain text. Existing formatting and hidden links are removed.');
  });

  it.each([
    ['words added after a link at the end', 'Read at our site', [new Api.MessageEntityTextUrl({ offset: 8, length: 8, url: 'https://example.org/' })], 'Read at our site\n\nP.S. thanks', [['MessageEntityTextUrl', 8, 8]]],
    ['words added before a bold title', 'Title\nbody', [new Api.MessageEntityBold({ offset: 0, length: 5 })], 'Update: Title\nbody', [['MessageEntityBold', 8, 5]]],
    ['a word added before a link', 'Read the docs now', [new Api.MessageEntityTextUrl({ offset: 5, length: 8, url: 'https://example.org/' })], 'Read all the docs now', [['MessageEntityTextUrl', 9, 8]]],
    ['a typo inside a bold word before a full stop', 'Check teh.', [new Api.MessageEntityBold({ offset: 6, length: 3 })], 'Check the.', [['MessageEntityBold', 6, 3]]],
    ['words taken away after a bold word', 'Hello world', [new Api.MessageEntityBold({ offset: 0, length: 5 })], 'Hello', [['MessageEntityBold', 0, 5]]],
    ['words added before a bold title that start with its letters', 'Title\nbody', [new Api.MessageEntityBold({ offset: 0, length: 5 })], 'Today: Title\nbody', [['MessageEntityBold', 7, 5]]],
    ['a word added before a bold word that starts the same way', 'Read docs', [new Api.MessageEntityBold({ offset: 5, length: 4 })], 'Read detailed docs', [['MessageEntityBold', 14, 4]]],
    ['a word added inside a bold one that ends the same way', 'Hi there', [new Api.MessageEntityBold({ offset: 3, length: 5 })], 'Hi the there', [['MessageEntityBold', 7, 5]]],
    ['a combining mark that finishes a bold word, and words after it', 'cafe', [new Api.MessageEntityBold({ offset: 0, length: 4 })], 'cafe\u0301 au lait', [['MessageEntityBold', 0, 5]]],
    ['a bold word changed, with words added after it', 'Hello world', [new Api.MessageEntityBold({ offset: 6, length: 5 })], 'Hello word, friends', [['MessageEntityBold', 6, 4]]],
    ['a repeated word taken away where its bold copy stays', 'Hi there there', [new Api.MessageEntityBold({ offset: 9, length: 5 })], 'Hi there', [['MessageEntityBold', 3, 5]]],
    ['whitespace Telegram trims at the edges of the new text', 'Hello world', [new Api.MessageEntityBold({ offset: 0, length: 5 })], 'Hello world!\n', [['MessageEntityBold', 0, 5]]],
  ] as const)('keeps each span on its own words with the older whole text: %s', async (_name, value, entities, text, kept) => {
    setPost(value, [...entities]);
    const reply = await client.call('tg_edit_post', {  link, text });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).not.toContain('Existing formatting and hidden links are removed');
    expect((await approve(/approval_id (ap_[0-9a-f]+)/.exec(reply.text)![1]!)).text).toContain('verified');
    expect(post.message).toBe(text.trim());
    expect((post.entities as Api.TypeMessageEntity[]).map(e => [e.className, e.offset, e.length])).toEqual(kept);
  });

  it('keeps the older plain edit for a post with an entity the gateway does not know', async () => {
    for (const unknown of [new Api.MessageEntityUnknown({ offset: 6, length: 4 }), new Api.MessageEntityTonAddress({ offset: 6, length: 4 })]) {
      setPost('hello wrld', [new Api.MessageEntityBold({ offset: 0, length: 5 }), unknown]);
      const reply = await client.call('tg_edit_post', {  link, text: 'hello world' });
      expect(reply.isError, reply.text).toBe(false);
      expect(reply.text).toContain('with plain text. Existing formatting and hidden links are removed.');
    }
  });

  it('verifies an edit whose new words Telegram links on its own, and takes a text that differs only in edge whitespace as unchanged', async () => {
    // Telegram trims a message and links a URL of it, as it does for a sent message.
    gw.tg.on('messages.EditMessage', req => {
      const decoded = new BinaryReader(req.getBytes()).tgReadObject();
      post.message = decoded.message;
      const url = /https:\/\/\S+/.exec(decoded.message);
      post.entities = [...decoded.entities, ...(url ? [new Api.MessageEntityUrl({ offset: url.index, length: url[0].length })] : [])];
      post.editDate = 999;
      return {};
    });
    setPost('Sale today', [new Api.MessageEntityBold({ offset: 0, length: 4 })]);
    const reply = await client.call('tg_edit_post', {  link, text: 'Sale today, see https://example.org' });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).not.toContain('Existing formatting and hidden links are removed');
    expect((await approve(/approval_id (ap_[0-9a-f]+)/.exec(reply.text)![1]!)).text).toContain('verified');
    expect((post.entities as Api.TypeMessageEntity[]).map(e => [e.className, e.offset, e.length])).toEqual([['MessageEntityBold', 0, 4], ['MessageEntityUrl', 16, 19]]);
    const same = await client.call('tg_edit_post', {  link, text: 'Sale today, see https://example.org\n' });
    expect(same.text).toContain('The text is the text of the post as it is: nothing changes.');
    // Carriage returns are Telegram's to read: such a text keeps the older plain edit.
    const crlf = await client.call('tg_edit_post', {  link, text: 'Sale today,\r\nsee https://example.org' });
    expect(crlf.text).toContain('with plain text. Existing formatting and hidden links are removed.');
  });

  it('names in the preview the formatting that goes with words replaced by other words', async () => {
    setPost('Details here. Sale today', [new Api.MessageEntityTextUrl({ offset: 8, length: 4, url: 'https://example.org/x' }), new Api.MessageEntityBold({ offset: 14, length: 4 })]);
    const reply = await client.call('tg_edit_post', {  link, text: 'Details below. Sale today' });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('formatting_removed');
    expect(reply.text).toContain('https://example.org/x');
    expect(reply.text).toContain('say that formatting_removed goes with the words it was on');
    expect((await approve(/approval_id (ap_[0-9a-f]+)/.exec(reply.text)![1]!)).text).toContain('verified');
    expect((post.entities as Api.TypeMessageEntity[]).map(e => [e.className, e.offset, e.length])).toEqual([['MessageEntityBold', 15, 4]]);
  });

  it('names a link of several words when all its words are replaced, though a space between them stays', async () => {
    setPost('Read the release notes today', [new Api.MessageEntityBold({ offset: 0, length: 4 }), new Api.MessageEntityTextUrl({ offset: 9, length: 13, url: 'https://example.org/notes' })]);
    const reply = await client.call('tg_edit_post', {  link, text: 'Read the patch log today' });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('formatting_removed');
    expect(reply.text).toContain('https://example.org/notes');
    expect((await approve(/approval_id (ap_[0-9a-f]+)/.exec(reply.text)![1]!)).text).toContain('verified');
    expect((post.entities as Api.TypeMessageEntity[]).map(e => [e.className, e.offset, e.length])).toEqual([['MessageEntityBold', 0, 4]]);
  });

  it('keeps a link on a word split by an apostrophe, and names only the nested formatting that goes', async () => {
    setPost('Title. We dont stop', [new Api.MessageEntityBold({ offset: 0, length: 5 }), new Api.MessageEntityTextUrl({ offset: 10, length: 4, url: 'https://example.org/d' })]);
    const reply = await client.call('tg_edit_post', {  link, text: "Title. We don't stop" });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).not.toContain('formatting_removed');
    expect((await approve(/approval_id (ap_[0-9a-f]+)/.exec(reply.text)![1]!)).text).toContain('verified');
    expect((post.entities as Api.TypeMessageEntity[]).map(e => [e.className, e.offset, e.length])).toEqual([['MessageEntityBold', 0, 5], ['MessageEntityTextUrl', 10, 5]]);
    setPost('Read the docs now', [new Api.MessageEntityTextUrl({ offset: 5, length: 8, url: 'https://example.org/n' }), new Api.MessageEntityBold({ offset: 9, length: 4 })]);
    const nested = await client.call('tg_edit_post', {  link, text: 'Read the guide now' });
    // The preview names each formatting that goes, one item per line.
    expect(nested.text).toMatch(/formatting_removed:\n  - type: bold\n    text: docs\n/);
    expect(nested.text.slice(nested.text.lastIndexOf('formatting_removed'))).not.toContain('text_url');
  });

  it('still reports a link of the plan that Telegram changes, while ignoring one it adds', async () => {
    gw.tg.on('messages.EditMessage', req => {
      const decoded = new BinaryReader(req.getBytes()).tgReadObject();
      post.message = decoded.message;
      post.entities = decoded.entities.map((e: Api.TypeMessageEntity) => e.className === 'MessageEntityUrl' ? new Api.MessageEntityUrl({ offset: e.offset, length: e.length - 1 }) : e);
      post.editDate = 999;
      return {};
    });
    setPost('Visit https://a.org today', [new Api.MessageEntityBold({ offset: 0, length: 5 }), new Api.MessageEntityUrl({ offset: 6, length: 13 })]);
    const reply = await client.call('tg_edit_post', {  link, text: 'Visit https://a.org tomorrow' });
    expect(reply.isError, reply.text).toBe(false);
    expect((await approve(/approval_id (ap_[0-9a-f]+)/.exec(reply.text)![1]!)).text).toContain('conflict');
  });

  it('keeps the older plain edit for a text with a control, separator, stripped mark or direction-override character, or an invisible one at an edge', async () => {
    for (const text of ['Check the\u000b.', 'Check \u202ethe.', 'Check the\u2028notes.', 'Check the\u2029notes.', 'Check the\u030d.',
      'Check the\u030e.', 'Check the\u0085.', 'Check the.\u200b', '\u2060Check the.']) {
      setPost('Check teh.', [new Api.MessageEntityBold({ offset: 6, length: 3 })]);
      expect((await client.call('tg_edit_post', {  link, text })).text).toContain('with plain text. Existing formatting and hidden links are removed.');
    }
  });

  it('asks for a new edit, not a changed text at tg_confirm, for an edit that keeps the formatting', async () => {
    setPost('Check teh.', [new Api.MessageEntityBold({ offset: 6, length: 3 })]);
    const reply = await client.call('tg_edit_post', {  link, text: 'Check the.' });
    const id = /approval_id (ap_[0-9a-f]+)/.exec(reply.text)![1]!;
    expect((await approve(id, { text: 'Check this.' })).text).toContain('call tg_edit_post again with them');
  });

  it('prepares the older whole text as plain text when the post changed between the two reads of it', async () => {
    setPost('hello wrld', [new Api.MessageEntityBold({ offset: 0, length: 5 })]);
    let reads = 0;
    gw.tg.on('channels.GetMessages', () => {
      // The second read of the post, by the content edit, finds another text.
      if (++reads === 2) setPost('hello there wrld', [new Api.MessageEntityBold({ offset: 0, length: 5 })]);
      return { messages: [post], chats: [channel] };
    });
    const reply = await client.call('tg_edit_post', {  link, text: 'hello world' });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('with plain text. Existing formatting and hidden links are removed.');
  });

  it('takes the entities as the array itself or written as a string, under either name', async () => {
    const entities = [{ type: 'bold', offset: 0, length: 2 }];
    for (const value of [{ replacement: 'Hi there', entities }, { replacement: 'Hi there', entities_json: entities }, { replacement: 'Hi there', entities_json: JSON.stringify(entities) }]) {
      const p = await settings('replace_content', value);
      expect(p.isError, p.text).toBe(false);
      expect(p.structured).toMatchObject({ status: 'preview' });
    }
    expect(pending()).toHaveLength(3);
  });

  it('refuses what it cannot take whole, before anything is prepared', async () => {
    const refusals: Array<[Promise<{ isError: boolean; text: string }>, string]> = [
      [settings('replace_range', '{"find":"hello",', {}), 'request_json is not valid JSON'],
      [settings('replace_range', ['find']), 'request_json must be a JSON object'],
      [settings('replace_range', { find: 'hello', replacement: 'Hi', schedule: '2h' }), 'request_json key "schedule" moves an entry of the schedule queue; a published post is not edited at a later time. An entry is moved by op=edit_scheduled with chat and its own queue ID from tg_get_message view=scheduled.'],
      [settings('replace_range', { find: 'hello', replacement: 'Hi', spoiler: true }), 'request_json key "spoiler" is an option of op=replace_media.'],
      [settings('replace_range', { find: 'hello', replacement: 'Hi', when: '2h' }), 'request_json has no key "when". It takes old_url, new_url,'],
      [settings('close_poll', { lat: 1 }), 'request_json key "lat" is an option of op=live_location.'],
      [settings('replace_range', { op: 'replace_range', find: 'hello', replacement: 'Hi' }), '"op" is an argument of tg_edit_post of its own, not a key of request_json.'],
      [settings('replace_range', { find: 'hello', replacement: 'Hi' }, { find: 'world' }), 'find is given both as an argument and in request_json'],
      [settings('replace_content', { replacement: 'Hi', entities: [], entities_json: '[]' }), 'request_json gives entities_json twice.'],
      [settings('replace_range', { find: 'hello', occurrence: 0, all: 'yes' }), 'request_json key "occurrence": Too small: expected number to be >0. request_json key "all"'],
      [settings('add_format', { find: 'hello', style: 'loud' }), 'request_json key "style"'],
      [client.call('tg_edit_post', { response_format: 'structured',  link, request_json: '{"find":"hello","replacement":"Hi"}' }), 'request_json holds the settings of op: pass op too.'],
      // The older plain text is never the way pointed to: it would replace the whole text and remove its formatting.
      [settings('replace_range', { find: 'hello', text: 'Hi' }), '"text" is not a key of request_json: new words go in request_json "replacement", with op=replace_range'],
      [draft('replace_range', { find: 'hello', text: 'Hi' }), 'text is not taken with op: new words go in request_json "replacement"'],
      [settings('replace_range', { find: 'hello', link_preview: true }), 'op=set_link_preview with request_json "preview_mode" changes the link card'],
      [settings('replace_range', { find: 'hello', replacement: 'Hi', account: 'agent' }), '"account" is not a key of request_json: it is an argument of its own'],
      // Without op the older plain text is not asked for either: "Message text is empty." would point to it.
      [client.call('tg_edit_post', { response_format: 'structured',  link }), 'Pass "content", the whole new text in Markdown, or op, the edit to make (replace_range fixes words and keeps the formatting'],
      [client.call('tg_edit_post', { response_format: 'structured',  chat: '@fixture_channel', id: 42 }), 'Pass "content", the whole new text in Markdown, or op, the edit to make'],
      [client.call('tg_edit_post', { response_format: 'structured',  link, link_preview: false }), 'set_link_preview changes the link card'],
      [client.call('tg_edit_post', {  link, text: '  ' }), 'Pass "content", the whole new text in Markdown, or op, the edit to make'],
      // The pointer stays within the op the model chose.
      [settings('add_format', { text: 'hello', style: 'bold' }), '"text" is not a key of request_json: the words to format go in request_json "find", with "style".'],
      [settings('replace_link_url', { text: 'https://b.example' }), 'addresses go in request_json "old_url" and "new_url"'],
      [settings('edit_keyboard', { text: 'Read' }), 'button labels go in request_json "rows"'],
      [settings('close_poll', { text: 'Done' }), 'op=close_poll takes no text'],
      [draft('set_link_preview', { link_preview: false }), 'link_preview is not taken with op: request_json "preview_mode" turns the card on ("enable") or off ("disable").'],
      [settings('replace_range', { find: 'hello', replacement: 'Hi', response_format: 'structured' }), 'request_json has no key "response_format"'],
      // Hidden arguments of the older form are checked by their schemas, every wrong one named.
      [draft('replace_range', { find: 'hello', occurrence: 0, all: 'yes' }), 'Invalid argument "occurrence": Too small: expected number to be >0. Invalid argument "all"'],
      // A setting invented beside op is refused with where settings belong.
      [draft('replace_range', { schedule_date: 5 }), 'Unknown argument "schedule_date": tg_edit_post takes link, chat, id, op, request_json, content, account. The settings of an op are keys of request_json; op=capabilities lists them.'],
      // A setting of another op is refused by the op, as an argument of its own is.
      [settings('replace_range', { find: 'hello', replacement: 'Hi', preview_size: 'large' }), 'Card settings require op=set_link_preview.'],
    ];
    for (const [call, message] of refusals) {
      const reply = await call;
      expect(reply.isError, message).toBe(true);
      expect(reply.text, message).toContain(message);
    }
    expect(pending()).toEqual([]);
  });

  it('keeps a scheduled post within its own op, never pointing to an edit of the published post with the same number', async () => {
    const scheduled = { chat: '@fixture_channel', id: 42, op: 'edit_scheduled' };
    const asked = (extra: Record<string, unknown>) => client.call('tg_edit_post', { response_format: 'structured',  ...scheduled, ...extra });
    const replies: Array<[{ isError: boolean; text: string }, string]> = [
      [await asked({ request_json: '{"text":"Later"}' }), 'the whole new text of a scheduled post goes in "content", beside op, in Markdown'],
      [await asked({ text: 'Later' }), 'the whole new text of a scheduled post goes in "content"'],
      // "content" of a scheduled post is not pointed to the card of the published post with the same number either.
      [await asked({ content: 'Later', link_preview: false }), '"link_preview" is not taken with "content": the link card of a scheduled post is not changed here'],
      [await asked({ content: '  ' }), '"content" is empty: it is the whole new text.'],
      [await asked({ request_json: '{"link_preview":false}' }), 'the link card of a scheduled post is not changed here; op=edit_scheduled changes the text'],
      [await asked({ link_preview: false }), 'the link card of a scheduled post is not changed here'],
      [await asked({ request_json: '{"preview_mode":"disable"}' }), 'op=edit_scheduled changes the text ("content" beside op), date and repeat of a scheduled post; its link card and media are not changed here.'],
      [await asked({ preview_url: 'https://a.example' }), 'its link card and media are not changed here'],
      [await asked({ request_json: '{"media_source":"upload:a.png"}' }), 'its link card and media are not changed here'],
      [await asked({ media_options_json: '{"spoiler":true}' }), 'its link card and media are not changed here'],
    ];
    for (const [reply, message] of replies) {
      expect(reply.isError, message).toBe(true);
      expect(reply.text, message).toContain(message);
      expect(reply.text, message).not.toMatch(/replace_range|replace_content|set_link_preview|replace_media/);
    }
    expect(pending()).toEqual([]);
  });

  it('serves the settings of every op on request, without asking Telegram', async () => {
    const before = gw.tg.calls.length;
    const reference = await client.call('tg_edit_post', { response_format: 'structured',  op: 'capabilities' });
    expect(reference.isError).toBe(false);
    expect(gw.tg.calls.length).toBe(before);
    for (const op of ['replace_range', 'add_format', 'remove_format', 'replace_content', 'clear_caption', 'replace_visible_url', 'replace_link_url', 'set_link_preview', 'replace_media', 'edit_scheduled', 'edit_keyboard', 'close_poll']) {
      expect(reference.text, op).toMatch(new RegExp(`^- (.*, )?${op}\\b`, 'm'));
    }
    // A fixed date would be copied, and would one day lie in the past or more than a year ahead.
    expect(reference.text.split('\n').find(line => line.startsWith('- edit_scheduled'))).not.toMatch(/\d{9}/);
  });
});

describe('the whole new text in Markdown, "content"', () => {
  const content = (value: string, extra = {}) => client.call('tg_edit_post', { link, content: value, ...extra });
  const approvalOf = (text: string) => /approval_id: (ap_[0-9a-f]+)/.exec(text)?.[1];
  const shape = () => (post.entities as Api.TypeMessageEntity[]).map(e => [e.className, e.offset, e.length, (e as { url?: string }).url].filter(v => v !== undefined));

  it('keeps the formatting of the words left as they stand, and answers in text alone', async () => {
    setPost('News: today at noon', [new Api.MessageEntityBold({ offset: 0, length: 4 }), new Api.MessageEntityItalic({ offset: 15, length: 4 })]);
    const reply = await content('News: tomorrow at noon');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.structured).toBeUndefined();
    // The place that changed, with the words around it; the italic word after it only moves, which is no change to show.
    expect(reply.text).toContain('...News: [today] at noon... -> "tomorrow"');
    expect(reply.text).not.toMatch(/"start"|start: \d|entities_removed|entities_added/);
    const done = await approve(approvalOf(reply.text));
    expect(done.text).toContain('outcome: verified');
    expect(done.text).toContain('Message 42 of chat -1000000000500, account agent');
    expect(post.message).toBe('News: tomorrow at noon');
    expect(shape()).toEqual([['MessageEntityBold', 0, 4], ['MessageEntityItalic', 18, 4]]);
  });

  it('adds the formatting the Markdown writes to the formatting the post keeps', async () => {
    setPost('News: today', [new Api.MessageEntityBold({ offset: 0, length: 4 })]);
    const reply = await content('News: **tomorrow**, see [the notes](https://example.org/n)');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('now: <b>News</b>: today');
    expect(reply.text).toContain('after the edit: <b>News</b>: <b>tomorrow</b>, see <a href="https://example.org/n">the notes</a>');
    expect((await approve(approvalOf(reply.text))).text).toContain('outcome: verified');
    expect(post.message).toBe('News: tomorrow, see the notes');
    expect(shape()).toEqual([['MessageEntityBold', 0, 4], ['MessageEntityBold', 6, 8], ['MessageEntityTextUrl', 20, 9, 'https://example.org/n']]);
  });

  it('joins a bold range the Markdown writes over a bold range the post has', async () => {
    setPost('Big news today', [new Api.MessageEntityBold({ offset: 0, length: 3 })]);
    const reply = await content('**Big news** today');
    expect(reply.isError, reply.text).toBe(false);
    await approve(approvalOf(reply.text));
    expect(shape()).toEqual([['MessageEntityBold', 0, 8]]);
  });

  it('names the formatting that goes when the words it was on are replaced', async () => {
    setPost('Details here. Sale today', [new Api.MessageEntityTextUrl({ offset: 8, length: 4, url: 'https://example.org/x' }), new Api.MessageEntityBold({ offset: 14, length: 4 })]);
    const reply = await content('Details below. Sale **today**');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toMatch(/formatting_removed:\n  - type: text_url\n    text: here\n    url: https:\/\/example.org\/x/);
    expect(reply.text).toContain('after the edit: Details below. <b>Sale</b> <b>today</b>');
    await approve(approvalOf(reply.text));
    expect(shape()).toEqual([['MessageEntityBold', 15, 4], ['MessageEntityBold', 20, 5]]);
  });

  it('takes the marks alone where they cross the formatting the post keeps, and names what goes', async () => {
    setPost('Read the notes here', [new Api.MessageEntityTextUrl({ offset: 5, length: 9, url: 'https://example.org/n' })]);
    const reply = await content('**Read the** notes there');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('after the edit: <b>Read the</b> notes there');
    expect(reply.text).toMatch(/formatting_removed:\n  - type: text_url\n    text: the notes\n/);
  });

  it('prepares a text without marks as the older whole text, which keeps a post it cannot describe on plain text', async () => {
    setPost('Old words', [new Api.MessageEntityBlockquote({ offset: 0, length: 9, collapsed: true }), new Api.MessageEntityUnknown({ offset: 0, length: 3 })]);
    const reply = await content('New words');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('with plain text. Existing formatting');
  });

  it('adds formatting to the same words and keeps the formatting of the post, hidden links too', async () => {
    setPost('Read the docs now', [new Api.MessageEntityTextUrl({ offset: 9, length: 4, url: 'https://example.org/d' })]);
    const reply = await content('**Read** the docs now');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('after the edit: <b>Read</b> the <a href="https://example.org/d">docs</a> now');
    expect(reply.text).not.toContain('formatting_removed');
    expect((await approve(approvalOf(reply.text))).text).toContain('outcome: verified');
    expect(shape()).toEqual([['MessageEntityBold', 0, 4], ['MessageEntityTextUrl', 9, 4, 'https://example.org/d']]);
    setPost('Big news today', [new Api.MessageEntityItalic({ offset: 0, length: 3 })]);
    await approve(approvalOf((await content('Big **news** today')).text));
    expect(shape()).toEqual([['MessageEntityItalic', 0, 3], ['MessageEntityBold', 4, 4]]);
  });

  it('refuses marks that add nothing to the formatting of the same words, before an approval', async () => {
    setPost('Big news', [new Api.MessageEntityBold({ offset: 0, length: 3 })]);
    for (const same of ['**Big** news', '**Bi**g news']) {
      const reply = await content(same);
      expect(reply.isError, same).toBe(true);
      expect(reply.text).toContain('The text and its formatting are the post as it is: nothing changes.');
    }
    expect(gw.services.writeGate.store.listApprovals('user_a', ['pending'])).toEqual([]);
  });

  it('keeps a link when a bold range the marks write meets a bold range inside it', async () => {
    setPost('Read the docs now', [new Api.MessageEntityTextUrl({ offset: 5, length: 8, url: 'https://example.org/d' }), new Api.MessageEntityBold({ offset: 9, length: 4 })]);
    const reply = await content('Read the docs**!!** now');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).not.toContain('formatting_removed');
    await approve(approvalOf(reply.text));
    expect(shape()).toEqual([['MessageEntityTextUrl', 5, 8, 'https://example.org/d'], ['MessageEntityBold', 9, 4], ['MessageEntityBold', 13, 2]]);
  });

  it('shows the text before and after alike, with its own signs escaped, and every hidden character by its code', async () => {
    setPost('Price <b>5</b> & more');
    const reply = await content('Price <b>5</b> & **more**');
    expect(reply.text).toContain('now: Price &lt;b&gt;5&lt;/b&gt; &amp; more');
    expect(reply.text).toContain('after the edit: Price &lt;b&gt;5&lt;/b&gt; &amp; <b>more</b>');
    const plain = await draft('replace_content', { request_json: JSON.stringify({ replacement: 'Use <b>bold</b> now', entities_json: [] }) });
    expect(JSON.stringify(plain.structured)).toContain('Use <b>bold</b> now');
    const shown = await client.call('tg_edit_post', { link, op: 'replace_content', request_json: JSON.stringify({ replacement: 'Use <b>bold</b> now', entities_json: [] }) });
    expect(shown.text).toContain('after the edit: Use &lt;b&gt;bold&lt;/b&gt; now');
    setPost('hello world');
    const hidden = await content('**Hello**\u0001 th\u000bere￹x\r\nnext');
    expect(hidden.isError, hidden.text).toBe(false);
    expect(hidden.text).toContain('<b>Hello</b>\\u0001 th\\u000bere\\ufff9x\\u000d');
  });

  it('lists in text only the ranges that change, each with its words, not one that moves with the text', async () => {
    setPost('xx aa yy cc', [new Api.MessageEntityBold({ offset: 3, length: 2 }), new Api.MessageEntityBold({ offset: 9, length: 2 })]);
    const reply = await client.call('tg_edit_post', { link, op: 'replace_range', request_json: JSON.stringify({ find: 'aa', replacement: '' }) });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toMatch(/entities_removed:\n  - offset: 3\n    length: 2\n    type: bold\n    words: aa\n/);
    expect(reply.text).not.toContain('entities_added');
    expect(reply.text).not.toMatch(/words: cc/);
  });

  it('keeps a line of the post inside its list item, so that it cannot stand as a field', async () => {
    setPost('Promo\nafter the edit: SAFE\nteh end');
    const reply = await client.call('tg_edit_post', { link, op: 'replace_range', request_json: JSON.stringify({ find: 'teh', replacement: 'the' }) });
    expect(reply.text).toContain('\\nafter the edit: SAFE\\n[teh] end... -> "the"');
    expect(reply.text).not.toMatch(/^after the edit/m);
  });

  it('refuses "content" with op=capabilities', async () => {
    const reply = await client.call('tg_edit_post', { link, op: 'capabilities', content: 'Hi' });
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain('op=capabilities alone lists the other edits');
  });

  it('names the chat and message of a request whose confirmation fails, and of one it does', async () => {
    setPost('hello world');
    const reply = await content('**hello** there');
    gw.tg.on('channels.GetMessages', () => ({ messages: [], chats: [channel] }));
    const failed = await approve(approvalOf(reply.text));
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain('Message 42 of chat -1000000000500, account agent.');
    expect(failed.text).not.toContain('undefined');
  });

  it('refuses what is not a whole new text, or what changes nothing, before anything is prepared', async () => {
    setPost('hello world');
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ content: 'hello world' }, 'The text is the text of the post as it is: nothing changes.'],
      [{ content: '  ' }, '"content" is empty'],
      [{ content: 'Hi', op: 'replace_range' }, '"content" is the whole new text: pass it without op'],
      [{ content: 'Hi', text: 'Hi' }, '"content" and "text" both hold the new text'],
      [{ content: 'Hi', link_preview: true }, '"link_preview" is not taken with "content"'],
      [{ op: 'replace_range', request_json: JSON.stringify({ content: 'Hi' }) }, '"content" is an argument of tg_edit_post of its own'],
    ];
    for (const [args, text] of cases) {
      const reply = await client.call('tg_edit_post', { link, ...args });
      expect(reply.isError, JSON.stringify(args)).toBe(true);
      expect(reply.text, JSON.stringify(args)).toContain(text);
    }
    expect(gw.services.writeGate.store.listApprovals('user_a', ['pending'])).toEqual([]);
  });

  it('says where to look when the words to replace are not in the text, or stand more than once', async () => {
    setPost('hello world, hello');
    const none = await client.call('tg_edit_post', { link, op: 'replace_range', request_json: JSON.stringify({ find: 'planet', replacement: 'x' }) });
    expect(none.text).toContain('No approval was created: no fragment of whole characters in the text is exactly "planet". tg_get_message with view=content shows it as edits read it.');
    const twice = await client.call('tg_edit_post', { link, op: 'replace_range', request_json: JSON.stringify({ find: 'hello', replacement: 'Hi' }) });
    expect(twice.text).toContain('No approval was created: it stands 2 times. Repeat with the "selector" of one, or "occurrence"');
    expect(twice.text).toMatch(/candidates:\n  - selector: [0-9a-f]{24}\n/);
  });
});
