import { readFileSync } from 'node:fs';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rawChannel } from '../../__tests__/helpers/fakeTg.js';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { GatewayError } from '../../core/errors.js';
import { planDigest, type SendPlan } from '../../services/sendPayload.js';
import { suggestionState } from '../../services/suggestion.js';

const CHANNEL = 500;
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 11, 3, 12, 0, 0);

let gw: TestGateway;
let agent: TestClient;
let clock: number;
let posts: Map<number, Api.Message>;
let queue: Map<number, Api.Message>;
/** The whole message of a post Telegram returns only the start of. */
let whole: Map<number, Api.Message>;
let nextId: number;
let config: Array<{ key: string; value: Api.TypeJSONValue }>;
let premium: boolean;
/** What the fake server does to a rich message it takes: by default nothing. */
let server: (rich: Api.RichMessage) => Api.RichMessage;

const channel = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel' });
const json = (value: unknown) => JSON.stringify(value);
const callsOf = (name: string) => gw.tg.calls.filter(c => c.className === name);
const channelPeer = () => new Api.PeerChannel({ channelId: bigInt(CHANNEL) });
const number = (value: number) => new Api.JsonNumber({ value });
/**
 * Blocks as the live channel stored them: a list number without its dot, a table cell sent without text as an empty text, a web address
 * in the form of the URL standard.
 */
function asStored<T>(node: T): T {
  if (Array.isArray(node)) return node.map(asStored) as T;
  if (!node || typeof node !== 'object' || !('className' in node)) return node;
  const copy = Object.create(Object.getPrototypeOf(node)) as Record<string, unknown>;
  for (const [key, value] of Object.entries(node)) copy[key] = key === 'className' ? value : asStored(value);
  if (copy.className === 'PageTableCell' && copy.text === undefined) copy.text = new Api.TextEmpty();
  if (copy.className === 'PageListOrderedItemBlocks' && typeof copy.num === 'string') copy.num = copy.num.replace(/\.$/, '');
  // Telegram keeps no numbering "1" on an item, as the test channel showed.
  if (copy.className === 'PageListOrderedItemBlocks' && copy.type === '1') copy.type = undefined;
  if ((copy.className === 'TextUrl' || copy.className === 'InlineButtonTypeUrl') && typeof copy.url === 'string' && /^https?:\/\//.test(copy.url)) copy.url = new URL(copy.url).href;
  // A button to a profile comes back naming the user by ID.
  if (copy.className === 'InputInlineButtonTypeUserProfile') return new Api.InlineButtonTypeUserProfile({ userId: (copy.userId as { userId: bigInt.BigInteger }).userId }) as T;
  return copy as T;
}

/** A message as Telegram returns it. The types of teleproto do not name its rich message, which the library parses. */
const msg = (fields: Record<string, unknown>): Api.Message => new Api.Message(fields as unknown as ConstructorParameters<typeof Api.Message>[0]);

function deliver(req: any) {
  const id = nextId++;
  const scheduled = req.scheduleDate !== undefined;
  const rich = server(new Api.RichMessage({ rtl: req.richMessage.rtl, blocks: req.richMessage.blocks, photos: [], documents: [] }));
  const message = msg({ id, peerId: channelPeer(), date: scheduled ? req.scheduleDate : Math.floor(clock / 1000), message: '', out: true, post: true,
    silent: req.silent, fromScheduled: scheduled || undefined, richMessage: rich,
    replyTo: req.replyTo ? new Api.MessageReplyHeader({ replyToMsgId: req.replyTo.replyToMsgId }) : undefined });
  (scheduled ? queue : posts).set(id, message);
  return { className: 'Updates', chats: [], users: [],
    updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId }, { className: scheduled ? 'UpdateNewScheduledMessage' : 'UpdateNewChannelMessage', message }] };
}

beforeEach(async () => {
  clock = START;
  posts = new Map();
  queue = new Map();
  whole = new Map();
  nextId = 100;
  premium = true;
  server = asStored;
  config = [{ key: 'rich_message_posting', value: new Api.JsonString({ value: 'premium' }) }, { key: 'rich_message_max_blocks', value: number(40) }];
  gw = makeTestGateway({ now: () => clock });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  gw.tg.on('contacts.ResolveUsername', () => ({ peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [channel()], users: [] }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('help.GetAppConfig', () => new Api.help.AppConfig({ hash: 0, config: new Api.JsonObject({ value: config.map(e => new Api.JsonObjectValue(e)) }) }));
  gw.tg.on('channels.GetChannels', () => ({ chats: [channel()], users: [] }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium }]);
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('messages.SendMessage', req => deliver(req));
  gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [channel()], users: [] }));
  gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => ({ messages: req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : [])), chats: [channel()], users: [] }));
  gw.tg.on('messages.GetRichMessage', (req: { id: number }) => ({ messages: whole.has(req.id) ? [whole.get(req.id)!] : [], chats: [channel()], users: [] }));
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
});

const prepare = (request: Record<string, unknown>, content?: string) =>
  agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', ...(content !== undefined ? { content } : {}), request_json: json(request) });
const confirm = (reply: ToolReply) => agent.call('tg_confirm', { approval_id: reply.structured!.approval_id });
const sent = () => gw.tg.last('messages.SendMessage').request;
const refused = async (reply: Promise<ToolReply>): Promise<string> => {
  const done = await reply;
  expect(done.isError, done.text).toBe(true);
  return done.text;
};

const POST = '# Release 1.2\n\n- [x] **Faster** sync\n- [ ] Dark theme\n\n| Platform | Size |\n|---|--:|\n| macOS | 41 MB |';
const POST_JSON = [{ type: 'heading', level: 1, text: 'Release 1.2' }, { type: 'list', items: [{ text: '**Faster** sync', checked: true }, { text: 'Dark theme', checked: false }] },
  { type: 'table', rows: [[{ text: 'Platform', header: true }, { text: 'Size', header: true, align: 'right' }], ['macOS', { text: '41 MB', align: 'right' }]] }];

describe('a rich message', () => {
  it('previews its Markdown, sends nothing before confirmation, then sends its blocks and verifies them', async () => {
    const reply = await prepare({ kind: 'rich' }, POST);
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.structured).toMatchObject({ operation: 'prepare', kind: 'rich', pages: 1 });
    expect(reply.text).toContain('Result: 1 rich message.');
    expect(reply.text).toContain('Rich message: 9 blocks (list items and table rows counted), nesting 4 deep, 54 characters of text; left to right; Telegram links mentions, hashtags, web addresses and the like by itself.');
    expect(reply.text).toMatch(/Message in rich Markdown, as op=capabilities \{"kind":"rich"\} describes it; a ::: json block states what Markdown cannot\. It is everything between the lines <<<([0-9a-f]{6}) and \1>>>:\n<<<\1\n# Release 1\.2\n\n- \[x\] \*\*Faster\*\* sync\n- \[ \] Dark theme\n\n\| Platform \| Size \|\n\| --- \| ---: \|\n\| macOS \| 41 MB \|\n\1>>>/);
    expect(callsOf('messages.SendMessage')).toHaveLength(0);

    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('verified. Message 100 https://t.me/fixture_channel/100 was read back and matches the approved plan.');
    expect(sent()).toMatchObject({ message: '' });
    expect(sent().entities).toBeUndefined();
    expect(sent().noWebpage).toBeUndefined();
    const rich = sent().richMessage as Api.InputRichMessage;
    expect(rich.className).toBe('InputRichMessage');
    expect(rich.blocks.map(block => block.className)).toEqual(['PageBlockHeading1', 'PageBlockList', 'PageBlockTable']);
    expect(rich.rtl).toBeUndefined();
    expect(rich.noautolink).toBeUndefined();
    expect(gw.tg.last('messages.SendMessage').options).toMatchObject({ write: true, singleAttempt: true });
  });

  it('takes the message in HTML, previews it as the Markdown of the same blocks and sends those blocks', async () => {
    const html = await prepare({ kind: 'rich', format: 'html' }, `<h1>Release 1.2</h1>
<ul>
  <li><input type="checkbox" checked><b>Faster</b> sync</li>
  <li><input type="checkbox"> Dark theme</li>
</ul>
<table><tr><th>Platform</th><th align="right">Size</th></tr><tr><td>macOS</td><td align="right">41 MB</td></tr></table>`);
    expect(html.isError, html.text).toBe(false);
    expect(html.text).toContain('\n# Release 1.2\n\n- [x] **Faster** sync\n- [ ] Dark theme\n\n| Platform | Size |\n| --- | ---: |\n| macOS | 41 MB |\n');
    // The same message in Markdown is the same request: it returns this intent rather than a second message.
    expect((await prepare({ kind: 'rich' }, POST)).structured!.intent_id).toBe(html.structured!.intent_id);
    const done = await confirm(html);
    expect(done.structured).toMatchObject({ state: 'verified', differences: [] });
    expect((sent().richMessage as Api.InputRichMessage).blocks.map(block => block.className)).toEqual(['PageBlockHeading1', 'PageBlockList', 'PageBlockTable']);
  });

  it('prepares HTML as people write it: spaces inside styles, a subscript of words, spacing between blocks', async () => {
    const reply = await prepare({ kind: 'rich', format: 'html' }, '<p><b>Note: </b>salt dissolves <sub>in water</sub>.</p>\n<br>\n<p>Hello<i> world</i></p>&nbsp;');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('\n**Note:** salt dissolves ~in\\ water~.\n\nHello *world*\n');
    const done = await confirm(reply);
    expect(done.structured).toMatchObject({ state: 'verified', differences: [] });
    // HTML written without "format":"html" is Markdown, whose preview says so.
    const words = await prepare({ kind: 'rich' }, '<h1>Release</h1>');
    expect(words.text).toContain('content is read as rich Markdown, where tags such as <p> are words of the message. For rich HTML add "format":"html".');
    expect((await prepare({ kind: 'rich' }, 'a <b> b'))?.text).not.toContain('For rich HTML');
    // Styles count with their end tag; tags in code, and Markdown said to be Markdown, are words.
    expect((await prepare({ kind: 'rich' }, 'Hello <b>world</b>'))?.text).toContain('For rich HTML add "format":"html".');
    expect((await prepare({ kind: 'rich' }, 'one<br>two'))?.text).toContain('For rich HTML add "format":"html".');
    expect((await prepare({ kind: 'rich' }, 'Example:\n\n~~~html\n<p>x</p>\n~~~'))?.text).not.toContain('For rich HTML');
    expect((await prepare({ kind: 'rich' }, 'Use `<pre>` here.\n\n```html\n<p>x</p>\n```'))?.text).not.toContain('For rich HTML');
    expect((await prepare({ kind: 'rich', format: 'markdown' }, '<h1>Release</h1> as words'))?.text).not.toContain('For rich HTML');
  });

  it('verifies the forms Telegram stores: list numbers without a dot, empty cells as empty texts, web addresses in standard form', async () => {
    const reply = await prepare({ rich: { blocks: [{ type: 'list', ordered: 'i', start: 3, items: ['three', 'four'] }, { type: 'paragraph', text: 'See [the site](https://example.org).' },
      { type: 'table', rows: [['a', null]] }] } });
    expect(reply.isError, reply.text).toBe(false);
    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.structured).toMatchObject({ state: 'verified', differences: [] });
    const stored = (posts.get(100) as unknown as { richMessage: Api.RichMessage }).richMessage;
    expect((stored.blocks[0] as Api.PageBlockOrderedList).items.map(item => (item as Api.PageListOrderedItemBlocks).num)).toEqual(['iii', 'iv']);
    expect(((stored.blocks[1] as Api.PageBlockParagraph).text as Api.TextConcat).texts[1]).toMatchObject({ className: 'TextUrl', url: 'https://example.org/' });
    expect((stored.blocks[2] as Api.PageBlockTable).rows[0]!.cells[1]!.text).toBeInstanceOf(Api.TextEmpty);
  });

  it('counts a list down and numbers an item on its own, shows them as JSON and verifies them as Telegram stores them', async () => {
    const reply = await prepare({ kind: 'rich', format: 'html' },
      '<ol reversed><li>three</li><li>two</li><li>one</li></ol><ol type="a"><li>first</li><li value="5">fifth</li><li type="1">sixth in digits</li></ol>');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('::: json\n{"type":"list","ordered":true,"reversed":true,"items":["three","two","one"]}\n:::\n\n'
      + '::: json\n{"type":"list","ordered":"a","items":["first",{"text":"fifth","value":5},{"text":"sixth in digits","type":"1"}]}\n:::');
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    const [down, mixed] = (sent().richMessage as Api.InputRichMessage).blocks as Api.PageBlockOrderedList[];
    const items = (list: Api.PageBlockOrderedList) => list.items.map(item => {
      const { num, value, type } = item as Api.PageListOrderedItemBlocks;
      return `${num} ${value} ${type}`;
    });
    expect(down!.reversed).toBe(true);
    expect(items(down!)).toEqual(['3 3 1', '2 2 1', '1 1 1']);
    expect(items(mixed!)).toEqual(['a 1 a', 'e 5 a', '6 6 1']);
    // The same lists as JSON blocks are the same request.
    const exact = await prepare({ rich: { blocks: [{ type: 'list', ordered: true, reversed: true, items: ['three', 'two', 'one'] },
      { type: 'list', ordered: 'a', items: ['first', { text: 'fifth', value: 5 }, { text: 'sixth in digits', type: '1' }] }] } });
    expect(exact.isError, exact.text).toBe(false);
    expect(exact.structured!.intent_id).toBe(reply.structured!.intent_id);
  });

  it('takes its blocks as JSON, which make one request with the same Markdown, and its direction and detection as options', async () => {
    const markdown = await prepare({ kind: 'rich' }, POST);
    const blocks = await prepare({ rich: { blocks: POST_JSON } });
    expect(blocks.isError, blocks.text).toBe(false);
    expect(blocks.structured!.intent_id).toBe(markdown.structured!.intent_id);

    const turned = await prepare({ rich: { direction: 'rtl', automatic_detection: false } }, POST);
    expect(turned.structured!.intent_id).not.toBe(markdown.structured!.intent_id);
    expect(turned.text).toContain('; right to left; automatic detection off, Telegram links nothing by itself.');
    expect((await confirm(turned)).text).toContain('verified.');
    expect(sent().richMessage).toMatchObject({ rtl: true, noautolink: true });
  });

  it('queues a scheduled rich message and verifies it in the queue, and answers a post', async () => {
    posts.set(50, msg({ id: 50, peerId: channelPeer(), date: Math.floor(clock / 1000) - 60, message: 'Earlier', post: true }));
    const reply = await prepare({ kind: 'rich', schedule: { in: '3h' }, reply_to: 50, silent: true }, '## Later');
    expect(reply.text).toContain('Result: 1 entry in the Telegram schedule queue');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'scheduled_verified', namespace: 'scheduled', differences: [] });
    expect(sent()).toMatchObject({ scheduleDate: START / 1000 + 3 * 3600, silent: true, replyTo: { replyToMsgId: 50 } });

    // The queue returns a long message in part and has no whole copy to read: the blocks it holds whole are compared, and the last one,
    // perhaps cut, and the missing ones are no difference.
    server = rich => new Api.RichMessage({ part: true, blocks: rich.blocks.slice(0, 2), photos: [], documents: [] });
    const long = await confirm(await prepare({ kind: 'rich', schedule: { in: '3h' } }, '## Later\n\nThe rest.\n\nMore.'));
    expect(long.structured).toMatchObject({ state: 'acknowledged_unverified', namespace: 'scheduled', differences: [], rich_unreadable_in_queue: true });
    expect(long.text).toContain('Telegram accepted queue entry 101; Telegram returned only a part of this rich message from the schedule queue, and the rest was not compared: this is no sign that it differs. '
      + 'Once it is published, op=status reads the post and compares it, if the gateway was running and connected at that moment. Do not send it again.');
    expect(long.text).not.toContain('the read-back differs');
    expect(callsOf('messages.GetRichMessage')).toHaveLength(0);
    // A block of the part other than the one approved is a difference of its own.
    server = rich => new Api.RichMessage({ part: true, blocks: [new Api.PageBlockParagraph({ text: new Api.TextPlain({ text: 'Changed' }) }), ...rich.blocks.slice(1, 2)], photos: [], documents: [] });
    const changed = await confirm(await prepare({ kind: 'rich', schedule: { in: '3h' } }, '## Sooner\n\nThe rest.\n\nMore.'));
    expect(changed.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['rich_content'], rich_unreadable_in_queue: true });
    expect(changed.text).toContain('the read-back differs in: rich_content. Telegram returned only a part of this rich message from the schedule queue: that part is not as approved, and the rest was not compared. Once');
    expect(changed.text).not.toContain('no sign that it differs');
  });

  /** What the queue returns of its entries, instead of the messages themselves. */
  const queueShows = (change: (entry: Api.Message) => Record<string, unknown>) => gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => ({
    messages: req.id.flatMap(id => (queue.has(id) ? [msg({ ...queue.get(id)!, ...change(queue.get(id)!) } as Record<string, unknown>)] : [])), chats: [channel()], users: [] }));
  /** Telegram publishes the entry as post `id` and, with `tell`, says so in an update. History returns the post as its start. */
  const publish = (entry: number, id: number, tell = true, change: (rich: Api.RichMessage) => Api.RichMessage = rich => rich) => {
    const waiting = queue.get(entry)! as Api.Message & { richMessage: Api.RichMessage };
    queue.delete(entry);
    const rich = change(waiting.richMessage);
    const post = (shown: Api.RichMessage) => msg({ ...waiting, id, date: Math.floor(clock / 1000) + 1, fromScheduled: true, richMessage: shown } as Record<string, unknown>);
    whole.set(id, post(rich));
    posts.set(id, post(new Api.RichMessage({ part: true, blocks: rich.blocks.slice(0, 1), photos: [], documents: [] })));
    if (tell) announce(entry, id);
  };
  const announce = (entry: number, id: number) => gw.queueUpdate('agent', '1001', new Api.UpdateDeleteScheduledMessages({ peer: channelPeer(), messages: [entry], sentMessages: [id] }));
  const status = (reply: ToolReply) => agent.call('tg_send', { op: 'status', request_json: json({ intent_id: reply.structured!.intent_id }) });

  it.each([
    ['no rich message', () => ({ richMessage: undefined, media: new Api.MessageMediaEmpty() })],
    ['a rich message without blocks', () => ({ richMessage: new Api.RichMessage({ blocks: [], photos: [], documents: [] }) })],
    ['blocks it does not support', () => ({ richMessage: new Api.RichMessage({ blocks: [new Api.PageBlockUnsupported()], photos: [], documents: [] }) })],
  ])('names no difference for a queue entry that shows %s, and verifies its post once Telegram names it', async (_name, shown) => {
    queueShows(shown);
    const reply = await prepare({ kind: 'rich', schedule: { in: '3h' }, silent: true }, POST);
    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.structured).toMatchObject({ state: 'acknowledged_unverified', namespace: 'scheduled', message_id: 100, differences: [], rich_unreadable_in_queue: true });
    expect(done.text).toContain('acknowledged_unverified. Telegram accepted queue entry 100; Telegram did not return the content of this rich message from the schedule queue, so the content was not compared: '
      + 'this is no sign that it differs. Once it is published, op=status reads the post and compares it, if the gateway was running and connected at that moment. Do not send it again.');
    expect(done.text).not.toContain('the read-back differs');
    expect((await status(reply)).structured).toMatchObject({ state: 'acknowledged_unverified', rich_unreadable_in_queue: true });

    clock += 3 * 3600_000;
    publish(100, 205);
    const later = await status(reply);
    expect(later.structured, later.text).toMatchObject({ state: 'verified', message_id: 205, namespace: 'published', queue_ids: [100], differences: [], link: 'https://t.me/fixture_channel/205' });
    expect(later.structured).not.toHaveProperty('rich_unreadable_in_queue');
    expect(later.text).toContain('verified. Message 205 https://t.me/fixture_channel/205 was read back and matches the approved plan. Telegram published it from queue entry 100 and said so.');
    expect(callsOf('messages.GetRichMessage')).toHaveLength(1);
    expect(callsOf('messages.SendMessage')).toHaveLength(1);
  });

  it('still names what does differ in a queue entry whose content it cannot read, and words that stand in place of the content', async () => {
    queueShows(entry => ({ richMessage: undefined, silent: undefined, date: entry.date + 60 }));
    const reply = await confirm(await prepare({ kind: 'rich', schedule: { in: '3h' }, silent: true }, POST));
    expect(reply.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['silent', 'schedule'], rich_unreadable_in_queue: true });
    expect(reply.text).toContain('the read-back differs in: silent, schedule. Telegram did not return the content of this rich message');
    queueShows(() => ({ richMessage: undefined, message: 'Something else' }));
    const words = await confirm(await prepare({ kind: 'rich', schedule: { in: '3h' } }, POST));
    expect(words.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['rich_content'] });
    expect(words.structured).not.toHaveProperty('rich_unreadable_in_queue');
    // Whatever the queue shows, its post is compared once it is there, and the answer says so.
    expect(words.text).toContain('the read-back differs in: rich_content. Once it is published, op=status reads the post and compares it, if the gateway was running and connected at that moment. Do not send it again.');
    clock += 3 * 3600_000;
    publish(101, 206);
    expect((await agent.call('tg_send', { op: 'status', request_json: json({ intent_id: words.structured!.intent_id }) })).structured).toMatchObject({ state: 'verified', message_id: 206, differences: [] });
  });

  it('compares the blocks a queue entry shows and leaves out those it does not support', async () => {
    const blocks = (entry: Api.Message) => (entry as Api.Message & { richMessage: Api.RichMessage }).richMessage.blocks;
    queueShows(entry => ({ richMessage: new Api.RichMessage({ blocks: [blocks(entry)[0]!, new Api.PageBlockUnsupported(), ...blocks(entry).slice(2)], photos: [], documents: [] }) }));
    const some = await confirm(await prepare({ kind: 'rich', schedule: { in: '3h' } }, POST));
    expect(some.structured).toMatchObject({ state: 'acknowledged_unverified', differences: [], rich_unreadable_in_queue: true });
    expect(some.text).toContain('Telegram returned only a part of this rich message from the schedule queue');
    queueShows(entry => ({ richMessage: new Api.RichMessage({ blocks: [new Api.PageBlockParagraph({ text: new Api.TextPlain({ text: 'Changed' }) }), new Api.PageBlockUnsupported(), ...blocks(entry).slice(2)], photos: [], documents: [] }) }));
    const changed = await confirm(await prepare({ kind: 'rich', schedule: { in: '3h' } }, `${POST}\n\nMore.`));
    expect(changed.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['rich_content'], rich_unreadable_in_queue: true });
    // A block inside another one is not shown.
    queueShows(entry => ({ richMessage: new Api.RichMessage({ blocks: blocks(entry).map(block => (block.className === 'PageBlockDetails'
      ? new Api.PageBlockDetails({ ...block, blocks: [new Api.PageBlockUnsupported()] }) : block)), photos: [], documents: [] }) }));
    const nested = await confirm(await prepare({ kind: 'rich', schedule: { in: '3h' } }, '# Title\n\n::: details | More\nInner text\n:::'));
    expect(nested.structured).toMatchObject({ state: 'acknowledged_unverified', differences: [], rich_unreadable_in_queue: true });
  });

  /** A post of 13 blocks and about 9,600 characters: Telegram returns the first ten or so. */
  const LONG = ['## Long', ...Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1}: ${'plain words that fill the block. '.repeat(24).trim()}`)].join('\n\n');
  const paragraph = (text: string) => new Api.PageBlockParagraph({ text: new Api.TextPlain({ text }) });
  /** The outcome of a scheduled message of which the queue returns these blocks, and no mark of a part, as live Telegram does. */
  const queuedAs = async (content: string, pick: (blocks: Api.TypePageBlock[]) => Api.TypePageBlock[], extra: Record<string, unknown> = {}, rich: Record<string, unknown> = {}) => {
    queueShows(entry => ({ ...extra, richMessage: new Api.RichMessage({ blocks: pick((entry as Api.Message & { richMessage: Api.RichMessage }).richMessage.blocks), photos: [], documents: [], ...rich }) }));
    const reply = await prepare({ kind: 'rich', schedule: { in: '3h' } }, content);
    expect(reply.isError, reply.text).toBe(false);
    const done = await confirm(reply);
    return { reply, done, result: done.structured! };
  };

  it('compares the start of a long message the queue returns without marking it, and the whole post once it is published', async () => {
    const { reply, done, result } = await queuedAs(LONG, blocks => blocks.slice(0, 10));
    expect(result).toMatchObject({ state: 'acknowledged_unverified', namespace: 'scheduled', differences: [], rich_unreadable_in_queue: true });
    expect(done.text).toContain('Telegram returned only the first 10 of the 13 blocks of this rich message from the schedule queue, as it does with a long one, and the rest was not compared: this is no sign that it differs.');
    expect(done.text).not.toContain('the read-back differs');
    const cancel = await agent.call('tg_send', { op: 'cancel_scheduled', request_json: json({ intent_id: reply.structured!.intent_id }) });
    expect(cancel.text).toContain('(of a long message the queue may show only the start)');
    clock += 3 * 3600_000;
    publish(100, 260);
    expect((await status(reply)).structured).toMatchObject({ state: 'verified', message_id: 260, queue_ids: [100], differences: [] });

    // What it does not show inside the start is no difference, and the other settings are compared.
    const unshown = await queuedAs(`${LONG}\n\nTwo.`, blocks => [blocks[0]!, new Api.PageBlockUnsupported(), ...blocks.slice(2, 10)]);
    expect(unshown.result).toMatchObject({ differences: [], rich_unreadable_in_queue: true });
    expect(unshown.done.text).toContain('Telegram returned only a part of this rich message');
    expect((await queuedAs(`${LONG}\n\nThree.`, blocks => blocks.slice(0, 10), {}, { rtl: true })).result).toMatchObject({ differences: ['direction'], rich_unreadable_in_queue: true });
  });

  it.each<[string, string, (blocks: Api.TypePageBlock[]) => Api.TypePageBlock[], Record<string, unknown>?]>([
    ['a changed last block', LONG, blocks => [...blocks.slice(0, 9), paragraph('Changed')]],
    ['another message', LONG, () => [paragraph('Another message')]],
    ['no first block', LONG, blocks => blocks.slice(1)],
    ['a start too short to be cut', LONG, blocks => blocks.slice(0, 5)],
    ['one more block', LONG, blocks => [...blocks, paragraph('Added')]],
    ['a short message without its end', '## Later\n\nThe rest.\n\nMore.', blocks => blocks.slice(0, 1)],
    ['words and no blocks', '## Later\n\nThe rest.\n\nMore.', () => [], { message: 'Something else' }],
    ['words and a block not shown', '## Later\n\nThe rest.\n\nMore.', () => [new Api.PageBlockUnsupported()], { message: 'Something else' }],
    ['words in place of its one block', '## Later', () => [new Api.PageBlockUnsupported()], { message: 'Something else' }],
  ])('finds a queue entry with %s different', async (_name, content, pick, extra = {}) => {
    const { done, result } = await queuedAs(content, pick, extra);
    expect(result).toMatchObject({ state: 'acknowledged_unverified', differences: ['rich_content'] });
    expect(result).not.toHaveProperty('rich_unreadable_in_queue');
    expect(done.text).not.toMatch(/no sign that it differs|as it does with a long one/);
  });

  it('speaks of the queue only for a message that waits in it', () => {
    const raw = msg({ id: 5, peerId: channelPeer(), date: 1, message: '', suggestedPost: new Api.SuggestedPost({}), richMessage: new Api.RichMessage({ blocks: [paragraph('Words')], photos: [], documents: [] }) } as Record<string, unknown>);
    expect(suggestionState(raw)!.facts).toContain('its blocks in the Markdown of tg_send kind=rich, 5 characters');
    expect(suggestionState(raw)!.facts).not.toContain('the queue');
  });

  it('compares the post a queue entry became with the approved message and its time', async () => {
    queueShows(() => ({ richMessage: undefined }));
    // Someone published the entry by hand two hours early, and another came out with other words.
    const early = await prepare({ kind: 'rich', schedule: { in: '3h' } }, '## Early\n\nWords.');
    await confirm(early);
    clock += 3600_000;
    publish(100, 210);
    expect((await status(early)).structured).toMatchObject({ state: 'acknowledged_unverified', message_id: 210, namespace: 'published', queue_ids: [100], differences: ['schedule'] });
    const changed = await prepare({ kind: 'rich', schedule: { in: '1h' } }, '## Changed\n\nWords.');
    await confirm(changed);
    clock += 3600_000;
    publish(101, 211, true, rich => new Api.RichMessage({ blocks: rich.blocks.slice(0, 1), photos: [], documents: [] }));
    expect((await status(changed)).structured).toMatchObject({ state: 'acknowledged_unverified', message_id: 211, differences: ['rich_content'] });
  });

  it('says that an entry is gone when Telegram named no post for it, and reads the post once it does', async () => {
    queueShows(() => ({ richMessage: undefined }));
    const reply = await prepare({ kind: 'rich', schedule: { in: '1h' } }, POST);
    await confirm(reply);
    clock += 3600_000;
    publish(100, 220, false);
    const gone = await status(reply);
    expect(gone.structured).toMatchObject({ state: 'acknowledged_unverified', namespace: 'scheduled', message_id: 100, processing_done: true });
    expect(gone.structured).not.toHaveProperty('rich_unreadable_in_queue');
    expect(gone.text).toContain('The queue entry is gone, and the gateway does not know what became of it: Telegram may have published it while the gateway was not running or not connected, '
      + 'more than a day after the date the gateway knew, under a queue ID that another request holds as well, or before op=status was asked about an entry that version 0.4.0 or an earlier one queued, or the entry was deleted. The gateway does not guess which post it is.');
    // The post is not guessed from its content.
    expect(callsOf('channels.GetMessages')).toHaveLength(0);
    announce(100, 220);
    const named = await status(reply);
    expect(named.structured).toMatchObject({ state: 'verified', message_id: 220, queue_ids: [100] });
    expect(named.structured).not.toHaveProperty('processing_done');
    // A while after the entry was found gone, its queue ID can name another message.
    const late = await prepare({ kind: 'rich', schedule: { in: '1h' } }, '## Late');
    await confirm(late);
    clock += 3600_000;
    publish(101, 221, false);
    await status(late);
    clock += 10 * 60_000;
    announce(101, 222);
    expect((await status(late)).structured).toMatchObject({ namespace: 'scheduled', message_id: 101, processing_done: true });
  });

  it('verifies the post of a long message the queue returned in part, and does not follow an entry that was verified or repeats', async () => {
    queueShows(entry => ({ richMessage: new Api.RichMessage({ part: true, blocks: (entry as Api.Message & { richMessage: Api.RichMessage }).richMessage.blocks.slice(0, 2), photos: [], documents: [] }) }));
    const part = await prepare({ kind: 'rich', schedule: { in: '1h' } }, POST);
    expect((await confirm(part)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: [], rich_unreadable_in_queue: true });
    queueShows(() => ({}));
    const read = await prepare({ kind: 'rich', schedule: { in: '1h' } }, '## Read in the queue');
    expect((await confirm(read)).structured).toMatchObject({ state: 'scheduled_verified', message_id: 101 });
    queueShows(() => ({ richMessage: undefined }));
    const series = await confirm(await prepare({ kind: 'rich', schedule: { in: '1h', repeat: '1d' } }, '## Every day'));
    expect(series.structured, series.text).toMatchObject({ state: 'acknowledged_unverified', message_id: 102, rich_unreadable_in_queue: true });
    expect(series.text).toContain('this is no sign that it differs. Read the chat once it is published. Do not send it again.');

    clock += 3600_000;
    for (const [entry, id] of [[100, 230], [101, 231], [102, 232]] as const) publish(entry, id);
    expect((await status(part)).structured).toMatchObject({ state: 'verified', message_id: 230, queue_ids: [100], differences: [] });
    expect((await status(read)).structured).toMatchObject({ state: 'scheduled_verified', message_id: 101, namespace: 'scheduled' });
    expect((await status(series)).structured).toMatchObject({ state: 'acknowledged_unverified', namespace: 'scheduled', message_id: 102 });
    // The word of Telegram about them moved nothing in the journal either.
    expect([read, series].map(reply => { const [step] = steps(reply); return [step!.namespace, step!.messageId]; })).toEqual([['scheduled', 101], ['scheduled', 102]]);
  });

  const store = () => gw.services.writeGate.sendStore;
  const steps = (reply: ToolReply) => store().steps(String(reply.structured!.intent_id));
  /** A rich message scheduled in `after`, whose queue entry shows nothing of its content. */
  const hidden = async (after: string, content = POST, extra: Record<string, unknown> = {}) => {
    queueShows(() => ({ richMessage: undefined }));
    const reply = await prepare({ kind: 'rich', schedule: { in: after }, ...extra }, content);
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'acknowledged_unverified', namespace: 'scheduled' });
    return reply;
  };
  const removed = (entry: number) => { queue.delete(entry); gw.queueUpdate('agent', '1001', new Api.UpdateDeleteScheduledMessages({ peer: channelPeer(), messages: [entry] })); };
  const moveInApp = (entry: number, date: number) => queue.set(entry, msg({ ...queue.get(entry)!, date } as Record<string, unknown>));

  it('takes no other message for its own once Telegram said that it removed the entry', async () => {
    const reply = await hidden('3h');
    const receipt = await hidden('3h', '## Receipt only', { verify: 'receipt_only' });
    removed(100);
    removed(101);
    // Another admin's messages get the same queue IDs, and one of them is published.
    for (const entry of [100, 101]) queue.set(entry, msg({ id: entry, peerId: channelPeer(), date: Math.floor(clock / 1000) + 7200, message: 'Not ours', post: true }));
    const reads = callsOf('messages.GetScheduledMessages').length;
    for (const [asked, entry] of [[reply, 100], [receipt, 101]] as const) {
      const gone = await status(asked);
      expect(gone.structured).toMatchObject({ state: 'acknowledged_unverified', namespace: 'scheduled', message_id: entry, processing_done: true });
      expect(gone.structured).not.toHaveProperty('rich_unreadable_in_queue');
      expect(gone.text).toContain('The queue entry is gone: Telegram said that it removed the entry and named no post for it, as when an entry is deleted. The gateway does not guess which post it is. Read the chat to see it.');
    }
    expect(callsOf('messages.GetScheduledMessages')).toHaveLength(reads);
    const cancel = await agent.call('tg_send', { op: 'cancel_scheduled', request_json: json({ intent_id: reply.structured!.intent_id }) });
    expect(cancel.isError).toBe(true);
    expect(cancel.text).toContain('Telegram said that it removed the queue entry');
    // An entry named by its ID alone is not told as one of that request.
    expect(store().intentsWithEntries('user_a', '1001', '-1000000000500', [100, 101])).toEqual([]);

    clock += 2 * 3600_000;
    posts.set(999, msg({ id: 999, peerId: channelPeer(), date: Math.floor(clock / 1000), message: 'Not ours', post: true }));
    announce(100, 999);
    expect(steps(reply)[0]).toMatchObject({ messageId: 100, namespace: 'scheduled' });
    expect((await status(reply)).structured).toMatchObject({ namespace: 'scheduled', message_id: 100, processing_done: true });
  });

  it('follows the replacement of a cancelled request, and of one due before it, under the same queue ID', async () => {
    const typo = await hidden('3h', '## Tpyo');
    const cancel = await agent.call('tg_send', { op: 'cancel_scheduled', request_json: json({ intent_id: typo.structured!.intent_id }) });
    gw.tg.on('messages.DeleteScheduledMessages', (req: { id: number[] }) => { for (const id of req.id) queue.delete(id); return { className: 'Updates', chats: [], users: [], updates: [new Api.UpdateDeleteScheduledMessages({ peer: channelPeer(), messages: req.id })] }; });
    expect((await confirm(cancel)).structured).toMatchObject({ state: 'cancelled' });
    nextId = 100;
    const fixed = await hidden('3h', '## Typo');
    clock += 3 * 3600_000;
    publish(100, 240);
    expect((await status(fixed)).structured).toMatchObject({ state: 'verified', message_id: 240, queue_ids: [100] });
    expect(steps(typo)[0]).toMatchObject({ messageId: 100, namespace: 'scheduled' });

    // Its post was published while the gateway was not running; the ID comes round for a later request.
    nextId = 100;
    const lost = await hidden('1h', '## Lost');
    clock += 3600_000 + 1000;
    queue.delete(100);
    nextId = 100;
    const next = await hidden('1h', '## Next');
    clock += 3600_000;
    publish(100, 242);
    expect((await status(next)).structured).toMatchObject({ state: 'verified', message_id: 242 });
    expect(steps(lost)[0]).toMatchObject({ messageId: 100, namespace: 'scheduled' });
  });

  it('names a post that came out later than approved, and follows an entry someone moved', async () => {
    const reply = await hidden('3h');
    // Moved in an app to the evening, and later to two days from now.
    moveInApp(100, START / 1000 + 23 * 3600);
    const waits = await status(reply);
    expect(waits.structured).toMatchObject({ differences: ['schedule'], rich_unreadable_in_queue: true });
    expect(waits.text).toContain('the read-back differs in: schedule. Telegram did not return the content of this rich message');
    moveInApp(100, START / 1000 + 48 * 3600);
    await status(reply);
    clock = START + 48 * 3600_000;
    publish(100, 250);
    const late = await status(reply);
    expect(late.structured).toMatchObject({ state: 'acknowledged_unverified', message_id: 250, namespace: 'published', queue_ids: [100], differences: ['schedule'] });
    expect(late.text).toContain('Telegram published it from queue entry 100 and said so.');

  });

  /** The gateway changes the date or the period of an entry; Telegram answers with `reply`. */
  const editEntry = async (entry: number, request: Record<string, unknown>, reply: (req: { scheduleDate?: number; scheduleRepeatPeriod?: number }) => unknown) => {
    queue.set(entry, msg({ ...queue.get(entry)!, media: new Api.MessageMediaEmpty(), fromScheduled: undefined } as Record<string, unknown>));
    gw.tg.on('updates.GetState', () => new Api.updates.State({ pts: 1, qts: 0, date: 1, seq: 1, unreadCount: 0 }));
    gw.tg.on('messages.EditMessage', reply);
    const asked = await agent.call('tg_edit_post', { op: 'edit_scheduled', chat: '@fixture_channel', id: entry, request_json: json(request) });
    expect(asked.isError, asked.text).toBe(false);
    return agent.call('tg_confirm', { approval_id: /approval_id: (ap_\w+)/.exec(asked.text)![1] });
  };
  const edited = (entry: number) => (req: { scheduleDate?: number; scheduleRepeatPeriod?: number }) => {
    queue.set(entry, msg({ ...queue.get(entry)!, date: req.scheduleDate, scheduleRepeatPeriod: req.scheduleRepeatPeriod } as Record<string, unknown>));
    return { className: 'Updates', updates: [], users: [], chats: [] };
  };
  const refusal = () => { throw new GatewayError('INVALID_ARGUMENT', 'MESSAGE_EMPTY', { telegramCode: 'MESSAGE_EMPTY' }); };
  const lostReply = () => { throw new GatewayError('UNAVAILABLE', 'The connection dropped.', { outcomeUnknown: true }); };
  const due = (reply: ToolReply) => steps(reply)[0]!.evidence as { processing?: boolean; processing_at?: number };
  const at = (ms: number) => new Date(ms).toISOString();

  it('follows an entry the gateway moved, and one it made repeat no longer', async () => {
    const own = await hidden('1h', '## Own');
    await editEntry(100, { schedule: at(clock + 50 * 3600_000) }, edited(100));
    expect(due(own)).toMatchObject({ processing: true, processing_at: clock + 50 * 3600_000 });
    clock += 50 * 3600_000;
    publish(100, 251);
    expect((await status(own)).structured).toMatchObject({ message_id: 251, namespace: 'published', differences: ['schedule'] });
    // A series comes out under a new entry each time.
    const series = await hidden('1h', '## Series');
    await editEntry(101, { repeat: '1d' }, edited(101));
    expect(due(series)).toMatchObject({ processing: false });
    clock += 3600_000;
    publish(101, 252);
    expect(steps(series)[0]).toMatchObject({ messageId: 101, namespace: 'scheduled' });
    const gone = await status(series);
    expect(gone.structured).toMatchObject({ namespace: 'scheduled', processing_done: true });
    expect(gone.text).toContain('The queue entry is gone, and the gateway did not follow it: it had been changed to repeat, or to wait until the recipient is online. Telegram may have published it.');
  });

  it('goes on following an entry whose change Telegram refused, and waits for the later date when the answer was lost', async () => {
    const reply = await hidden('3h');
    const first = due(reply).processing_at!;
    expect((await editEntry(100, { repeat: '1d' }, refusal)).isError).toBe(true);
    expect(due(reply)).toMatchObject({ processing: true, processing_at: first });
    expect((await editEntry(100, { schedule: at(clock + 300 * 24 * 3600_000) }, refusal)).isError).toBe(true);
    expect(due(reply)).toMatchObject({ processing: true, processing_at: first });
    // A lost answer: the entry may stand at either date, and may repeat or not.
    await editEntry(100, { repeat: '1d' }, lostReply);
    expect(due(reply)).toMatchObject({ processing: true, processing_at: first });
    await editEntry(100, { schedule: at(clock + 3600_000) }, lostReply);
    expect(due(reply)).toMatchObject({ processing: true, processing_at: first });
    await editEntry(100, { schedule: at(first + 48 * 3600_000) }, lostReply);
    expect(due(reply)).toMatchObject({ processing: true, processing_at: first + 48 * 3600_000 });
    // Once the queue shows its date, that is the date.
    await status(reply);
    expect(due(reply)).toMatchObject({ processing: true, processing_at: first });
    clock += 3 * 3600_000;
    publish(100, 555);
    expect((await status(reply)).structured).toMatchObject({ state: 'verified', message_id: 555 });
  });

  it('does not take the date of an entry read before the gateway moved it, nor the date of a message for when someone is online', async () => {
    const reply = await hidden('3h');
    const id = String(reply.structured!.intent_id);
    const first = due(reply).processing_at!;
    // Read at `first`, and moved two days on before that reading was noted.
    expect(store().follow(id, 0, 0, first + 48 * 3600_000)).toBe(true);
    expect(store().follow(id, 0, 0, first, first)).toBe(true);
    expect(due(reply).processing_at).toBe(first + 48 * 3600_000);
    expect(store().follow(id, 0, 0, 0x7ffffffe * 1000)).toBe(false);
    expect(due(reply)).toMatchObject({ processing: false });
    // One that left the queue, or that verified, is not followed again.
    const gone = await hidden('3h', '## Gone');
    removed(101);
    expect(store().follow(String(gone.structured!.intent_id), 0, 0, clock + 1000)).toBe(false);
    const kept = store().get(String(gone.structured!.intent_id))!.keepUntil;
    store().keepEntryUntil(null, '-1000000000500', 101, clock + 100 * 24 * 3600_000);
    expect(store().get(String(gone.structured!.intent_id))!.keepUntil).toBe(kept);
    queueShows(() => ({}));
    const read = await prepare({ kind: 'rich', schedule: { in: '1h' } }, '## Read');
    await confirm(read);
    expect(store().follow(String(read.structured!.intent_id), 0, 0, clock + 1000)).toBe(false);
  });

  it('takes no other message for an entry it found gone, or that was due long ago', async () => {
    const other = (entry: number, days: number) => queue.set(entry, msg({ id: entry, peerId: channelPeer(), date: Math.floor(clock / 1000) + days * 86_400, message: '', post: true,
      richMessage: new Api.RichMessage({ blocks: [new Api.PageBlockParagraph({ text: new Api.TextPlain({ text: 'Another admin' }) })], photos: [], documents: [] }) }));
    const [found, unread] = [await hidden('1h', '## Found gone'), await hidden('1h', '## Not asked for')];
    clock += 3600_000;
    // Both were published while the gateway was not running.
    publish(100, 800, false);
    publish(101, 801, false);
    expect((await status(found)).structured).toMatchObject({ processing_done: true });
    clock += 5 * 24 * 3600_000;
    other(100, 3);
    other(101, 3);
    const reads = callsOf('messages.GetScheduledMessages').length;
    expect((await status(found)).structured).toMatchObject({ namespace: 'scheduled', message_id: 100, processing_done: true });
    expect(callsOf('messages.GetScheduledMessages')).toHaveLength(reads);
    const cancel = await agent.call('tg_send', { op: 'cancel_scheduled', request_json: json({ intent_id: found.structured!.intent_id }) });
    expect(cancel.text).toContain(`Queue entry 100 of intent ${String(found.structured!.intent_id)} is not in the queue any more: removed, or published under an ID Telegram did not give.`);
    expect((await status(unread)).text).toContain('Read the chat once it is published.');
    clock += 3 * 24 * 3600_000;
    publish(100, 990);
    publish(101, 991);
    expect([found, unread].map(reply => steps(reply)[0]!.namespace)).toEqual(['scheduled', 'scheduled']);
  });

  it('looks again for an entry that did not show in the queue right after it was sent', async () => {
    const reply = await prepare({ kind: 'rich', schedule: { in: '3h' } }, POST);
    gw.tg.on('messages.GetScheduledMessages', () => ({ messages: [], chats: [channel()], users: [] }));
    expect((await confirm(reply)).structured).toMatchObject({ state: 'acknowledged_unverified', processing_done: true });
    queueShows(() => ({}));
    expect((await status(reply)).structured).toMatchObject({ state: 'scheduled_verified', message_id: 100 });
  });

  it.each([['published', 777], ['removed', null]])('settles a cancellation whose answer was lost once Telegram says that the entry was %s', async (_word, post) => {
    const reply = await hidden('3h');
    const request = { op: 'cancel_scheduled', request_json: json({ intent_id: reply.structured!.intent_id }) };
    gw.tg.on('messages.DeleteScheduledMessages', lostReply);
    await confirm(await agent.call('tg_send', request));
    expect((await status(reply)).structured).toMatchObject({ state: 'unknown' });
    clock += 3 * 3600_000;
    if (post === null) removed(100); else publish(100, post);
    const said = await status(reply);
    expect(said.structured).toMatchObject({ state: post === null ? 'cancelled' : 'acknowledged_unverified' });
    const words = post === null ? 'Queue entry 100: cancelled. Telegram removed it and will not publish it.' : 'Queue entry 100: not cancelled. Telegram had published it as message 777, which stays in the chat and was not read back.';
    expect(said.text).toContain(words);
    expect((await agent.call('tg_send', request)).text).toContain(words);
  });

  it('stops following an entry that repeats in the queue, and does not follow the date of one with other content', async () => {
    const reply = await hidden('1h');
    queueShows(() => ({ richMessage: undefined, scheduleRepeatPeriod: 86_400 }));
    const series = await status(reply);
    expect(series.structured).toMatchObject({ differences: ['repeat'], rich_unreadable_in_queue: true });
    expect(series.text).toContain('Read the chat once it is published.');
    expect(steps(reply)[0]!.evidence).toMatchObject({ processing: false });
    const other = await hidden('1h', '## Other');
    const date = due(other).processing_at;
    queueShows(entry => ({ richMessage: undefined, message: 'Another message', date: entry.date + 86_400 }));
    expect((await status(other)).structured).toMatchObject({ differences: ['rich_content', 'schedule'] });
    expect(steps(other)[0]!.evidence).toMatchObject({ processing: true, processing_at: date });
  });

  it.each([['5d', 5 * 24], ['167h', 167], ['100d', 100 * 24]])('keeps what it needs to compare a post due in %s for a week after that', async (after, hours) => {
    const { sendPlans } = gw.services.writeGate;
    const reply = await hidden(after);
    const id = String(reply.structured!.intent_id);
    clock += hours * 3600_000 - 60_000;
    sendPlans.sweep();
    // Telegram publishes it a moment after its time: the record is still there to take the word.
    clock += 65_000;
    sendPlans.sweep();
    publish(100, 260);
    clock += 6 * 24 * 3600_000;
    sendPlans.sweep();
    expect(store().get(id)!.plan).not.toBeNull();
    // The preview is private text nothing needs any more.
    if (hours > 24) expect(store().get(id)!.preview).toBeNull();
    expect((await status(reply)).structured).toMatchObject({ state: 'verified', message_id: 260, queue_ids: [100] });
    // Verified, it is kept no longer than any other request.
    clock += 8 * 24 * 3600_000;
    sendPlans.sweep();
    expect(store().get(id)?.plan ?? null).toBeNull();
  });

  it('drops the content of a request that was cancelled, removed, or published before a far date, as that of any other', async () => {
    const { sendPlans } = gw.services.writeGate;
    const DAY = 24 * 3600_000;
    const plan = (reply: ToolReply) => store().get(String(reply.structured!.intent_id))?.plan ?? null;
    const [stopped, dropped, early, waiting] = [await hidden('100d', '## Stopped'), await hidden('100d', '## Dropped'), await hidden('3h', '## Early'), await hidden('100d', '## Waiting')];
    gw.tg.on('messages.DeleteScheduledMessages', (req: { id: number[] }) => { for (const id of req.id) queue.delete(id); return { className: 'Updates', chats: [], users: [], updates: [new Api.UpdateDeleteScheduledMessages({ peer: channelPeer(), messages: req.id })] }; });
    expect((await confirm(await agent.call('tg_send', { op: 'cancel_scheduled', request_json: json({ intent_id: stopped.structured!.intent_id }) }))).structured).toMatchObject({ state: 'cancelled' });
    removed(101);
    // Moved far ahead in an app, then published by hand the next day.
    moveInApp(102, (START + 300 * DAY) / 1000);
    await status(early);
    clock += DAY;
    publish(102, 901);
    expect((await status(early)).structured).toMatchObject({ state: 'acknowledged_unverified', message_id: 901, differences: ['schedule'] });
    clock += 6 * DAY;
    sendPlans.sweep();
    expect(plan(early)).not.toBeNull();
    clock += 2 * DAY;
    sendPlans.sweep();
    expect([stopped, dropped, early].map(plan)).toEqual([null, null, null]);
    expect(plan(waiting)).not.toBeNull();
    clock += 70 * DAY;
    sendPlans.sweep();
    expect(store().get(String(stopped.structured!.intent_id))).toBeNull();
    expect(plan(waiting)).not.toBeNull();
  });

  it('names the post by its ID alone when nobody asked before the approved content was dropped', async () => {
    const { sendPlans } = gw.services.writeGate;
    const reply = await hidden('1h');
    const deleted = await hidden('1h', '## Deleted');
    clock += 3600_000;
    publish(100, 270);
    removed(101);
    clock += 7 * 24 * 3600_000 + 1000;
    sendPlans.sweep();
    expect(store().get(String(reply.structured!.intent_id))!.plan).toBeNull();
    const reads = gw.tg.calls.length;
    const told = await status(reply);
    expect(told.structured).toMatchObject({ state: 'acknowledged_unverified', message_id: 270, namespace: 'published', queue_ids: [100] });
    expect(told.structured).not.toHaveProperty('rich_unreadable_in_queue');
    expect(told.text).toContain('Telegram accepted message 270; the approved content is no longer kept, so it was not compared. Do not send it again. Telegram published it from queue entry 100 and said so.');
    expect((await status(reply)).text).toBe(told.text);
    const gone = await status(deleted);
    expect(gone.structured).toMatchObject({ namespace: 'scheduled', message_id: 101, processing_done: true });
    expect(gone.text).toContain('Telegram said that it removed the entry');
    expect(gw.tg.calls).toHaveLength(reads);
  });

  it('follows an entry an earlier version of the gateway queued, once its status is read', async () => {
    const [asked, unasked] = [await hidden('3h'), await hidden('3h', '## Unasked')];
    for (const reply of [asked, unasked]) store().updateStep(String(reply.structured!.intent_id), 0, 0, { evidence: {} });
    expect((await status(asked)).text).toContain('Once it is published, op=status reads the post and compares it');
    clock += 3 * 3600_000;
    publish(100, 280);
    publish(101, 281);
    expect((await status(asked)).structured).toMatchObject({ state: 'verified', message_id: 280 });
    const lost = await status(unasked);
    expect(lost.structured).toMatchObject({ namespace: 'scheduled', message_id: 101, processing_done: true });
    expect(lost.text).toContain('the gateway does not know what became of it');
  });

  it('reads the post Telegram named, or its word of a removal, that came while the queue was read', async () => {
    const [reply, dropped] = [await hidden('1h'), await hidden('1h', '## Dropped')];
    clock += 3600_000;
    gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => {
      if (req.id.includes(100)) publish(100, 290); else removed(101);
      return { messages: [], chats: [channel()], users: [] };
    });
    expect((await status(reply)).structured).toMatchObject({ state: 'verified', message_id: 290, queue_ids: [100] });
    expect((await status(dropped)).text).toContain('Telegram said that it removed the entry');
  });

  it('gives the post of an entry whose read-back was declined', async () => {
    const reply = await hidden('2d', POST, { verify: 'receipt_only' });
    clock += 48 * 3600_000;
    publish(100, 295);
    const told = await status(reply);
    expect(told.structured).toMatchObject({ state: 'acknowledged_unverified', message_id: 295, namespace: 'published', queue_ids: [100] });
    expect(told.text).toContain('read-back was not requested (receipt only)');
    expect(callsOf('channels.GetMessages')).toHaveLength(0);
  });

  it('sends buttons that open an address, a profile or copy a text, and verifies them as Telegram stores them', async () => {
    gw.storage.entities.putMany([{ accountId: 'agent', peerKey: '42', kind: 'user', accessHash: '127', username: 'ann', title: 'Ann', meta: {} }]);
    const content = '# Spring sale\n\nTap [the code](copy:SPRING 25){button success} to copy it.\n\n::: buttons center\n[Open the shop](https://example.org){button primary}\n[Ask Ann](tg://user?id=42){button}\n:::';
    const reply = await prepare({ kind: 'rich' }, content);
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain(`\n${content}\n`);
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    const row = (sent().richMessage as Api.InputRichMessage).blocks[2] as Api.PageBlockButtonRow;
    expect(row.alignCenter).toBe(true);
    expect(row.buttons.map(button => button.type.className)).toEqual(['InlineButtonTypeUrl', 'InputInlineButtonTypeUserProfile']);
    expect(((row.buttons[1]!.type as Api.InputInlineButtonTypeUserProfile).userId as Api.InputUser).accessHash.toString()).toBe('127');
    // A profile the account does not know cannot be named on a button, and a classic message holds no buttons.
    expect(await refused(prepare({ kind: 'rich' }, '[Ask](tg://user?id=77){button}'))).toContain('User 77 is not known to this account. Resolve them with tg_resolve first, then prepare again.');
    expect(await refused(prepare({}, '[Open](https://example.org){button}'))).toContain('A button stands only in a rich message ("kind":"rich"), not here');
  });

  it('refuses before approval what does not make one rich message', async () => {
    expect(await refused(prepare({ kind: 'rich' }))).toContain('op=prepare with "kind":"rich" needs "content": the message in rich Markdown, or in HTML with "format":"html".');
    expect(await refused(prepare({ rich: { blocks: POST_JSON } }, POST))).toContain('A rich message is written either in content, as Markdown or HTML, or as request_json rich.blocks, not both.');
    expect(await refused(prepare({ kind: 'rich', format: 'plain' }, POST))).toContain('A rich message is written in rich Markdown (the default) or in HTML with "format":"html"; plain text has no blocks.');
    expect(await refused(prepare({ rich: { blocks: POST_JSON }, format: 'html' }))).toContain('request_json.format says how content is written; rich.blocks are JSON. Omit format.');
    expect(await refused(prepare({ kind: 'rich', entities: [] }, POST))).toContain('request_json.entities does not apply to "kind":"rich". A rich message is written in its own Markdown or HTML in content, or as request_json rich.blocks.');
    expect(await refused(prepare({ kind: 'rich', format: 'html' }, '<h1>Title</h1>\n<p>open <b>bold</p>'))).toContain('Markup error at line 2, column 16: Unexpected </p>: <b> is still open.');
    expect(await refused(prepare({ kind: 'rich', link_preview: 'auto' }, POST))).toContain('A rich message carries no link card.');
    expect(await refused(prepare({ kind: 'rich', media: 'as_1a2b3c4d5e6f' }, POST))).toContain('request_json.media does not apply to "kind":"rich". A rich message names its files in its blocks: ![caption](as_...) on a line of its own, or {"type":"media","media":"as_..."} in rich.blocks.');
    expect(await refused(prepare({ kind: 'rich', format: 'html', media: 'as_1a2b3c4d5e6f' }, '<p>x</p>'))).toContain('request_json.media does not apply to "kind":"rich". A rich message names its files in its blocks: '
      + '<img src="as_..."> (or <video>, <audio>, <tg-document>) between blocks, in a <figure> for a caption.');
    expect(await refused(prepare({ rich: { blocks: [] } }))).toContain('a rich message has at least 1 block');
    expect(await refused(prepare({ rich: { dir: 'rtl' } }, POST))).toContain('Keys: direction, automatic_detection, blocks.');
    expect(await refused(prepare({ parts: [{ text: 'a' }, { text: 'b' }], rich: {} }))).toContain('a rich is sent with a request of its own');
    expect(await refused(prepare({ kind: 'rich' }, '# Title\n\n```\nopen'))).toContain('Markup error at line 3, column 1: This code block is never closed.');
    expect(await refused(prepare({ rich: { blocks: [{ type: 'paragraph' }] } }))).toContain('request_json.rich.blocks.0.text is a string.');
    expect(await refused(prepare({ kind: 'rich' }, 'Say [hi](tg://user?id=77)'))).toContain('User 77 is not known to this account. Resolve them with tg_resolve first, then prepare again.');
    expect(await refused(prepare({ rich: { blocks: [{ type: 'paragraph', text: 'a\rb' }] } }))).toContain('The rich message contains carriage returns.');
    const long = Array.from({ length: 400 }, () => ({ type: 'paragraph', text: 'x'.repeat(320) }));
    expect(await refused(prepare({ rich: { blocks: long } }))).toContain('request_json rich.blocks is 140401 characters as JSON; a rich message with its markup fits in 131072.');
    expect(callsOf('messages.SendMessage')).toHaveLength(0);
  });

  it('is held to the limits of the account configuration and needs Premium before approval and again at confirmation', async () => {
    config = [...config, { key: 'rich_message_max_table_cols', value: number(1) }];
    expect(await refused(prepare({ kind: 'rich' }, POST))).toContain('The rich message has 2 columns in one table; this account\'s limit is 1 (Telegram configuration).');
    config = config.slice(0, 2);
    premium = false;
    expect(await refused(prepare({ kind: 'rich' }, POST))).toContain('Only an account with Telegram Premium posts a rich message, and this one has none now.');
    premium = true;
    const reply = await prepare({ kind: 'rich' }, POST);
    premium = false;
    expect(await refused(confirm(reply))).toContain('Only an account with Telegram Premium posts a rich message');
    expect(callsOf('messages.SendMessage')).toHaveLength(0);

    premium = true;
    const again = await prepare({ kind: 'rich' }, '# Again');
    gw.tg.on('messages.SendMessage', () => { throw new GatewayError('WRITE_FORBIDDEN', 'PREMIUM_ACCOUNT_REQUIRED', { telegramCode: 'PREMIUM_ACCOUNT_REQUIRED' }); });
    expect(await refused(confirm(again))).toContain('Telegram sends a rich message only from an account with Telegram Premium. (Telegram: PREMIUM_ACCOUNT_REQUIRED)');
  });

  it('needs no Premium when the configuration of the account names no rule, and notes invisible characters', async () => {
    config = [];
    premium = false;
    const reply = await prepare({ kind: 'rich' }, 'Plan​ for today');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Note: Invisible characters are kept as written: U+200B x1.');
    expect(reply.text).toContain('Rich message: 1 block (list items and table rows counted)');
  });

  it('reads a long message whole when Telegram returns only its start, and names what does not read back as approved', async () => {
    server = rich => {
      whole.set(nextId, msg({ id: nextId, peerId: channelPeer(), date: Math.floor(clock / 1000), message: '', out: true, post: true, richMessage: rich }));
      return new Api.RichMessage({ part: true, blocks: rich.blocks.slice(0, 1), photos: [], documents: [] });
    };
    expect((await confirm(await prepare({ kind: 'rich' }, POST))).text).toContain('verified.');
    expect(callsOf('messages.GetRichMessage')).toHaveLength(1);

    server = rich => new Api.RichMessage({ blocks: rich.blocks.slice(0, 2), photos: [], documents: [] });
    const changed = await confirm(await prepare({ kind: 'rich' }, `${POST}\n\nMore.`));
    expect(changed.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['rich_content'] });
    server = rich => new Api.RichMessage({ rtl: true, blocks: rich.blocks, photos: [], documents: [] });
    expect((await confirm(await prepare({ kind: 'rich' }, '# Turned'))).structured).toMatchObject({ differences: ['direction'] });
  });

  it('refuses at confirmation a plan whose document is of another version of the tree', async () => {
    const reply = await prepare({ kind: 'rich' }, '# Old');
    const id = String(reply.structured!.intent_id);
    const stored = gw.services.writeGate.sendStore.get(id)!.plan as unknown as Extract<SendPlan, { kind: 'rich' }>;
    const plan = { ...stored, rich: { ...stored.rich, v: 3 } } as unknown as SendPlan;
    gw.storage.db.prepare('UPDATE send_intents SET plan = ?, digest = ? WHERE id = ?').run(JSON.stringify(plan), planDigest(plan), id);
    expect(await refused(confirm(reply))).toContain('This rich message was prepared by another version of the gateway. Prepare it again.');
    expect(callsOf('messages.SendMessage')).toHaveLength(0);
  });

  it('names a mention Telegram linked by itself when the request turned detection off', async () => {
    // Telegram wraps the mention it found: no difference by default, one when the request asked it not to look.
    server = rich => new Api.RichMessage({ blocks: [rich.blocks[0]!, new Api.PageBlockParagraph({ text: new Api.TextMention({ text: (rich.blocks[1] as Api.PageBlockParagraph).text }) })],
      photos: [], documents: [] });
    expect((await confirm(await prepare({ kind: 'rich' }, '# Seen\n\n@someone'))).text).toContain('verified.');
    const off = await confirm(await prepare({ kind: 'rich', rich: { automatic_detection: false } }, '# Off\n\n@someone'));
    expect(off.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['automatic_detection'] });
  });
});

describe('op=capabilities for a rich message', () => {
  it('describes the Markdown, the JSON blocks and the HTML apart, and with chat the limits and Premium of the account', async () => {
    const reference = await agent.call('tg_send', { op: 'capabilities', request_json: json({ kind: 'rich' }) });
    expect(reference.text).toContain('kind=rich: one message built of blocks');
    expect(reference.text).toContain('"::: details | Title"');
    expect(reference.text).toContain('Blocks as JSON in request_json rich.blocks: {"kind":"rich_json"}. Rich HTML with "format":"html": {"kind":"rich_html"}.');
    expect(reference.text).not.toContain('JSON blocks: {"type":...}');
    expect((await agent.call('tg_send', { op: 'capabilities', request_json: json({ kind: 'rich_json' }) })).text).toContain('JSON blocks: {"type":...} with texts as inline Markdown strings.');
    expect((await agent.call('tg_send', { op: 'capabilities', request_json: json({ kind: 'rich_html' }) })).text).toContain('HTML ("format":"html"): blocks p, h1-h6');
    // The example of each is a call that prepares.
    for (const kind of ['rich', 'rich_json', 'rich_html']) {
      const text = (await agent.call('tg_send', { op: 'capabilities', request_json: json({ kind }) })).text;
      const example = JSON.parse(text.split('\n').find(line => line.startsWith('Example: '))!.slice(9).replace('"@channel"', '"@fixture_channel"'));
      const reply = await agent.call('tg_send', example);
      expect(reply.isError, `${kind}: ${reply.text}`).toBe(false);
    }
    // A chat written into request_json is named as the argument it is.
    expect(await refused(agent.call('tg_send', { op: 'capabilities', request_json: json({ kind: 'rich', chat: '@fixture_channel' }) })))
      .toContain('request_json: unknown key "chat". Keys: kind. "chat" is an argument of tg_send beside op, not a key of request_json.');
    // Its JSON blocks and its HTML are a rich message too: with a chat they carry its limits, not those of a text.
    for (const kind of ['rich_json', 'rich_html']) {
      const sub = (await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: json({ kind }) })).text;
      expect(sub, kind).toContain('Rich message limits: up to 32768 characters of text');
      expect(sub, kind).not.toContain('Text limit');
    }
    const facts = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: json({ kind: 'rich' }) });
    expect(facts.text).toContain('Rich messages: this account has Telegram Premium and posts them (Telegram).');
    expect(facts.text).toContain('Rich message limits: up to 32768 characters of text, 40 blocks (each list item and table row counts), nesting 16 deep, 20 table columns, 50 files (Telegram configuration of this account).');
    expect(facts.text).not.toContain('Text limit');
    premium = false;
    expect((await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: json({ kind: 'rich' }) })).text)
      .toContain('Rich messages: refused, only an account with Telegram Premium posts one (Telegram).');
    config = [];
    expect((await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: json({ kind: 'rich' }) })).text)
      .toContain('Rich messages: Telegram decides when the message is sent; its configuration names no rule.');
  });

  it('gives an example that is a valid call', async () => {
    const reference = await agent.call('tg_send', { op: 'capabilities', request_json: json({ kind: 'rich' }) });
    const example = JSON.parse(reference.text.split('\n').find(line => line.startsWith('Example: '))!.slice(9)) as Record<string, unknown>;
    gw.tg.on('contacts.ResolveUsername', () => ({ peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [rawChannel(CHANNEL, { username: 'channel', title: 'Channel' })], users: [] }));
    const reply = await agent.call('tg_send', example);
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('# Release 1.2\n\n- [x] Faster sync\n- [ ] Dark theme\n\n| Platform | Size |\n| --- | ---: |\n| macOS | 41 MB |');
  });

  it('points a text with headings or tables to the rich kind', async () => {
    const reply = await prepare({}, '# Title\n\n| a | b |');
    expect(reply.text).toContain('Heading and table syntax stays literal text in kind=text. "kind":"rich" shows headings, lists and tables');
  });
});

describe('reading a rich message', () => {
  const stored = (id: number, rich: Api.RichMessage) => posts.set(id, msg({ id, peerId: channelPeer(), date: Math.floor(clock / 1000) - 60, message: '', post: true, richMessage: rich }));
  const blocksOf = async (markdown: string) => {
    await confirm(await prepare({ kind: 'rich' }, markdown));
    return (sent().richMessage as Api.InputRichMessage).blocks;
  };

  it('shows its first words and counts in brief mode and the whole document in full mode', async () => {
    stored(60, new Api.RichMessage({ blocks: await blocksOf(POST), photos: [], documents: [] }));
    gw.tg.on('messages.GetHistory', () => ({ messages: [posts.get(60)!], chats: [channel()], users: [] }));
    const brief = await agent.call('tg_read_history', { chat: '@fixture_channel', limit: 1 });
    expect(brief.text).toContain('[rich, 3 blocks, 0 media]');
    expect(brief.text).toMatch(/\n> Release 1\.2/);

    const full = await agent.call('tg_get_message', { chat: '@fixture_channel', id: 60 });
    expect(full.text).toMatch(/<<<TG:[0-9a-f]+\n# Release 1\.2\n\n- \[x\] \*\*Faster\*\* sync\n- \[ \] Dark theme\n\n\| Platform \| Size \|\n\| --- \| ---: \|\n\| macOS \| 41 MB \|\nTG:[0-9a-f]+>>>/);
    expect(full.text).toContain('rich message in the Markdown of tg_send kind=rich');
  });

  it('reads the whole of a long message in tg_get_message and says in a list that it holds only its start', async () => {
    const blocks = await blocksOf(`${POST}\n\n## More\n\nThe end.`);
    stored(61, new Api.RichMessage({ part: true, blocks: blocks.slice(0, 1), photos: [], documents: [] }));
    whole.set(61, msg({ id: 61, peerId: channelPeer(), date: Math.floor(clock / 1000) - 60, message: '', post: true,
      richMessage: new Api.RichMessage({ blocks, photos: [], documents: [] }) }));
    gw.tg.on('messages.GetHistory', () => ({ messages: [posts.get(61)!], chats: [channel()], users: [] }));
    const brief = await agent.call('tg_read_history', { chat: '@fixture_channel', limit: 1, mode: 'full' });
    expect(brief.text).toContain('[rich, 1 block, 0 media, start only]');
    expect(brief.text).toContain('Telegram returned only its start; tg_get_message with chat and id reads it whole');
    const full = await agent.call('tg_get_message', { chat: '@fixture_channel', id: 61 });
    expect(full.text).toContain('[rich, 5 blocks, 0 media]');
    expect(full.text).toContain('## More\n\nThe end.');
  });

  it('cuts a rich message in a batch of ids as a text, shows the one asked for whole, and its start when reading it whole fails', async () => {
    const long = Array.from({ length: 30 }, (_, index) => `Paragraph ${index + 1}: ${'words '.repeat(30).trim()}`).join('\n\n');
    stored(62, new Api.RichMessage({ blocks: await blocksOf(`# Long\n\n${long}`), photos: [], documents: [] }));
    const batch = await agent.call('tg_get_message', { chat: '@fixture_channel', ids: [62] });
    expect(batch.text).toMatch(/\(text cut at 4096 of \d+ chars; read it in full with tg_get_message\)/);
    const one = await agent.call('tg_get_message', { chat: '@fixture_channel', id: 62 });
    expect(one.text).not.toContain('(text cut');
    expect(one.text).toContain('Paragraph 30: words');
    gw.tg.on('messages.GetHistory', () => ({ messages: [posts.get(62)!], chats: [channel()], users: [] }));
    const history = await agent.call('tg_read_history', { chat: '@fixture_channel', limit: 1, mode: 'full' });
    expect(history.text).not.toContain('(text cut');
    expect(history.text).toContain('Paragraph 30: words');

    stored(63, new Api.RichMessage({ part: true, blocks: (await blocksOf(POST)).slice(0, 1), photos: [], documents: [] }));
    gw.tg.on('messages.GetRichMessage', () => { throw new GatewayError('UNAVAILABLE', 'Telegram did not answer.'); });
    const start = await agent.call('tg_get_message', { chat: '@fixture_channel', id: 63 });
    expect(start.isError, start.text).toBe(false);
    expect(start.text).toContain('[rich, 1 block, 0 media, start only]');
    expect(start.text).toContain('Telegram returned only the start of this rich message; reading it whole failed: Telegram did not answer.');
    // The message asked for is the one tg_get_message already tried to read whole: the gateway line does not send the reader back to it.
    expect(start.text).toContain('rich message in the Markdown of tg_send kind=rich; Telegram returned only its start\n');
    expect(start.text).not.toContain('tg_get_message with chat and id reads it whole');
  });

  it('exports a rich message as its Markdown', async () => {
    const blocks = await blocksOf(POST);
    stored(64, new Api.RichMessage({ blocks, photos: [], documents: [] }));
    stored(65, new Api.RichMessage({ part: true, blocks: blocks.slice(0, 1), photos: [], documents: [] }));
    gw.tg.on('messages.GetHistory', () => ({ messages: [posts.get(65)!, posts.get(64)!], chats: [channel()], users: [] }));
    const reply = await agent.call('tg_export', { chat: '@fixture_channel' });
    expect(reply.text).toContain('Export finished: 2 rows');
    const rows = readFileSync(reply.text.match(/^path: (.+)$/m)![1]!, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    expect(rows.find(row => row.id === 64)).toMatchObject({ media: 'rich', rich_part: null, text: '# Release 1.2\n\n- [x] **Faster** sync\n- [ ] Dark theme\n\n| Platform | Size |\n| --- | ---: |\n| macOS | 41 MB |' });
    expect(rows.find(row => row.id === 65)).toMatchObject({ media: 'rich', rich_part: true, text: '# Release 1.2\n\n[start only: tg_get_message reads the whole message]' });
    expect(reply.text).toContain('rows with only the start of a long rich message: 1 (rich_part is true); whole_rich=true reads them whole');
    expect(callsOf('messages.GetRichMessage')).toHaveLength(0);
  });

  it('exports long rich messages whole when asked to, keeping the start of one Telegram refuses', async () => {
    const blocks = await blocksOf(`${POST}\n\nCall +7 999 123-45-67.`);
    const now = Math.floor(clock / 1000);
    for (const id of [66, 67, 68, 69]) {
      stored(id, new Api.RichMessage({ part: id !== 66, blocks: blocks.slice(0, 1), photos: [], documents: [] }));
      whole.set(id, msg({ id, peerId: channelPeer(), date: now - 60, message: '', post: true, richMessage: new Api.RichMessage({ blocks, photos: [], documents: [] }) }));
    }
    gw.tg.on('messages.GetHistory', () => ({ messages: [69, 68, 67, 66].map(id => posts.get(id)!), chats: [channel()], users: [] }));
    const exported = async (args: Record<string, unknown> = {}) => {
      const reply = await agent.call('tg_export', { chat: '@fixture_channel', whole_rich: true, ...args });
      expect(reply.isError, reply.text).toBe(false);
      return { text: reply.text, file: readFileSync(reply.text.match(/^path: (.+)$/m)![1]!, 'utf8').trim() };
    };
    const parts = (file: string) => file.split('\n').map(line => JSON.parse(line) as { id: number; rich_part: unknown; text: string });
    const asked = () => callsOf('messages.GetRichMessage').map(call => (call.request as unknown as { id: number }).id);

    // Only the messages returned in part cost a call, in the background; phones are masked in the part read later too.
    const all = await exported();
    expect(all.text).toContain('long rich messages read whole: 3');
    expect(all.text).not.toContain('only the start');
    expect(parts(all.file).map(row => [row.id, row.rich_part])).toEqual([[69, null], [68, null], [67, null], [66, null]]);
    expect(parts(all.file)[0]!.text).toMatch(/\| macOS \| 41 MB \|\n\nCall .+$/);
    expect(all.file).not.toContain('123-45-67');
    expect(asked()).toEqual([69, 68, 67]);
    expect(callsOf('messages.GetRichMessage').every(call => call.options?.priority === 'background')).toBe(true);

    // One message refused keeps its start and does not stop the others.
    gw.tg.on('messages.GetRichMessage', (req: { id: number }) => {
      if (req.id === 69) throw new GatewayError('NOT_FOUND', 'The message is gone.');
      return { messages: [whole.get(req.id)!], chats: [channel()], users: [] };
    });
    const one = await exported();
    expect(parts(one.file).map(row => [row.id, row.rich_part])).toEqual([[69, true], [68, null], [67, null], [66, null]]);
    expect(one.text).toContain('rows with only the start of a long rich message: 1 (rich_part is true); reading them whole failed: The message is gone.');

    // A long wait keeps the rest as their starts, without asking again, and the export still finishes.
    const before = asked().length;
    gw.tg.on('messages.GetRichMessage', () => { throw new GatewayError('FLOOD_WAIT', 'Telegram asks to wait 900 seconds.', { retryAfter: 900 }); });
    const waited = await exported({ format: 'csv' });
    expect(asked()).toHaveLength(before + 1);
    expect(waited.text).toContain('Export finished: 4 rows');
    expect(waited.text).toContain('rows with only the start of a long rich message: 3 (rich_part is true); reading them whole failed: Telegram asks to wait 900 seconds.');
    expect(waited.file.split('\n').filter(line => line.endsWith(',true'))).toHaveLength(3);
  });

  it('gives up reading long rich messages whole after five in a row it did not get, and at once when the gateway stops', async () => {
    const blocks = await blocksOf(POST);
    const ids = Array.from({ length: 12 }, (_, index) => 90 - index);
    for (const id of ids) stored(id, new Api.RichMessage({ part: true, blocks: blocks.slice(0, 1), photos: [], documents: [] }));
    gw.tg.on('messages.GetHistory', () => ({ messages: ids.map(id => posts.get(id)!), chats: [channel()], users: [] }));
    // Four refusals, one message read, then every one refused.
    gw.tg.on('messages.GetRichMessage', (req: { id: number }) => {
      if (req.id !== 86) throw new GatewayError('UNAVAILABLE', 'Telegram did not answer.');
      return { messages: [msg({ id: 86, peerId: channelPeer(), date: Math.floor(clock / 1000), message: '', post: true, richMessage: new Api.RichMessage({ blocks, photos: [], documents: [] }) })], chats: [channel()], users: [] };
    });
    const reply = await agent.call('tg_export', { chat: '@fixture_channel', whole_rich: true });
    expect(reply.text).toContain('Export finished: 12 rows');
    expect(reply.text).toContain('long rich messages read whole: 1');
    expect(reply.text).toContain('rows with only the start of a long rich message: 11 (rich_part is true); reading them whole failed: Telegram did not answer.');
    expect(callsOf('messages.GetRichMessage')).toHaveLength(10);

    // Telegram returns the start again instead of the whole message, in turn with refusals.
    gw.tg.on('messages.GetRichMessage', (req: { id: number }) => {
      if (req.id % 2) throw new GatewayError('UNAVAILABLE', 'Telegram did not answer.');
      return { messages: [posts.get(req.id)!], chats: [channel()], users: [] };
    });
    const still = await agent.call('tg_export', { chat: '@fixture_channel', whole_rich: true });
    expect(still.text).toContain('rows with only the start of a long rich message: 12 (rich_part is true); reading them whole failed: Telegram did not return the whole message.');
    expect(callsOf('messages.GetRichMessage')).toHaveLength(15);

    gw.tg.on('messages.GetRichMessage', () => { gw.services.jobs.stop(); throw new GatewayError('NOT_FOUND', 'The message is gone.'); });
    await agent.call('tg_export', { chat: '@fixture_channel', whole_rich: true });
    expect(callsOf('messages.GetRichMessage')).toHaveLength(16);
  });

  it('shows a rich message in a queue entry it cancels and in the draft it replaces', async () => {
    const reply = await prepare({ kind: 'rich', schedule: { in: '2h' } }, '## Queued');
    await confirm(reply);
    const cancel = await agent.call('tg_send', { op: 'cancel_scheduled', request_json: json({ intent_id: reply.structured!.intent_id }) });
    expect(cancel.text).toContain('rich message, its blocks in the Markdown of tg_send kind=rich, 9 characters');
    expect(cancel.text).toContain('## Queued');
  });
});
