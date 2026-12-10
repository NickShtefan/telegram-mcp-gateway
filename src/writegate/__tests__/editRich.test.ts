import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rawChannel, rawMessage } from '../../__tests__/helpers/fakeTg.js';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';

const chat = '@fixture_channel';
const link = 'https://t.me/fixture_channel/42';
const channel = rawChannel(500, { username: 'fixture_channel' });
const NOW = 1_800_000_000;

const RICH_REFUSAL = 'A rich message is not edited by the gateway: resending it could lose what Telegram keeps in it. A corrected one is sent with tg_send; tg_manage op=delete removes this one.';
/** A queue ID is no post ID: the entry is removed from the queue, never deleted as a post of the same number. */
const RICH_QUEUE_REFUSAL = 'A rich message is not edited by the gateway: resending it could lose what Telegram keeps in it. A corrected one is scheduled with tg_send; '
  + 'tg_send op=cancel_scheduled with chat and {"entries":[id]} removes this queue entry.';

const plain = (text: string) => new Api.TextPlain({ text });
/** A rich message with a heading, a paragraph with a hidden link, a style and a written address, and a table. */
const rich = () => new Api.RichMessage({ photos: [], documents: [], blocks: [
  new Api.PageBlockHeading1({ text: plain('Weekly report') }),
  new Api.PageBlockParagraph({ text: new Api.TextConcat({ texts: [plain('Read '), new Api.TextUrl({ text: plain('the notes'), url: 'https://t.me/old', webpageId: bigInt.zero }),
    plain(' and '), new Api.TextBold({ text: plain('more') }), plain(' at https://example.org/old')] }) }),
  new Api.PageBlockTable({ title: new Api.TextEmpty(), rows: [
    new Api.PageTableRow({ cells: [new Api.PageTableCell({ header: true, text: plain('Day') }), new Api.PageTableCell({ header: true, text: plain('Sales') })] }),
    new Api.PageTableRow({ cells: [new Api.PageTableCell({ text: plain('Monday') }), new Api.PageTableCell({ text: plain('12') })] })] }),
] });

let gw: TestGateway;
let client: TestClient;
let posts: Map<number, Record<string, unknown>>;
let queue: Record<string, unknown>[];

/** Calls that only read: anything else would change Telegram. */
const READS = /^(contacts\.ResolveUsername|channels\.Get\w+|messages\.Get\w+|help\.Get\w+|users\.Get\w+|updates\.GetState)$/;
const writes = () => gw.tg.calls.map(call => call.className).filter(name => !READS.test(name));
const pending = () => gw.services.writeGate.store.listApprovals('user_a', ['pending']);
/** What a reader sees of a post: its text, formatting, media, buttons, edit date and rich message, as bytes where Telegram has them. */
const shape = (post: Record<string, unknown>) => JSON.stringify({
  message: post.message, entities: post.entities ?? null, media: (post.media as Api.TypeMessageMedia | undefined)?.getBytes().toString('hex') ?? null,
  markup: post.replyMarkup ?? null, editDate: post.editDate ?? null,
  rich: post.richMessage ? (post.richMessage as Api.RichMessage).getBytes().toString('hex') : null,
}, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value));

/** A channel post with a rich message as Telegram returns it: no text of a classic message. */
const richPost = (id: number, extra: Record<string, unknown> = {}) => rawMessage(500, id, { post: true, out: true, date: NOW - 600, message: '', richMessage: rich(), ...extra });
const photo = (id: number) => new Api.MessageMediaPhoto({ photo: new Api.Photo({ id: bigInt(9000 + id), accessHash: bigInt(5), fileReference: Buffer.from('ref'), date: 1, dcId: 1, sizes: [] }) });

beforeEach(async () => {
  gw = makeTestGateway({ now: () => NOW * 1000 });
  client = await gw.client('user_a', ['core', 'write']);
  posts = new Map([[42, richPost(42)], [44, rawMessage(500, 44, { post: true, date: NOW - 900, message: 'Source photo', media: photo(44) })]]);
  queue = [richPost(42, { date: NOW + 7200 })];
  gw.tg.on('contacts.ResolveUsername', () => ({ peer: { channelId: 500n }, chats: [channel] }));
  gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [channel] }));
  gw.tg.on('messages.GetHistory', () => ({ messages: [...posts.values()], chats: [channel] }));
  gw.tg.on('messages.GetScheduledHistory', () => ({ messages: queue, chats: [channel] }));
  gw.tg.on('messages.GetScheduledMessages', () => ({ messages: queue, chats: [channel] }));
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('help.GetAppConfig', () => new Api.help.AppConfig({ hash: 0, config: new Api.JsonObject({ value: [] }) }));
  // A bot that authored a post may change its keyboard: the refusal of a rich post comes before that question.
  gw.tg.on('users.GetUsers', () => [new Api.User({ id: bigInt(1001), bot: true, premium: true })]);
  gw.tg.on('updates.GetState', () => ({ date: NOW }));
  gw.tg.on('messages.GetWebPagePreview', () => ({ media: new Api.MessageMediaWebPage({ webpage: new Api.WebPage({ id: bigInt(1), hash: 0, url: 'https://example.org/old',
    displayUrl: 'example.org/old', hasLargeMedia: true }) }) }));
  // Were an edit sent, the post would read back changed: the classic text an edit writes takes the place of the rich message.
  gw.tg.on('messages.EditMessage', (req: Api.messages.EditMessage) => {
    const target = req.scheduleDate !== undefined ? queue[0]! : posts.get(req.id)!;
    Object.assign(target, { message: req.message ?? target.message, entities: req.entities ?? target.entities, richMessage: undefined, editDate: NOW });
    return { className: 'Updates', updates: [], users: [], chats: [] };
  });
});
afterEach(async () => { await client.close(); gw.cleanup(); });

const edit = (args: Record<string, unknown>) => client.call('tg_edit_post', { response_format: 'structured', link, ...args });
const op = (name: string, settings: Record<string, unknown>, target: Record<string, unknown> = { link }) =>
  client.call('tg_edit_post', { response_format: 'structured', ...target, op: name, request_json: JSON.stringify(settings) });
const queued = { chat, id: 42 };
/** The approval of a preview: structured, or in the text of the older plain-text form. */
const approvalOf = (reply: ToolReply) => (reply.structured?.approval_id as string | undefined) ?? /approval_id (ap_[0-9a-f]+)/.exec(reply.text)?.[1];

/** Every edit of tg_edit_post that can reach a published post, and the refusal each gives for a rich message. */
const PUBLISHED: Array<[string, () => Promise<ToolReply>, string]> = [
  ['a whole new text in Markdown with marks', () => edit({ content: 'Weekly **report** changed' }), RICH_REFUSAL],
  ['a whole new text in Markdown without marks', () => edit({ content: 'Weekly report changed' }), RICH_REFUSAL],
  ['a whole new plain text of the older form', () => edit({ text: 'Weekly report changed' }), RICH_REFUSAL],
  ['a whole new plain text with a link card', () => edit({ text: 'Weekly report https://example.org', link_preview: true }), RICH_REFUSAL],
  ['replace_range', () => op('replace_range', { find: 'Weekly', replacement: 'Monthly' }), RICH_REFUSAL],
  ['add_format', () => op('add_format', { find: 'report', style: 'bold' }), RICH_REFUSAL],
  ['remove_format', () => op('remove_format', { find: 'more', style: 'bold' }), RICH_REFUSAL],
  ['replace_content', () => op('replace_content', { replacement: 'All new text', entities_json: [{ type: 'bold', offset: 0, length: 3 }] }), RICH_REFUSAL],
  ['clear_caption', () => op('clear_caption', {}), RICH_REFUSAL],
  ['replace_visible_url', () => op('replace_visible_url', { old_url: 'https://example.org/old', new_url: 'https://example.org/new' }), RICH_REFUSAL],
  ['replace_link_url', () => op('replace_link_url', { old_url: 'https://t.me/old', new_url: 'https://t.me/new' }), RICH_REFUSAL],
  ['set_link_preview', () => op('set_link_preview', { preview_mode: 'enable', preview_url: 'https://example.org/old' }), RICH_REFUSAL],
  ['replace_media', () => op('replace_media', { media: 'https://t.me/fixture_channel/44' }), RICH_REFUSAL],
  ['edit_keyboard', () => op('edit_keyboard', { rows: [[{ text: 'Read', url: 'https://example.org' }]] }), RICH_REFUSAL],
  ['close_poll', () => op('close_poll', {}), RICH_REFUSAL],
  ['live_location', () => op('live_location', { lat: 52.52, lon: 13.405 }), RICH_REFUSAL],
];

/** The edits of an entry of the schedule queue. */
const QUEUED: Array<[string, () => Promise<ToolReply>]> = [
  ['its whole new text in Markdown', () => client.call('tg_edit_post', { response_format: 'structured', ...queued, op: 'edit_scheduled', content: 'Queued **words**' })],
  ['its text and formatting', () => op('edit_scheduled', { replacement: 'Queued', entities_json: [] }, queued)],
  ['its date', () => op('edit_scheduled', { schedule: '3h' }, queued)],
];

describe('a channel post that carries a rich message', () => {
  it.each(PUBLISHED)('refuses %s before approval, sends no write and leaves the post as it was', async (_name, call, refusal) => {
    const before = shape(posts.get(42)!);
    const reply = await call();
    expect(reply.isError, reply.text).toBe(true);
    expect(reply.text).toContain(refusal);
    expect(pending()).toEqual([]);
    expect(writes()).toEqual([]);
    expect(shape(posts.get(42)!)).toBe(before);
  });

  it.each(QUEUED)('refuses an edit of %s when the queue entry is a rich message, before approval', async (_name, call) => {
    const before = shape(queue[0]!);
    const reply = await call();
    expect(reply.isError, reply.text).toBe(true);
    expect(reply.text).toContain(RICH_QUEUE_REFUSAL);
    expect(reply.text).not.toContain('tg_manage op=delete');
    expect(pending()).toEqual([]);
    expect(writes()).toEqual([]);
    expect(shape(queue[0]!)).toBe(before);
  });

  it('says in every edit view that the post is not editable, and offers no operation', async () => {
    const view = async (name: string) => (await client.call('tg_get_message', { response_format: 'structured', link, view: name })).structured!;
    expect(await view('content')).toMatchObject({ available: false, reason: RICH_REFUSAL, operations: [] });
    expect(await view('edit')).toMatchObject({ available: false, reason: RICH_REFUSAL, links: [] });
    expect(await view('preview')).toMatchObject({ available: false, reason: RICH_REFUSAL, candidates: [] });
    expect(await view('media')).toMatchObject({ available: false, reason: RICH_REFUSAL });
    expect(await view('special')).toMatchObject({ available: false, reason: RICH_REFUSAL });
    expect(writes()).toEqual([]);
  });
});

describe('a post that became a rich message after the preview', () => {
  // A classic post with a bold word, a hidden link and a written address. Telegram lets another app edit it into a rich message.
  const classic = (id: number, extra: Record<string, unknown> = {}) => rawMessage(500, id, { post: true, out: true, date: NOW - 600,
    message: 'Weekly report: read the notes at https://example.org/old',
    entities: [new Api.MessageEntityBold({ offset: 0, length: 6 }), new Api.MessageEntityTextUrl({ offset: 20, length: 9, url: 'https://t.me/old' }),
      new Api.MessageEntityUrl({ offset: 33, length: 23 })], ...extra });

  it('sends the edit of the post while it stays a classic one, so a write would be seen', async () => {
    posts.set(42, classic(42));
    const reply = await op('replace_range', { find: 'Weekly', replacement: 'Monthly' });
    expect((await client.call('tg_confirm', { approval_id: approvalOf(reply) })).structured).toMatchObject({ outcome: 'verified' });
    expect(writes()).toEqual(['messages.EditMessage']);
    expect(posts.get(42)!.message).toBe('Monthly report: read the notes at https://example.org/old');
  });

  it.each<[string, () => Promise<ToolReply>, 42 | 43 | 'queue']>([
    ['a whole new text in Markdown', () => edit({ content: 'Weekly **report**: read the notes at https://example.org/old' }), 42],
    ['a whole new plain text of the older form', () => edit({ text: 'Monthly report' }), 42],
    ['replace_range', () => op('replace_range', { find: 'Weekly', replacement: 'Monthly' }), 42],
    ['add_format', () => op('add_format', { find: 'report', style: 'italic' }), 42],
    ['replace_link_url', () => op('replace_link_url', { old_url: 'https://t.me/old', new_url: 'https://t.me/new' }), 42],
    ['replace_visible_url', () => op('replace_visible_url', { old_url: 'https://example.org/old', new_url: 'https://example.org/new' }), 42],
    ['set_link_preview', () => op('set_link_preview', { preview_mode: 'enable', preview_url: 'https://example.org/old' }), 42],
    ['replace_media', () => op('replace_media', { media: 'https://t.me/fixture_channel/44' }, { link: 'https://t.me/fixture_channel/43' }), 43],
    ['edit_scheduled', () => op('edit_scheduled', { replacement: 'Queued', entities_json: [] }, queued), 'queue'],
  ])('refuses %s at confirmation and sends no write', async (_name, call, where) => {
    posts.set(42, classic(42));
    posts.set(43, classic(43, { message: 'Caption', entities: [], media: photo(43) }));
    queue = [classic(42, { date: NOW + 7200 })];
    const reply = await call();
    expect(reply.isError, reply.text).toBe(false);
    const approval = approvalOf(reply);
    expect(approval, reply.text).toMatch(/^ap_[0-9a-f]+$/);
    // Only the rich message is new: the text, formatting and edit date read as they did at the preview.
    const target = where === 'queue' ? queue[0]! : posts.get(where)!;
    target.richMessage = rich();
    const before = shape(target);
    const done = await client.call('tg_confirm', { approval_id: approval });
    // A structured confirmation names the refusal in its error; the older plain-text form is an error of the tool.
    if (done.structured) expect(done.structured).toMatchObject({ state: 'failed', outcome_unknown: false });
    else expect(done.isError, done.text).toBe(true);
    expect(done.structured ? String(done.structured.error) : done.text).toMatch(/changed since (the )?preview|rich message is not edited/);
    expect(writes()).toEqual([]);
    expect(shape(target)).toBe(before);
  });
});
