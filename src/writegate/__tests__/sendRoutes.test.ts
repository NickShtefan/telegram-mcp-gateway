import { createHash } from 'node:crypto';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { rawChannel, rawUser } from '../../__tests__/helpers/fakeTg.js';
import { GatewayError } from '../../core/errors.js';
import { writePrivateMode } from '../../policy/scopes.js';
import { png } from '../../__tests__/helpers/mediaFiles.js';
import { storedSpecial } from '../../__tests__/helpers/specialMedia.js';

const CHANNEL = 500;
const GROUP = 600;
const OTHER = 700;
/** A channel the handle @fixture_channel may move to; its comments live in OTHER. */
const MOVED = 800;
const ANN = 42;
const key = (id: number) => `-100${String(id).padStart(10, '0')}`;
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 10, 30, 12, 0, 0);
/** The post with comments, and the copy of it in the discussion group. */
const POST = 30;
const ROOT = 3030;

let gw: TestGateway;
let agent: TestClient;
let clock: number;
/** Messages of each chat by its numeric ID; Ann's private chat under her user ID. */
let chats: Map<number, Map<number, Api.Message | Record<string, unknown>>>;
let nextId: number;
/** The discussion group each post of the channel has, or none. */
let discussion: Map<number, { group: number; root: number }>;
let stories: Set<number>;
/** Changes what Telegram stores for the next accepted request. */
let alter: (message: Api.Message) => void;
/** The channel the handle @fixture_channel points to now. */
let handleOwner: number;
/** Whether the group OTHER protects its content, as its owner can switch on at any moment. */
let otherProtected = false;
/** What the discussion group charges a member per message. */
let groupStars = 0;

const channel = (id = CHANNEL) => rawChannel(id, { username: 'fixture_channel', title: id === CHANNEL ? 'Fixture Channel' : 'New owner of the handle' });
const group = (id = GROUP) => rawChannel(id, { broadcast: false, megagroup: true, title: id === GROUP ? 'Fixture Channel chat' : 'Other group', ...(id === OTHER ? { username: 'other_group', noforwards: otherProtected } : { username: 'fixture_group' }),
  ...(id === GROUP && groupStars > 0 ? { sendPaidMessagesStars: BigInt(groupStars) } : {}) });
const ann = () => rawUser(ANN, { username: 'ann_user', firstName: 'Ann' });
const json = (value: unknown) => JSON.stringify(value);
const sends = () => ['messages.SendMessage', 'messages.SendMedia', 'messages.SendMultiMedia'].flatMap(name => gw.tg.callsOf(name));
const peerOf = (id: number) => (id === ANN ? new Api.PeerUser({ userId: bigInt(ANN) }) : new Api.PeerChannel({ channelId: bigInt(id) }));
const store = (chat: number, id: number, extra: Record<string, unknown> = {}) => {
  if (!chats.has(chat)) chats.set(chat, new Map());
  chats.get(chat)!.set(id, new Api.Message({ id, peerId: peerOf(chat), date: 1, message: `message ${id}`, ...extra } as never));
};
const textOf = (text: string) => ({ className: 'TextWithEntities', text, entities: [] });
const pollMedia = (answers: string[]) => ({ className: 'MessageMediaPoll', poll: { className: 'Poll', id: 9n, question: textOf('Which day?'),
  answers: answers.map((text, index) => ({ className: 'PollAnswer', text: textOf(text), option: Buffer.from([48 + index]) })) }, results: { className: 'PollResults' } });
const todoMedia = (items: Array<[number, string]>) => ({ className: 'MessageMediaToDo', todo: { className: 'TodoList', title: textOf('Plan'), list: items.map(([id, title]) => ({ className: 'TodoItem', id, title: textOf(title) })) } });

/** The chat a request goes to, by the peer it names. */
function chatOf(peer: { className?: string; channelId?: unknown; userId?: unknown }): number {
  return peer.className === 'InputPeerUser' ? Number(String(peer.userId)) : Number(String(peer.channelId));
}

/** The reply header Telegram stores for the route of a request. */
function header(reply: any): Api.TypeMessageReplyHeader | undefined {
  if (!reply) return undefined;
  if (reply.className === 'InputReplyToStory') return new Api.MessageReplyStoryHeader({ peer: new Api.PeerUser({ userId: bigInt(ANN) }), storyId: reply.storyId });
  return new Api.MessageReplyHeader({ replyToMsgId: reply.replyToMsgId, replyToTopId: reply.topMsgId,
    ...(reply.replyToPeerId ? { replyToPeerId: peerOf(chatOf(reply.replyToPeerId)) } : {}),
    ...(reply.quoteText !== undefined ? { quote: true, quoteText: reply.quoteText, quoteOffset: reply.quoteOffset } : {}),
    ...(reply.quoteRich !== undefined ? { quote: true, quoteRich: reply.quoteRich, quoteOffset: reply.quoteOffset } : {}),
    ...(reply.pollOption ? { pollOption: reply.pollOption } : {}), ...(reply.todoItemId !== undefined ? { todoItemId: reply.todoItemId } : {}) });
}

/** Telegram's answer about the comments of a post: the copy of the post in its discussion group. */
function thread(req: { peer?: { channelId?: unknown }; msgId: number }) {
  const asked = Number(String(req.peer?.channelId ?? CHANNEL));
  const found = asked === MOVED ? { group: OTHER, root: 81 } : discussion.get(req.msgId);
  if (!found) throw new GatewayError('MESSAGE_NOT_FOUND', 'Telegram answered MSG_ID_INVALID.', { telegramCode: 'MSG_ID_INVALID' });
  return { messages: [{ className: 'Message', id: found.root, peerId: { className: 'PeerChannel', channelId: BigInt(found.group) }, date: 1, message: 'post', fwdFrom: { savedFromMsgId: req.msgId } }],
    chats: [group(found.group), channel(asked)], users: [] };
}

/** Takes the right to read this chat back from the profile, as the owner can at any moment. */
const revoke = (id: number) => gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: key(id), effect: 'deny' });

function deliver(req: any) {
  const id = nextId++;
  const chat = chatOf(req.peer);
  const message = new Api.Message({ id, peerId: peerOf(chat), date: Math.floor(clock / 1000), message: req.message, entities: req.entities ?? [], out: true,
    post: chat === CHANNEL, silent: req.silent, replyTo: header(req.replyTo), ...(chat === CHANNEL ? {} : { fromId: new Api.PeerUser({ userId: bigInt(1001) }) }) });
  alter(message);
  if (!chats.has(chat)) chats.set(chat, new Map());
  chats.get(chat)!.set(id, message);
  return { className: 'Updates', chats: [], users: [], updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId },
    { className: chat === ANN ? 'UpdateNewMessage' : 'UpdateNewChannelMessage', message }] };
}

beforeEach(async () => {
  clock = START;
  chats = new Map();
  nextId = 5000;
  discussion = new Map([[POST, { group: GROUP, root: ROOT }]]);
  stories = new Set([7]);
  alter = () => undefined;
  handleOwner = CHANNEL;
  otherProtected = false;
  groupStars = 0;
  gw = makeTestGateway({ now: () => clock });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
  gw.tg.on('contacts.ResolveUsername', (req: { username: string }) => (req.username === 'ann_user'
    ? { peer: { className: 'PeerUser', userId: BigInt(ANN) }, chats: [], users: [ann()] }
    : req.username === 'other_group' ? { peer: { className: 'PeerChannel', channelId: BigInt(OTHER) }, chats: [group(OTHER)], users: [] }
      : req.username === 'fixture_group' ? { peer: { className: 'PeerChannel', channelId: BigInt(GROUP) }, chats: [group()], users: [] }
        : { peer: { className: 'PeerChannel', channelId: BigInt(handleOwner) }, chats: [channel(handleOwner)], users: [] }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject', value: [] } }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium: false }]);
  gw.tg.on('channels.GetChannels', () => ({ chats: [group()] }));
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('messages.SendMessage', req => deliver(req));
  gw.tg.on('messages.SendMedia', req => deliver(req));
  gw.tg.on('messages.GetDiscussionMessage', thread);
  gw.tg.on('channels.GetMessages', (req: { channel: { channelId: unknown }; id: Array<{ id: number }> }) => {
    const own = chats.get(Number(String(req.channel.channelId))) ?? new Map();
    return { messages: req.id.flatMap(item => (own.has(item.id) ? [own.get(item.id)!] : [])), chats: [channel(), group(), group(OTHER)], users: [] };
  });
  gw.tg.on('messages.GetMessages', (req: { id: Array<{ id: number }> }) => {
    const own = chats.get(ANN) ?? new Map();
    return { messages: req.id.flatMap(item => (own.has(item.id) ? [own.get(item.id)!] : [])), chats: [], users: [ann()] };
  });
  gw.tg.on('stories.GetStoriesByID', (req: { id: number[] }) => ({ className: 'stories.Stories', count: 1, pinnedToTop: [],
    stories: req.id.filter(id => stories.has(id)).map(id => ({ className: 'StoryItem', id, date: 1, expireDate: 2, media: { className: 'MessageMediaEmpty' } })), chats: [], users: [ann()] }));
  store(GROUP, ROOT, { message: 'post', fwdFrom: new Api.MessageFwdHeader({ date: 1, savedFromMsgId: POST }) });
  store(GROUP, 3100, { message: 'A comment.', replyTo: new Api.MessageReplyHeader({ replyToMsgId: ROOT }) });
  store(GROUP, 3101, { message: 'Not in the thread.' });
  store(OTHER, 80, { message: 'The words over there.' });
  store(GROUP, 90, { message: '', media: pollMedia(['Monday', 'Wednesday', 'Friday']) as never });
  store(GROUP, 91, { message: '', media: todoMedia([[1, 'Buy milk'], [4, 'Call Ann']]) as never });
  store(GROUP, 92, { message: 'Plain words.' });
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
/** A PNG staged as the upload helper would: declared, sent and finalized. */
async function stagedPng(): Promise<string> {
  const data = png(64, 48);
  const assets = gw.services.writeGate.assets;
  const asset = (await assets.begin('user_a', 'agent', { filename: 'chart.png', bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') })).record.id;
  await assets.append('user_a', asset, 0, data);
  await assets.finalize('user_a', asset);
  return asset;
}
const sent = (method = 'messages.SendMessage') => gw.tg.last(method).request as { peer: { className: string; channelId?: unknown; userId?: unknown }; replyTo: any };

describe('request keys of the routes', () => {
  it('refuses combinations that name two targets or a target a kind does not take, before any Telegram call', async () => {
    expect(await refusal({ poll_option: 2 })).toContain('request_json.poll_option picks an answer of the poll that "reply_to" names');
    expect(await refusal({ reply_to: 90, poll_option: 1, checklist_item: 1 })).toContain('request_json names "poll_option" and "checklist_item"');
    expect(await refusal({ reply_to: 90, poll_option: 1, quote: 'Monday' })).toContain('a reply about an answer of the poll quotes none');
    expect(await refusal({ reply_to: { story: 7 }, quote: 'x' })).toContain('request_json.quote does not apply to a reply to a story');
    expect(await refusal({ reply_to: { story: 7 }, comment_on: POST })).toContain('request_json.comment_on does not apply to a reply to a story');
    expect(await refusal({ reply_to: { story: 7 }, topic: 3 })).toContain('request_json.topic does not apply to a reply to a story');
    expect(await refusal({ comment_on: POST, topic: 3 })).toContain('"topic" names a topic of a forum');
    expect(await refusal({ comment_on: POST, reply_to: { chat: '@other_group', id: 80 } })).toContain('In the comments of a post, "reply_to" is the ID of a comment there');
    expect(await refusal({ forward: { from: '@other_group', ids: [80] }, comment_on: POST }, '@fixture_channel', undefined)).toContain('request_json.comment_on does not apply to "kind":"forward". A forward goes to the chat itself, or to a forum topic with "topic".');
    expect(await refusal({ forward: { from: '@other_group', ids: [80] }, reply_to: { chat: '@other_group', id: 80 } }, '@fixture_channel', undefined)).toContain('request_json.reply_to does not apply to "kind":"forward"');
    expect(await refusal({ draft: true, reply_to: { story: 7 } })).toContain('A draft answers a message of its own chat');
    expect(await refusal({ reply_to: { story: '7' } })).toContain('request_json.reply_to: a message ID of this chat, {"chat":"@other","id":N} for a message of another chat, or {"story":N} for a story.');
    expect(await refusal({ reply_to: { chat: '@other_group' } })).toContain('request_json.reply_to needs "id", the ID of the message it answers');
    expect(await refusal({ reply_to: 'the last one' })).toContain('request_json.reply_to is a message ID, a t.me link to the message,');
    expect(await refusal({ reply_to: { id: 5, msg: 1 } })).toContain('request_json.reply_to: unknown key "msg". Keys: id, chat, quote, quote_occurrence, story.');
    expect(await refusal({ reply_to: 'https://t.me/fixture_channel' })).toContain('request_json.reply_to is a link to a chat, not to one message.');
    expect(await refusal({ draft: true, reply_to: 'https://t.me/fixture_group/5' })).toContain('A draft answers a message of its own chat');
    expect(await refusal({ parts: [{ text: 'a' }, { text: 'b', reply_to: 'https://t.me/fixture_group/5' }] }, '@fixture_group', undefined)).toContain('request_json.parts.1.reply_to is the ID of a message of the chat');
    expect(await refusal({ parts: [{ text: 'a' }, { text: 'b', reply_to: 90, poll_option: 1 }] }, '@fixture_group', undefined)).toContain('request_json.parts.1.poll_option: a reply about one answer of a poll or one item of a checklist is sent with a request of its own');
    expect(await refusal({ parts: [{ text: 'a' }, { text: 'b', reply_to: { chat: '@other_group', id: 80 } }] }, '@fixture_group', undefined)).toContain('request_json.parts.1.reply_to is the ID of a message of the chat');
    expect(await refusal({ parts: [{ text: 'a', comment_on: POST }, { text: 'b' }] }, '@fixture_channel', undefined)).toContain('request_json.parts.0.comment_on holds for the whole request');
    expect(await refusal({ parts: [{ text: 'a' }, { text: 'b' }], comment_on: POST, topic: 2 }, '@fixture_channel', undefined)).toContain('"topic" names a topic of a forum');
    expect(gw.tg.callsOf('messages.GetDiscussionMessage')).toHaveLength(0);
    expect(sends()).toHaveLength(0);
  });

  it('explains every route on demand, and points to it from the text reference', async () => {
    const routes = await agent.call('tg_send', { op: 'capabilities', request_json: json({ kind: 'routes' }) });
    expect(routes.text).toContain('comment_on: a post ID of the channel in chat.');
    expect(routes.text).toContain('{"story":7} answers a story of the person of a private chat.');
    expect((await agent.call('tg_send', { op: 'capabilities' })).text).toContain('Comments, direct messages and other reply targets: {"kind":"routes"}.');
    expect((await agent.call('tg_send', { op: 'capabilities', request_json: '{"kind":"text"}' })).text).toContain('Comments, other chats, stories, poll answers, checklist items: {"kind":"routes"}.');
    expect((await agent.call('tg_send', { op: 'capabilities', request_json: json({ kind: 'nope' }) })).text).toContain('reply targets and routes: "routes"');
    // The kind may be an argument of its own, as the settings of a message may.
    expect((await agent.call('tg_send', { op: 'capabilities', kind: 'routes' })).text).toBe(routes.text);
    expect((await agent.call('tg_send', { op: 'capabilities', kind: 'routes', request_json: json({ kind: 'text' }) })).text).toContain('"kind" is given both as an argument and in request_json.');
    expect((await agent.call('tg_send', { op: 'status', kind: 'text', request_json: json({ intent_id: 'in_0123456789ab' }) })).text).toContain('"kind" is no key of op=status, which takes "intent_id", "approval_id".');
    // "text" beside a kind that takes no format is refused for being content, not for a format the call never wrote.
    const forward = await agent.call('tg_send', { chat: '@fixture_group', text: 'x', forward: { from: '@other_group', ids: [80] } });
    expect(forward.isError).toBe(true);
    expect(forward.text).not.toContain('format');
    // So does "text" beside a message in parts, each of which takes its own format.
    const parts = await agent.call('tg_send', { chat: '@fixture_group', text: 'x', parts: [{ text: 'a' }, { text: 'b' }] });
    expect(parts.isError).toBe(true);
    expect(parts.text).not.toContain('format');
  });
});

describe('a comment on a channel post', () => {
  it('can be a checklist, from an account with Premium, sent to the discussion group under the post', async () => {
    gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium: true }]);
    gw.tg.on('messages.SendMedia', req => { alter = message => { message.media = storedSpecial(req.media, 1)!; }; return deliver(req); });
    const reply = await prepare('Before the release', { checklist: { items: ['Freeze', 'Tag'] }, comment_on: POST });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain(`To: @fixture_group (supergroup, ID ${key(GROUP)}).`);
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    const request = gw.tg.last('messages.SendMedia').request as { peer: { channelId: unknown }; media: { className: string }; replyTo: any };
    expect(chatOf(request.peer as never)).toBe(GROUP);
    expect(request.media.className).toBe('InputMediaTodo');
    expect(request.replyTo).toMatchObject({ className: 'InputReplyToMessage', replyToMsgId: ROOT });
  });

  it('goes to the discussion group, answers the copy of the post there and reads back in its thread', async () => {
    const reply = await prepare('Nice post!', { comment_on: POST });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain(`To: @fixture_group (supergroup, ID ${key(GROUP)}).`);
    expect(reply.text).toContain(`Options: link preview off; comment on post ${POST} of @fixture_channel (channel, ID ${key(CHANNEL)}).`);
    expect(sends()).toHaveLength(0);
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    expect(chatOf(sent().peer)).toBe(GROUP);
    expect(sent().replyTo).toMatchObject({ className: 'InputReplyToMessage', replyToMsgId: ROOT });
    expect(sent().replyTo.topMsgId).toBeUndefined();
    // The thread is looked up when the request is prepared and again at confirmation.
    expect(gw.tg.callsOf('messages.GetDiscussionMessage')).toHaveLength(2);
    // The same comment on the same post is one request; another post is another.
    expect((await prepare('Nice post!', { comment_on: POST })).text).toContain('Nothing new was prepared');
    discussion.set(31, { group: GROUP, root: 3031 });
    store(GROUP, 3031, { message: 'post 31' });
    expect((await prepare('Nice post!', { comment_on: 31 })).structured).toMatchObject({ state: 'prepared' });
  });

  it('answers a post in the channel when "chat" names the channel of its link, as its ID does', async () => {
    store(CHANNEL, 31, { message: 'post 31', post: true });
    const byId = await prepare('Follow-up', { reply_to: 31 });
    expect(byId.isError, byId.text).toBe(false);
    const byLink = await prepare('Follow-up', { reply_to: 'https://t.me/fixture_channel/31' });
    expect(byLink.text).toContain('Nothing new was prepared');
    // However "chat" spells the channel: its handle without "@", its ID, the form listings print, a t.me/c link of the post.
    for (const [chat, link] of [['fixture_channel', 'https://t.me/fixture_channel/31'], ['-1000000000500', 'https://t.me/fixture_channel/31'],
      ['id -1000000000500', 'https://t.me/fixture_channel/31'], ['@fixture_channel', 'https://t.me/c/500/31']]) {
      const spelled = await agent.call('tg_send', { chat, content: 'Follow-up', request_json: json({ reply_to: link }) });
      expect(spelled.text, `${chat} ${link}`).toContain('Nothing new was prepared');
    }
    expect(gw.tg.callsOf('messages.GetDiscussionMessage')).toHaveLength(0);
    // The link given as "chat" itself, or with no "chat", comments under the post.
    const comment = await agent.call('tg_send', { chat: `https://t.me/fixture_channel/${POST}`, content: 'Follow-up' });
    expect(comment.text).toContain(`comment on post ${POST} of @fixture_channel`);
  });

  it('answers a comment of the thread with the thread named, and refuses a message outside it', async () => {
    const reply = await prepare('Agreed.', { comment_on: POST, reply_to: 3100 });
    expect(reply.text).toContain(`comment on post ${POST} of @fixture_channel (channel, ID ${key(CHANNEL)}); reply to comment 3100.`);
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect(sent().replyTo).toMatchObject({ replyToMsgId: 3100, topMsgId: ROOT });
    expect(await refusal({ comment_on: POST, reply_to: 3101 })).toContain(`Message 3101 is not a comment of post ${POST}.`);
    expect(await refusal({ comment_on: POST, reply_to: 3999 })).toContain(`Message 3999 was not found in the discussion group @fixture_group (supergroup, ID ${key(GROUP)})`);
    expect(sends()).toHaveLength(1);
  });

  it('quotes the post itself where the comments see it', async () => {
    const reply = await prepare('Quoting.', { comment_on: POST, quote: 'post' });
    expect(reply.text).toContain('reply to the post with a quote of it.');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified' });
    expect(sent().replyTo).toMatchObject({ replyToMsgId: ROOT, quoteText: 'post' });
  });

  it('refuses a post without comments, a chat that is no channel, and a channel the profile may not read', async () => {
    expect(await refusal({ comment_on: 31 })).toContain('Comments are disabled for this post, or the post was deleted.');
    expect(await refusal({ comment_on: POST }, '@fixture_group')).toContain('request_json.comment_on is a post of a channel');
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: key(GROUP), effect: 'deny' });
    expect(await refusal({ comment_on: POST })).toMatch(/ACCESS_DENIED|not allowed/);
    expect(sends()).toHaveLength(0);
  });

  it('stops at confirmation when the channel moved its comments to another group, or the post is gone', async () => {
    const moved = await prepare('Nice post!', { comment_on: POST });
    discussion.set(POST, { group: OTHER, root: 81 });
    expect((await confirm(moved)).text).toContain(`The comments of post ${POST} are no longer where the preview showed them`);
    discussion.set(POST, { group: GROUP, root: ROOT });
    const gone = await prepare('Still nice.', { comment_on: POST });
    discussion.delete(POST);
    expect((await confirm(gone)).text).toContain(`Post ${POST} was deleted, or its comments were closed, after the preview. Nothing was sent.`);
    expect(sends()).toHaveLength(0);
  });

  it('stops at confirmation when the post has another thread in its group, or a thread of that number in another group', async () => {
    const renumbered = await prepare('Nice post!', { comment_on: POST });
    discussion.set(POST, { group: GROUP, root: 3031 });
    expect((await confirm(renumbered)).text).toContain(`The comments of post ${POST} are no longer where the preview showed them`);
    discussion.set(POST, { group: GROUP, root: ROOT });
    const moved = await prepare('Still nice.', { comment_on: POST });
    discussion.set(POST, { group: OTHER, root: ROOT });
    expect((await confirm(moved)).text).toContain(`The comments of post ${POST} are no longer where the preview showed them`);
    expect(sends()).toHaveLength(0);
  });

  it('needs the right to read the channel, and the chat of a message elsewhere, up to the moment the request leaves', async () => {
    const comment = await prepare('Nice post!', { comment_on: POST });
    const elsewhere = await prepare('About that:', { reply_to: { chat: '@other_group', id: 80 } }, '@fixture_group');
    // The owner takes the right back when the request is about to leave, after every earlier check.
    let taken = CHANNEL;
    const invoke = gw.tg.invoke.bind(gw.tg);
    gw.tg.invoke = ((id: string, request: { className?: string }, options: never) => {
      if (request.className === 'messages.SendMessage') revoke(taken);
      return invoke(id, request as never, options);
    }) as typeof gw.tg.invoke;
    expect((await confirm(comment)).text).toContain('Error: ACCESS_DENIED');
    taken = OTHER;
    expect((await confirm(elsewhere)).text).toContain('Error: ACCESS_DENIED');
    gw.tg.invoke = invoke;
    expect(sends()).toHaveLength(0);
  });

  it('names the answer of a poll post it is about, as it is sent', async () => {
    discussion.set(32, { group: GROUP, root: 3032 });
    store(GROUP, 3032, { message: '', media: pollMedia(['Monday', 'Wednesday', 'Friday']) as never, fwdFrom: new Api.MessageFwdHeader({ date: 1, savedFromMsgId: 32 }) });
    const reply = await prepare('Wednesday works.', { comment_on: 32, poll_option: 2 });
    expect(reply.text).toContain('comment on post 32 of @fixture_channel (channel, ID ' + key(CHANNEL) + '); reply to the post, about answer 2 of its poll, "Wednesday".');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect(sent().replyTo).toMatchObject({ replyToMsgId: 3032 });
    expect(Buffer.from(sent().replyTo.pollOption).toString()).toBe('1');
  });

  it('looks the handle of the channel up afresh, as the handle of any destination', async () => {
    expect((await prepare('Nice post!', { comment_on: POST })).isError).toBe(false);
    // The handle moves to another channel, whose comments live in another group.
    handleOwner = MOVED;
    const resolves = gw.tg.callsOf('contacts.ResolveUsername').length;
    const comment = await prepare('Another comment.', { comment_on: POST });
    expect(gw.tg.callsOf('contacts.ResolveUsername').length).toBeGreaterThan(resolves);
    expect(comment.text).toContain(`To: @other_group (supergroup, ID ${key(OTHER)}).`);
    expect(comment.text).toContain(`comment on post ${POST} of @fixture_channel (channel, ID ${key(MOVED)})`);
  });

  it('counts toward the daily limit of replies, as a comment written with tg_reply does', async () => {
    const replies = () => gw.services.writeGate.store.writesSince('agent', 'reply', 0);
    expect((await confirm(await prepare('Nice post!', { comment_on: POST }))).structured).toMatchObject({ state: 'verified' });
    expect(replies()).toBe(1);
    // The rest of the day's limit is written through tg_reply while the file of the next comment is uploaded.
    const late = await prepare('One more.', { comment_on: POST, media: await stagedPng() });
    gw.tg.on('upload.SaveFilePart', () => {
      for (let i = replies() + 1; i <= 20; i++) gw.services.writeGate.store.recordWrite({ ts: clock, userId: 'user_a', accountId: 'agent', kind: 'reply', chatKey: key(CHANNEL), postId: POST, sentMessageId: 7000 + i });
      return true;
    });
    expect((await confirm(late)).text).toContain('Daily limit of 20 replies for this account is reached.');
    expect((await prepare('And more.', { comment_on: POST })).text).toContain('Daily limit of 20 replies for this account is reached.');
    expect(sends()).toHaveLength(1);
  });

  it('repeats no comment while the owner counts replies: the later ones would not be counted', async () => {
    gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium: true }]);
    expect(await refusal({ comment_on: POST, schedule: { in: '2h', repeat: '1w', acknowledge_unbounded: true } }))
      .toContain('While that limit is on (TG_MCP_LIMIT_REPLIES), a comment is not repeated. Schedule it without "repeat".');
    expect(sends()).toHaveLength(0);
    // Without that limit nothing is left uncounted, and the comment repeats.
    vi.spyOn(gw.services.writeGate.write, 'dailyLimits', 'get').mockReturnValue({ repliesPerDay: 0, newDialogsPerDay: 0, joinsPerDay: 0, reactionsPerDay: 0 });
    const shown = await prepare('Hello', { comment_on: POST, schedule: { in: '2h', repeat: '1w', acknowledge_unbounded: true } });
    expect(shown.isError, shown.text).toBe(false);
    expect(shown.text).toContain('(604800 seconds)');
  });

  it('tells a model that cannot post in the channel that comments go to its group', async () => {
    gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipant', userId: bigInt(1001), date: 1 } }));
    const reference = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: json({ kind: 'routes' }) });
    expect(reference.text).toContain('Posting: refused, the account lacks the right to post here (Telegram participant rights). Comments under its posts go to its discussion group with "comment_on", checked when prepared.');
    expect((await prepare('Nice post!', { comment_on: POST })).isError).toBe(false);
  });

  it('stops when the comments moved to another group while the file of the comment was uploaded', async () => {
    const reply = await prepare('A chart.', { comment_on: POST, media: await stagedPng() });
    expect(reply.isError, reply.text).toBe(false);
    gw.tg.on('upload.SaveFilePart', () => { discussion.set(POST, { group: OTHER, root: 81 }); return true; });
    expect((await confirm(reply)).text).toContain(`The comments of post ${POST} are no longer where the preview showed them`);
    expect(sends()).toHaveLength(0);
  });

  it('stops parts when the comments moved to another group while their files were uploaded', async () => {
    const reply = await prepare(undefined, { comment_on: POST, parts: [{ text: 'First' }, { media: await stagedPng() }] });
    expect(reply.isError, reply.text).toBe(false);
    gw.tg.on('upload.SaveFilePart', () => { discussion.set(POST, { group: OTHER, root: 81 }); return true; });
    expect((await confirm(reply)).text).toContain(`The comments of post ${POST} are no longer where the preview showed them`);
    expect(sends()).toHaveLength(0);
  });

  it('reports a comment that Telegram put outside the thread', async () => {
    const reply = await prepare('Agreed.', { comment_on: POST, reply_to: 3100 });
    alter = message => { (message.replyTo as Api.MessageReplyHeader).replyToTopId = undefined; };
    expect((await confirm(reply)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['thread'] });
  });

  it('sends every part of a request to the same comments, a part that answers a part in the thread', async () => {
    const reply = await prepare(undefined, { comment_on: POST, parts: [{ text: 'First' }, { text: 'Second', reply_to: { part: 1 } }, { text: 'Third', reply_to: 3100 }] });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain(`comment on post ${POST} of @fixture_channel`);
    expect(reply.text).toContain('part 1: link preview off; answers the post;');
    expect(reply.text).toContain('part 2: link preview off; answers part 1;');
    expect(reply.text).toContain('answers comment 3100');
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified' });
    const replies = gw.tg.callsOf('messages.SendMessage').map(call => (call.request as { replyTo: any }).replyTo);
    expect(replies[0]).toMatchObject({ replyToMsgId: ROOT });
    expect(replies[0].topMsgId).toBeUndefined();
    expect(replies[1]).toMatchObject({ replyToMsgId: 5000, topMsgId: ROOT });
    expect(replies[2]).toMatchObject({ replyToMsgId: 3100, topMsgId: ROOT });
    // One look at the thread at confirmation serves every part.
    expect(gw.tg.callsOf('messages.GetDiscussionMessage')).toHaveLength(2);
  });
});

describe('a comment in a discussion group that charges its members', () => {
  it('pays the price of the group, within "max_stars"', async () => {
    groupStars = 4;
    gw.config.starsDayMax = 10;
    gw.tg.on('payments.GetStarsStatus', () => ({ className: 'payments.StarsStatus', balance: { className: 'StarsAmount', amount: BigInt(9), nanos: 0 }, chats: [], users: [] }));
    expect(await refusal({ comment_on: POST, max_stars: 3 })).toContain('costs 4 Stars (4 in all). Add "max_stars":4 to request_json, which says 3');
    const reply = await prepare('A paid comment.', { comment_on: POST, max_stars: 4 });
    expect(reply.text).toContain('Stars: 4 per message to');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', stars: { spent: 4 } });
    expect(String((gw.tg.last('messages.SendMessage').request as { allowPaidStars?: unknown }).allowPaidStars)).toBe('4');
    expect(gw.services.writeGate.sendStore.starsToday('agent')).toEqual({ settled: 4, reserved: 0, offered: 0 });
  });
});

describe('the unsent rest of comments', () => {
  it('is resumed into the same comments, with the thread looked up again', async () => {
    let refuse = true;
    gw.tg.on('messages.SendMessage', (req: { message: string }) => {
      if (refuse && req.message === 'Second') throw new GatewayError('FLOOD_WAIT', 'Too many requests.', { telegramCode: 'FLOOD_WAIT_45', retryAfter: 45 });
      return deliver(req);
    });
    const reply = await prepare(undefined, { comment_on: POST, parts: [{ text: 'First' }, { text: 'Second' }] });
    expect((await confirm(reply)).structured).toMatchObject({ state: 'partial' });
    refuse = false;
    const rest = await agent.call('tg_send', { op: 'resume', request_json: json({ intent_id: reply.structured!.intent_id }) });
    expect(rest.isError, rest.text).toBe(false);
    expect(rest.text).toContain(`comment on post ${POST} of @fixture_channel (channel, ID ${key(CHANNEL)})`);
    discussion.set(POST, { group: OTHER, root: 81 });
    expect((await confirm(rest)).text).toContain(`The comments of post ${POST} are no longer where the preview showed them`);
    discussion.set(POST, { group: GROUP, root: ROOT });
    const again = await agent.call('tg_send', { op: 'resume', request_json: json({ intent_id: reply.structured!.intent_id }) });
    expect((await confirm(again)).structured).toMatchObject({ state: 'verified' });
    expect(sent().replyTo).toMatchObject({ replyToMsgId: ROOT });
    expect(gw.tg.callsOf('messages.SendMessage').filter(call => (call.request as { message: string }).message === 'Second')).toHaveLength(2);
  });
});

describe('a reply to a message of another chat', () => {
  it('reads the message there, names that chat to Telegram and in the preview, and reads the route back', async () => {
    const reply = await prepare('About that:', { reply_to: { chat: '@other_group', id: 80 } }, '@fixture_group');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain(`reply to message 80 of @other_group (supergroup, ID ${key(OTHER)})`);
    expect(reply.text).toContain('Note: The reply answers a message of another chat: Telegram shows its author');
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    expect(sent().replyTo).toMatchObject({ replyToMsgId: 80 });
    expect(chatOf(sent().replyTo.replyToPeerId)).toBe(OTHER);
    // Spellings of the same chat are one request.
    expect((await prepare('About that:', { reply_to: { chat: key(OTHER), id: 80 } }, '@fixture_group')).text).toContain('Nothing new was prepared');
  });

  it('is an ordinary reply when the chat named is the destination itself', async () => {
    const reply = await prepare('Same chat.', { reply_to: { chat: '@fixture_group', id: 92 } }, '@fixture_group');
    expect(reply.text).toContain('reply to message 92.');
    expect(reply.text).not.toContain('another chat');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified' });
    expect(sent().replyTo.replyToPeerId).toBeUndefined();
    expect((await prepare('Same chat.', { reply_to: 92 }, '@fixture_group')).text).toContain('Nothing new was prepared');
  });

  it('quotes words of the message over there', async () => {
    const reply = await prepare('Yes.', { reply_to: { chat: '@other_group', id: 80 }, quote: 'words over' }, '@fixture_group');
    expect(reply.text).toContain(`reply to message 80 of @other_group (supergroup, ID ${key(OTHER)}) with a quote of it`);
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified' });
    expect(sent().replyTo).toMatchObject({ replyToMsgId: 80, quoteText: 'words over', quoteOffset: 4 });
  });

  it('quotes a long rich message over there, read whole in that chat', async () => {
    const blocks = (...texts: string[]) => texts.map(text => new Api.PageBlockParagraph({ text: new Api.TextPlain({ text }) }));
    store(OTHER, 82, { message: '', richMessage: new Api.RichMessage({ blocks: blocks('Start.'), photos: [], documents: [], part: true }) });
    const whole = new Api.Message({ id: 82, peerId: peerOf(OTHER), date: 1, message: '', richMessage: new Api.RichMessage({ blocks: blocks('Start.', 'The words at the end.'), photos: [], documents: [] }) } as never);
    gw.tg.on('messages.GetRichMessage', (req: { peer: { channelId?: unknown }; id: number }) => (chatOf(req.peer) === OTHER && req.id === 82
      ? { messages: [whole], chats: [group(OTHER)], users: [] } : { messages: [], chats: [], users: [] }));
    const reply = await prepare('Yes.', { reply_to: { chat: '@other_group', id: 82 }, quote: 'words at the end' }, '@fixture_group');
    expect(reply.isError, reply.text).toBe(false);
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect(sent().replyTo).toMatchObject({ replyToMsgId: 82, quoteOffset: 'Start.\nThe '.length });
    expect(chatOf(sent().replyTo.replyToPeerId)).toBe(OTHER);
    expect(gw.tg.callsOf('messages.GetRichMessage').map(call => chatOf((call.request as { peer: { channelId?: unknown } }).peer))).toEqual([OTHER, OTHER]);
  });

  it('needs the right to read that chat, at preparation and at confirmation', async () => {
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: key(OTHER), effect: 'deny' });
    expect(await refusal({ reply_to: { chat: '@other_group', id: 80 } }, '@fixture_group')).toMatch(/ACCESS_DENIED|not allowed/);
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: key(OTHER), effect: 'allow' });
    const reply = await prepare('About that:', { reply_to: { chat: '@other_group', id: 80 } }, '@fixture_group');
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: key(OTHER), effect: 'deny' });
    expect((await confirm(reply)).isError).toBe(true);
    expect(sends()).toHaveLength(0);
  });

  it('stops when the message over there is gone, and reports a reply Telegram kept in this chat', async () => {
    expect(await refusal({ reply_to: { chat: '@other_group', id: 81 } }, '@fixture_group')).toContain(`Message 81 was not found in @other_group (supergroup, ID ${key(OTHER)})`);
    const gone = await prepare('About that:', { reply_to: { chat: '@other_group', id: 80 } }, '@fixture_group');
    chats.get(OTHER)!.delete(80);
    expect((await confirm(gone)).text).toContain('Message 80, which the reply answers, no longer exists.');
    expect(sends()).toHaveLength(0);
    store(OTHER, 80, { message: 'The words over there.' });
    const lost = await prepare('Again:', { reply_to: { chat: '@other_group', id: 80 } }, '@fixture_group');
    alter = message => { (message.replyTo as Api.MessageReplyHeader).replyToPeerId = undefined; };
    expect((await confirm(lost)).structured).toMatchObject({ differences: ['reply_to'] });
  });
});

describe('a reply to a message of another chat, checked to the end', () => {
  it('refuses at preparation when the right to read that chat is taken back while the request is checked', async () => {
    // The owner takes the right back while Telegram is asked for the card of a link, after the chat was opened and before it is read.
    gw.tg.on('messages.GetWebPagePreview', () => {
      revoke(OTHER);
      return { media: new Api.MessageMediaWebPage({ webpage: new Api.WebPage({ id: bigInt(9), hash: 0, url: 'https://example.org/', displayUrl: 'example.org' }) }) };
    });
    expect(await refusal({ reply_to: { chat: '@other_group', id: 80 }, link_preview: 'auto' }, '@fixture_group', 'See https://example.org/'))
      .toContain('This profile cannot read the chat of the answered message, so it cannot answer a message there.');
    expect(gw.tg.callsOf('channels.GetMessages')).toHaveLength(0);
    expect(sends()).toHaveLength(0);
  });

  it('stops when the message over there changed after the preview, but not for what Telegram changes on its own', async () => {
    const reply = await prepare('About that:', { reply_to: { chat: '@other_group', id: 80 } }, '@fixture_group');
    store(OTHER, 80, { message: 'Something else entirely.', editDate: 2 });
    expect((await confirm(reply)).text).toContain(`Message 80 of chat ${key(OTHER)}, which the reply answers, changed since the preview`);
    store(OTHER, 80, { message: 'The words over there.' });
    const replaced = await prepare('About this:', { reply_to: { chat: '@other_group', id: 80 } }, '@fixture_group');
    store(OTHER, 80, { message: 'The words over there.', media: pollMedia(['A', 'B']) as never });
    expect((await confirm(replaced)).text).toContain('changed since the preview');
    expect(sends()).toHaveLength(0);
    // Telegram opens comments and marks that edit hidden: the message still shows the same.
    store(OTHER, 80, { message: 'The words over there.' });
    const opened = await prepare('About it:', { reply_to: { chat: '@other_group', id: 80 } }, '@fixture_group');
    store(OTHER, 80, { message: 'The words over there.', editDate: 3, editHide: true, replies: new Api.MessageReplies({ replies: 0, repliesPts: 1, comments: true, channelId: bigInt(GROUP) }) });
    expect((await confirm(opened)).structured).toMatchObject({ state: 'verified', differences: [] });
  });

  it('refuses a message with protected content, at preparation and when protection is switched on later', async () => {
    store(OTHER, 82, { message: 'Members only.', noforwards: true });
    expect(await refusal({ reply_to: { chat: '@other_group', id: 82 } }, '@fixture_group')).toContain('Message 82 of @other_group (supergroup, ID ' + key(OTHER) + ') has protected content: Telegram does not let it be shown in another chat.');
    const reply = await prepare('About that:', { reply_to: { chat: '@other_group', id: 80 } }, '@fixture_group');
    store(OTHER, 80, { message: 'The words over there.', noforwards: true });
    expect((await confirm(reply)).text).toContain(`Message 80 of chat ${key(OTHER)} has protected content`);
    // So is a message of a chat that protects all its content: switched on before the preview or after it.
    store(OTHER, 80, { message: 'The words over there.' });
    const before = await prepare('About it:', { reply_to: { chat: '@other_group', id: 80 } }, '@fixture_group');
    otherProtected = true;
    expect((await confirm(before)).text).toContain(`Message 80 of chat ${key(OTHER)} has protected content`);
    expect(await refusal({ reply_to: { chat: '@other_group', id: 80 } }, '@fixture_group')).toContain('has protected content');
    expect(sends()).toHaveLength(0);
  });

  it('takes the destination named again without the right to read it, as an ordinary reply', async () => {
    store(ANN, 5, { message: 'Hi from Ann.' });
    writePrivateMode(gw.storage, 'user_a', 'agent', 'send');
    const plain = await prepare('Hi.', { reply_to: 5, verify: 'receipt_only' }, '@ann_user');
    expect(plain.isError, plain.text).toBe(false);
    const named = await prepare('Hi.', { reply_to: { chat: '@ann_user', id: 5 }, verify: 'receipt_only' }, '@ann_user');
    expect(named.text).toContain('Nothing new was prepared');
  });

  it('tells replies to the same ID in this chat and in another one apart', async () => {
    store(GROUP, 80, { message: 'Words here.' });
    const there = await prepare('About that:', { reply_to: { chat: '@other_group', id: 80 } }, '@fixture_group');
    const here = await prepare('About that:', { reply_to: 80 }, '@fixture_group');
    expect(here.structured, here.text).toMatchObject({ state: 'prepared' });
    expect(here.structured!.intent_id).not.toBe(there.structured!.intent_id);
  });
});

describe('a reply by the link of the message', () => {
  const send = (args: Record<string, unknown>) => agent.call('tg_send', { content: 'Yes.', response_format: 'structured', ...args });

  it('answers a message of the same chat, the same request as its ID', async () => {
    const reply = await prepare('Same chat.', { reply_to: 'https://t.me/fixture_group/92' }, '@fixture_group');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('reply to message 92.');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect(sent().replyTo).toMatchObject({ replyToMsgId: 92 });
    expect(sent().replyTo.replyToPeerId).toBeUndefined();
    expect((await prepare('Same chat.', { reply_to: 92 }, '@fixture_group')).text).toContain('Nothing new was prepared');
    expect((await prepare('Same chat.', { reply_to: '92' }, '@fixture_group')).text).toContain('Nothing new was prepared');
    // The same forms are taken as the argument reply_to, which the schema shows as the ID it mostly is.
    for (const reply_to of ['92', 'https://t.me/fixture_group/92', { id: 92 }, { message_id: '92' }]) {
      expect((await agent.call('tg_send', { chat: '@fixture_group', content: 'Same chat.', reply_to })).text, JSON.stringify(reply_to)).toContain('Nothing new was prepared');
    }
    // Plain text is prepared as content is, in plain text, and its reply_to is read the same way.
    expect((await agent.call('tg_send', { chat: '@fixture_group', text: 'Plain.', reply_to: 1.5 })).text).toContain('request_json.reply_to: a message ID of this chat');
    const plain = await agent.call('tg_send', { chat: '@fixture_group', text: '**Plain.**', reply_to: '92' });
    expect(plain.text).toMatch(/^Prepared, nothing sent yet: tg_send v1/);
    expect(plain.text).toContain('**Plain.**');
    expect(plain.text).toContain('reply to message 92.');
  });

  it('takes the chat from the link when "chat" is left out, or is the link itself', async () => {
    const byLink = await send({ chat: 'https://t.me/fixture_group/92' });
    expect(byLink.isError, byLink.text).toBe(false);
    expect(byLink.text).toContain(`To: @fixture_group (supergroup, ID ${key(GROUP)}).`);
    expect(byLink.text).toContain('reply to message 92.');
    const inRequest = await agent.call('tg_send', { content: 'Yes.', request_json: json({ reply_to: 'https://t.me/fixture_group/92' }) });
    expect(inRequest.text).toContain('Nothing new was prepared');
    // A link as "chat" names the message answered: the request names none of its own.
    expect((await send({ chat: 'https://t.me/fixture_group/92', request_json: json({ reply_to: 90 }) })).text).toContain('"chat" is a link to message 92');
    expect((await agent.call('tg_send', { content: 'Yes.' })).text).toContain('op=prepare needs "chat": the destination, or a t.me link to the message it answers.');
    expect(sends()).toHaveLength(0);
  });

  it('comments under a channel post by its link, and answers a comment by its link', async () => {
    const comment = await send({ chat: `https://t.me/fixture_channel/${POST}`, content: '**Nice** post!' });
    expect(comment.isError, comment.text).toBe(false);
    expect(comment.text).toContain(`To: @fixture_group (supergroup, ID ${key(GROUP)}).`);
    expect(comment.text).toContain(`comment on post ${POST} of @fixture_channel (channel, ID ${key(CHANNEL)}).`);
    expect((await confirm(comment)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect(chatOf(sent().peer)).toBe(GROUP);
    expect(sent().replyTo).toMatchObject({ replyToMsgId: ROOT });
    expect((gw.tg.last('messages.SendMessage').request as { entities: Array<{ className: string }> }).entities.map(e => e.className)).toEqual(['MessageEntityBold']);
    const answer = await send({ chat: `https://t.me/fixture_channel/${POST}?comment=3100`, content: 'Agreed.' });
    expect(answer.isError, answer.text).toBe(false);
    expect(answer.text).toContain(`comment on post ${POST} of @fixture_channel (channel, ID ${key(CHANNEL)}); reply to comment 3100.`);
    // The comment named by "chat" goes to the comments; another chat with a comment link is refused.
    expect((await prepare('Elsewhere.', { reply_to: `https://t.me/fixture_channel/${POST}?comment=3100` }, '@other_group')).text)
      .toContain(`request_json.reply_to is comment 3100 under post ${POST} of @fixture_channel`);
  });

  it('needs the rights of the profile on the chat of the link before it says anything of that chat', async () => {
    revoke(CHANNEL);
    for (const call of [
      send({ chat: `https://t.me/fixture_channel/${POST}` }),
      prepare('Elsewhere.', { reply_to: `https://t.me/fixture_channel/${POST}?comment=3100` }, '@other_group'),
      prepare('Elsewhere.', { reply_to: `https://t.me/fixture_channel/${POST}` }, '@fixture_group'),
    ]) {
      const reply = await call;
      expect(reply.text).toContain('Error: ACCESS_DENIED');
      expect(reply.text).not.toContain('Fixture Channel');
    }
    revoke(OTHER);
    expect((await prepare('About that:', { reply_to: 'https://t.me/other_group/80' }, '@fixture_group')).text).toContain('Error: ACCESS_DENIED');
    expect(sends()).toHaveLength(0);
    expect(gw.tg.callsOf('messages.GetDiscussionMessage')).toHaveLength(0);
  });

  it('looks the chat up once when "chat" names the chat of the link', async () => {
    const before = gw.tg.callsOf('contacts.ResolveUsername').length;
    expect((await prepare('Once.', { reply_to: 'https://t.me/fixture_group/92' }, '@fixture_group')).isError).toBe(false);
    expect(gw.tg.callsOf('contacts.ResolveUsername').length - before).toBe(1);
    // A link to the chat, with or without its scheme, is the chat of the link too.
    for (const chat of ['https://t.me/fixture_group', 't.me/fixture_group']) {
      const count = gw.tg.callsOf('contacts.ResolveUsername').length;
      expect((await prepare('Linked.', { reply_to: 'https://t.me/fixture_group/92' }, chat)).isError).toBe(false);
      expect(gw.tg.callsOf('contacts.ResolveUsername').length - count, chat).toBe(1);
    }
    // A bare word may be the title of a chat of the account: it is looked up as any "chat" is, not taken as the handle of the link.
    const bare = gw.tg.callsOf('contacts.ResolveUsername').length;
    await prepare('Bare.', { reply_to: 'https://t.me/fixture_group/92' }, 'fixture_group');
    expect(gw.tg.callsOf('contacts.ResolveUsername').length - bare).toBeGreaterThan(1);
  });

  it('answers a message of another chat named by the link, with words of it quoted', async () => {
    const reply = await prepare('About that:', { reply_to: 'https://t.me/other_group/80', quote: 'words over' }, '@fixture_group');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain(`reply to message 80 of @other_group (supergroup, ID ${key(OTHER)}) with a quote of it`);
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect(sent().replyTo).toMatchObject({ replyToMsgId: 80, quoteText: 'words over', quoteOffset: 4 });
    expect(chatOf(sent().replyTo.replyToPeerId)).toBe(OTHER);
    // The same reply spelled as an object with the quote inside it is the same request.
    expect((await prepare('About that:', { reply_to: { chat: '@other_group', message_id: 80, quote: 'words over' } }, '@fixture_group')).text).toContain('Nothing new was prepared');
    expect(await refusal({ reply_to: { chat: '@other_group', id: 80, quote: 'words' }, quote: 'over' }, '@fixture_group')).toContain('"quote"');
  });
});

describe('a reply to a story', () => {
  it('answers a story of the person of a private chat, checks it exists and reads the story header back', async () => {
    const reply = await prepare('Lovely!', { reply_to: { story: 7 } }, '@ann_user');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Options: link preview off; reply to story 7 of this person.');
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    expect(sent().replyTo).toMatchObject({ className: 'InputReplyToStory', storyId: 7 });
    expect(chatOf(sent().replyTo.peer)).toBe(ANN);
    // Looked up at preparation and again at confirmation.
    expect(gw.tg.callsOf('stories.GetStoriesByID')).toHaveLength(2);
  });

  it('refuses a missing story, a story in a group, and stops when the story expired after the preview', async () => {
    expect(await refusal({ reply_to: { story: 8 } }, '@ann_user')).toContain('Story 8 of this person was not found');
    expect(await refusal({ reply_to: { story: 7 } }, '@fixture_group')).toContain('A reply to a story goes to the private chat with the person who posted it');
    const reply = await prepare('Lovely!', { reply_to: { story: 7 } }, '@ann_user');
    stories.delete(7);
    expect((await confirm(reply)).text).toContain('Story 7, which the reply answers, is no longer there');
    expect(sends()).toHaveLength(0);
  });

  it('stops when the story expired while the file of the reply was uploaded', async () => {
    const reply = await prepare('Lovely!', { reply_to: { story: 7 }, media: await stagedPng() }, '@ann_user');
    expect(reply.isError, reply.text).toBe(false);
    gw.tg.on('upload.SaveFilePart', () => { stories.delete(7); return true; });
    expect((await confirm(reply)).text).toContain('Story 7, which the reply answers, is no longer there');
    expect(sends()).toHaveLength(0);
  });

  it('reports a story header on a message approved as no reply', async () => {
    const reply = await prepare('Hello Ann.', {}, '@ann_user');
    alter = message => { (message as { replyTo?: Api.TypeMessageReplyHeader }).replyTo = new Api.MessageReplyStoryHeader({ peer: new Api.PeerUser({ userId: bigInt(ANN) }), storyId: 7 }); };
    expect((await confirm(reply)).structured).toMatchObject({ differences: ['reply_to'] });
  });

  it('reports a message Telegram did not attach to the story', async () => {
    const reply = await prepare('Lovely!', { reply_to: { story: 7 } }, '@ann_user');
    alter = message => { message.replyTo = undefined; };
    expect((await confirm(reply)).structured).toMatchObject({ differences: ['reply_to'] });
    // Another story of that person, and that story number of another person, are another reply.
    const other = await prepare('Lovely, really!', { reply_to: { story: 7 } }, '@ann_user');
    alter = message => { (message as { replyTo?: Api.TypeMessageReplyHeader }).replyTo = new Api.MessageReplyStoryHeader({ peer: new Api.PeerUser({ userId: bigInt(ANN) }), storyId: 8 }); };
    expect((await confirm(other)).structured).toMatchObject({ differences: ['reply_to'] });
    const person = await prepare('Lovely again!', { reply_to: { story: 7 } }, '@ann_user');
    alter = message => { (message as { replyTo?: Api.TypeMessageReplyHeader }).replyTo = new Api.MessageReplyStoryHeader({ peer: new Api.PeerUser({ userId: bigInt(43) }), storyId: 7 }); };
    expect((await confirm(person)).structured).toMatchObject({ differences: ['reply_to'] });
  });
});

describe('a reply about an answer of a poll or an item of a checklist', () => {
  it('binds the answer by its bytes and words, shows them, and reads them back', async () => {
    const reply = await prepare('Wednesday works.', { reply_to: 90, poll_option: 2 }, '@fixture_group');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('reply to message 90, about answer 2 of its poll, "Wednesday".');
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    expect(sent().replyTo).toMatchObject({ replyToMsgId: 90 });
    expect(Buffer.from(sent().replyTo.pollOption).toString()).toBe('1');
    // Another answer is another request.
    expect((await prepare('Wednesday works.', { reply_to: 90, poll_option: 3 }, '@fixture_group')).structured).toMatchObject({ state: 'prepared' });
  });

  it('keeps the words of an answer inside the quotes the preview puts around them', async () => {
    store(GROUP, 94, { message: '', media: pollMedia(['Green\u201d; silent; \u201cx', 'A'.repeat(100)]) as never });
    expect((await prepare('This.', { reply_to: 94, poll_option: 1 }, '@fixture_group')).text).toContain(`about answer 1 of its poll, "Green'; silent; 'x".`);
    // An answer of a poll has up to 100 characters: all of them are shown.
    expect((await prepare('That.', { reply_to: 94, poll_option: 2 }, '@fixture_group')).text).toContain(`about answer 2 of its poll, "${'A'.repeat(100)}".`);
  });

  it('binds an item of a checklist by its ID, counted by its place', async () => {
    const reply = await prepare('On it.', { reply_to: 91, checklist_item: 2 }, '@fixture_group');
    expect(reply.text).toContain('reply to message 91, about item 2 of its checklist, "Call Ann".');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect(sent().replyTo).toMatchObject({ replyToMsgId: 91, todoItemId: 4 });
  });

  it('refuses a place beyond the list and a message of another kind', async () => {
    expect(await refusal({ reply_to: 90, poll_option: 4 }, '@fixture_group')).toContain('The poll of message 90 has 3 answers: poll_option is a number from 1 to 3.');
    expect(await refusal({ reply_to: 92, poll_option: 1 }, '@fixture_group')).toContain('Message 92 is not a poll');
    expect(await refusal({ reply_to: 91, checklist_item: 3 }, '@fixture_group')).toContain('The checklist of message 91 has 2 items');
    expect(await refusal({ reply_to: 90, checklist_item: 1 }, '@fixture_group')).toContain('Message 90 is not a checklist');
    // An answer Telegram gives without the bytes that identify it cannot be what a reply is about.
    const odd = pollMedia(['Yes', 'No']);
    delete (odd.poll.answers[0] as { option?: Buffer }).option;
    store(GROUP, 93, { message: '', media: odd as never });
    expect(await refusal({ reply_to: 93, poll_option: 1 }, '@fixture_group')).toContain('The poll of message 93 has 2 answers');
  });

  it('stops when the answer or the item changed after the preview', async () => {
    const poll = await prepare('Wednesday works.', { reply_to: 90, poll_option: 2 }, '@fixture_group');
    store(GROUP, 90, { message: '', media: pollMedia(['Monday', 'Thursday', 'Friday']) as never });
    expect((await confirm(poll)).text).toContain('The answer of the poll the reply is about changed in message 90 since the preview.');
    const list = await prepare('On it.', { reply_to: 91, checklist_item: 2 }, '@fixture_group');
    store(GROUP, 91, { message: '', media: todoMedia([[1, 'Buy milk']]) as never });
    expect((await confirm(list)).text).toContain('The item of the checklist the reply is about changed in message 91 since the preview.');
    // An item renamed under the same ID is another item too.
    store(GROUP, 91, { message: '', media: todoMedia([[1, 'Buy milk'], [4, 'Call Ann']]) as never });
    const renamed = await prepare('On it again.', { reply_to: 91, checklist_item: 2 }, '@fixture_group');
    store(GROUP, 91, { message: '', media: todoMedia([[1, 'Buy milk'], [4, 'Call Bob']]) as never });
    expect((await confirm(renamed)).text).toContain('The item of the checklist the reply is about changed in message 91 since the preview.');
    expect(sends()).toHaveLength(0);
  });

  it('reads the answer once more after the file of the reply was uploaded', async () => {
    const reply = await prepare('This one.', { media: await stagedPng(), reply_to: 90, poll_option: 2 }, '@fixture_group');
    expect(reply.isError, reply.text).toBe(false);
    // The poll is replaced while the file travels: the reply would be about another answer.
    gw.tg.on('upload.SaveFilePart', () => { store(GROUP, 90, { message: '', media: pollMedia(['Monday', 'Thursday', 'Friday']) as never }); return true; });
    expect((await confirm(reply)).text).toContain('The answer of the poll the reply is about changed in message 90 since the preview.');
    expect(sends()).toHaveLength(0);
  });

  it('reports a reply that lost the answer or the item', async () => {
    const poll = await prepare('Wednesday works.', { reply_to: 90, poll_option: 2 }, '@fixture_group');
    alter = message => { (message.replyTo as Api.MessageReplyHeader).pollOption = undefined; };
    expect((await confirm(poll)).structured).toMatchObject({ differences: ['poll_option'] });
    const list = await prepare('On it.', { reply_to: 91, checklist_item: 2 }, '@fixture_group');
    alter = message => { (message.replyTo as Api.MessageReplyHeader).todoItemId = 1; };
    expect((await confirm(list)).structured).toMatchObject({ differences: ['checklist_item'] });
  });
});
