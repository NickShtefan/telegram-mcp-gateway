import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rawChannel, rawUser } from '../../__tests__/helpers/fakeTg.js';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { storedSpecial } from '../../__tests__/helpers/specialMedia.js';
import { GatewayError } from '../../core/errors.js';
import { specialHint } from '../../services/sendSpecial.js';
import { writePrivateMode } from '../../policy/scopes.js';

const CHANNEL = 500;
const GROUP = 600;
const OTHER = 42;
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 11, 3, 12, 0, 0);

let gw: TestGateway;
let agent: TestClient;
let clock: number;
let posts: Map<number, Api.Message>;
let queue: Map<number, Api.Message>;
let nextId: number;
let config: Array<{ key: string; value: number }>;
let premium: boolean;

const channel = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel' });
const group = () => rawChannel(GROUP, { username: 'fixture_group', title: 'Fixture Group', megagroup: true, broadcast: false });
const json = (value: unknown) => JSON.stringify(value);
const callsOf = (name: string) => gw.tg.calls.filter(c => c.className === name);
const text = (value: string) => new Api.TextWithEntities({ text: value, entities: [] });
const groupPeer = () => new Api.PeerChannel({ channelId: bigInt(GROUP) });

function deliver(req: any) {
  const id = nextId++;
  const scheduled = req.scheduleDate !== undefined;
  const message = new Api.Message({ id, peerId: req.peer.className === 'InputPeerUser' ? new Api.PeerUser({ userId: req.peer.userId }) : new Api.PeerChannel({ channelId: req.peer.channelId }),
    date: scheduled ? req.scheduleDate : Math.floor(clock / 1000), message: req.message, out: true, fromId: new Api.PeerUser({ userId: bigInt(1001) }), silent: req.silent,
    fromScheduled: scheduled || undefined, media: storedSpecial(req.media, Math.floor(clock / 1000))! });
  (scheduled ? queue : posts).set(id, message);
  return { className: 'Updates', chats: [], users: [],
    updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId }, { className: scheduled ? 'UpdateNewScheduledMessage' : 'UpdateNewChannelMessage', message }] };
}

/** A checklist in the group: by this account unless `out` is false, with the items that are done. */
function checklist(id: number, items: string[], options: { out?: boolean; done?: number[]; othersCanMark?: boolean; othersCanAdd?: boolean; ids?: number[]; title?: string; peer?: Api.TypePeer; by?: Api.TypePeer } = {}): void {
  const ids = options.ids ?? items.map((_item, index) => index + 1);
  posts.set(id, new Api.Message({ id, peerId: options.peer ?? groupPeer(), date: Math.floor(clock / 1000) - 60, message: '', out: options.out ?? true,
    fromId: new Api.PeerUser({ userId: bigInt(options.out === false ? OTHER : 1001) }),
    media: new Api.MessageMediaToDo({ todo: new Api.TodoList({ title: text(options.title ?? 'Before the release'), list: items.map((item, index) => new Api.TodoItem({ id: ids[index]!, title: text(item) })),
      othersCanAppend: options.othersCanAdd === true, othersCanComplete: options.othersCanMark === true }),
    completions: (options.done ?? []).map(done => new Api.TodoCompletion({ id: done, completedBy: options.by ?? new Api.PeerUser({ userId: bigInt(OTHER) }), date: Math.floor(clock / 1000) - 30 })) }) }));
}

/** The internals of the service of changes, to take a right away at one exact step. */
const changes = () => gw.services.writeGate.checklists as unknown as { deps: { chat: (...args: any[]) => any; profileCanWrite: (userId: string) => boolean; premium: (...args: any[]) => Promise<boolean> } };

const todoOf = (id: number) => posts.get(id)!.media as Api.MessageMediaToDo;

beforeEach(async () => {
  clock = START;
  posts = new Map();
  queue = new Map();
  nextId = 100;
  premium = true;
  config = [{ key: 'todo_items_max', value: 5 }, { key: 'todo_title_length_max', value: 40 }, { key: 'todo_item_length_max', value: 20 }];
  gw = makeTestGateway({ now: () => clock });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  const chats: Record<string, () => unknown> = {
    fixture_channel: () => ({ peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [channel()], users: [] }),
    fixture_group: () => ({ peer: { className: 'PeerChannel', channelId: BigInt(GROUP) }, chats: [group()], users: [] }),
    ann_user: () => ({ peer: { className: 'PeerUser', userId: BigInt(OTHER) }, chats: [], users: [rawUser(OTHER, { username: 'ann_user', firstName: 'Ann' })] }),
  };
  gw.tg.on('contacts.ResolveUsername', (req: { username: string }) => chats[req.username]!());
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject', value: config.map(e => ({ key: e.key, value: { className: 'JsonNumber', value: e.value } })) } }));
  gw.tg.on('channels.GetChannels', () => ({ chats: [group()], users: [] }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium }]);
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('messages.SendMedia', req => deliver(req));
  gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])),
    chats: [group()], users: [rawUser(OTHER, { username: 'ann_user', firstName: 'Ann' })] }));
  gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => ({ messages: req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : [])), chats: [group()], users: [] }));
  gw.tg.on('messages.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [], users: [] }));
  // Telegram marks and adds as the probe of the test group showed: it edits the checklist and answers with updates.
  gw.tg.on('messages.ToggleTodoCompleted', (req: { msgId: number; completed: number[]; incompleted: number[] }) => {
    const media = todoOf(req.msgId);
    const kept = (media.completions ?? []).filter(c => !req.incompleted.includes(c.id) && !req.completed.includes(c.id));
    media.completions = [...kept, ...req.completed.map(id => new Api.TodoCompletion({ id, completedBy: new Api.PeerUser({ userId: bigInt(1001) }), date: Math.floor(clock / 1000) }))];
    return { className: 'Updates', updates: [], chats: [], users: [] };
  });
  gw.tg.on('messages.AppendTodoList', (req: { msgId: number; list: Api.TodoItem[] }) => {
    const media = todoOf(req.msgId);
    for (const item of req.list) if (media.todo.list.some(held => held.id === item.id)) throw new GatewayError('INVALID_ARGUMENT', 'TODO_ITEM_DUPLICATE', { telegramCode: 'TODO_ITEM_DUPLICATE' });
    media.todo.list.push(...req.list.map(item => new Api.TodoItem({ id: item.id, title: item.title })));
    return { className: 'Updates', updates: [], chats: [], users: [] };
  });
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
});

const prepare = (request: Record<string, unknown>, content?: string, chat = '@fixture_group') =>
  agent.call('tg_send', { op: 'prepare', chat, ...(content !== undefined ? { content } : {}), request_json: json(request) });
const change = (request: Record<string, unknown>, chat = '@fixture_group') => agent.call('tg_send', { op: 'checklist', chat, request_json: json(request) });
const confirm = (reply: ToolReply) => agent.call('tg_confirm', { approval_id: reply.structured!.approval_id });
const sent = () => gw.tg.last('messages.SendMedia').request;
const refused = async (reply: Promise<ToolReply>): Promise<string> => {
  const done = await reply;
  expect(done.isError, done.text).toBe(true);
  return done.text;
};

describe('a new checklist', () => {
  it('previews its title and items, sends nothing before confirmation, then sends plain texts numbered from 1 and verifies them', async () => {
    const reply = await prepare({ checklist: { items: ['Freeze the branch', ' Run the tests '], others_can_mark: true } }, 'Before the release');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.structured).toMatchObject({ operation: 'prepare', kind: 'checklist', pages: 1 });
    expect(reply.text).toContain('Result: 1 message with a checklist.');
    expect(reply.text).toContain('Checklist: others may mark items, others may not add items. Only an account with Telegram Premium creates one, marks its items or adds to it.');
    expect(reply.text).toContain('Items, 2: 1. "Freeze the branch"  2. "Run the tests"');
    expect(reply.text).toContain('Note: Whitespace at the start or end of item 2 was dropped.');
    expect(reply.text).toMatch(/Title, 18 characters, as it is written\. It is everything between the lines <<<([0-9a-f]{6}) and \1>>>:\n<<<\1\nBefore the release\n\1>>>/);
    expect(callsOf('messages.SendMedia')).toHaveLength(0);

    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('verified. Message 100 https://t.me/fixture_group/100 was read back and matches the approved plan.');
    expect(sent()).toMatchObject({ message: '' });
    const media = sent().media as Api.InputMediaTodo;
    expect(media.className).toBe('InputMediaTodo');
    expect(media.todo.title).toMatchObject({ text: 'Before the release', entities: [] });
    expect(media.todo.list.map(item => [item.id, item.title.text, item.title.entities.length])).toEqual([[1, 'Freeze the branch', 0], [2, 'Run the tests', 0]]);
    expect(media.todo.othersCanComplete).toBe(true);
    expect(media.todo.othersCanAppend).toBeUndefined();
    expect(gw.tg.last('messages.SendMedia').options).toMatchObject({ write: true, singleAttempt: true });
  });

  it('queues a scheduled checklist and verifies it in the queue', async () => {
    const reply = await prepare({ checklist: { items: ['Later'] }, schedule: { in: '3h' } }, 'Next week');
    expect(reply.text).toContain('Result: 1 entry in the Telegram schedule queue');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'scheduled_verified', namespace: 'scheduled', differences: [] });
    expect(sent().scheduleDate).toBe(START / 1000 + 3 * 3600);
    expect((sent().media as Api.InputMediaTodo).todo.list.map(item => item.title.text)).toEqual(['Later']);
  });

  it('is one request however its keys are spelled, and another one with other rights', async () => {
    const first = await prepare({ checklist: { items: ['A', 'B'] } }, 'List');
    const again = await prepare({ kind: 'checklist', checklist: { items: [' A', 'B '], others_can_add: false } }, ' List ');
    expect(again.structured!.intent_id).toBe(first.structured!.intent_id);
    const other = await prepare({ checklist: { items: ['A', 'B'], others_can_add: true } }, 'List');
    expect(other.structured!.intent_id).not.toBe(first.structured!.intent_id);
  });

  it('accepts items others added after the approved ones when others may add, and names a changed item otherwise', async () => {
    const open = await prepare({ checklist: { items: ['A'], others_can_add: true } }, 'Open list');
    gw.tg.on('messages.SendMedia', req => { const reply = deliver(req); todoOf(nextId - 1).todo.list.push(new Api.TodoItem({ id: 2, title: text('Added by Ann') })); return reply; });
    expect((await confirm(open)).text).toContain('verified.');

    const closed = await prepare({ checklist: { items: ['A'] } }, 'Closed list');
    gw.tg.on('messages.SendMedia', req => { const reply = deliver(req); todoOf(nextId - 1).todo.list[0]!.title = text('B'); return reply; });
    const done = await confirm(closed);
    expect(done.text).toContain('acknowledged_unverified');
    expect(done.text).toContain('items');
  });

  it('names a title or rights that do not read back as approved', async () => {
    const reply = await prepare({ checklist: { items: ['A'], others_can_mark: true } }, 'Title');
    gw.tg.on('messages.SendMedia', req => {
      const reply = deliver(req);
      const todo = todoOf(nextId - 1).todo;
      todo.title = new Api.TextWithEntities({ text: 'Title', entities: [new Api.MessageEntityBold({ offset: 0, length: 5 })] });
      todo.othersCanComplete = false;
      return reply;
    });
    const done = await confirm(reply);
    expect(done.text).toContain('acknowledged_unverified');
    expect(done.text).toMatch(/title.*others_can_mark|others_can_mark.*title/);
  });

  it('names items others added when they may not, items Telegram numbered otherwise, and another right to add', async () => {
    const extra = await prepare({ checklist: { items: ['A'] } }, 'No additions');
    gw.tg.on('messages.SendMedia', req => { const reply = deliver(req); todoOf(nextId - 1).todo.list.push(new Api.TodoItem({ id: 2, title: text('Added by Ann') })); return reply; });
    expect((await confirm(extra)).text).toMatch(/acknowledged_unverified[\s\S]*items/);

    const renumbered = await prepare({ checklist: { items: ['A', 'B'] } }, 'Renumbered');
    gw.tg.on('messages.SendMedia', req => { const reply = deliver(req); todoOf(nextId - 1).todo.list.forEach((item, index) => { item.id = index + 5; }); return reply; });
    expect((await confirm(renumbered)).text).toMatch(/acknowledged_unverified[\s\S]*items/);

    const rights = await prepare({ checklist: { items: ['A'] } }, 'Rights');
    gw.tg.on('messages.SendMedia', req => { const reply = deliver(req); todoOf(nextId - 1).todo.othersCanAppend = true; return reply; });
    const done = await confirm(rights);
    expect(done.text).toContain('others_can_add');
    expect(done.text).not.toContain('items');
  });

  it('sends the styles a checklist keeps, shows them as HTML tags, verifies them, and refuses the ones Telegram drops', async () => {
    const reply = await prepare({ checklist: { items: ['**Bold** step', 'plain', '![👍](tg://emoji?id=5368324170671202286) done'] } }, 'A _title_');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Items, 3: 1. "<b>Bold</b> step" (formatting as HTML tags)  2. "plain"  3. "<tg-emoji emoji-id=\\\"5368324170671202286\\\">👍</tg-emoji> done" (formatting as HTML tags)');
    expect(reply.text).toMatch(/Title, 7 characters, with its formatting as HTML tags\. It is everything between the lines <<<([0-9a-f]{6}) and \1>>>:\n<<<\1\nA <i>title<\/i>\n\1>>>/);
    expect(reply.text).not.toContain('is not applied');
    const done = await confirm(reply);
    expect(done.text).toContain('verified.');
    const todo = (sent().media as Api.InputMediaTodo).todo;
    expect(todo.title).toMatchObject({ text: 'A title', entities: [{ className: 'MessageEntityItalic', offset: 2, length: 5 }] });
    expect(todo.list.map(item => item.title.entities.map(entity => entity.className))).toEqual([['MessageEntityBold'], [], ['MessageEntityCustomEmoji']]);

    // Telegram drops a link and code in a checklist without a word: they are refused before anyone approves them.
    expect(await refused(prepare({ checklist: { items: ['[site](https://example.com)'] } }, 'List'))).toContain('request_json.checklist.items.0: a checklist keeps bold, italic, underline, strikethrough, spoiler, custom emoji and dates, not a link.');
    expect(await refused(prepare({ checklist: { items: ['A'] } }, 'Run `make`'))).toContain('The title: a checklist keeps bold');
    // A style Telegram dropped on the way is no approved checklist.
    const lost = await prepare({ checklist: { items: ['**B**'] } }, 'Lost');
    gw.tg.on('messages.SendMedia', req => { const reply = deliver(req); todoOf(nextId - 1).todo.list[0]!.title = text('B'); return reply; });
    expect((await confirm(lost)).text).toMatch(/acknowledged_unverified[\s\S]*items/);
  });

  it('is refused before approval in a channel, in its direct messages, in parts, and without content', async () => {
    expect(await refused(prepare({ checklist: { items: ['A'] } }, 'List', '@fixture_channel'))).toContain('Telegram takes no checklist in a channel.');
    expect(await refused(prepare({ checklist: { items: ['A'] }, direct: true }, 'List', '@fixture_channel'))).toContain('Telegram takes no checklist in the direct messages of a channel.');
    expect(await refused(prepare({ parts: [{ text: 'a' }, { text: 'b' }], checklist: { items: ['A'] } }))).toContain('a checklist is sent with a request of its own');
    expect(await refused(prepare({ checklist: { items: ['A'] } }))).toContain('op=prepare with a checklist needs "content": its title.');
    expect(await refused(prepare({ checklist: { items: [] } }, 'List'))).toContain('a checklist has at least 1 item');
    expect(await refused(prepare({ checklist: { items: ['A'], others: true } }, 'List'))).toContain('Keys: items, others_can_add, others_can_mark.');
    expect(await refused(prepare({ checklist: { items: ['A', 'line\nbreak'] } }, 'List'))).toContain('request_json.checklist.items.1 is one line without control characters');
    expect(await refused(prepare({ checklist: { items: ['A'] }, format: 'html' }, 'List'))).toContain('request_json.format does not apply to "kind":"checklist"');
    expect(callsOf('messages.SendMedia')).toHaveLength(0);
  });

  it('is held to the limits of the account configuration', async () => {
    expect(await refused(prepare({ checklist: { items: ['A'] } }, 'Plan \u202Egnp.exe'))).toContain('The title of a checklist takes no control characters or directional marks.');
    expect(await refused(prepare({ checklist: { items: ['1', '2', '3', '4', '5', '6'] } }, 'List'))).toContain('A checklist holds up to 5 items; the request has 6.');
    expect(await refused(prepare({ checklist: { items: ['x'.repeat(21)] } }, 'List'))).toContain('request_json.checklist.items.0 is 21 characters; an item of a checklist is up to 20.');
    expect(await refused(prepare({ checklist: { items: ['A'] } }, 'T'.repeat(41)))).toContain('The title of a checklist is 1 to 40 characters; this one has 41.');
    expect(await refused(prepare({ checklist: { items: [String.fromCharCode(0x200b)] } }, 'List'))).toContain('request_json.checklist.items.0 has no visible character.');
    config = [{ key: 'todo_items_max', value: 5 }];
    // Missing keys take the values Telegram's configuration held when this was written.
    expect((await prepare({ checklist: { items: ['x'.repeat(200)] } }, 'List')).isError).toBe(false);
  });

  it('needs Telegram Premium before approval and again at confirmation, and explains the refusal of Telegram', async () => {
    premium = false;
    expect(await refused(prepare({ checklist: { items: ['A'] } }, 'List'))).toContain('Only an account with Telegram Premium creates a checklist, and this one has none now.');
    premium = true;
    const reply = await prepare({ checklist: { items: ['A'] } }, 'Later');
    premium = false;
    expect(await refused(confirm(reply))).toContain('Only an account with Telegram Premium creates a checklist');
    expect(callsOf('messages.SendMedia')).toHaveLength(0);

    premium = true;
    const again = await prepare({ checklist: { items: ['B'] } }, 'Lapsed');
    gw.tg.on('messages.SendMedia', () => { throw new GatewayError('WRITE_FORBIDDEN', 'PREMIUM_ACCOUNT_REQUIRED', { telegramCode: 'PREMIUM_ACCOUNT_REQUIRED' }); });
    expect(await refused(confirm(again))).toContain('Only an account with Telegram Premium creates a checklist, marks its items or adds to it. (Telegram: PREMIUM_ACCOUNT_REQUIRED)');
  });

  it('explains PREMIUM_ACCOUNT_REQUIRED by the kind Telegram refused', () => {
    expect(specialHint('PREMIUM_ACCOUNT_REQUIRED', 'checklist')).toBe('Only an account with Telegram Premium creates a checklist, marks its items or adds to it.');
    expect(specialHint('PREMIUM_ACCOUNT_REQUIRED', 'poll')).toBe('Telegram sends this poll only from an account with Telegram Premium.');
  });

  it('answers a reply about one of its items', async () => {
    checklist(50, ['A', 'B']);
    const reply = await prepare({ reply_to: 50, checklist_item: 2 }, 'About B');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('item 2');
  });
});

describe('op=capabilities for a checklist', () => {
  it('falls back to the limits Telegram documents when the configuration names none', async () => {
    config = [];
    const reply = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_group', request_json: json({ kind: 'checklist' }) });
    expect(reply.text).toContain('Checklist limits: up to 30 items, a title of up to 255 and items of up to 200 characters');
  });

  it('states the limits of the account, whether it has Premium, and that a channel takes none', async () => {
    const reference = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_group', request_json: json({ kind: 'checklist' }) });
    expect(reference.text).toContain('kind=checklist: one message with a checklist.');
    expect(reference.text).toContain('op=checklist with chat and request_json {"message":ID,"done":[1,3]}');
    expect(reference.text).toContain('Checklists: this account has Telegram Premium and creates them (Telegram).');
    expect(reference.text).toContain('Checklist limits: up to 5 items, a title of up to 40 and items of up to 20 characters (Telegram configuration of this account).');
    expect(reference.text).not.toContain('Text limit');
    premium = false;
    expect((await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_group', request_json: json({ kind: 'checklist' }) })).text)
      .toContain('Checklists: refused, only an account with Telegram Premium creates one (Telegram).');
    expect((await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: json({ kind: 'checklist' }) })).text)
      .toContain('Checklists: Telegram takes none in a channel');
  });
});

describe('op=checklist marks items', () => {
  it('previews the items it marks by place and title, changes nothing before confirmation, then marks them and reads them back', async () => {
    checklist(50, ['Freeze the branch', 'Run the tests', 'Tag it'], { done: [3] });
    const reply = await change({ message: 50, done: [2, 1], undone: [3] });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.structured).toMatchObject({ operation: 'checklist', message_id: 50 });
    expect(reply.text).toContain('Mark items of the checklist "Before the release" in message 50 (https://t.me/fixture_group/50) of @fixture_group');
    expect(reply.text).toContain('It was sent by this account; it has 3 items, 1 done; only its author may mark items and only its author may add items.');
    expect(reply.text).toContain('Mark done: 1. "Freeze the branch"  2. "Run the tests"');
    expect(reply.text).toContain('Mark not done: 3. "Tag it"');
    expect(reply.text).toContain('Telegram adds a service message about the change to the chat.');
    expect(callsOf('messages.ToggleTodoCompleted')).toHaveLength(0);

    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('Checklist in https://t.me/fixture_group/50: marked done: item 1 and 2; marked not done: item 3. Read back: 2 of 3 items done.');
    const call = gw.tg.last('messages.ToggleTodoCompleted');
    expect(call.request).toMatchObject({ msgId: 50, completed: [1, 2], incompleted: [3] });
    expect(call.options).toMatchObject({ write: true, singleAttempt: true, expectedTelegramUserId: '1001' });
  });

  it('marks items by their IDs, which need not be their places', async () => {
    checklist(50, ['A', 'B'], { ids: [7, 3] });
    const done = await confirm(await change({ message: 50, done: [2] }));
    expect(done.isError, done.text).toBe(false);
    expect(gw.tg.last('messages.ToggleTodoCompleted').request).toMatchObject({ completed: [3], incompleted: [] });
  });

  it('refuses before approval what Telegram would refuse or what does not change', async () => {
    checklist(50, ['A', 'B'], { done: [1] });
    expect(await refused(change({ message: 50, done: [1] }))).toContain('Item 1 is done already. Name only items that change.');
    expect(await refused(change({ message: 50, undone: [2] }))).toContain('Item 2 is not done already.');
    expect(await refused(change({ message: 50, done: [3] }))).toContain('The checklist of message 50 has 2 items: name items from 1 to 2.');
    expect(await refused(change({ message: 51, done: [1] }))).toContain('Message 51 is not in this chat');
    posts.set(52, new Api.Message({ id: 52, peerId: groupPeer(), date: 1, message: 'just text', out: true }));
    expect(await refused(change({ message: 52, done: [1] }))).toContain('Message 52 is no checklist.');
    expect(await refused(change({ message: 50, done: [2], undone: [2] }))).toContain('request_json names item 2 twice.');
    expect(await refused(change({ message: 50, done: [2], add: ['C'] }))).toContain('one request does one of them');
    expect(await refused(change({ message: 50 }))).toContain('op=checklist needs "done", "undone", "add", or an edit');
    expect(await refused(agent.call('tg_send', { op: 'checklist', request_json: json({ message: 50, done: [2] }) }))).toContain('op=checklist needs "chat"');
    premium = false;
    expect(await refused(change({ message: 50, done: [2] }))).toContain('Only an account with Telegram Premium marks items of a checklist, and this one has none now.');
  });

  it('follows the rights the checklist of someone else gives', async () => {
    checklist(62, ['Say "hi"'], { out: false, othersCanMark: true });
    const quoted = await change({ message: 62, done: [1] });
    // A quote in the words of someone else cannot close the quotes the preview puts around them.
    expect(quoted.text).toContain(`Mark done: 1. "Say 'hi'"`);
    // The author took the right back before the confirmation.
    todoOf(62).todo.othersCanComplete = false;
    expect(await refused(confirm(quoted))).toContain('This checklist was sent by someone else and lets only its author mark items. Nothing was changed.');
    expect(callsOf('messages.ToggleTodoCompleted')).toHaveLength(0);
    checklist(60, ['A'], { out: false });
    expect(await refused(change({ message: 60, done: [1] }))).toContain('This checklist was sent by someone else and lets only its author mark items.');
    expect(await refused(change({ message: 60, add: ['B'] }))).toContain('lets only its author add items');
    checklist(61, ['A'], { out: false, othersCanMark: true, othersCanAdd: true });
    const reply = await change({ message: 61, done: [1] });
    expect(reply.text).toContain('It was sent by someone else; it has 1 items, 0 done; others may mark items and others may add items.');
    expect((await confirm(reply)).isError).toBe(false);
  });

  it('allows one change of a checklist at a time', async () => {
    checklist(50, ['A', 'B']);
    const first = await change({ message: 50, done: [1] });
    const again = await refused(change({ message: 50, done: [2] }));
    expect(again).toContain(`A change of this checklist is already prepared (${String(first.structured!.approval_id)}).`);
    // A model that splits one change in two learns that one request takes them together.
    expect(again).toContain('One request takes "done" and "undone" together: to change more at once, reject it and prepare them as one.');
    // Marking and adding are requests of their own: no advice to join them.
    const adding = await refused(change({ message: 50, add: ['C'] }));
    expect(adding).toContain(`A change of this checklist is already prepared (${String(first.structured!.approval_id)}). Confirm or reject it with tg_confirm first.`);
    expect(adding).not.toContain('One request takes');
    // Another checklist of the same chat has its own change.
    checklist(51, ['A']);
    expect((await change({ message: 51, done: [1] })).isError).toBe(false);
  });

  it('stops at confirmation when an item changed, and sends nothing for items marked meanwhile', async () => {
    checklist(50, ['A', 'B']);
    const reply = await change({ message: 50, done: [1] });
    todoOf(50).todo.list[0]!.title = text('A, renamed');
    expect(await refused(confirm(reply))).toContain('Item 1 of the checklist is gone or changed since the preview. Nothing was changed.');
    expect(callsOf('messages.ToggleTodoCompleted')).toHaveLength(0);

    checklist(51, ['A', 'B']);
    const second = await change({ message: 51, done: [2] });
    todoOf(51).completions = [new Api.TodoCompletion({ id: 2, completedBy: new Api.PeerUser({ userId: bigInt(OTHER) }), date: 1 })];
    const done = await confirm(second);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('Every item was in that state already, so nothing was sent to Telegram.');
    expect(callsOf('messages.ToggleTodoCompleted')).toHaveLength(0);
  });

  it('stops at confirmation when the profile lost the chat', async () => {
    checklist(50, ['A']);
    const reply = await change({ message: 50, done: [1] });
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: '-1000000000600', effect: 'deny' });
    expect((await confirm(reply)).isError).toBe(true);
    expect(callsOf('messages.ToggleTodoCompleted')).toHaveLength(0);
  });

  it('stops when the profile loses the chat while the checklist is read at confirmation', async () => {
    checklist(50, ['A']);
    const reply = await change({ message: 50, done: [1] });
    gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => {
      gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: '-1000000000600', effect: 'deny' });
      return { messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [group()], users: [] };
    });
    expect(await refused(confirm(reply))).toContain('deny list');
    expect(callsOf('messages.ToggleTodoCompleted')).toHaveLength(0);
  });

  it('needs the right to read the chat, which a private chat open for sending only does not give', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'send');
    checklist(70, ['A']);
    expect(await refused(change({ message: 70, done: [1] }, '@ann_user'))).toContain('Private chats are open for sending only');
    expect(callsOf('messages.GetMessages')).toHaveLength(0);
  });

  it('takes items marked by someone between the reading and the request as done, and explains other refusals of Telegram', async () => {
    checklist(50, ['A', 'B']);
    gw.tg.on('messages.ToggleTodoCompleted', (req: { msgId: number; completed: number[] }) => {
      todoOf(req.msgId).completions = req.completed.map(id => new Api.TodoCompletion({ id, completedBy: new Api.PeerUser({ userId: bigInt(OTHER) }), date: 1 }));
      throw new GatewayError('INVALID_ARGUMENT', 'MESSAGE_NOT_MODIFIED', { telegramCode: 'MESSAGE_NOT_MODIFIED' });
    });
    const done = await confirm(await change({ message: 50, done: [1] }));
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('marked done: item 1. Read back: 1 of 2 items done.');

    gw.tg.on('messages.ToggleTodoCompleted', () => { throw new GatewayError('WRITE_FORBIDDEN', 'PREMIUM_ACCOUNT_REQUIRED', { telegramCode: 'PREMIUM_ACCOUNT_REQUIRED' }); });
    expect(await refused(confirm(await change({ message: 50, done: [2] }))))
      .toContain('Only an account with Telegram Premium marks items of a checklist, adds to it or edits it. (Telegram: PREMIUM_ACCOUNT_REQUIRED)');
  });

  it('takes no content', async () => {
    checklist(50, ['A']);
    expect(await refused(agent.call('tg_send', { op: 'checklist', chat: '@fixture_group', content: 'x', request_json: json({ message: 50, done: [1] }) })))
      .toContain('op=checklist takes no content');
  });

  it('names items where they stand at confirmation, and stops when the checklist was edited into another one', async () => {
    checklist(50, ['A', 'B', 'C']);
    const reply = await change({ message: 50, done: [3] });
    todoOf(50).todo.list.shift();
    expect((await confirm(reply)).text).toContain('marked done: item 2. Read back: 1 of 2 items done.');

    checklist(51, ['A']);
    const edited = await change({ message: 51, done: [1] });
    todoOf(51).todo.title = text('Payroll');
    expect(await refused(confirm(edited))).toContain('The checklist of message 51 was edited since the preview: its title is "Payroll" now. Nothing was changed.');
    expect(callsOf('messages.ToggleTodoCompleted')).toHaveLength(1);
  });

  it('checks Premium, the right to write and a writable profile again at confirmation', async () => {
    checklist(50, ['A']);
    const internals = changes().deps;
    const { chat, profileCanWrite } = internals;
    const reply = await change({ message: 50, done: [1] });
    premium = false;
    expect(await refused(confirm(reply))).toContain('Only an account with Telegram Premium marks items of a checklist, and this one has none now. Nothing was changed.');
    premium = true;
    const write = await change({ message: 50, done: [1] });
    internals.chat = (...args: any[]) => { if (args[3] === 'write') throw new GatewayError('ACCESS_DENIED', 'No write right.'); return chat(...args); };
    expect(await refused(confirm(write))).toContain('No write right.');
    internals.chat = chat;
    const readOnly = await change({ message: 50, done: [1] });
    internals.profileCanWrite = () => false;
    expect(await refused(confirm(readOnly))).toContain('This profile is read-only.');
    expect(await refused(change({ message: 50, done: [1] }))).toContain('This profile is read-only.');
    internals.profileCanWrite = profileCanWrite;
    expect(callsOf('messages.ToggleTodoCompleted')).toHaveLength(0);
  });

  it('refuses a channel, takes the link of the message as "chat", and names the schedule queue when the message is not found', async () => {
    expect(await refused(change({ message: 50, done: [1] }, '@fixture_channel'))).toContain('A channel holds no checklist. A checklist under a post stands in the discussion group of the channel');
    expect(await refused(change({ message: 50, done: [1] }, 'https://t.me/fixture_group/77'))).toContain('"chat" links to message 77, and request_json "message" is 50: pass one.');
    expect(await refused(change({ done: [1] }))).toContain('op=checklist needs the message: "chat" as its t.me link, or request_json "message"');
    // Reads print the link of a message: it names the checklist with no "message".
    checklist(50, ['A', 'B']);
    const linked = await change({ done: [1] }, 'https://t.me/fixture_group/50');
    expect(linked.isError, linked.text).toBe(false);
    expect(linked.structured).toMatchObject({ message_id: 50 });
    // The keys of the change are taken as arguments of their own as well.
    expect((await agent.call('tg_send', { op: 'checklist', chat: 'https://t.me/fixture_group/50', done: [2] })).text).toContain('A change of this checklist is already prepared');
    expect(await refused(change({ message: 50, done: [1] }))).toContain('A change of this checklist is already prepared');
    // tg_edit_post names the call that changes a checklist.
    const edited = await agent.call('tg_edit_post', { link: 'https://t.me/fixture_group/50', text: 'Other words' });
    expect(edited.isError).toBe(true);
    expect(edited.text).toContain('A checklist is changed by tg_send op=checklist: "chat" as the link of the message');
    expect(await refused(change({ message: 99, done: [1] }))).toContain('op=checklist changes published messages; a checklist in the schedule queue is changed once it is published.');
  });

  it('answers tg_confirm with the fields of the result for a program that asked for them', async () => {
    checklist(50, ['A', 'B', 'C']);
    const done = await confirm(await change({ message: 50, done: [1, 2] }));
    expect(done.structured).toMatchObject({ operation: 'checklist', contract_version: 1, state: 'executed', message_id: 50, verified: true, done: 2, items: 3 });
    // Asked again, it answers with the recorded outcome in the same form.
    const again = await change({ message: 50, done: [3] });
    await confirm(again);
    expect((await confirm(again)).structured).toMatchObject({ operation: 'checklist', state: 'executed', done: 3, items: 3 });
  });

  it('says when the result does not read back as approved', async () => {
    checklist(50, ['A', 'B']);
    gw.tg.on('messages.ToggleTodoCompleted', () => ({ className: 'Updates', updates: [], chats: [], users: [] }));
    const done = await confirm(await change({ message: 50, done: [1] }));
    expect(done.text).toContain('but item 1 does not read back in the approved state. Read the checklist with tg_get_message; do not repeat the request blindly.');
  });
});

describe('op=checklist adds items', () => {
  it('previews the new items as they will be numbered, then adds them after the highest ID and reads them back', async () => {
    checklist(50, ['A', 'B'], { ids: [1, 9], done: [1] });
    const reply = await change({ message: 50, add: ['C', ' D '] });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Add items to the checklist "Before the release" in message 50');
    expect(reply.text).toContain('New items, numbered as they will stand: 3. "C"  4. "D"');
    expect(callsOf('messages.AppendTodoList')).toHaveLength(0);
    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('Checklist in https://t.me/fixture_group/50: 2 items added as item 3 and 4. Read back: 4 items, 1 done.');
    const call = gw.tg.last('messages.AppendTodoList').request as { msgId: number; list: Api.TodoItem[] };
    expect(call.list.map(item => [item.id, item.title.text, item.title.entities.length])).toEqual([[10, 'C', 0], [11, 'D', 0]]);
  });

  it('is held to the limits of the account, also when items were added meanwhile', async () => {
    checklist(50, ['1', '2', '3', '4']);
    expect(await refused(change({ message: 50, add: ['5', '6'] }))).toContain('A checklist holds up to 5 items; this one has 4, so up to 1 can be added, and the request adds 2.');
    expect(await refused(change({ message: 50, add: ['x'.repeat(21)] }))).toContain('request_json.add.0 is 21 characters; an item of a checklist is up to 20.');
    expect(await refused(change({ message: 50, add: ['line\nbreak'] }))).toContain('request_json.add.0 is one line');
    const reply = await change({ message: 50, add: ['5'] });
    // Telegram lowered the limit between the preview and the confirmation.
    config = [{ key: 'todo_items_max', value: 4 }, { key: 'todo_title_length_max', value: 40 }, { key: 'todo_item_length_max', value: 20 }];
    expect(await refused(confirm(reply))).toContain('A checklist holds up to 4 items; this one has 4, so up to 0 can be added, and the request adds 1. Nothing was changed.');
    expect(callsOf('messages.AppendTodoList')).toHaveLength(0);
  });

  it('adds nothing when the checklist changed since the preview: items added, removed or renamed, or another title', async () => {
    const stale = async (edit: () => void): Promise<string> => {
      checklist(50, ['A', 'B'], { othersCanAdd: true });
      const reply = await change({ message: 50, add: ['C'] });
      edit();
      return refused(confirm(reply));
    };
    const moved = 'Items of the checklist of message 50 were added, removed or changed since the preview, so the new items would not stand where it numbered them. Nothing was changed.';
    expect(await stale(() => todoOf(50).todo.list.push(new Api.TodoItem({ id: 3, title: text('by Ann') })))).toContain(moved);
    expect(await stale(() => todoOf(50).todo.list.shift())).toContain(moved);
    expect(await stale(() => { todoOf(50).todo.list[1]!.title = text('B, renamed'); })).toContain(moved);
    expect(await stale(() => { todoOf(50).todo.title = text('Payroll'); }))
      .toContain('The checklist of message 50 was edited since the preview: its title is "Payroll" now. Nothing was changed.');
    expect(callsOf('messages.AppendTodoList')).toHaveLength(0);
  });

  it('says what the preview of new items does not show: invisible characters, formatting, edge whitespace and items the checklist holds', async () => {
    checklist(50, ['Buy milk']);
    expect(await refused(change({ message: 50, add: ['`code`'] }))).toContain('request_json.add.0: a checklist keeps bold');
    const reply = await change({ message: 50, add: ['Pay\u200B Bob\u{E0041}', '**Call** Ann', ' buy MILK ', 'Call Bob'] });
    expect(reply.text).toContain('Note: In new item 2: Invisible characters are kept as written: U+200B x1, U+E0041 x1.');
    expect(reply.text).toContain('3. "<b>Call</b> Ann" (formatting as HTML tags)');
    expect(reply.text).toContain('Note: Whitespace at the start or end of new item 4 was dropped.');
    expect(reply.text).toContain('Note: New item 4 is written like item 1, which the checklist holds already.');
    expect(reply.text).not.toContain('New item 5 is written like');
  });

  it('explains a refusal of Telegram', async () => {
    checklist(50, ['A']);
    gw.tg.on('messages.AppendTodoList', () => { throw new GatewayError('INVALID_ARGUMENT', 'TODO_ITEM_DUPLICATE', { telegramCode: 'TODO_ITEM_DUPLICATE' }); });
    expect(await refused(confirm(await change({ message: 50, add: ['B'] })))).toContain('Items were added to the checklist meanwhile. Read it again and prepare the request again. (Telegram: TODO_ITEM_DUPLICATE)');
  });

  it('says when a new item does not read back as approved', async () => {
    checklist(50, ['A']);
    gw.tg.on('messages.AppendTodoList', (req: { msgId: number; list: Api.TodoItem[] }) => {
      todoOf(req.msgId).todo.list.push(...req.list.map(item => new Api.TodoItem({ id: item.id, title: text(item.title.text + '!') })));
      return { className: 'Updates', updates: [], chats: [], users: [] };
    });
    const done = await confirm(await change({ message: 50, add: ['B'] }));
    expect(done.text).toContain('but 1 of the new items do not read back as approved. Read the checklist with tg_get_message; do not repeat the request blindly.');
  });
});

describe('op=checklist edits a checklist of its author', () => {
  beforeEach(() => {
    // Telegram takes the whole checklist in place of the old one, as the test group showed: items kept keep their marks.
    gw.tg.on('messages.EditMessage', (req: { id: number; media: Api.InputMediaTodo }) => {
      const post = posts.get(req.id)!;
      const media = storedSpecial(req.media, Math.floor(clock / 1000)) as Api.MessageMediaToDo;
      const kept = new Set(media.todo.list.map(item => item.id));
      post.media = new Api.MessageMediaToDo({ todo: media.todo, completions: ((post.media as Api.MessageMediaToDo).completions ?? []).filter(done => kept.has(done.id)) });
      post.editDate = Math.floor(clock / 1000);
      return { className: 'Updates', updates: [], chats: [], users: [] };
    });
  });
  const edited = () => gw.tg.last('messages.EditMessage').request as { id: number; media: Api.InputMediaTodo };

  it('changes the title, the words of items and the rights, removes items, and keeps the IDs and marks of the rest', async () => {
    checklist(50, ['A', 'B', 'C', 'D'], { done: [1, 3] });
    const reply = await change({ message: 50, title: 'New **plan**', edit: { 2: 'B, _later_' }, remove: [3], others_can_mark: true });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Edit the checklist "Before the release" in message 50');
    expect(reply.text).toContain('Title: "Before the release" becomes "New <b>plan</b>" (formatting as HTML tags)');
    expect(reply.text).toContain('Item 2: "B" becomes "B, <i>later</i>" (formatting as HTML tags)');
    expect(reply.text).toContain('Remove item 3: "C", which is done');
    expect(reply.text).toContain('Others may mark items from now on.');
    expect(callsOf('messages.EditMessage')).toHaveLength(0);
    // A second edit while this one waits: one request takes every edit.
    expect(await refused(change({ message: 50, remove: [4] }))).toContain('One request takes "title", "edit", "remove" and the rights together: to change more at once, reject it and prepare them as one.');
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ operation: 'checklist', state: 'executed', verified: true, done: 1, items: 3 });
    expect(done.text).toContain('edited. Read back: 3 items, 1 done.');
    const todo = edited().media.todo;
    expect(edited().id).toBe(50);
    expect(todo.list.map(item => [item.id, item.title.text])).toEqual([[1, 'A'], [2, 'B, later'], [4, 'D']]);
    expect(todo.title).toMatchObject({ text: 'New plan', entities: [{ className: 'MessageEntityBold', offset: 4, length: 4 }] });
    expect(todo.list[1]!.title.entities.map(entity => entity.className)).toEqual(['MessageEntityItalic']);
    expect(todo.othersCanComplete).toBe(true);
    expect(todo.othersCanAppend).toBeUndefined();
    expect(gw.tg.last('messages.EditMessage').options).toMatchObject({ write: true, singleAttempt: true });
  });

  it('refuses before approval an edit of someone else, of a place that is not there, of nothing, or of every item', async () => {
    checklist(50, ['A', 'B'], { othersCanAdd: true, othersCanMark: true });
    for (const [request, text] of [
      [{ message: 50, edit: { 3: 'C' } }, 'request_json.edit.3 names item 3; the checklist of message 50 has 2 items, numbered from 1.'],
      [{ message: 50, remove: [1, 2] }, 'A checklist keeps at least one item.'],
      [{ message: 50, title: 'Before the release' }, 'The title reads like that already.'],
      [{ message: 50, edit: { 1: 'A' } }, 'Item 1 reads like that already.'],
      [{ message: 50, others_can_add: true }, 'Others may add items already.'],
      [{ message: 50, edit: { 1: 'X' }, remove: [1] }, 'request_json names item 1 twice.'],
      [{ message: 50, title: 'T', done: [1] }, 'request_json does more than one of marking items, adding items and editing the checklist'],
      [{ message: 50, title: 'See [this](https://example.com)' }, 'request_json.title: a checklist keeps bold'],
      [{ message: 50, edit: { 1: 'x'.repeat(21) } }, 'request_json.edit.1 is 21 characters; an item of a checklist is up to 20.'],
      [{ message: 50, title: 'T'.repeat(41) }, 'The title of a checklist is 1 to 40 characters'],
      [{ message: 50, edit: { 0: 'X' } }, 'request_json.edit'],
    ] as Array<[Record<string, unknown>, string]>) expect(await refused(change(request)), JSON.stringify(request)).toContain(text);
    checklist(51, ['A'], { out: false, othersCanAdd: true, othersCanMark: true });
    expect(await refused(change({ message: 51, title: 'Mine now' }))).toContain('This checklist was sent by someone else: only its author edits its title, items and rights.');
    expect(callsOf('messages.EditMessage')).toHaveLength(0);
  });

  it('leaves ranges Telegram finds on its own out, shows hidden characters as escapes, refuses a forward, and checks the formatting of added items', async () => {
    // Telegram marks an address in an item on its own: that is no formatting the edit sends or compares.
    checklist(50, ['see example.com', 'B']);
    todoOf(50).todo.list[0]!.title = new Api.TextWithEntities({ text: 'see example.com', entities: [new Api.MessageEntityUrl({ offset: 4, length: 11 })] });
    expect(await refused(change({ message: 50, edit: { 1: 'see example.com' } }))).toContain('Item 1 reads like that already.');
    const reworded = await change({ message: 50, edit: { 2: 'C' } });
    const done = await confirm(reworded);
    expect(done.structured, done.text).toMatchObject({ verified: true });
    expect(edited().media.todo.list[0]!.title.entities).toEqual([]);

    // A member who may add items wrote one that turns text around: the preview shows it as an escape, as JSON reads it.
    checklist(52, ['A\u202Eb', 'B'], { othersCanAdd: true });
    expect((await change({ message: 52, remove: [1] })).text).toContain('Remove item 1: "A\\u202eb"');

    checklist(53, ['A', 'B']);
    posts.get(53)!.fwdFrom = new Api.MessageFwdHeader({ date: 1 });
    expect(await refused(change({ message: 53, title: 'Mine' }))).toContain('This checklist was forwarded: Telegram edits a checklist only in the message its author sent.');

    // An added item that loses its formatting on the way is not the approved one.
    checklist(54, ['A'], { othersCanAdd: true });
    gw.tg.on('messages.AppendTodoList', (req: { msgId: number; list: Api.TodoItem[] }) => {
      todoOf(req.msgId).todo.list.push(...req.list.map(item => new Api.TodoItem({ id: item.id, title: text(item.title.text) })));
      return { className: 'Updates', updates: [], chats: [], users: [] };
    });
    const added = await confirm(await change({ message: 54, add: ['**Bold** step'] }));
    expect(added.structured, added.text).toMatchObject({ verified: false });
    expect(callsOf('messages.EditMessage')).toHaveLength(1);
  });

  it('changes nothing when the checklist changed after the preview, and names an edit that does not read back', async () => {
    checklist(50, ['A', 'B'], { othersCanAdd: true });
    const reply = await change({ message: 50, remove: [2] });
    todoOf(50).todo.list.push(new Api.TodoItem({ id: 3, title: text('by Ann') }));
    expect(await refused(confirm(reply))).toContain('The checklist of message 50 was changed since the preview');
    expect(callsOf('messages.EditMessage')).toHaveLength(0);

    // Telegram finds the checklist edited as approved already, from a request it took before an answer was lost: that is the approved edit.
    checklist(55, ['A', 'B']);
    const twice = await change({ message: 55, edit: { 2: 'C' } });
    gw.tg.on('messages.EditMessage', (req: { id: number; media: Api.InputMediaTodo }) => {
      todoOf(req.id).todo = (storedSpecial(req.media, 0) as Api.MessageMediaToDo).todo;
      throw new GatewayError('INVALID_ARGUMENT', 'MESSAGE_NOT_MODIFIED', { telegramCode: 'MESSAGE_NOT_MODIFIED' });
    });
    expect((await confirm(twice)).structured).toMatchObject({ verified: true, items: 2 });

    checklist(60, ['A', 'B']);
    const lost = await change({ message: 60, edit: { 2: 'C' } });
    gw.tg.on('messages.EditMessage', () => ({ className: 'Updates', updates: [], chats: [], users: [] }));
    const done = await confirm(lost);
    expect(done.structured, done.text).toMatchObject({ verified: false });
    expect(done.text).toContain('does not read back as approved');
  });
});

describe('reading a checklist', () => {
  it('shows the title and counts in brief mode and every item with who marked it in full mode', async () => {
    checklist(50, ['Freeze the branch', 'Run\nthe tests'], { done: [1], othersCanMark: true, title: 'Before the release' });
    gw.tg.on('messages.GetHistory', () => ({ messages: [posts.get(50)!], chats: [group()], users: [rawUser(OTHER, { username: 'ann_user', firstName: 'Ann' })] }));
    const brief = await agent.call('tg_read_history', { chat: '@fixture_group', limit: 1 });
    expect(brief.text).toContain('[checklist, 1 of 2 done]');
    expect(brief.text).toMatch(/\n> Before the release/);

    const full = await agent.call('tg_get_message', { chat: '@fixture_group', id: 50 });
    expect(full.text).toMatch(/<<<TG:[0-9a-f]+\nBefore the release\n1\. \[x\] Freeze the branch\n2\. \[ \] Run the tests\nTG:[0-9a-f]+>>>/);
    expect(full.text).toContain('checklist: others may mark items, only its author may add items; done: 1 by @ann_user 2026-12-03 11:59');
  });
});

describe('reading a large checklist and who marked it', () => {
  it('shows every item of the largest checklist Telegram allows in tg_get_message, and names that cannot fake an entry', async () => {
    const items = Array.from({ length: 30 }, (_item, index) => `${String(index + 1).padStart(2, '0')} ${'x'.repeat(197)}`);
    checklist(50, items, { done: [30], title: 't'.repeat(255) });
    const full = await agent.call('tg_get_message', { chat: '@fixture_group', id: 50 });
    expect(full.text).toContain(`30. [x] 30 ${'x'.repeat(197)}`);
    expect(full.text).not.toContain('text cut at');

    checklist(51, ['A', 'B'], { done: [1, 2], by: new Api.PeerChannel({ channelId: bigInt(GROUP) }) });
    expect((await agent.call('tg_get_message', { chat: '@fixture_group', id: 51 })).text).toContain('done: 1 by @fixture_group');

    gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])),
      chats: [group()], users: [rawUser(OTHER, { firstName: 'x | 2 by @boss' })] }));
    checklist(52, ['A', 'B'], { done: [1] });
    const named = (await agent.call('tg_get_message', { chat: '@fixture_group', id: 52 })).text;
    expect(named).not.toContain('| 2 by @boss');
    expect(named).toContain('done: 1 by "x \u00a6 2 by @boss" (id 42)');
  });
});

describe('a private chat', () => {
  it('takes a checklist when the owner opened private messages', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
    const reply = await prepare({ checklist: { items: ['A'] } }, 'For Ann', '@ann_user');
    expect(reply.isError, reply.text).toBe(false);
  });

  it('marks an item of a checklist there, read and written through the private chat', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
    checklist(70, ['A', 'B'], { peer: new Api.PeerUser({ userId: bigInt(OTHER) }), out: false, othersCanMark: true });
    const done = await confirm(await change({ message: 70, done: [2] }, '@ann_user'));
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('marked done: item 2. Read back: 1 of 2 items done.');
    expect(gw.tg.last('messages.ToggleTodoCompleted').request).toMatchObject({ msgId: 70, completed: [2], peer: { className: 'InputPeerUser' } });
  });
});
