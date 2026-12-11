import { readFileSync } from 'node:fs';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rawChannel } from '../../__tests__/helpers/fakeTg.js';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { GatewayError } from '../../core/errors.js';
import { planDigest, type SendPlan } from '../../services/sendPayload.js';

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

    // The queue returns a long message in part and has no whole copy to read: the blocks it holds whole are compared, the last one,
    // perhaps cut, and the missing ones are named rich_part.
    server = rich => new Api.RichMessage({ part: true, blocks: rich.blocks.slice(0, 2), photos: [], documents: [] });
    const long = await confirm(await prepare({ kind: 'rich', schedule: { in: '3h' } }, '## Later\n\nThe rest.\n\nMore.'));
    expect(long.structured).toMatchObject({ state: 'acknowledged_unverified', namespace: 'scheduled', differences: ['rich_part'] });
    expect(callsOf('messages.GetRichMessage')).toHaveLength(0);
    // A block of the part other than the one approved is a difference of its own.
    server = rich => new Api.RichMessage({ part: true, blocks: [new Api.PageBlockParagraph({ text: new Api.TextPlain({ text: 'Changed' }) }), ...rich.blocks.slice(1, 2)], photos: [], documents: [] });
    const changed = await confirm(await prepare({ kind: 'rich', schedule: { in: '3h' } }, '## Sooner\n\nThe rest.\n\nMore.'));
    expect(changed.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['rich_content', 'rich_part'] });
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
    expect(rows.find(row => row.id === 64)).toMatchObject({ media: 'rich', text: '# Release 1.2\n\n- [x] **Faster** sync\n- [ ] Dark theme\n\n| Platform | Size |\n| --- | ---: |\n| macOS | 41 MB |' });
    expect(rows.find(row => row.id === 65)).toMatchObject({ media: 'rich', text: '# Release 1.2\n\n[start only: tg_get_message reads the whole message]' });
  });

  it('shows a rich message in a queue entry it cancels and in the draft it replaces', async () => {
    const reply = await prepare({ kind: 'rich', schedule: { in: '2h' } }, '## Queued');
    await confirm(reply);
    const cancel = await agent.call('tg_send', { op: 'cancel_scheduled', request_json: json({ intent_id: reply.structured!.intent_id }) });
    expect(cancel.text).toContain('rich message, its blocks in the Markdown of tg_send kind=rich, 9 characters');
    expect(cancel.text).toContain('## Queued');
  });
});
