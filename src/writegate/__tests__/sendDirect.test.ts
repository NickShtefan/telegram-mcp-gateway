import { createHash } from 'node:crypto';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { rawChannel, rawUser } from '../../__tests__/helpers/fakeTg.js';
import { forwardedMessage } from '../../__tests__/helpers/forwarded.js';
import { png } from '../../__tests__/helpers/mediaFiles.js';
import { storedSpecial } from '../../__tests__/helpers/specialMedia.js';
import { GatewayError } from '../../core/errors.js';
import { encodeCursor } from '../../mcp/cursor.js';
import { writePrivateMode } from '../../policy/scopes.js';

/** The channel, the supergroup of its direct messages, another such supergroup, a channel without them and a group to forward from. */
const CHANNEL = 500;
const MONO = 510;
const OTHER_MONO = 511;
const PLAIN = 520;
const SOURCE = 600;
const ANN = 42;
const BOB = 43;
const SELF = 1001;
const key = (id: number) => `-100${String(id).padStart(10, '0')}`;
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 11, 3, 12, 0, 0);

let gw: TestGateway;
let agent: TestClient;
let clock: number;
/** What Telegram shows the account of the channel: whether it takes direct messages, where, at what price, and who manages them. */
let open: boolean;
let linked: number | null;
let stars: number;
let manages: boolean;
/** The account created the channel, which manages its direct messages without an admin right. */
let creator: boolean;
/** Where Telegram shows the price: on the channel, in its full record or on the supergroup of the direct messages. */
let priceOn: 'channel' | 'full' | 'monoforum';
/** Readers who have a thread in the direct messages. */
let threads: Set<number>;
let chats: Map<number, Map<number, Api.Message>>;
let nextId: number;
/** Changes what Telegram stores for the next accepted request. */
let alter: (message: Api.Message) => void;
/** Runs while a file is uploaded. */
let duringUpload: () => void;

const channel = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel', broadcastMessagesAllowed: open,
  ...(linked !== null ? { linkedMonoforumId: BigInt(linked) } : {}), ...(stars > 0 && priceOn === 'channel' ? { sendPaidMessagesStars: BigInt(stars) } : {}),
  ...(creator ? { creator: true } : {}), ...(manages ? { adminRights: { className: 'ChatAdminRights', postMessages: true, manageDirectMessages: true } } : {}) });
const mono = (id = MONO) => rawChannel(id, { broadcast: false, megagroup: true, monoforum: true, linkedMonoforumId: BigInt(CHANNEL), title: 'Fixture Channel',
  ...(stars > 0 && priceOn === 'monoforum' ? { sendPaidMessagesStars: BigInt(stars) } : {}) });
const plain = () => rawChannel(PLAIN, { username: 'plain_channel', title: 'Plain' });
const source = () => rawChannel(SOURCE, { broadcast: false, megagroup: true, username: 'source_group', title: 'Source' });
const ann = () => rawUser(ANN, { username: 'ann_user', firstName: 'Ann' });
const bob = () => rawUser(BOB, { username: 'bob_user', firstName: 'Bob' });
const json = (value: unknown) => JSON.stringify(value);
const user = (id: number) => new Api.PeerUser({ userId: bigInt(id) });
const shown = (id: number) => (id === CHANNEL ? channel() : id === PLAIN ? plain() : id === SOURCE ? source() : mono(id));
const sends = () => ['messages.SendMessage', 'messages.SendMedia', 'messages.SendMultiMedia', 'messages.ForwardMessages'].flatMap(name => gw.tg.callsOf(name));

/** A message of the direct messages, in the thread of `reader`. */
function store(id: number, reader: number, extra: Record<string, unknown> = {}): void {
  const message = new Api.Message({ id, peerId: new Api.PeerChannel({ channelId: bigInt(MONO) }), date: Math.floor(START / 1000) - 60, message: `message ${id}`, fromId: user(reader), ...extra } as never);
  (message as unknown as { savedPeerId: Api.TypePeer }).savedPeerId = user(reader);
  chats.get(MONO)!.set(id, message);
}

/** What Telegram stores for a request: an answer names the thread of its reader and is signed with the channel. */
function stored(req: any, made: Partial<Api.Message> & { id: number }): Api.Message {
  const reply = req.replyTo;
  const reader = reply?.monoforumPeerId ? Number(String(reply.monoforumPeerId.userId)) : null;
  const message = new Api.Message({ peerId: new Api.PeerChannel({ channelId: bigInt(MONO) }), date: Math.floor(clock / 1000), out: true,
    fromId: reader !== null ? new Api.PeerChannel({ channelId: bigInt(CHANNEL) }) : user(SELF),
    replyTo: reply?.className === 'InputReplyToMessage' ? new Api.MessageReplyHeader({ replyToMsgId: reply.replyToMsgId }) : undefined, ...made } as never);
  (message as unknown as { savedPeerId: Api.TypePeer }).savedPeerId = user(reader ?? SELF);
  alter(message);
  chats.get(MONO)!.set(message.id, message);
  return message;
}

function deliver(req: any) {
  const message = stored(req, { id: nextId++, message: req.message ?? '', entities: req.entities ?? [], ...(req.media ? { media: storedSpecial(req.media, Math.floor(clock / 1000)) ?? new Api.MessageMediaPhoto({ photo: new Api.Photo({ id: bigInt(9), accessHash: bigInt(1), fileReference: Buffer.alloc(0), date: 1, sizes: [], dcId: 2 }) }) } : {}) });
  return { className: 'Updates', chats: [], users: [], updates: [{ className: 'UpdateMessageID', id: message.id, randomId: req.randomId }, { className: 'UpdateNewChannelMessage', message }] };
}

function forward(req: any) {
  const updates: unknown[] = [];
  (req.id as number[]).forEach((id, index) => {
    const original = chats.get(SOURCE)!.get(id)!;
    const copy = forwardedMessage(original, req, { id: nextId++, peerId: new Api.PeerChannel({ channelId: bigInt(MONO) }), now: Math.floor(clock / 1000), origin: new Api.PeerChannel({ channelId: bigInt(SOURCE) }), sender: user(SELF) });
    const message = stored(req, { id: copy.id, message: copy.message, entities: copy.entities, fwdFrom: copy.fwdFrom });
    updates.push({ className: 'UpdateMessageID', id: message.id, randomId: req.randomId[index] }, { className: 'UpdateNewChannelMessage', message });
  });
  return { className: 'Updates', chats: [], users: [], updates };
}

const dialog = (reader: number, top: number, unread = 0) => ({ className: 'MonoForumDialog', peer: { className: 'PeerUser', userId: BigInt(reader) }, topMessage: top, readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: unread, unreadReactionsCount: 0 });

beforeEach(async () => {
  clock = START;
  open = true;
  linked = MONO;
  stars = 0;
  manages = true;
  creator = false;
  priceOn = 'channel';
  threads = new Set([ANN, BOB]);
  chats = new Map([[MONO, new Map()], [SOURCE, new Map()]]);
  nextId = 7000;
  alter = () => undefined;
  duringUpload = () => undefined;
  gw = makeTestGateway({ now: () => clock });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
  gw.tg.on('contacts.ResolveUsername', (req: { username: string }) => {
    if (req.username === 'ann_user') return { peer: { className: 'PeerUser', userId: BigInt(ANN) }, chats: [], users: [ann()] };
    if (req.username === 'bob_user') return { peer: { className: 'PeerUser', userId: BigInt(BOB) }, chats: [], users: [bob()] };
    const id = req.username === 'plain_channel' ? PLAIN : req.username === 'source_group' ? SOURCE : CHANNEL;
    return { peer: { className: 'PeerChannel', channelId: BigInt(id) }, chats: [shown(id)], users: [] };
  });
  gw.tg.on('channels.GetFullChannel', (req: { channel: { channelId: unknown } }) => {
    const id = Number(String(req.channel.channelId));
    return { fullChat: { className: 'ChannelFull', id: BigInt(id), ...(stars > 0 && priceOn === 'full' ? { sendPaidMessagesStars: BigInt(stars) } : {}) },
      chats: id === CHANNEL ? [channel(), ...(linked !== null ? [mono(linked)] : [])] : [shown(id)], users: [] };
  });
  gw.tg.on('channels.GetChannels', (req: { id: Array<{ channelId: unknown }> }) => ({ chats: req.id.map(item => shown(Number(String(item.channelId)))), users: [] }));
  gw.tg.on('messages.GetSavedDialogsByID', (req: { ids: Array<{ userId?: unknown }> }) => ({ className: 'messages.SavedDialogs',
    dialogs: req.ids.map(peer => Number(String(peer.userId))).filter(id => threads.has(id)).map(id => dialog(id, 1)), messages: [], chats: [], users: [ann(), bob()] }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject', value: [] } }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(SELF), premium: false }]);
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('messages.SendMessage', req => deliver(req));
  gw.tg.on('messages.SendMedia', req => deliver(req));
  gw.tg.on('messages.ForwardMessages', req => forward(req));
  gw.tg.on('upload.SaveFilePart', () => { duringUpload(); return true; });
  gw.tg.on('messages.UploadMedia', () => new Api.MessageMediaPhoto({ photo: new Api.Photo({ id: bigInt(nextId + 900), accessHash: bigInt(1), fileReference: Buffer.alloc(0), date: 1, sizes: [], dcId: 2 }) }));
  gw.tg.on('messages.SendMultiMedia', (req: any) => {
    const updates: unknown[] = [];
    for (const item of req.multiMedia) {
      const media = new Api.MessageMediaPhoto({ photo: new Api.Photo({ id: item.media.id.id, accessHash: bigInt(1), fileReference: Buffer.alloc(0), date: 1, sizes: [], dcId: 2 }) });
      const message = stored(req, { id: nextId++, message: item.message ?? '', entities: item.entities ?? [], groupedId: bigInt(77), media } as never);
      updates.push({ className: 'UpdateMessageID', id: message.id, randomId: item.randomId }, { className: 'UpdateNewChannelMessage', message });
    }
    return { className: 'Updates', chats: [], users: [], updates };
  });
  gw.tg.on('channels.GetMessages', (req: { channel: { channelId: unknown }; id: Array<{ id: number }> }) => {
    const held = chats.get(Number(String(req.channel.channelId))) ?? new Map();
    return { messages: req.id.flatMap(item => (held.has(item.id) ? [held.get(item.id)!] : [])), chats: [channel(), mono(), source()], users: [ann(), bob()] };
  });
  store(100, ANN, { message: 'Hello, channel!' });
  store(101, BOB, { message: 'Bob writes too.' });
  chats.get(SOURCE)!.set(120, new Api.Message({ id: 120, peerId: new Api.PeerChannel({ channelId: bigInt(SOURCE) }), date: Math.floor(START / 1000) - 3600, message: 'Release 1.2 is out', fromId: user(BOB) }));
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
  vi.restoreAllMocks();
});

const prepare = (content: string | undefined, request: Record<string, unknown>, chat = '@fixture_channel') =>
  agent.call('tg_send', { op: 'prepare', chat, ...(content !== undefined ? { content } : {}), request_json: json(request) });
const confirm = (reply: ToolReply) => agent.call('tg_confirm', { approval_id: reply.structured!.approval_id });
const refusal = async (request: Record<string, unknown>, chat = '@fixture_channel', content: string | undefined = 'Hello'): Promise<string> => {
  const reply = await prepare(content, request, chat);
  expect(reply.isError, json(request) + ' ' + reply.text).toBe(true);
  return reply.text;
};
const sent = (method = 'messages.SendMessage') => gw.tg.last(method).request as { peer: { className: string; channelId?: unknown }; replyTo: any };
const chatOf = (peer: { channelId?: unknown }) => Number(String(peer.channelId));
/** A PNG staged as the upload helper would: declared, sent and finalized. */
async function stagedPng(height = 48): Promise<string> {
  const data = png(64, height);
  const assets = gw.services.writeGate.assets;
  const asset = (await assets.begin('user_a', 'agent', { filename: 'chart.png', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') })).record.id;
  await assets.append('user_a', asset, 0, data);
  await assets.finalize('user_a', asset);
  return asset;
}

describe('request keys of direct messages', () => {
  it('refuses what direct messages do not take, before any Telegram call', async () => {
    expect(await refusal({ direct: true, comment_on: 30 })).toContain('request_json.direct sends the message to the direct messages of the channel, and "comment_on"');
    expect(await refusal({ direct: true, topic: 3 })).toContain('request_json.direct sends the message to the direct messages of the channel, and "topic"');
    expect(await refusal({ direct: '@ann_user', reply_to: { chat: '@source_group', id: 120 } })).toContain('In the direct messages of a channel, "reply_to" is the ID of a message of that conversation.');
    expect(await refusal({ direct: '@ann_user', reply_to: { story: 7 } })).toContain('In the direct messages of a channel, "reply_to" is the ID of a message of that conversation.');
    expect(await refusal({ direct: '@ann_user', send_as: '@fixture_channel' })).toContain('In the direct messages of a channel Telegram picks the sender');
    expect(await refusal({ direct: '@ann_user', draft: true })).toMatch(/request_json\.direct/);
    expect(await refusal({ direct: true, schedule: { in: '2h' } })).toContain('This build sends to the direct messages of a channel at once: it schedules none there. Omit "schedule".');
    const forwarded = async (extra: Record<string, unknown>) => (await prepare(undefined, { direct: '@ann_user', forward: { from: '@source_group', ids: [120] }, ...extra })).text;
    expect(await forwarded({ schedule: { in: '2h' } })).toContain('it schedules none there');
    expect(await forwarded({ topic: 3 })).toContain('request_json.direct sends the message to the direct messages of the channel, and "topic"');
    expect(await forwarded({ send_as: '@fixture_channel' })).toContain('Telegram picks the sender');
    for (const written of [false, '', 0, -5, { reader: 'ann' }]) {
      expect(await refusal({ direct: written })).toContain('true to write to the direct messages of the channel as a reader, or the reader whose thread the channel answers');
    }
    expect(gw.tg.callsOf('channels.GetFullChannel')).toHaveLength(0);
    expect(sends()).toHaveLength(0);
  });

  it('explains the route on demand', async () => {
    const routes = await agent.call('tg_send', { op: 'capabilities', request_json: json({ kind: 'routes' }) });
    expect(routes.text).toContain('direct, with the channel in chat: true writes to its direct messages as a reader');
    expect(routes.text).toContain('topic, comment_on and direct exclude each other.');
    expect(gw.tg.calls).toHaveLength(0);
  });
});

describe('a reader writes to the direct messages of a channel', () => {
  beforeEach(() => { manages = false; });

  it('sends to the supergroup of the direct messages as the account, and reads the message back', async () => {
    const reply = await prepare('Hello, channel!', { direct: true });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('To: the direct messages of @fixture_channel');
    expect(sends()).toHaveLength(0);
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    expect(chatOf(sent().peer)).toBe(MONO);
    expect(sent().replyTo).toBeUndefined();
    // The direct messages are looked up when the request is prepared and again at confirmation.
    expect(gw.tg.callsOf('channels.GetFullChannel')).toHaveLength(2);
    expect((await prepare('Hello, channel!', { direct: true })).text).toContain('Nothing new was prepared');
  });

  it('forwards into the own conversation', async () => {
    const reply = await prepare(undefined, { direct: true, forward: { from: '@source_group', ids: [120] } });
    expect(reply.isError, reply.text).toBe(false);
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', differences: [] });
    const request = gw.tg.last('messages.ForwardMessages').request as any;
    expect(chatOf(request.toPeer)).toBe(MONO);
    expect(request.replyTo).toBeUndefined();
  });

  it('answers a message of the own conversation', async () => {
    store(102, SELF, { message: 'My earlier words.' });
    const reply = await prepare('More words.', { direct: true, reply_to: 102 });
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect(sent().replyTo).toMatchObject({ className: 'InputReplyToMessage', replyToMsgId: 102 });
    expect(sent().replyTo.monoforumPeerId).toBeUndefined();
  });

  it('is refused for a channel that takes no direct messages, paid ones, a reader thread and an account that manages them', async () => {
    expect(await refusal({ direct: true }, '@plain_channel')).toContain('This channel takes no direct messages: its admins have not opened them.');
    open = false;
    expect(await refusal({ direct: true })).toContain('This channel takes no direct messages');
    open = true;
    stars = 10;
    // A paid message waits for the owner to allow spending: TG_MCP_STARS_DAY_MAX is 0 by default.
    const unpaid = 'costs 10 Stars, and this gateway spends no Stars: the owner turns that on with TG_MCP_STARS_DAY_MAX';
    expect(await refusal({ direct: true })).toContain(unpaid);
    // The full record of the channel, or the supergroup itself, may carry the price instead.
    priceOn = 'full';
    expect(await refusal({ direct: true })).toContain(unpaid);
    priceOn = 'monoforum';
    expect(await refusal({ direct: true })).toContain(unpaid);
    stars = 0;
    expect(await refusal({ direct: '@ann_user' })).toContain('This account does not manage the direct messages of @fixture_channel');
    manages = true;
    expect(await refusal({ direct: true })).toContain('Name the reader: {"direct":"@reader"} or the user ID. tg_read_history with "direct":"all" lists the threads of readers.');
    // The creator of the channel manages them without the admin right.
    manages = false;
    creator = true;
    expect(await refusal({ direct: true })).toContain('Name the reader: {"direct":"@reader"}');
    expect(await refusal({ direct: true }, '@source_group')).toContain('request_json.direct goes to the direct messages of a channel');
    expect(sends()).toHaveLength(0);
  });

  it('stops at confirmation when the direct messages closed, moved, became paid or came under the account', async () => {
    const closed = await prepare('One.', { direct: true });
    open = false;
    expect((await confirm(closed)).text).toContain('This channel takes no direct messages');
    open = true;
    const moved = await prepare('Two.', { direct: true });
    linked = OTHER_MONO;
    expect((await confirm(moved)).text).toContain('The direct messages of this channel are no longer in the chat the preview showed.');
    linked = MONO;
    const paid = await prepare('Three.', { direct: true });
    stars = 5;
    expect((await confirm(paid)).text).toContain('costs 5 Stars now, 0 when the owner approved it. Nothing was sent. Prepare the request again with "max_stars" to approve the price.');
    stars = 0;
    const managed = await prepare('Four.', { direct: true });
    manages = true;
    expect((await confirm(managed)).text).toContain('The account now manages the direct messages of this channel');
    expect(sends()).toHaveLength(0);
  });
});

describe('a reader pays for the direct messages of a channel', () => {
  const paid = (method: string) => String((gw.tg.last(method).request as { allowPaidStars?: unknown }).allowPaidStars);

  beforeEach(() => {
    manages = false;
    stars = 3;
    gw.config.starsDayMax = 20;
    gw.tg.on('payments.GetStarsStatus', () => ({ className: 'payments.StarsStatus', balance: { className: 'StarsAmount', amount: BigInt(50), nanos: 0 }, chats: [], users: [] }));
  });

  it('pays the price of each message of a text, a photo and an album', async () => {
    expect(await refusal({ direct: true })).toContain('costs 3 Stars (3 in all). Add "max_stars":3 to request_json');
    const text = await prepare('Hello, channel', { direct: true, max_stars: 3 });
    expect(text.text).toContain('Stars: 3 per message to the direct messages of @fixture_channel');
    expect((await confirm(text)).structured).toMatchObject({ state: 'verified', stars: { spent: 3 } });
    expect(paid('messages.SendMessage')).toBe('3');
    const photo = await prepare('A chart', { direct: true, media: await stagedPng(), max_stars: 3 });
    expect((await confirm(photo)).structured).toMatchObject({ state: 'verified', stars: { spent: 3 } });
    expect(paid('messages.SendMedia')).toBe('3');
    const album = await prepare('Two charts', { direct: true, album: [{ media: await stagedPng(50) }, { media: await stagedPng(51) }], max_stars: 6 });
    expect(album.text).toContain('2 messages, 6 in all');
    expect((await confirm(album)).structured).toMatchObject({ state: 'verified', stars: { spent: 6 } });
    expect(paid('messages.SendMultiMedia')).toBe('6');
    expect(gw.services.writeGate.sendStore.starsToday('agent')).toEqual({ settled: 12, reserved: 0, offered: 0 });
  });

  it('stops when the price rose after the approval, and refuses at once while the owner allows no spending', async () => {
    const approved = await prepare('Hello', { direct: true, max_stars: 5 });
    stars = 5;
    expect((await confirm(approved)).text).toContain('A message to the direct messages of this channel costs 5 Stars now, 3 when the owner approved it. Nothing was sent.');
    expect(sends()).toHaveLength(0);
    gw.config.starsDayMax = 0;
    expect(await refusal({ direct: true, max_stars: 5 })).toContain('costs 5 Stars, and this gateway spends no Stars: the owner turns that on with TG_MCP_STARS_DAY_MAX');
    expect(gw.services.writeGate.sendStore.starsToday('agent')).toEqual({ settled: 0, reserved: 0, offered: 0 });
  });
});

describe('an account that manages the direct messages answers a reader', () => {
  it('answers in the thread of the reader as the channel, and reads the answer back there', async () => {
    const reply = await prepare('Thanks for writing!', { direct: '@ann_user' });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('To: the thread of @ann_user');
    expect(reply.text).toContain('in the direct messages of @fixture_channel');
    expect(reply.text).toContain('Telegram signs answers in direct messages with the channel, so the reader sees the channel, not the account.');
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    // Direct messages have no address to give.
    expect(done.text).not.toContain('t.me/');
    expect(chatOf(sent().peer)).toBe(MONO);
    expect(sent().replyTo).toMatchObject({ className: 'InputReplyToMonoForum', monoforumPeerId: { className: 'InputPeerUser' } });
    expect(String(sent().replyTo.monoforumPeerId.userId)).toBe(String(ANN));
    // The thread is looked up when the request is prepared and again at confirmation.
    expect(gw.tg.callsOf('messages.GetSavedDialogsByID')).toHaveLength(2);
    // Another reader is another request.
    expect((await prepare('Thanks for writing!', { direct: '@bob_user' })).structured).toMatchObject({ state: 'prepared' });
  });

  it('answers a message of the thread, and refuses one of another thread', async () => {
    const reply = await prepare('Answering that.', { direct: '@ann_user', reply_to: 100 });
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect(sent().replyTo).toMatchObject({ className: 'InputReplyToMessage', replyToMsgId: 100 });
    expect(String(sent().replyTo.monoforumPeerId.userId)).toBe(String(ANN));
    expect(sent().replyTo.topMsgId).toBeUndefined();
    expect(await refusal({ direct: '@ann_user', reply_to: 101 })).toContain('Message 101 is not in the thread of this reader.');
    expect(await refusal({ direct: '@ann_user', reply_to: 999 })).toContain('Message 999 was not found in the thread of @ann_user');
  });

  it('refuses a reader without a thread, a chat that is no person, and the supergroup named directly', async () => {
    threads.delete(BOB);
    expect(await refusal({ direct: '@bob_user' })).toContain(`@bob_user (user, ID ${BOB}) has no thread in the direct messages of @fixture_channel (channel, ID ${key(CHANNEL)}): the channel answers a reader who wrote to it.`);
    expect(await refusal({ direct: '@source_group' })).toContain('request_json.direct names a reader of the channel: a person');
    expect(await refusal({}, key(MONO))).toContain(`This chat holds the direct messages of a channel (the channel is id ${key(CHANNEL)}). Give the channel as "chat" and add "direct"`);
    // Nor is it a chat to forward from or to answer a message of.
    expect(await refusal({ forward: { from: key(MONO), ids: [100] } }, '@source_group', undefined)).toContain('This chat holds the direct messages of a channel');
    expect(await refusal({ reply_to: { chat: key(MONO), id: 100 } }, '@source_group')).toContain('This chat holds the direct messages of a channel');
    expect(gw.tg.callsOf('channels.GetMessages')).toHaveLength(0);
    expect(sends()).toHaveLength(0);
  });

  it('needs the right to write to the reader as to a private chat, and to read the reader to read the answer back', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'closed');
    expect(await refusal({ direct: '@ann_user' })).toContain('Private chats are closed by default.');
    // Refused before Telegram is asked about the thread.
    expect(gw.tg.callsOf('messages.GetSavedDialogsByID')).toHaveLength(0);
    writePrivateMode(gw.storage, 'user_a', 'agent', 'send');
    expect(await refusal({ direct: '@ann_user', verify: 'required' })).toContain('so the delivered message cannot be read back');
    // Without a word on it, the reader is answered on Telegram's receipt alone, and the preview says so before the owner consents.
    const blind = await prepare('Sent without reading.', { direct: '@ann_user' });
    expect(blind.isError, blind.text).toBe(false);
    expect(blind.text).toContain('no read-back (receipt only)');
    expect((await confirm(blind)).structured).toMatchObject({ state: 'acknowledged_unverified' });
    // Sending to a reader is no right to read the reader: the answered message is not read, so no message of another thread is answered.
    expect(await refusal({ direct: '@ann_user', reply_to: 101, verify: 'receipt_only' })).toContain('so it cannot check that the answered message stands there. Omit "reply_to".');
    expect(gw.tg.callsOf('channels.GetMessages')).toHaveLength(0);
    // A deny on the channel closes its direct messages too.
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: 'fixture_channel', effect: 'deny' });
    expect(await refusal({ direct: '@ann_user', verify: 'receipt_only' })).toContain('This chat is on the deny list set by the owner.');
  });

  it('stops at confirmation when the account lost the right, the thread is gone or the owner closed the channel or the reader', async () => {
    const lost = await prepare('One.', { direct: '@ann_user' });
    manages = false;
    expect((await confirm(lost)).text).toContain('The account no longer manages the direct messages of this channel, so it cannot answer a reader there. Nothing was sent.');
    manages = true;
    const gone = await prepare('Two.', { direct: '@ann_user' });
    threads.delete(ANN);
    expect((await confirm(gone)).text).toContain('The thread of this reader is no longer in the direct messages of the channel. Nothing was sent.');
    threads.add(ANN);
    const denied = await prepare('Three.', { direct: '@ann_user' });
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: key(CHANNEL), effect: 'deny' });
    expect((await confirm(denied)).text).toContain('deny list');
    gw.storage.scopes.remove('user_a', 'agent', key(CHANNEL));
    const closed = await prepare('Four.', { direct: '@ann_user' });
    writePrivateMode(gw.storage, 'user_a', 'agent', 'closed');
    expect((await confirm(closed)).text).toContain('Private chats are closed by default.');
    expect(sends()).toHaveLength(0);
  });

  it('reports an answer that Telegram put in another thread, or signed otherwise', async () => {
    alter = message => { (message as unknown as { savedPeerId: Api.TypePeer }).savedPeerId = user(BOB); };
    const elsewhere = await confirm(await prepare('One.', { direct: '@ann_user' }));
    expect(elsewhere.structured, elsewhere.text).toMatchObject({ differences: ['direct'] });
    alter = message => { message.fromId = user(SELF); };
    const signed = await confirm(await prepare('Two.', { direct: '@ann_user' }));
    expect(signed.structured, signed.text).toMatchObject({ differences: ['sender'] });
  });

  it('sends a photo into the thread, and stops when the thread is gone while it uploads', async () => {
    const reply = await prepare('The chart', { direct: '@ann_user', media: await stagedPng() });
    expect(reply.isError, reply.text).toBe(false);
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect(sent('messages.SendMedia').replyTo).toMatchObject({ className: 'InputReplyToMonoForum' });
    const late = await prepare('Another chart', { direct: '@ann_user', media: await stagedPng(49) });
    duringUpload = () => threads.delete(ANN);
    expect((await confirm(late)).text).toContain('The thread of this reader is no longer in the direct messages of the channel.');
    expect(gw.tg.callsOf('messages.SendMedia')).toHaveLength(1);
  });

  it('sends parts into the thread, each naming it', async () => {
    const reply = await prepare(undefined, { direct: '@ann_user', parts: [{ text: 'First.' }, { text: 'Second.', reply_to: { part: 1 } }] });
    expect(reply.isError, reply.text).toBe(false);
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified' });
    const [first, second] = gw.tg.callsOf('messages.SendMessage').map(call => (call.request as any).replyTo);
    expect(first).toMatchObject({ className: 'InputReplyToMonoForum' });
    expect(second).toMatchObject({ className: 'InputReplyToMessage', replyToMsgId: 7000 });
    expect(String(second.monoforumPeerId.userId)).toBe(String(ANN));
    // The thread is looked up again at confirmation for the parts too.
    const late = await prepare(undefined, { direct: '@ann_user', parts: [{ text: 'Third.' }, { text: 'Fourth.' }] });
    threads.delete(ANN);
    expect((await confirm(late)).text).toContain('The thread of this reader is no longer in the direct messages of the channel.');
    expect(gw.tg.callsOf('messages.SendMessage')).toHaveLength(2);
  });

  it('resumes the unsent rest of parts in the same thread', async () => {
    gw.tg.on('messages.SendMessage', (req: any) => {
      if (req.message === 'Second.') throw new GatewayError('FLOOD_WAIT', 'Too many requests.', { telegramCode: 'FLOOD_WAIT_45', retryAfter: 45 });
      return deliver(req);
    });
    const reply = await prepare(undefined, { direct: '@ann_user', parts: [{ text: 'First.' }, { text: 'Second.' }] });
    expect((await confirm(reply)).structured).toMatchObject({ state: 'partial' });
    gw.tg.on('messages.SendMessage', (req: any) => deliver(req));
    const rest = await agent.call('tg_send', { op: 'resume', request_json: json({ intent_id: reply.structured!.intent_id }) });
    expect(rest.isError, rest.text).toBe(false);
    expect(rest.text).toContain('To: the thread of @ann_user');
    expect((await confirm(rest)).structured).toMatchObject({ state: 'verified' });
    expect(sent().replyTo).toMatchObject({ className: 'InputReplyToMonoForum' });
    expect(String(sent().replyTo.monoforumPeerId.userId)).toBe(String(ANN));
  });

  it('takes the reader by handle or by ID as the same request', async () => {
    const first = await prepare('Same answer.', { direct: '@ann_user' });
    const again = await prepare('Same answer.', { direct: ANN });
    expect(again.structured?.intent_id).toBe(first.structured?.intent_id);
    expect(again.text).toContain('Nothing new was prepared');
    expect((await prepare('Same answer.', { direct: '@bob_user' })).structured?.intent_id).not.toBe(first.structured?.intent_id);
  });

  it('sends an album and a poll into the thread', async () => {
    const album = await prepare('Two charts', { direct: '@ann_user', album: [{ media: await stagedPng() }, { media: await stagedPng(49) }] });
    expect(album.isError, album.text).toBe(false);
    expect((await confirm(album)).structured).toMatchObject({ state: 'verified' });
    const sentAlbum = gw.tg.last('messages.SendMultiMedia').request as any;
    expect(chatOf(sentAlbum.peer)).toBe(MONO);
    expect(sentAlbum.replyTo).toMatchObject({ className: 'InputReplyToMonoForum' });
    expect(String(sentAlbum.replyTo.monoforumPeerId.userId)).toBe(String(ANN));
    const poll = await prepare('Which day suits you?', { direct: '@ann_user', poll: { answers: ['Monday', 'Friday'] } });
    expect(poll.isError, poll.text).toBe(false);
    expect((await confirm(poll)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect(sent('messages.SendMedia').replyTo).toMatchObject({ className: 'InputReplyToMonoForum' });
  });

  it('forwards into the thread', async () => {
    const reply = await prepare(undefined, { direct: '@ann_user', forward: { from: '@source_group', ids: [120] } });
    expect(reply.isError, reply.text).toBe(false);
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified' });
    const request = gw.tg.last('messages.ForwardMessages').request as any;
    expect(chatOf(request.toPeer)).toBe(MONO);
    expect(request.replyTo).toMatchObject({ className: 'InputReplyToMonoForum' });
    expect(String(request.replyTo.monoforumPeerId.userId)).toBe(String(ANN));
  });

  it('describes the direct messages of a channel among its capabilities', async () => {
    const text = async () => (await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel' })).text;
    expect(await text()).toContain('Direct messages: open, free (Telegram). This account manages them: it answers a reader as the channel with "direct":"@reader"');
    manages = false;
    expect(await text()).toContain('Direct messages: open, free (Telegram). This account writes there as a reader with "direct":true.');
    stars = 3;
    expect(await text()).toContain('a reader pays 3 Stars per message (Telegram). This account writes there as a reader with "direct":true and "max_stars" for the price.');
    open = false;
    expect(await text()).toContain('Direct messages: closed by the channel (Telegram).');
    expect((await agent.call('tg_send', { op: 'capabilities', chat: '@plain_channel' })).text).toContain('Direct messages: this channel has none (Telegram).');
    // A reading that fails leaves the line out, not the reference.
    gw.tg.on('channels.GetFullChannel', () => { throw new Error('CHANNEL_PRIVATE'); });
    const failed = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel' });
    expect(failed.isError, failed.text).toBe(false);
    expect(failed.text).not.toContain('Direct messages');
    // Kinds that do not go there leave the line out, and the call it needs.
    const calls = gw.tg.callsOf('channels.GetFullChannel').length;
    expect((await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: json({ kind: 'poll' }) })).text).not.toContain('Direct messages');
    expect(gw.tg.callsOf('channels.GetFullChannel').length - calls).toBeLessThanOrEqual(1);
  });
});

describe('reading the direct messages of a channel', () => {
  const read = (args: Record<string, unknown>) => agent.call('tg_read_history', { chat: '@fixture_channel', ...args });

  beforeEach(() => {
    gw.tg.on('messages.GetSavedDialogs', (req: { limit: number; offsetId: number }) => {
      const all = [dialog(BOB, 101), dialog(ANN, 100, 2)].filter(d => req.offsetId === 0 || d.topMessage < req.offsetId);
      const page = all.slice(0, req.limit);
      return { className: 'messages.SavedDialogsSlice', count: 2, dialogs: page, messages: page.map(d => chats.get(MONO)!.get(d.topMessage)!), chats: [mono()], users: [ann(), bob()] };
    });
    gw.tg.on('messages.GetSavedHistory', (req: { peer: { userId: unknown }; offsetId: number; limit: number }) => {
      const reader = Number(String(req.peer.userId));
      const own = [...chats.get(MONO)!.values()].filter(m => String((m as any).savedPeerId.userId) === String(reader) && (req.offsetId === 0 || m.id < req.offsetId)).sort((a, b) => b.id - a.id);
      return { className: 'messages.MessagesSlice', count: own.length + 5, messages: own.slice(0, req.limit), chats: [mono(), channel()], users: [ann(), bob()] };
    });
    gw.tg.on('messages.GetHistory', () => ({ className: 'messages.Messages', messages: [...chats.get(MONO)!.values()].filter(m => String((m as any).savedPeerId.userId) === String(SELF)), chats: [mono(), channel()], users: [] }));
  });

  it('lists the threads of readers for an account that manages them, newest first, with a cursor', async () => {
    const list = await read({ direct: 'all' });
    expect(list.isError, list.text).toBe(false);
    expect(list.text).toContain('Direct messages of @fixture_channel: 2 threads of 2, newest first.');
    expect(list.text).toContain('@ann_user id 42 | unread 2 | last #100');
    expect(list.text).toContain('by the reader: "Hello, channel!"');
    expect(list.text).toContain('@bob_user id 43');
    expect(list.text).toContain('Read a thread with "direct":"<reader>"');
    const first = await read({ direct: 'all', limit: 1 });
    const cursor = /next_cursor: (\S+)/.exec(first.text)![1]!;
    expect(first.text).toContain('@bob_user');
    const next = await read({ direct: 'all', limit: 1, cursor });
    expect(next.text).toContain('@ann_user');
    expect(next.text).not.toContain('@bob_user');
    expect((await read({ direct: 'all', cursor: 'c1.bad' })).isError).toBe(true);
    const foreign = encodeCursor('direct', { c: key(PLAIN), d: 0, i: 0, p: String(ANN) });
    expect((await read({ direct: 'all', cursor: foreign })).text).toContain('This cursor belongs to another channel.');
    expect((await read({ direct: 'all', since: '1d' })).text).toContain('The list of threads takes no time window.');
  });

  it('hides the threads of readers this profile may not read, and counts them', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'send');
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: String(ANN), effect: 'allow' });
    const list = await read({ direct: 'all' });
    expect(list.text).toContain('@ann_user');
    expect(list.text).not.toContain('@bob_user');
    expect(list.text).toContain('1 threads hidden: readers whose conversations this profile may not read');
    expect((await read({ direct: '@bob_user' })).text).toContain('Private chats are open for sending only');
  });

  it('reads the thread of one reader, page by page', async () => {
    store(103, ANN, { message: 'And another thing.' });
    const page = await read({ direct: '@ann_user', limit: 1 });
    expect(page.isError, page.text).toBe(false);
    expect(page.text).toContain('Direct messages of @fixture_channel, the thread of @ann_user: 1 messages');
    expect(page.text).toContain('And another thing.');
    const request = gw.tg.last('messages.GetSavedHistory').request as any;
    expect(chatOf(request.parentPeer)).toBe(MONO);
    const cursor = /next_cursor: (\S+)/.exec(page.text)![1]!;
    const next = await read({ direct: '@ann_user', limit: 1, cursor });
    expect(next.text).toContain('Hello, channel!');
    expect((await read({ direct: '@bob_user', cursor })).text).toContain('This cursor belongs to another chat or thread.');
    const compact = await read({ direct: '@ann_user', mode: 'compact' });
    expect(compact.text).toContain('Read the same thread with mode=full for whole messages.');
    expect(compact.text).not.toContain('tg_get_message');
    expect((await read({ cursor })).text).toContain('This cursor belongs to another chat or topic, or to a read with another "unread".');
  });

  it('shows a long rich message of a thread whole, and where Telegram returned only its start, points nowhere else', async () => {
    // Only tg_read_history reads direct messages: a pointer to tg_get_message would lead nowhere.
    const paragraph = (index: number) => new Api.PageBlockParagraph({ text: new Api.TextPlain({ text: `Paragraph ${index}: ${'words '.repeat(100).trim()}` }) });
    store(105, ANN, { message: '', richMessage: new Api.RichMessage({ part: true, blocks: Array.from({ length: 40 }, (_, index) => paragraph(index + 1)), photos: [], documents: [] }) });
    const page = await read({ direct: '@ann_user', limit: 1, mode: 'full' });
    expect(page.isError, page.text).toBe(false);
    expect(page.text).toContain('Paragraph 40: words');
    expect(page.text).not.toContain('(text cut');
    expect(page.text).toContain('rich message in the Markdown of tg_send kind=rich; Telegram returned only its start\n');
    expect(page.text).not.toContain('tg_get_message');
  });

  it('reads the own conversation of a reader, and refuses a thread of another reader to it', async () => {
    manages = false;
    store(104, SELF, { message: 'I asked a question.' });
    const own = await read({ direct: 'all' });
    expect(own.text).toContain('Direct messages of @fixture_channel, your conversation with the channel: 1 messages');
    expect(own.text).toContain('I asked a question.');
    expect(gw.tg.callsOf('messages.GetSavedDialogs')).toHaveLength(0);
    expect((await read({ direct: '@ann_user' })).text).toContain('it sees only its own conversation there, with "direct":"all".');
  });

  it('refuses a topic, a chat that is no channel, a channel without direct messages and the supergroup named directly', async () => {
    expect((await read({ direct: 'all', topic: 3 })).text).toContain('Direct messages have no topics');
    expect((await read({ direct: 'all', chat: '@source_group' })).text).toContain('"direct" reads the direct messages of a channel');
    expect((await read({ direct: '@source_group' })).text).toContain('"direct" names a reader of the channel: a person');
    linked = null;
    expect((await read({ direct: 'all' })).text).toContain('This channel has no direct messages');
    linked = MONO;
    // Closed direct messages can still be read.
    open = false;
    expect((await read({ direct: 'all' })).isError).toBe(false);
    await read({ direct: 'all' });
    expect((await agent.call('tg_read_history', { chat: key(MONO) })).text).toContain('This chat holds the direct messages of a channel');
  });

  it('is closed by a deny on the channel or on the supergroup of its direct messages', async () => {
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: 'fixture_channel', effect: 'deny' });
    expect((await read({ direct: 'all' })).text).toContain('deny list');
    gw.storage.scopes.remove('user_a', 'agent', 'fixture_channel');
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: key(MONO), effect: 'deny' });
    expect((await read({ direct: 'all' })).text).toContain('deny list');
    expect((await read({ direct: '@ann_user' })).text).toContain('deny list');
    expect(gw.tg.callsOf('messages.GetSavedDialogs')).toHaveLength(0);
    expect(gw.tg.callsOf('messages.GetSavedHistory')).toHaveLength(0);
  });

  it('shows a long message whole in mode full', async () => {
    store(105, ANN, { message: 'x'.repeat(3000) });
    const page = await read({ direct: '@ann_user', mode: 'full', limit: 1 });
    expect(page.text).toContain('x'.repeat(3000));
    expect(page.text).not.toContain('text cut at');
  });
});

describe('the supergroup of the direct messages outside its channel', () => {
  const directs = { accountId: 'agent', peerKey: key(MONO), kind: 'channel' as const, accessHash: '1', username: null, title: 'Fixture Channel' };

  it('is refused by tg_resolve and left out of the dialogs and of search', async () => {
    gw.storage.entities.put({ ...directs, meta: { megagroup: true, monoforum: true, channel: key(CHANNEL) } });
    expect((await agent.call('tg_resolve', { ref: key(MONO) })).text).toContain('This chat holds the direct messages of a channel');
    gw.tg.on('messages.GetDialogs', () => ({ className: 'messages.Dialogs',
      dialogs: [CHANNEL, MONO].map(id => ({ className: 'Dialog', peer: { className: 'PeerChannel', channelId: BigInt(id) }, topMessage: 100, unreadCount: 0 })),
      messages: [CHANNEL, MONO].map(id => ({ className: 'Message', id: 100, date: Math.floor(START / 1000) - 60, peerId: { className: 'PeerChannel', channelId: BigInt(id) } })),
      chats: [channel(), mono()], users: [] }));
    const dialogs = await agent.call('tg_list_dialogs', {});
    expect(dialogs.text).toContain('@fixture_channel "Fixture Channel" | channel');
    expect(dialogs.text).not.toContain(key(MONO));
    gw.tg.on('messages.SearchGlobal', () => ({
      messages: [{ className: 'Message', id: 100, peerId: { className: 'PeerChannel', channelId: BigInt(MONO) }, date: Math.floor(START / 1000) - 60, message: 'refund please' }],
      chats: [mono()], users: [] }));
    const found = await agent.call('tg_search_messages', { query: 'refund', where: 'groups' });
    expect(found.isError, found.text).toBe(false);
    expect(found.text).not.toContain('refund please');
  });

  it('is read again when an earlier build cached it, and its index is hidden', async () => {
    // As a build that did not know the direct messages cached it: a supergroup without the mark.
    gw.storage.entities.put({ ...directs, meta: { broadcast: false, megagroup: true, forum: false, member: true } });
    expect((await agent.call('tg_read_history', { chat: key(MONO) })).text).toContain('This chat holds the direct messages of a channel');
    expect(gw.tg.callsOf('channels.GetChannels')).toHaveLength(1);
    expect(gw.tg.callsOf('messages.GetHistory')).toHaveLength(0);
    gw.storage.entities.put({ ...directs, meta: { broadcast: false, megagroup: true, forum: false, member: true } });
    gw.services.indexStore.saveState({ accountId: 'agent', chatKey: key(MONO), sinceTs: 0, newestId: 100, oldestId: 100, createdBy: 'user_a' });
    gw.config.toolsets = [...ALL, 'index'];
    const indexer = await gw.client('user_a', [...ALL, 'index']);
    try {
      expect((await indexer.call('tg_index', { action: 'list' })).text).toContain('Indexed chats: 0');
      expect(gw.tg.callsOf('channels.GetChannels')).toHaveLength(2);
    } finally {
      await indexer.close();
    }
  });
});
