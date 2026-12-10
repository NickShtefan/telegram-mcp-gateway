import { createHash, randomBytes } from 'node:crypto';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rawChannel } from '../../__tests__/helpers/fakeTg.js';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { png } from '../../__tests__/helpers/mediaFiles.js';

/** The limits of a message at their exact edges: the last size accepted and the first one refused, at preparation and at confirmation. */
const CHANNEL = 500;
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 11, 10, 12, 0, 0);
const LINK = 'https://a.example/docs';

let gw: TestGateway;
let agent: TestClient;
let posts: Map<number, Api.Message>;
let nextId: number;
let config: Array<{ key: string; value: Api.TypeJSONValue }>;
/** What help.getConfig names for the account: the length of one message, and of a caption where the app configuration names none. */
let messageMax: number;
let captionMax: number;
let premium: boolean;

const channel = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel' });
const channelPeer = () => new Api.PeerChannel({ channelId: bigInt(CHANNEL) });
const json = (value: unknown) => JSON.stringify(value);
const number = (value: number) => new Api.JsonNumber({ value });
const sends = () => gw.tg.callsOf('messages.SendMessage');
/** A message as Telegram returns it. The types of teleproto do not name its rich message, which the library parses. */
const msg = (fields: Record<string, unknown>): Api.Message => new Api.Message(fields as unknown as ConstructorParameters<typeof Api.Message>[0]);

function deliver(req: any) {
  const id = nextId++;
  const message = msg({ id, peerId: channelPeer(), date: Math.floor(START / 1000), message: req.message, entities: req.entities, out: true, post: true,
    ...(req.richMessage ? { richMessage: new Api.RichMessage({ rtl: req.richMessage.rtl, blocks: req.richMessage.blocks, photos: [], documents: [] }) } : {}) });
  posts.set(id, message);
  return { className: 'Updates', chats: [], users: [], updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId }, { className: 'UpdateNewChannelMessage', message }] };
}

beforeEach(async () => {
  posts = new Map();
  nextId = 100;
  config = [{ key: 'rich_message_posting', value: new Api.JsonString({ value: 'premium' }) }];
  messageMax = 4096;
  captionMax = 1024;
  premium = true;
  gw = makeTestGateway({ now: () => START });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  gw.tg.on('contacts.ResolveUsername', () => ({ peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [channel()], users: [] }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: messageMax, captionLengthMax: captionMax }));
  gw.tg.on('help.GetAppConfig', () => new Api.help.AppConfig({ hash: 0, config: new Api.JsonObject({ value: config.map(e => new Api.JsonObjectValue(e)) }) }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium }]);
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('messages.SendMessage', req => deliver(req));
  gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [channel()], users: [] }));
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
});

const prepare = (content: string, request: Record<string, unknown> = {}) =>
  agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', content, request_json: json(request) });
const confirm = (reply: ToolReply) => agent.call('tg_confirm', { approval_id: reply.structured!.approval_id });
const accepted = async (reply: Promise<ToolReply>): Promise<ToolReply> => {
  const done = await reply;
  expect(done.isError, done.text).toBe(false);
  return done;
};
const refused = async (reply: Promise<ToolReply>): Promise<string> => {
  const done = await reply;
  expect(done.isError, done.text).toBe(true);
  return done.text;
};
/** Paragraphs of 1024 characters with `total` characters of text in all. */
const paragraphs = (total: number): string => {
  const out: string[] = [];
  for (let left = total; left > 0; left -= 1024) out.push('x'.repeat(Math.min(1024, left)));
  return out.join('\n\n');
};
/** One paragraph inside `levels` quotes, each inside the one before it. */
const quoted = (levels: number, text = 'x'): string => '> '.repeat(levels) + text;
const tooLong = (length: number, limit: number) =>
  `The rich message has ${length} characters of text (UTF-16 code units, formulas and emoji glyphs included); this account's limit is ${limit} (Telegram configuration).`;
const tooDeep = (depth: number, limit: number) => `The rich message has ${depth} levels of nested blocks and styles; this account's limit is ${limit} (Telegram configuration).`;

describe('the limits of a rich message at their edges', () => {
  it('takes exactly as many characters as the configuration of the account allows and refuses one more, before approval and at confirmation', async () => {
    // The default of Telegram, 32,768, holds when the configuration names no length.
    const full = await accepted(prepare(paragraphs(32_768), { kind: 'rich' }));
    expect(full.text).toContain('Rich message: 32 blocks (list items and table rows counted), nesting 2 deep, 32768 characters of text;');
    expect(await refused(prepare(paragraphs(32_769), { kind: 'rich' }))).toContain(tooLong(32_769, 32_768));

    // A limit the configuration names is the one applied, counted in UTF-16 code units: an emoji outside the basic plane is two.
    config.push({ key: 'rich_message_length_limit', value: number(100) });
    const edge = await accepted(prepare('x'.repeat(98) + '😀', { kind: 'rich' }));
    expect(edge.text).toContain('100 characters of text');
    expect(await refused(prepare('x'.repeat(99) + '😀', { kind: 'rich' }))).toContain(tooLong(101, 100));
    expect(await refused(prepare('y'.repeat(101), { kind: 'rich' }))).toContain(tooLong(101, 100));
    expect(sends()).toHaveLength(0);
    const done = await confirm(edge);
    expect(done.text).toContain('verified');
    expect(sends()).toHaveLength(1);

    // The limit is read again at confirmation: a message the configuration no longer takes is not sent.
    const later = await accepted(prepare('z'.repeat(100), { kind: 'rich' }));
    config[config.length - 1] = { key: 'rich_message_length_limit', value: number(99) };
    expect(await refused(confirm(later))).toContain(tooLong(100, 99));
    expect(sends()).toHaveLength(1);
  });

  it('takes blocks and styles nested exactly as deep as the account allows and refuses one level more', async () => {
    // Each quote is a level, its paragraph another and the words in it a third: 14 quotes are 16 levels, the default of Telegram.
    const deepest = await accepted(prepare(quoted(14), { kind: 'rich' }));
    expect(deepest.text).toContain('Rich message: 15 blocks (list items and table rows counted), nesting 16 deep, 1 characters of text;');
    expect(await refused(prepare(quoted(15), { kind: 'rich' }))).toContain(tooDeep(17, 16));

    // A depth the configuration names is the one applied, and a style counts as a level of its own.
    config.push({ key: 'rich_message_max_depth', value: number(5) });
    const edge = await accepted(prepare(quoted(3), { kind: 'rich' }));
    expect(edge.text).toContain('nesting 5 deep');
    expect(await refused(prepare(quoted(4), { kind: 'rich' }))).toContain(tooDeep(6, 5));
    expect((await accepted(prepare(quoted(2, '**x**'), { kind: 'rich' }))).text).toContain('nesting 5 deep');
    expect(await refused(prepare(quoted(3, '**x**'), { kind: 'rich' }))).toContain(tooDeep(6, 5));
    expect(sends()).toHaveLength(0);

    // At confirmation the depth is checked against the configuration of that moment.
    config[config.length - 1] = { key: 'rich_message_max_depth', value: number(4) };
    expect(await refused(confirm(edge))).toContain(tooDeep(5, 4));
    config[config.length - 1] = { key: 'rich_message_max_depth', value: number(5) };
    expect((await confirm(await accepted(prepare(quoted(3, 'y'), { kind: 'rich' })))).text).toContain('verified');
    expect(sends()).toHaveLength(1);
  });
});

describe('the limits of a classic text at their edges', () => {
  it('takes content of exactly 32,768 characters and holds its text to the message limit of the account, at confirmation too', async () => {
    // The account's limit for one message is the one help.getConfig names for it, here not Telegram's usual 4096.
    messageMax = 3000;
    // The bound of 32,768 is on what was written, markup and the whitespace Telegram drops included.
    const written = 'x'.repeat(3000) + ' '.repeat(32_768 - 3000);
    const full = await accepted(prepare(written, { format: 'plain' }));
    expect(full.text).toContain('Note: Whitespace at the start or end was dropped: Telegram does not keep it.');
    expect(full.text).toContain('Text, 3000 characters, no formatting.');
    expect(await refused(prepare(written + ' ', { format: 'plain' }))).toContain('content is 32769 characters; a text message with its markup fits in 32768.');
    // The text itself is held to the limit of one message of the account: 3000 is taken, 3001 is not.
    expect(await refused(prepare('x'.repeat(3001), { format: 'plain' }))).toContain("The text is 3001 characters; this account's limit for one message is 3000.");
    // Markup counts toward the 32,768 and not toward the text: a link whose address fills the content is a text of one word.
    const address = `${LINK}?q=`;
    const link = (length: number) => `[a](${address}${'p'.repeat(length - address.length - 5)})`;
    expect(link(32_768)).toHaveLength(32_768);
    expect((await accepted(prepare(link(32_768)))).text).toContain('Text, 1 characters, 1 formatted ranges shown as HTML tags.');
    expect(await refused(prepare(link(32_769)))).toContain('content is 32769 characters; a text message with its markup fits in 32768.');
    expect(sends()).toHaveLength(0);

    const done = await confirm(full);
    expect(done.text).toContain('verified');
    expect(gw.tg.last('messages.SendMessage').request.message).toBe('x'.repeat(3000));

    // The limit is read again at confirmation: a text the account's limit of that moment no longer takes is not sent.
    const later = await accepted(prepare('y'.repeat(3000), { format: 'plain' }));
    messageMax = 2999;
    expect(await refused(confirm(later))).toContain("The text is 3000 characters; this account's limit for one message is 2999.");
    expect(sends()).toHaveLength(1);
    expect((await confirm(await accepted(prepare('z'.repeat(2999), { format: 'plain' })))).text).toContain('verified');
    expect(sends()).toHaveLength(2);
  });

  it('holds a caption to the caption limit of the account, without and with Premium, before approval and at confirmation', async () => {
    const data = Buffer.concat([png(100, 100), randomBytes(500)]);
    const assets = gw.services.writeGate.assets;
    const asset = (await assets.begin('user_a', 'agent', { filename: 'p.png', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') })).record.id;
    await assets.append('user_a', asset, 0, data);
    await assets.finalize('user_a', asset);
    const withCaption = (caption: string) => prepare(caption, { media: asset });
    const tooLongCaption = (length: number, limit: number) => `The caption is ${length} characters; this account's caption limit is ${limit}.`;
    const nothingLeft = () => {
      expect(gw.tg.calls.filter(call => call.className.startsWith('upload.') || call.className === 'messages.SendMedia')).toHaveLength(0);
    };
    premium = false;
    // Where the app configuration names no caption limit, the one of help.getConfig holds, here not Telegram's usual 1024.
    captionMax = 900;
    await accepted(withCaption('a'.repeat(900)));
    expect(await refused(withCaption('a'.repeat(901)))).toContain(tooLongCaption(901, 900));
    // The app configuration names one limit without Premium and one with it.
    config.push({ key: 'caption_length_limit_default', value: number(300) }, { key: 'caption_length_limit_premium', value: number(600) });
    const plain = await accepted(withCaption('b'.repeat(300)));
    expect(await refused(withCaption('b'.repeat(301)))).toContain(tooLongCaption(301, 300));
    premium = true;
    const longer = await accepted(withCaption('c'.repeat(600)));
    expect(await refused(withCaption('c'.repeat(601)))).toContain(tooLongCaption(601, 600));
    nothingLeft();

    // At confirmation the limit of that moment holds: without Premium any more, the longer caption is not sent, and nothing is uploaded for it.
    premium = false;
    expect(await refused(confirm(longer))).toContain(tooLongCaption(600, 300));
    // A lower limit in the configuration stops a caption approved under the higher one.
    config[config.length - 2] = { key: 'caption_length_limit_default', value: number(299) };
    expect(await refused(confirm(plain))).toContain(tooLongCaption(300, 299));
    nothingLeft();
    expect(gw.services.writeGate.store.writesSince('agent', 'send', 0)).toBe(0);
  });

  it('sends two explicit links to one address at different places, and refuses a range given twice or ranges that cross', async () => {
    const text = 'Docs and docs';
    const at = (offset: number, length = 4, url = LINK) => ({ type: 'text_url', offset, length, url });
    const two = await accepted(prepare(text, { format: 'plain', entities: [at(0), at(9)] }));
    // The preview shows both links where they stand, each with its address.
    expect(two.text).toContain('Text, 13 characters, 2 formatted ranges shown as HTML tags.');
    expect(two.text).toContain(`<a href="${LINK}">Docs</a> and <a href="${LINK}">docs</a>`);
    // The same links written in Markdown are the same request: the explicit ranges were taken as written, not merged.
    expect((await prepare(`[Docs](${LINK}) and [docs](${LINK})`)).text).toContain(`Nothing new was prepared. This request repeats intent ${String(two.structured!.intent_id)}`);

    // One range given twice, with one address or two, and two ranges that cross are refused before any approval.
    for (const entities of [[at(0), at(0)], [at(0), at(0, 4, 'https://b.example/')], [at(0, 8), at(5, 8)]]) {
      expect(await refused(prepare(text, { format: 'plain', entities }))).toContain('Overlapping or incompatible entities: text_url / text_url');
    }
    expect(gw.services.writeGate.store.listApprovals('user_a', ['pending'])).toHaveLength(1);
    expect(sends()).toHaveLength(0);

    expect((await confirm(two)).text).toContain('verified');
    const sent = gw.tg.last('messages.SendMessage').request;
    expect(sent.message).toBe(text);
    expect(sent.entities.map((e: Api.MessageEntityTextUrl) => [e.className, e.offset, e.length, e.url])).toEqual([
      ['MessageEntityTextUrl', 0, 4, LINK], ['MessageEntityTextUrl', 9, 4, LINK]]);
  });
});
