import { Api } from 'teleproto';
import { RPCMessageToError } from 'teleproto/errors';
import bigInt from 'big-integer';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestGateway, type TestClient, type TestGateway } from '../../__tests__/helpers/gateway.js';
import { rawChannel, rawMessage, rawUser } from '../../__tests__/helpers/fakeTg.js';
import { writePrivateMode } from '../../policy/scopes.js';
import { classifyError, GatewayError } from '../../core/errors.js';

const CHANNEL = 500;
const GROUP = 600;
const FORUM = 650;
const FRIEND = 42;
/** A basic group: its messages share the ID space of the account's private chats. */
const BASIC = '-77';
const ALL = ['core', 'write'];

let gw: TestGateway;
let user_a: TestClient;
let clock: number;
/** Messages of each chat by ID, as Telegram returns them now. */
let messages: Map<string, Map<number, Record<string, unknown>>>;

const channel = (extra: Record<string, unknown> = {}) => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel', ...extra });
const group = (extra: Record<string, unknown> = {}) => rawChannel(GROUP, { broadcast: false, megagroup: true, username: 'fixture_group', title: 'Fixture Group', ...extra });
const forum = () => rawChannel(FORUM, { broadcast: false, megagroup: true, forum: true, username: 'fixture_forum', title: 'Fixture Forum' });
const friend = () => rawUser(FRIEND, { username: 'friend', firstName: 'Friend' });
const chatOf = (key: string) => messages.get(key) ?? new Map<number, Record<string, unknown>>();
const put = (key: string, message: Record<string, unknown>) => {
  messages.set(key, chatOf(key).set(message.id as number, message));
};
/** A poll of three answers with their option bytes 0, 1 and 2, and this account's vote. */
const poll = (chosen: number[] = [], extra: Record<string, unknown> = {}, results = true, min = false) => ({
  className: 'MessageMediaPoll',
  poll: { className: 'Poll', question: { text: 'Which snack?' }, answers: ['Chips', 'Fruit', 'Cake'].map((text, index) => ({ text: { text }, option: Buffer.from([index]) })), ...extra },
  results: { totalVoters: 5, ...(min ? { min: true } : {}), results: results ? [0, 1, 2].map(index => ({ option: Buffer.from([index]), voters: index + 1, chosen: chosen.includes(index + 1) })) : [] },
});
const channelKey = (id: number) => `-100${'0'.repeat(10 - String(id).length)}${id}`;

beforeEach(async () => {
  clock = Date.UTC(2026, 9, 1, 12, 0, 0);
  messages = new Map();
  gw = makeTestGateway({ now: () => clock });
  gw.config.toolsets = ALL;
  user_a = await gw.client('user_a', ALL);
  gw.tg.on('contacts.ResolveUsername', (req: { username: string }) => {
    if (req.username === 'friend') return { peer: { className: 'PeerUser', userId: BigInt(FRIEND) }, chats: [], users: [friend()] };
    const [chat, id] = req.username === 'fixture_group' ? [group(), GROUP] : req.username === 'fixture_forum' ? [forum(), FORUM] : [channel(), CHANNEL];
    return { peer: { className: 'PeerChannel', channelId: BigInt(id) }, chats: [chat], users: [] };
  });
  gw.tg.on('channels.GetMessages', (req: { channel: { channelId: unknown }; id: Array<{ id: number }> }) => {
    const id = Number(String(req.channel.channelId));
    return {
      messages: req.id.map(({ id: messageId }) => chatOf(channelKey(id)).get(messageId) ?? { className: 'MessageEmpty', id: messageId }),
      chats: [channel(), group()], users: [],
    };
  });
  gw.tg.on('messages.GetMessages', (req: { id: Array<{ id: number }> }) => ({
    messages: req.id.map(({ id }) => chatOf(String(FRIEND)).get(id) ?? chatOf(BASIC).get(id) ?? { className: 'MessageEmpty', id }), chats: [], users: [friend()],
  }));
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipant' }, chats: [], users: [] }));
  gw.tg.on('channels.GetChannels', (req: { id: Array<{ channelId: unknown }> }) => ({
    chats: req.id.map(({ channelId }) => ({ [CHANNEL]: channel(), [GROUP]: group(), [FORUM]: forum() })[Number(String(channelId))]).filter(Boolean),
  }));
  put(channelKey(CHANNEL), rawMessage(CHANNEL, 10, { out: true, post: true, message: 'Our post' }));
  put(channelKey(CHANNEL), rawMessage(CHANNEL, 11, { post: true, message: 'Not ours' }));
  put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll(), message: '' }));
});

afterEach(async () => {
  await user_a.close();
  gw.cleanup();
});

const approvalIdOf = (text: string): string => text.match(/approval_id (ap_[0-9a-f]+)/)![1]!;
const confirm = (approvalId: string) => user_a.call('tg_confirm', { approval_id: approvalId });
const status = (approvalId: string) => user_a.call('tg_confirm', { approval_id: approvalId, action: 'status' });
const store = () => gw.services.writeGate.store;
/** Telegram error as the gateway receives it after teleproto. */
const telegramError = (message: string, method: string): GatewayError =>
  classifyError(RPCMessageToError({ errorCode: 400, errorMessage: message } as never, { className: method } as never));
/** A basic group the account knows by its ID. */
const knowBasicGroup = () => gw.storage.entities.put({ accountId: 'agent', peerKey: BASIC, kind: 'chat', accessHash: null, username: null, title: 'Old Group', meta: { participants: 3 } });

describe('tg_manage: delete', () => {
  beforeEach(() => {
    gw.tg.on('channels.DeleteMessages', (req: { id: number[] }) => {
      for (const id of req.id) chatOf(channelKey(CHANNEL)).delete(id);
      return { className: 'messages.AffectedMessages', pts: 1, ptsCount: 1 };
    });
    gw.tg.on('messages.DeleteMessages', (req: { id: number[] }) => {
      for (const id of req.id) { chatOf(String(FRIEND)).delete(id); chatOf(BASIC).delete(id); }
      return { className: 'messages.AffectedMessages', pts: 1, ptsCount: 1 };
    });
  });

  it('deletes a message this account sent only after confirmation, and reads it back', async () => {
    const reply = await user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/10' });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Delete https://t.me/fixture_channel/10, sent by this account 2026-09-21 14:23 UTC, from the channel. It cannot be undone.');
    // What goes is shown as content of the chat.
    expect(reply.text).toMatch(/The message as it is now:\n#10 2026-09-21 14:23[^\n]*\n> Our post(\n|$)/);
    expect(reply.text).not.toContain('Text, exactly as it will be sent');
    expect(gw.tg.callsOf('channels.DeleteMessages')).toHaveLength(0);
    expect((await user_a.call('tg_manage', { op: 'delete', chat: '@fixture_channel', id: 10 })).text).toContain('already prepared');

    const done = await confirm(approvalIdOf(reply.text));
    expect(done.text).toBe('Done: Message https://t.me/fixture_channel/10 is deleted. Read back: the message is gone.');
    const call = gw.tg.last('channels.DeleteMessages');
    expect(call.request.id).toEqual([10]);
    expect(call.options).toMatchObject({ write: true, singleAttempt: true, expectedTelegramUserId: gw.storage.accounts.get('agent')!.tgUserId });
    expect(() => call.request.getBytes()).not.toThrow();
    expect(store().writesSince('agent', 'delete', 0)).toBe(1);
    // Confirming again reports the outcome and deletes nothing more.
    expect((await confirm(approvalIdOf(reply.text))).text).toContain('is already executed');
    // Its status repeats the outcome too.
    expect((await status(approvalIdOf(reply.text))).text)
      .toBe(`Request ${approvalIdOf(reply.text)} is executed: Message https://t.me/fixture_channel/10 is deleted. Read back: the message is gone.`);
    expect(gw.tg.callsOf('channels.DeleteMessages')).toHaveLength(1);
  });

  it('deletes several messages of a chat under one approval, each as it was shown', async () => {
    put(channelKey(CHANNEL), rawMessage(CHANNEL, 12, { out: true, post: true, message: 'Test one' }));
    put(channelKey(CHANNEL), rawMessage(CHANNEL, 13, { out: true, post: true, message: 'Test two' }));
    const reply = await user_a.call('tg_manage', { op: 'delete', chat: '@fixture_channel', ids: [13, 10, 12] });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Delete 3 messages in @fixture_channel, all sent by this account: #10, #12, #13, from the channel. It cannot be undone.');
    expect(reply.text).toMatch(/The messages as they are now:\n#10 [^\n]*\n> Our post\n#12 [^\n]*\n> Test one\n#13 [^\n]*\n> Test two$/);
    // One of them again, alone or among others, is already prepared.
    expect((await user_a.call('tg_manage', { op: 'delete', chat: '@fixture_channel', id: 12 })).text).toContain('Deleting this message is already prepared');
    expect((await user_a.call('tg_manage', { op: 'delete', chat: '@fixture_channel', ids: [13] })).text).toContain('already prepared');
    expect(gw.tg.callsOf('channels.DeleteMessages')).toHaveLength(0);
    const done = await confirm(approvalIdOf(reply.text));
    expect(done.text).toBe('Done: The 3 messages in @fixture_channel are deleted. Read back: they are gone.');
    expect(gw.tg.last('channels.DeleteMessages').request.id).toEqual([10, 12, 13]);
    expect(gw.tg.callsOf('channels.DeleteMessages')).toHaveLength(1);
    expect(store().writesSince('agent', 'delete', 0)).toBe(3);
  });

  it('refuses several messages that are not all this account\'s, gone, named twice or named with a link', async () => {
    put(channelKey(CHANNEL), rawMessage(CHANNEL, 12, { out: true, post: true, message: 'Test one' }));
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ chat: '@fixture_channel', ids: [10, 11] }, 'Message #11 was not sent by this account: tg_manage deletes only messages this account sent. Nothing was prepared.'],
      [{ chat: '@fixture_channel', ids: [10, 98, 99] }, 'Messages #98, #99 were not found in @fixture_channel: deleted, or the ID is wrong.'],
      [{ chat: '@fixture_channel', ids: [10, 10] }, 'Name each message once in "ids".'],
      [{ chat: 'https://t.me/fixture_channel/10', ids: [10, 12] }, 'not a link to one of them'],
      [{ chat: 'https://t.me/fixture_channel/10', ids: [12] }, '"chat" links to message 10, and "id" is 12: pass one.'],
      [{ link: 'https://t.me/fixture_channel/10', ids: [12] }, '"ids" takes "chat"'],
      [{ op: 'pin', chat: '@fixture_channel', ids: [12] }, '"ids" belongs to op=delete, not op=pin.'],
    ];
    for (const [args, text] of cases) {
      const reply = await user_a.call('tg_manage', { op: 'delete', ...args });
      expect(reply.isError, JSON.stringify(args)).toBe(true);
      expect(reply.text, JSON.stringify(args)).toContain(text);
    }
    // One that changed after the preview stops all of them.
    const reply = await user_a.call('tg_manage', { op: 'delete', chat: '@fixture_channel', ids: [10, 12] });
    put(channelKey(CHANNEL), rawMessage(CHANNEL, 12, { out: true, post: true, message: 'Test one, edited', editDate: 1_790_001_000 }));
    const changed = await confirm(approvalIdOf(reply.text));
    expect(changed.text).toContain('Message #12 changed since the preview. Nothing was deleted.');
    expect(gw.tg.callsOf('channels.DeleteMessages')).toHaveLength(0);
  });

  it('confirms several requests the owner agreed to together, in turn, and stops at the first that fails', async () => {
    put(channelKey(CHANNEL), rawMessage(CHANNEL, 12, { out: true, post: true, message: 'Test one' }));
    put(channelKey(CHANNEL), rawMessage(CHANNEL, 13, { out: true, post: true, message: 'Test two' }));
    const [a, b] = [10, 12].map(async id => approvalIdOf((await user_a.call('tg_manage', { op: 'delete', chat: '@fixture_channel', id })).text));
    const both = await user_a.call('tg_confirm', { approval_ids: [await a, await b] });
    expect(both.isError, both.text).toBe(false);
    expect(both.text).toBe(`${await a}: Done: Message https://t.me/fixture_channel/10 is deleted. Read back: the message is gone.\n\n`
      + `${await b}: Done: Message https://t.me/fixture_channel/12 is deleted. Read back: the message is gone.`);
    expect(gw.tg.callsOf('channels.DeleteMessages')).toHaveLength(2);

    // A request that fails stops the ones after it, which stay as they were.
    put(channelKey(CHANNEL), rawMessage(CHANNEL, 14, { out: true, post: true, message: 'Test three' }));
    const c = approvalIdOf((await user_a.call('tg_manage', { op: 'delete', chat: '@fixture_channel', id: 13 })).text);
    const d = approvalIdOf((await user_a.call('tg_manage', { op: 'delete', chat: '@fixture_channel', id: 14 })).text);
    put(channelKey(CHANNEL), rawMessage(CHANNEL, 13, { out: true, post: true, message: 'Test two, edited', editDate: 1_790_001_000 }));
    const stopped = await user_a.call('tg_confirm', { approval_ids: [c, d] });
    expect(stopped.isError).toBe(true);
    expect(stopped.text).toContain(`${c}: Error: EDIT_CONFLICT\nThe action was confirmed but failed: Message #13 changed since the preview.`);
    expect(stopped.text).toContain(`Not confirmed after ${c}: ${d}. Each still waits: confirm them without ${c} once it is dealt with.`);
    expect(gw.tg.callsOf('channels.DeleteMessages')).toHaveLength(2);
    expect((await status(d)).text).toMatch(new RegExp(`^Request ${d} is waiting for`));
    // The same list again: the request that failed is not done, and stops the rest again.
    const again = await user_a.call('tg_confirm', { approval_ids: [c, d] });
    expect(again.isError).toBe(true);
    expect(again.text).toContain(`${c}: Request ${c} is already failed`);
    expect(again.text).toContain(`Not confirmed after ${c}: ${d}.`);
    expect(gw.tg.callsOf('channels.DeleteMessages')).toHaveLength(2);

    // Rejecting and reading the status act on every request; none of them acts in Telegram.
    const e = approvalIdOf((await user_a.call('tg_manage', { op: 'pin', chat: '@fixture_channel', id: 14 })).text);
    const looked = await user_a.call('tg_confirm', { approval_ids: [c, d, e], action: 'status' });
    expect(looked.isError, looked.text).toBe(false);
    expect(looked.text.split('\n\n').map(line => line.split(':')[0])).toEqual([c, d, e]);
    const rejected = await user_a.call('tg_confirm', { approval_ids: [d, e], action: 'reject' });
    expect(rejected.text).toBe(`${d}: Request ${d} is rejected. Nothing was done in Telegram.\n\n${e}: Request ${e} is rejected. Nothing was done in Telegram.`);
    // Every request is found, and of the account named, before any is acted upon.
    const f = approvalIdOf((await user_a.call('tg_manage', { op: 'pin', chat: '@fixture_channel', id: 14 })).text);
    for (const [args, text] of [[{ approval_ids: [f, 'ap_0000000000'], action: 'reject' }, 'Approval "ap_0000000000" not found.'],
      [{ approval_ids: [f], account: 'user_b' }, `Request ${f} was prepared for account agent, not user_b. Nothing was done.`]] as const) {
      const reply = await user_a.call('tg_confirm', args);
      expect(reply.isError).toBe(true);
      expect(reply.text).toContain(text);
    }
    expect((await status(f)).text).toMatch(new RegExp(`^Request ${f} is waiting for`));

    const refusals: Array<[Record<string, unknown>, string]> = [
      [{}, 'Pass "approval_id", or "approval_ids"'],
      [{ approval_id: d, approval_ids: [d] }, 'Pass "approval_id", or "approval_ids"'],
      [{ approval_ids: [d, d] }, 'Name each request once in "approval_ids".'],
      [{ approval_ids: [d], text: 'Other words' }, '"text" rewords one request'],
      [{ approval_id: d, account: 'user_b' }, `Request ${d} was prepared for account agent, not user_b. Nothing was done.`],
    ];
    for (const [args, text] of refusals) {
      const reply = await user_a.call('tg_confirm', args);
      expect(reply.isError, JSON.stringify(args)).toBe(true);
      expect(reply.text).toContain(text);
    }
    expect(gw.tg.callsOf('channels.DeleteMessages')).toHaveLength(2);
  });

  it('stops a batch at an action whose outcome is unknown, and journals each message of a deletion so cut off', async () => {
    put(channelKey(CHANNEL), rawMessage(CHANNEL, 12, { out: true, post: true, message: 'Test one' }));
    put(channelKey(CHANNEL), rawMessage(CHANNEL, 13, { out: true, post: true, message: 'Test two' }));
    const a = approvalIdOf((await user_a.call('tg_manage', { op: 'delete', chat: '@fixture_channel', ids: [10, 12] })).text);
    const b = approvalIdOf((await user_a.call('tg_manage', { op: 'pin', chat: '@fixture_channel', id: 13 })).text);
    gw.tg.on('channels.DeleteMessages', () => { throw new GatewayError('UNAVAILABLE', 'Telegram did not return a definitive result for the write.', { outcomeUnknown: true }); });
    const reply = await user_a.call('tg_confirm', { approval_ids: [a, b] });
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain(`${a}: Error: UNAVAILABLE\nThe action was confirmed but failed: Telegram did not return a definitive result for the write.\noutcome: unknown`);
    expect(reply.text).toContain(`Not confirmed after ${a}: ${b}. Each still waits: confirm them without ${a} once it is dealt with, after tg_confirm action=status has read what it did.`);
    expect(gw.tg.callsOf('messages.UpdatePinnedMessage')).toHaveLength(0);
    expect(store().writesSince('agent', 'delete', 0)).toBe(2);
  });

  it('deletes one message named in "ids" as one named by "id"', async () => {
    const reply = await user_a.call('tg_manage', { op: 'delete', chat: '@fixture_channel', ids: [10] });
    expect(reply.text).toContain('Delete https://t.me/fixture_channel/10, sent by this account');
    expect((await confirm(approvalIdOf(reply.text))).text).toBe('Done: Message https://t.me/fixture_channel/10 is deleted. Read back: the message is gone.');
  });

  it('deletes only messages this account sent, as they were shown', async () => {
    const other = await user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/11' });
    expect(other.isError).toBe(true);
    expect(other.text).toContain('was not sent by this account');
    expect((await user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/12' })).text).toContain('Error: MESSAGE_NOT_FOUND');

    const reply = await user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/10' });
    put(channelKey(CHANNEL), rawMessage(CHANNEL, 10, { out: true, post: true, message: 'Our post, edited', editDate: 1_790_001_000 }));
    const changed = await confirm(approvalIdOf(reply.text));
    expect(changed.isError).toBe(true);
    expect(changed.text).toContain('changed since the preview. Nothing was deleted');
    expect(gw.tg.callsOf('channels.DeleteMessages')).toHaveLength(0);

    const again = await user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/10' });
    chatOf(channelKey(CHANNEL)).delete(10);
    const gone = await confirm(approvalIdOf(again.text));
    expect(gone.text).toContain('is gone: it was deleted. Nothing was deleted');
    expect(gw.tg.callsOf('channels.DeleteMessages')).toHaveLength(0);
  });

  it('deletes a message of a private chat for both sides, and names one item of an album', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
    put(String(FRIEND), { className: 'Message', id: 5, out: true, peerId: new Api.PeerUser({ userId: bigInt(FRIEND) }), date: 1_790_000_000, message: 'see you', groupedId: bigInt(9) });
    const reply = await user_a.call('tg_manage', { op: 'delete', chat: '@friend', id: 5 });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('for both sides of the private chat. It cannot be undone. It is one item of an album: the other items stay.');
    expect((await confirm(approvalIdOf(reply.text))).text).toBe('Done: Message #5 in @friend is deleted. Read back: the message is gone.');
    expect(gw.tg.last('messages.DeleteMessages').request).toMatchObject({ id: [5], revoke: true });
    // A private chat open for sending only is not read, so no message of it is shown or deleted.
    writePrivateMode(gw.storage, 'user_a', 'agent', 'send');
    expect((await user_a.call('tg_manage', { op: 'delete', chat: '@friend', id: 6 })).text).toContain('Error: ACCESS_DENIED');
  });

  it('deletes a message of a basic group for everyone', async () => {
    knowBasicGroup();
    put(BASIC, { className: 'Message', id: 8, out: true, peerId: new Api.PeerChat({ chatId: bigInt(77) }), date: 1_790_000_000, message: 'typo' });
    const reply = await user_a.call('tg_manage', { op: 'delete', chat: BASIC, id: 8 });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('for everyone in the chat. It cannot be undone.');
    expect((await confirm(approvalIdOf(reply.text))).text).toContain('is deleted. Read back: the message is gone.');
    expect(gw.tg.last('messages.DeleteMessages').request).toMatchObject({ id: [8], revoke: true });
  });

  it('deletes a comment of this account by the link of the comment', async () => {
    gw.tg.on('channels.GetFullChannel', () => ({ fullChat: { className: 'ChannelFull', linkedChatId: BigInt(GROUP) }, chats: [channel(), group()] }));
    gw.tg.on('messages.GetDiscussionMessage', () => ({ messages: [rawMessage(GROUP, 79, { message: 'Our post' })], chats: [group(), channel()], users: [] }));
    put(channelKey(GROUP), rawMessage(GROUP, 80, { out: true, message: 'my comment', replyTo: { className: 'MessageReplyHeader', replyToMsgId: 79, replyToTopId: 79 } }));
    gw.tg.on('channels.DeleteMessages', (req: { id: number[] }) => {
      for (const id of req.id) chatOf(channelKey(GROUP)).delete(id);
      return { className: 'messages.AffectedMessages', pts: 1, ptsCount: 1 };
    });
    // A comment link given as the chat names the comment: "id" may repeat it, and the ID of its post is refused.
    expect((await user_a.call('tg_manage', { op: 'delete', chat: 'https://t.me/fixture_channel/10?comment=80', id: 10 })).text)
      .toContain('"chat" links to message 80, and "id" is 10: pass one.');
    const named = await user_a.call('tg_manage', { op: 'delete', chat: 'https://t.me/fixture_channel/10?comment=80', id: 80 });
    expect(named.isError, named.text).toBe(false);
    await user_a.call('tg_confirm', { approval_id: approvalIdOf(named.text), action: 'reject' });
    const reply = await user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/10?comment=80' });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('for everyone in the chat. It cannot be undone.');
    await confirm(approvalIdOf(reply.text));
    expect(String(gw.tg.last('channels.DeleteMessages').request.channel.channelId)).toBe(String(GROUP));
    expect(gw.tg.last('channels.DeleteMessages').request.id).toEqual([80]);

    // A pin and a vote by the link of a comment act on the comment in the discussion group as well.
    put(channelKey(GROUP), rawMessage(GROUP, 81, { message: '', media: poll(), replyTo: { className: 'MessageReplyHeader', replyToMsgId: 79, replyToTopId: 79 } }));
    gw.tg.on('messages.UpdatePinnedMessage', () => ({ className: 'Updates', updates: [] }));
    gw.tg.on('messages.SendVote', () => ({ className: 'Updates', updates: [] }));
    const pin = await user_a.call('tg_manage', { op: 'pin', link: 'https://t.me/fixture_channel/10?comment=81' });
    expect(pin.isError, pin.text).toBe(false);
    await confirm(approvalIdOf(pin.text));
    expect(gw.tg.last('messages.UpdatePinnedMessage').request).toMatchObject({ id: 81, peer: { channelId: bigInt(GROUP) } });
    const vote = await user_a.call('tg_manage', { op: 'vote', link: 'https://t.me/fixture_channel/10?comment=81', answers: [1] });
    expect(vote.isError, vote.text).toBe(false);
    await confirm(approvalIdOf(vote.text));
    expect(gw.tg.last('messages.SendVote').request).toMatchObject({ msgId: 81, peer: { channelId: bigInt(GROUP) } });
  });

  it('looks a username up again: a username that moved since it was cached names its new holder', async () => {
    gw.tg.on('channels.DeleteMessages', () => ({ className: 'messages.AffectedMessages', pts: 1, ptsCount: 1 }));
    // The username is cached for channel 500, then moves to channel 501.
    await user_a.call('tg_get_message', { link: 'https://t.me/fixture_channel/10' });
    const moved = rawChannel(501, { username: 'fixture_channel', title: 'New Holder' });
    gw.tg.on('contacts.ResolveUsername', () => ({ peer: { className: 'PeerChannel', channelId: BigInt(501) }, chats: [moved], users: [] }));
    put(channelKey(501), rawMessage(501, 10, { out: true, post: true, message: 'Their post' }));
    for (const op of ['delete', 'pin'] as const) {
      const reply = await user_a.call('tg_manage', { op, link: 'https://t.me/fixture_channel/10' });
      expect(reply.isError, reply.text).toBe(false);
      expect(store().getApproval(approvalIdOf(reply.text))!.payload.chatKey).toBe(channelKey(501));
      expect(reply.text).toContain('Their post');
    }
  });

  it('names one message one way', async () => {
    const both = await user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/10', chat: '@fixture_channel', id: 11 });
    expect(both.text).toContain('Pass "link", or "chat" and "id", not both.');
    expect((await user_a.call('tg_manage', { op: 'delete', chat: 'https://t.me/fixture_channel/10', id: 11 })).text).toContain('"chat" links to message 10, and "id" is 11: pass one.');
    // A chat given as a link to a message names that message.
    const linked = await user_a.call('tg_manage', { op: 'delete', chat: 'https://t.me/fixture_channel/10' });
    expect(linked.text).toContain('Delete https://t.me/fixture_channel/10, sent by this account');
  });

  it('stops at confirmation when the chat was closed to the profile after the preview', async () => {
    const reply = await user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/10' });
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: 'fixture_channel', effect: 'deny' });
    const refused = await confirm(approvalIdOf(reply.text));
    expect(refused.text).toContain('ACCESS_DENIED');
    expect(gw.tg.callsOf('channels.DeleteMessages')).toHaveLength(0);
  });

  it('a deletion whose answer was lost is journaled, and its status reads whether the message is gone', async () => {
    gw.tg.on('channels.DeleteMessages', (req: { id: number[] }) => {
      for (const id of req.id) chatOf(channelKey(CHANNEL)).delete(id);
      throw new GatewayError('UNAVAILABLE', 'Connection interrupted during the write. Check its status.', { outcomeUnknown: true });
    });
    const reply = await user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/10' });
    const lost = await confirm(approvalIdOf(reply.text));
    expect(lost.isError).toBe(true);
    expect(lost.text).toContain('outcome: unknown');
    expect(store().writesSince('agent', 'delete', 0)).toBe(1);
    const seen = await status(approvalIdOf(reply.text));
    expect(seen.text).toContain('The outcome is unknown: Telegram may have done it. Telegram no longer returns the message: it was deleted.');
    expect((await confirm(approvalIdOf(reply.text))).text).toContain('Telegram no longer returns the message: it was deleted.\nNothing was done by this call.');
    expect(gw.tg.callsOf('channels.DeleteMessages')).toHaveLength(1);
  });
});

describe('tg_manage: pin and unpin', () => {
  beforeEach(() => {
    gw.tg.on('messages.UpdatePinnedMessage', (req: { id: number; unpin?: boolean; peer: { className: string } }) => {
      const key = req.peer.className === 'InputPeerUser' ? String(FRIEND) : channelKey(CHANNEL);
      const message = chatOf(key).get(req.id)!;
      put(key, { ...message, pinned: req.unpin !== true });
      // Telegram adds a service message about a pin, and none about an unpin.
      return { className: 'Updates', updates: req.unpin ? [] : [{ className: 'UpdateNewChannelMessage', message: {
        className: 'MessageService', id: 90 + req.id, peerId: { className: 'PeerChannel', channelId: 500 }, date: 1, action: { className: 'MessageActionPinMessage' }, replyTo: { replyToMsgId: req.id } } }] };
    });
  });

  it('pins without notifying by default, and unpins', async () => {
    const reply = await user_a.call('tg_manage', { op: 'pin', link: 'https://t.me/fixture_channel/10' });
    expect(reply.text).toContain('Pin https://t.me/fixture_channel/10, without notifying the members (notify=true notifies them). Telegram also adds a service message about the pin to the chat.');
    expect(gw.tg.callsOf('messages.UpdatePinnedMessage')).toHaveLength(0);
    const pinned = await confirm(approvalIdOf(reply.text));
    expect(pinned.text).toBe('Done: Message https://t.me/fixture_channel/10 is pinned. Read back: the message is pinned. Telegram added service message #100 about the pin.');
    expect(gw.tg.last('messages.UpdatePinnedMessage').request).toMatchObject({ id: 10, silent: true });
    expect(gw.tg.last('messages.UpdatePinnedMessage').request.unpin).toBeUndefined();
    expect((await user_a.call('tg_manage', { op: 'pin', link: 'https://t.me/fixture_channel/10' })).text).toContain('is already pinned. Nothing was prepared.');

    const unpin = await user_a.call('tg_manage', { op: 'unpin', link: 'https://t.me/fixture_channel/10' });
    expect(unpin.text).toContain('Unpin https://t.me/fixture_channel/10.');
    expect(unpin.text).not.toContain('service message');
    expect((await confirm(approvalIdOf(unpin.text))).text).toMatch(/is unpinned\. Read back: the message is not pinned\.$/);
    expect(gw.tg.last('messages.UpdatePinnedMessage').request).toMatchObject({ id: 10, unpin: true });

    const loud = await user_a.call('tg_manage', { op: 'pin', link: 'https://t.me/fixture_channel/11', notify: true });
    expect(loud.text).toContain('notifying the members.');
    await confirm(approvalIdOf(loud.text));
    expect(gw.tg.last('messages.UpdatePinnedMessage').request.silent).toBeUndefined();
  });

  it('a message pinned meanwhile is reported, not pinned again', async () => {
    const reply = await user_a.call('tg_manage', { op: 'pin', link: 'https://t.me/fixture_channel/10' });
    put(channelKey(CHANNEL), { ...chatOf(channelKey(CHANNEL)).get(10)!, pinned: true });
    expect((await confirm(approvalIdOf(reply.text))).text).toBe('Done: Message https://t.me/fixture_channel/10 was already pinned, so nothing was sent.');
    expect(gw.tg.callsOf('messages.UpdatePinnedMessage')).toHaveLength(0);
  });

  it('pins a message of a private chat for both sides', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
    put(String(FRIEND), { className: 'Message', id: 5, peerId: new Api.PeerUser({ userId: bigInt(FRIEND) }), date: 1_790_000_000, message: 'the address' });
    const reply = await user_a.call('tg_manage', { op: 'pin', chat: '@friend', id: 5 });
    expect(reply.text).toContain('Pin message #5 in @friend for both sides of the private chat, without notifying');
    expect((await confirm(approvalIdOf(reply.text))).text).toContain('Done: Message #5 in @friend is pinned. Read back: the message is pinned.');
    expect(gw.tg.last('messages.UpdatePinnedMessage').request.peer.className).toBe('InputPeerUser');
  });

  it('refuses settings of other actions', async () => {
    const reply = await user_a.call('tg_manage', { op: 'unpin', link: 'https://t.me/fixture_channel/10', notify: true });
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain('"notify" belongs to op=pin, not op=unpin');
    expect((await user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/10', answers: [1] })).text).toContain('"answers" belongs to op=vote');
    expect((await user_a.call('tg_manage', { op: 'leave', chat: '@fixture_group', topic: 3 })).text).toContain('"topic" belongs to op=mark_read');
  });
});

describe('tg_manage: vote', () => {
  const vote = (answers?: number[]) => user_a.call('tg_manage', { op: 'vote', chat: '@fixture_group', id: 70, ...(answers ? { answers } : {}) });
  beforeEach(() => {
    gw.tg.on('messages.SendVote', (req: { options: Buffer[] }) => {
      const chosen = req.options.map(option => option[0]! + 1);
      put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll(chosen), message: '' }));
      return { className: 'Updates', updates: [] };
    });
  });

  it('votes for answers by their numbers, sends their bytes after confirmation and reads the vote back', async () => {
    put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([], {}, false), message: '' }));
    const reply = await vote([2]);
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Vote for answer 2 in the poll of https://t.me/fixture_group/70. The answers are numbered in the message below.');
    // The words of the answers are shown only inside the markers of Telegram's content.
    expect(reply.text.split('<<<TG:')[0]).not.toContain('Fruit');
    expect(reply.text).toMatch(/Which snack\?\n1\. Chips\n2\. Fruit\n3\. Cake/);
    expect(gw.tg.callsOf('messages.SendVote')).toHaveLength(0);
    expect((await confirm(approvalIdOf(reply.text))).text).toBe('Done: This account voted for 2 in the poll of https://t.me/fixture_group/70. Read back: this account voted for 2.');
    const call = gw.tg.last('messages.SendVote');
    expect(call.request.options.map((option: Buffer) => option.toString('hex'))).toEqual(['01']);
    expect(() => call.request.getBytes()).not.toThrow();
    expect(store().writesSince('agent', 'vote', 0)).toBe(1);
  });

  it('says what a vote changes, and takes a vote back', async () => {
    put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([1], { publicVoters: true }), message: '' }));
    expect((await vote([1])).text).toContain('This account already voted for 1.');
    const change = await vote([3]);
    expect(change.text).toContain('Vote for answer 3 in the poll of https://t.me/fixture_group/70; votes are public: members see this choice; it replaces the vote for 1.');
    await user_a.call('tg_confirm', { approval_id: approvalIdOf(change.text), action: 'reject' });
    const back = await vote([]);
    expect(back.text).toContain('Take back the vote of this account for 1 in the poll of https://t.me/fixture_group/70; votes are public: members see this choice.');
    expect(back.text).not.toContain('replaces');
    expect((await confirm(approvalIdOf(back.text))).text).toContain('This account took its vote back in the poll of https://t.me/fixture_group/70. Read back: this account has no vote.');
    expect(gw.tg.last('messages.SendVote').request.options).toEqual([]);
  });

  it('does not replace a vote changed after the preview', async () => {
    put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([]), message: '' }));
    const reply = await vote([3]);
    // The owner votes in a Telegram app meanwhile.
    put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([1]), message: '' }));
    const refused = await confirm(approvalIdOf(reply.text));
    expect(refused.text).toContain('The vote of this account changed since the preview (now for 1). Nothing was voted.');

    const back = await vote([]);
    put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([2]), message: '' }));
    expect((await confirm(approvalIdOf(back.text))).text).toContain('The vote of this account changed since the preview (now for 2). Nothing was voted.');
    expect(gw.tg.callsOf('messages.SendVote')).toHaveLength(0);
  });

  it('votes when Telegram does not say how this account voted, and says so', async () => {
    put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([], {}, true, true), message: '' }));
    const reply = await vote([2]);
    expect(reply.text).toContain('Vote for answer 2 in the poll of https://t.me/fixture_group/70; Telegram did not say whether this account voted.');
    expect((await confirm(approvalIdOf(reply.text))).isError).toBe(false);
    expect(gw.tg.callsOf('messages.SendVote')).toHaveLength(1);
  });

  it('refuses votes the poll does not take', async () => {
    const refused = async (answers: number[] | undefined, extra: Record<string, unknown>, chosen: number[], text: string) => {
      put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll(chosen, extra), message: '' }));
      const reply = await vote(answers);
      expect(reply.isError, `${JSON.stringify(answers)} ${JSON.stringify(extra)}`).toBe(true);
      expect(reply.text).toContain(text);
    };
    await refused(undefined, {}, [], 'op=vote takes "answers"');
    await refused([1, 2], {}, [], 'The poll takes one answer per voter.');
    await refused([2, 2], { multipleChoice: true }, [], 'Name each answer once.');
    await refused([4], {}, [], 'there is no answer 4');
    await refused([], {}, [], 'This account has no vote in this poll');
    await refused([2], { quiz: true }, [1], 'A vote in this quiz cannot be changed or taken back.');
    await refused([2], { revotingDisabled: true }, [1], 'A vote in this poll cannot be changed or taken back.');
    await refused([2], { closed: true }, [], 'The poll is closed');
    // A closing time that passed closes the poll before Telegram marks it.
    await refused([2], { closeDate: Math.floor(clock / 1000) - 1 }, [], 'The poll is closed');
    put(channelKey(GROUP), rawMessage(GROUP, 71, { message: 'no poll here' }));
    expect((await user_a.call('tg_manage', { op: 'vote', chat: '@fixture_group', id: 71, answers: [1] })).text).toContain('holds no poll');
    expect(gw.tg.callsOf('messages.SendVote')).toHaveLength(0);
  });

  it('several answers where the poll takes them, and nothing when the poll changed or closed after the preview', async () => {
    put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([], { multipleChoice: true }, false), message: '' }));
    const reply = await vote([3, 1]);
    expect(reply.text).toContain('Vote for answers 1, 3 in the poll of');
    put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([], { multipleChoice: true, answers: ['Chips', 'Kale', 'Cake'].map((text, index) => ({ text: { text }, option: Buffer.from([index]) })) }, false), message: '' }));
    const changed = await confirm(approvalIdOf(reply.text));
    expect(changed.text).toContain('The poll changed since the preview. Nothing was voted.');

    put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([], { multipleChoice: true }, false), message: '' }));
    const again = await vote([1, 3]);
    put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([], { multipleChoice: true, closed: true }, false), message: '' }));
    expect((await confirm(approvalIdOf(again.text))).text).toContain('The poll closed since the preview. Nothing was voted.');
    expect(gw.tg.callsOf('messages.SendVote')).toHaveLength(0);
  });
});

describe('tg_manage: mark read', () => {
  let dialog: Record<string, unknown>;
  beforeEach(() => {
    dialog = { className: 'Dialog', peer: { className: 'PeerChannel', channelId: BigInt(GROUP) }, readInboxMaxId: 60, unreadCount: 4, topMessage: 70, unreadMark: true };
    gw.tg.on('messages.GetPeerDialogs', () => ({ dialogs: [dialog], messages: [], chats: [group()], users: [] }));
    gw.tg.on('channels.ReadHistory', (req: { maxId: number }) => {
      dialog = { ...dialog, readInboxMaxId: req.maxId, unreadCount: 0 };
      return true;
    });
  });

  it('marks a chat read up to its newest message, and takes off the mark set by hand', async () => {
    gw.tg.on('messages.MarkDialogUnread', () => {
      dialog = { ...dialog, unreadMark: false };
      return true;
    });
    const reply = await user_a.call('tg_manage', { op: 'mark_read', chat: '@fixture_group' });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Mark @fixture_group read up to #70: 4 unread now, and the mark "unread" set by hand is taken off.');
    expect(reply.text).not.toContain('The message as it is now');
    expect(gw.tg.callsOf('channels.ReadHistory')).toHaveLength(0);
    expect((await confirm(approvalIdOf(reply.text))).text).toBe('Done: @fixture_group is read up to #70. Read back: 0 unread left. The mark "unread" is taken off.');
    expect(gw.tg.last('channels.ReadHistory').request.maxId).toBe(70);
    expect(gw.tg.last('messages.MarkDialogUnread').request.unread).toBeUndefined();
    expect((await user_a.call('tg_manage', { op: 'mark_read', chat: '@fixture_group' })).text).toContain('@fixture_group is already read up to #70. Nothing was prepared.');
    expect((await user_a.call('tg_manage', { op: 'mark_read', link: 'https://t.me/fixture_group/70' })).text).toContain('op=mark_read takes "chat"');
  });

  it('reads up to a linked message, never past the newest one', async () => {
    dialog = { ...dialog, unreadMark: false };
    const linked = await user_a.call('tg_manage', { op: 'mark_read', chat: 'https://t.me/fixture_group/65' });
    expect(linked.text).toContain('Mark @fixture_group read up to #65: 4 unread now.');
    expect((await user_a.call('tg_manage', { op: 'mark_read', chat: 'https://t.me/fixture_group/65', id: 66 })).text).toContain('"chat" links to message 65, and "id" is 66: pass one.');
    expect((await user_a.call('tg_manage', { op: 'mark_read', chat: '@fixture_group', id: 2_000_000_000 })).text).toContain('The newest message of @fixture_group is #70: "id" goes up to it.');
    expect((await user_a.call('tg_manage', { op: 'mark_read', chat: '@fixture_group', topic: 3 })).text).toContain('@fixture_group is not a forum: thread 3 has no read mark of its own.');
  });

  it('keeps a mark "unread" the preview did not show, and one Telegram did not take off', async () => {
    dialog = { ...dialog, unreadMark: false };
    const reply = await user_a.call('tg_manage', { op: 'mark_read', chat: '@fixture_group' });
    dialog = { ...dialog, unreadMark: true };
    expect((await confirm(approvalIdOf(reply.text))).text).toContain('The chat keeps the mark "unread", which the preview did not show.');
    expect(gw.tg.callsOf('messages.MarkDialogUnread')).toHaveLength(0);

    dialog = { ...dialog, readInboxMaxId: 60, unreadCount: 4, unreadMark: true };
    gw.tg.on('messages.MarkDialogUnread', () => { throw new GatewayError('FLOOD_WAIT', 'Wait.', { retryAfter: 600 }); });
    const marked = await user_a.call('tg_manage', { op: 'mark_read', chat: '@fixture_group' });
    const done = await confirm(approvalIdOf(marked.text));
    expect(done.isError).toBe(false);
    expect(done.text).toBe('Done: @fixture_group is read up to #70. Read back: 0 unread left. The mark "unread" stays: Telegram did not take it off (FLOOD_WAIT).');
    expect(store().writesSince('agent', 'mark_read', 0)).toBe(2);
  });

  it('reads a topic of a forum, and asks for the topic of a forum', async () => {
    gw.tg.on('messages.GetForumTopicsByID', (req: { topics: number[] }) => ({
      topics: req.topics.includes(5) ? [{ className: 'ForumTopic', id: 5, readInboxMaxId: 6, unreadCount: 2, topMessage: 9 }] : [], messages: [], chats: [forum()], users: [] }));
    gw.tg.on('messages.ReadDiscussion', () => true);
    const whole = await user_a.call('tg_manage', { op: 'mark_read', chat: '@fixture_forum' });
    expect(whole.text).toContain('@fixture_forum is a forum: each topic has a read mark of its own. Pass "topic"');
    const topic = await user_a.call('tg_manage', { op: 'mark_read', chat: '@fixture_forum', topic: 5 });
    expect(topic.text).toContain('Mark @fixture_forum, topic 5 read up to #9: 2 unread now.');
    await confirm(approvalIdOf(topic.text));
    expect(gw.tg.last('messages.ReadDiscussion').request).toMatchObject({ msgId: 5, readMaxId: 9 });
    // A link to a message of a topic reads that topic up to that message.
    const linked = await user_a.call('tg_manage', { op: 'mark_read', chat: 'https://t.me/fixture_forum/5/7' });
    expect(linked.text).toContain('Mark @fixture_forum, topic 5 read up to #7: 2 unread now.');
    expect((await user_a.call('tg_manage', { op: 'mark_read', chat: 'https://t.me/fixture_forum/5/7', topic: 6 })).text).toContain('"chat" links to topic 5, and "topic" is 6: pass one');
    // Telegram's link to a topic is that topic, alone or with "topic"; another topic is refused.
    await user_a.call('tg_confirm', { approval_id: approvalIdOf(linked.text), action: 'reject' });
    const topicLink = await user_a.call('tg_manage', { op: 'mark_read', chat: 'https://t.me/fixture_forum/5' });
    expect(topicLink.text).toContain('Mark @fixture_forum, topic 5 read up to #9: 2 unread now.');
    await user_a.call('tg_confirm', { approval_id: approvalIdOf(topicLink.text), action: 'reject' });
    expect((await user_a.call('tg_manage', { op: 'mark_read', chat: 'https://t.me/fixture_forum/5', topic: 5 })).text).toContain('Mark @fixture_forum, topic 5 read up to #9');
    expect((await user_a.call('tg_manage', { op: 'mark_read', chat: 'https://t.me/fixture_forum/5', topic: 7 })).text).toContain('"chat" links to topic 5, and "topic" is 7: pass one');
    expect((await user_a.call('tg_manage', { op: 'mark_read', chat: '@fixture_forum', topic: 99 })).text)
      .toContain('@fixture_forum, topic 99 was not found: tg_list_topics shows the topics of the forum.');
    // The comments of a post are no topic.
    expect((await user_a.call('tg_manage', { op: 'mark_read', chat: 'https://t.me/fixture_channel/10?comment=80' })).text)
      .toContain('"chat" links to a comment: op=mark_read marks a chat or a topic, not the comments of a post.');
  });

  it('says that the other side of a private chat sees its messages read', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
    gw.tg.on('messages.GetPeerDialogs', () => ({ dialogs: [{ className: 'Dialog', peer: { className: 'PeerUser', userId: BigInt(FRIEND) }, readInboxMaxId: 3, unreadCount: 2, topMessage: 5 }], messages: [], chats: [], users: [friend()] }));
    gw.tg.on('messages.ReadHistory', () => ({ className: 'messages.AffectedMessages', pts: 1, ptsCount: 1 }));
    const reply = await user_a.call('tg_manage', { op: 'mark_read', chat: '@friend', id: 4 });
    expect(reply.text).toContain('Mark @friend read up to #4: 2 unread now. The other side sees that its messages were read.');
    await confirm(approvalIdOf(reply.text));
    expect(gw.tg.last('messages.ReadHistory').request.maxId).toBe(4);
    expect(gw.tg.callsOf('messages.MarkDialogUnread')).toHaveLength(0);
  });
});

describe('tg_manage: leave', () => {
  it('leaves a group or channel after confirmation, and not a private chat', async () => {
    gw.tg.on('channels.GetFullChannel', () => ({ fullChat: { participantsCount: 12 }, chats: [group()] }));
    gw.tg.on('channels.LeaveChannel', () => ({ className: 'Updates', updates: [] }));
    const reply = await user_a.call('tg_manage', { op: 'leave', chat: '@fixture_group' });
    expect(reply.text).toContain('Leave @fixture_group (supergroup, 12 members).');
    expect(reply.text).not.toContain('admin');
    expect(gw.tg.callsOf('channels.LeaveChannel')).toHaveLength(0);
    expect((await confirm(approvalIdOf(reply.text))).text).toBe('Done: The account left @fixture_group (supergroup, 12 members).');
    expect(store().writesSince('agent', 'leave', 0)).toBe(1);

    gw.tg.on('channels.GetFullChannel', () => ({ fullChat: { participantsCount: 12 }, chats: [group({ left: true })] }));
    expect((await user_a.call('tg_manage', { op: 'leave', chat: '@fixture_group' })).text).toContain('is not a member of @fixture_group');
    writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
    expect((await user_a.call('tg_manage', { op: 'leave', chat: '@friend' })).text).toContain('A private chat cannot be left');
    expect((await user_a.call('tg_manage', { op: 'leave', chat: '@fixture_group', id: 3 })).text).toContain('op=leave takes "chat" alone');
  });

  it('names a username dropped since it was cached, and the role of the account', async () => {
    gw.tg.on('channels.GetFullChannel', () => ({ fullChat: { participantsCount: 3 }, chats: [group()] }));
    await user_a.call('tg_resolve', { ref: '@fixture_group' });
    // Telegram now reports the group without a username; the cache still holds it.
    gw.tg.on('channels.GetFullChannel', () => ({ fullChat: { participantsCount: 3 }, chats: [group({ username: undefined })] }));
    gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantAdmin', adminRights: { className: 'ChatAdminRights' } }, chats: [], users: [] }));
    const reply = await user_a.call('tg_manage', { op: 'leave', chat: '-1000000000600' });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Leave "Fixture Group" (id -1000000000600) (supergroup, 3 members). It has no public username: coming back takes an invite link.'
      + ' The account is an admin of it: leaving drops its admin rights, and joining again does not bring them back.');
  });

  it('a chat left meanwhile is no error, and nothing is journaled', async () => {
    gw.tg.on('channels.GetFullChannel', () => ({ fullChat: { participantsCount: 3 }, chats: [group()] }));
    for (const code of ['USER_NOT_PARTICIPANT', 'CHANNEL_PRIVATE']) {
      const reply = await user_a.call('tg_manage', { op: 'leave', chat: '@fixture_group' });
      gw.tg.on('channels.LeaveChannel', () => { throw telegramError(code, 'channels.LeaveChannel'); });
      expect((await confirm(approvalIdOf(reply.text))).text, code).toBe('Done: Telegram answered that the account is not a member of @fixture_group (supergroup, 3 members): nothing changed.');
    }
    expect(store().writesSince('agent', 'leave', 0)).toBe(0);
  });

  it('leaves a basic group, and names its owner', async () => {
    knowBasicGroup();
    const self = gw.storage.accounts.get('agent')!.tgUserId;
    gw.tg.on('messages.GetFullChat', () => ({ fullChat: { className: 'ChatFull', participants: { className: 'ChatParticipants', participants: [
      { className: 'ChatParticipantCreator', userId: bigInt(String(self)) }] } }, chats: [{ className: 'Chat', id: bigInt(77), title: 'Old Group', participantsCount: 3 }], users: [] }));
    gw.tg.on('messages.DeleteChatUser', () => ({ className: 'Updates', updates: [] }));
    const reply = await user_a.call('tg_manage', { op: 'leave', chat: BASIC });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('The account is its owner.');
    await confirm(approvalIdOf(reply.text));
    const call = gw.tg.last('messages.DeleteChatUser');
    expect(String(call.request.chatId)).toBe('77');
    expect(call.request.userId.className).toBe('InputUserSelf');
  });
});

describe('tg_manage: unknown outcomes, restarts and identity', () => {
  const lost = (): never => { throw new GatewayError('UNAVAILABLE', 'Connection interrupted during the write. Check its status.', { outcomeUnknown: true }); };

  it('reads whether a pin, a vote or a read whose reply was lost happened, and journals each', async () => {
    gw.tg.on('messages.UpdatePinnedMessage', (req: { id: number }) => {
      put(channelKey(CHANNEL), { ...chatOf(channelKey(CHANNEL)).get(req.id)!, pinned: true });
      return lost();
    });
    const pin = await user_a.call('tg_manage', { op: 'pin', link: 'https://t.me/fixture_channel/10' });
    expect((await confirm(approvalIdOf(pin.text))).text).toContain('outcome: unknown');
    expect((await status(approvalIdOf(pin.text))).text).toContain('The outcome is unknown: Telegram may have done it. The message is pinned: it was done.');
    expect(store().writesSince('agent', 'pin', 0)).toBe(1);

    gw.tg.on('messages.SendVote', () => {
      put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([2]), message: '' }));
      return lost();
    });
    const vote = await user_a.call('tg_manage', { op: 'vote', chat: '@fixture_group', id: 70, answers: [2] });
    await confirm(approvalIdOf(vote.text));
    expect((await status(approvalIdOf(vote.text))).text).toContain('Telegram shows a vote for 2: it was done.');
    expect(store().writesSince('agent', 'vote', 0)).toBe(1);

    let dialog: Record<string, unknown> = { className: 'Dialog', peer: { className: 'PeerChannel', channelId: BigInt(GROUP) }, readInboxMaxId: 60, unreadCount: 4, topMessage: 70 };
    gw.tg.on('messages.GetPeerDialogs', () => ({ dialogs: [dialog], messages: [], chats: [group()], users: [] }));
    gw.tg.on('channels.ReadHistory', () => lost());
    const read = await user_a.call('tg_manage', { op: 'mark_read', chat: '@fixture_group' });
    await confirm(approvalIdOf(read.text));
    expect((await status(approvalIdOf(read.text))).text).toContain('Telegram shows it read up to #60: it was not done.');
    dialog = { ...dialog, readInboxMaxId: 70, unreadCount: 0 };
    expect((await status(approvalIdOf(read.text))).text).toContain('Telegram shows it read up to #70: it was done.');
    expect(store().writesSince('agent', 'mark_read', 0)).toBe(1);
  });

  it('reads whether a group or channel was left, a basic group included, and does not offer to leave it again', async () => {
    let left = false;
    gw.tg.on('channels.GetFullChannel', () => ({ fullChat: { participantsCount: 3 }, chats: [group()] }));
    gw.tg.on('channels.GetParticipant', () => {
      if (left) throw telegramError('USER_NOT_PARTICIPANT', 'channels.GetParticipant');
      return { participant: { className: 'ChannelParticipant' }, chats: [], users: [] };
    });
    gw.tg.on('channels.LeaveChannel', () => { left = true; return lost(); });
    const channelLeave = await user_a.call('tg_manage', { op: 'leave', chat: '@fixture_group' });
    await confirm(approvalIdOf(channelLeave.text));
    expect((await status(approvalIdOf(channelLeave.text))).text).toContain('Telegram shows the account outside the chat: it was left, or the account was removed meanwhile.');
    expect(gw.tg.last('channels.GetParticipant').options).toMatchObject({ expectedTelegramUserId: gw.storage.accounts.get('agent')!.tgUserId });
    expect((await user_a.call('tg_manage', { op: 'leave', chat: '@fixture_group' })).text).toContain('The account is not a member of @fixture_group. Nothing was prepared.');

    // A basic group the account left stays visible to it, marked as left.
    knowBasicGroup();
    let basicLeft = false;
    const self = gw.storage.accounts.get('agent')!.tgUserId;
    gw.tg.on('messages.GetFullChat', () => ({
      fullChat: { className: 'ChatFull', participants: { className: 'ChatParticipants', participants: basicLeft ? [] : [{ className: 'ChatParticipant', userId: bigInt(String(self)) }] } },
      chats: [{ className: 'Chat', id: bigInt(77), title: 'Old Group', participantsCount: 3, ...(basicLeft ? { left: true } : {}) }], users: [] }));
    gw.tg.on('messages.DeleteChatUser', () => { basicLeft = true; return lost(); });
    const basicLeave = await user_a.call('tg_manage', { op: 'leave', chat: BASIC });
    expect((await status(approvalIdOf(basicLeave.text))).text).toContain('is waiting for a decision.');
    await confirm(approvalIdOf(basicLeave.text));
    expect((await status(approvalIdOf(basicLeave.text))).text).toContain('Telegram shows the account outside the chat: it was left, or the account was removed meanwhile.');
    expect(store().writesSince('agent', 'leave', 0)).toBe(2);
    expect((await user_a.call('tg_manage', { op: 'leave', chat: BASIC })).text).toContain('The account is not a member of "Old Group"');
  });

  it('journals an action cut off by a restart, and its status reads whether it happened', async () => {
    gw.tg.on('channels.DeleteMessages', () => ({ className: 'messages.AffectedMessages', pts: 1, ptsCount: 1 }));
    const reply = await user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/10' });
    const id = approvalIdOf(reply.text);
    // The process stopped while the deletion was on its way.
    store().transitionApproval(id, ['pending'], 'executing');
    chatOf(channelKey(CHANNEL)).delete(10);
    expect(gw.services.writeGate.approvals.recover()).toBe(1);
    const seen = (await status(id)).text;
    expect(seen).toContain('The gateway restarted while this action was being executed.');
    expect(seen).toContain('The outcome is unknown: Telegram may have done it. Telegram no longer returns the message: it was deleted.');
    expect(store().writesSince('agent', 'delete', 0)).toBe(1);
    expect(gw.tg.callsOf('channels.DeleteMessages')).toHaveLength(0);
  });

  it('journals each message of a deletion of several cut off by a restart', async () => {
    put(channelKey(CHANNEL), rawMessage(CHANNEL, 12, { out: true, post: true, message: 'Test one' }));
    const reply = await user_a.call('tg_manage', { op: 'delete', chat: '@fixture_channel', ids: [10, 12] });
    const id = approvalIdOf(reply.text);
    store().transitionApproval(id, ['pending'], 'executing');
    chatOf(channelKey(CHANNEL)).delete(10);
    expect(gw.services.writeGate.approvals.recover()).toBe(1);
    expect(store().writesSince('agent', 'delete', 0)).toBe(2);
    const seen = (await status(id)).text;
    expect(seen).toContain('The gateway restarted while this action was being executed.');
    expect(seen).toContain('The outcome is unknown: Telegram may have done it.');
    expect(gw.tg.callsOf('channels.DeleteMessages')).toHaveLength(0);
  });

  it('says when the mark "unread" may have been taken off, and takes it off when the chat could not be read back', async () => {
    let dialog: Record<string, unknown> = { className: 'Dialog', peer: { className: 'PeerChannel', channelId: BigInt(GROUP) }, readInboxMaxId: 60, unreadCount: 4, topMessage: 70, unreadMark: true };
    let reads = 0;
    let failRead = false;
    gw.tg.on('messages.GetPeerDialogs', () => {
      reads += 1;
      if (failRead && reads > 1) throw new GatewayError('FLOOD_WAIT', 'Wait.', { retryAfter: 5 });
      return { dialogs: [dialog], messages: [], chats: [group()], users: [] };
    });
    gw.tg.on('channels.ReadHistory', (req: { maxId: number }) => { dialog = { ...dialog, readInboxMaxId: req.maxId, unreadCount: 0 }; return true; });
    gw.tg.on('messages.MarkDialogUnread', () => { dialog = { ...dialog, unreadMark: false }; return lost(); });
    const reply = await user_a.call('tg_manage', { op: 'mark_read', chat: '@fixture_group' });
    expect((await confirm(approvalIdOf(reply.text))).text)
      .toBe('Done: @fixture_group is read up to #70. Read back: 0 unread left. Telegram may have taken off the mark "unread": its reply was lost. Read the chat list.');

    dialog = { ...dialog, readInboxMaxId: 60, unreadCount: 4, unreadMark: true };
    gw.tg.on('messages.MarkDialogUnread', () => { dialog = { ...dialog, unreadMark: false }; return true; });
    reads = 0;
    failRead = true;
    const again = await user_a.call('tg_manage', { op: 'mark_read', chat: '@fixture_group' });
    expect(again.text).toContain('and the mark "unread" set by hand is taken off');
    expect((await confirm(approvalIdOf(again.text))).text).toBe('Done: @fixture_group is read up to #70. It was not read back. The mark "unread" is taken off.');
    expect(dialog.unreadMark).toBe(false);
  });

  it('stops a vote when Telegram no longer says how the account voted, after a preview that knew it', async () => {
    gw.tg.on('messages.SendVote', () => ({ className: 'Updates', updates: [] }));
    put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([1]), message: '' }));
    const reply = await user_a.call('tg_manage', { op: 'vote', chat: '@fixture_group', id: 70, answers: [3] });
    expect(reply.text).toContain('it replaces the vote for 1');
    put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([2], {}, true, true), message: '' }));
    const stopped = await confirm(approvalIdOf(reply.text));
    expect(stopped.isError).toBe(true);
    expect(stopped.text).toContain('Telegram does not say now how this account voted, so a change since the preview cannot be ruled out. Nothing was voted.');
    expect(gw.tg.callsOf('messages.SendVote')).toHaveLength(0);
  });

  it('carries out an action only as the Telegram user that read the preview', async () => {
    gw.tg.on('channels.DeleteMessages', () => ({ className: 'messages.AffectedMessages', pts: 1, ptsCount: 1 }));
    const reply = await user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/10' });
    const signedIn = (await gw.tg.whoami('agent')).tgUserId;
    expect(store().getApproval(approvalIdOf(reply.text))!.payload.telegramUserId).toBe(signedIn);
    // The account is signed in again, as another Telegram user.
    (gw.tg as unknown as { whoami: () => Promise<unknown> }).whoami = async () => ({ tgUserId: '2002', username: 'other', displayName: 'Other' });
    const stopped = await confirm(approvalIdOf(reply.text));
    expect(stopped.isError).toBe(true);
    expect(stopped.text).toContain('The active Telegram account changed.');
    expect(gw.tg.callsOf('channels.DeleteMessages')).toHaveLength(0);
  });

  it('takes a chat by its title, as other tools do', async () => {
    gw.tg.on('messages.UpdatePinnedMessage', () => ({ className: 'Updates', updates: [] }));
    gw.tg.on('messages.GetDialogs', () => ({ className: 'messages.Dialogs', messages: [], users: [], chats: [group()],
      dialogs: [{ className: 'Dialog', peer: { className: 'PeerChannel', channelId: BigInt(GROUP) }, topMessage: 70, readInboxMaxId: 70, unreadCount: 0 }] }));
    const reply = await user_a.call('tg_manage', { op: 'pin', chat: 'Fixture Group', id: 70 });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Pin https://t.me/fixture_group/70, without notifying the members');
  });
});

describe('tg_manage: leave reads the chat again', () => {
  beforeEach(() => {
    gw.tg.on('channels.GetFullChannel', () => ({ fullChat: { participantsCount: 3 }, chats: [group()] }));
    gw.tg.on('channels.LeaveChannel', () => ({ className: 'Updates', updates: [] }));
  });

  it('stops when the account became an admin, or the chat lost its public username, since the preview', async () => {
    const promoted = await user_a.call('tg_manage', { op: 'leave', chat: '@fixture_group' });
    expect(promoted.text).toContain('Leave @fixture_group (supergroup, 3 members).');
    gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantAdmin', adminRights: { className: 'ChatAdminRights' } }, chats: [], users: [] }));
    const stopped = await confirm(approvalIdOf(promoted.text));
    expect(stopped.isError).toBe(true);
    expect(stopped.text).toContain('The account is an admin of @fixture_group (supergroup, 3 members) now, which the preview did not say. Nothing was done.');
    // An admin who stays an admin is what the preview said.
    const admin = await user_a.call('tg_manage', { op: 'leave', chat: '@fixture_group' });
    expect(admin.text).toContain('The account is an admin of it');
    expect((await confirm(approvalIdOf(admin.text))).text).toBe('Done: The account left @fixture_group (supergroup, 3 members).');

    gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipant' }, chats: [], users: [] }));
    const listed = await user_a.call('tg_manage', { op: 'leave', chat: '@fixture_group' });
    gw.tg.on('channels.GetChannels', () => ({ chats: [group({ username: undefined })] }));
    const hidden = await confirm(approvalIdOf(listed.text));
    expect(hidden.isError).toBe(true);
    expect(hidden.text).toContain('has no public username any more: coming back would take an invite link, which the preview did not say. Nothing was done.');
    expect(gw.tg.callsOf('channels.LeaveChannel')).toHaveLength(1);
  });

  it('stops for any role the preview did not name, and when it cannot read a role the preview named', async () => {
    const participant = (className: string) => () => ({ participant: { className, ...(className === 'ChannelParticipantAdmin' ? { adminRights: { className: 'ChatAdminRights' } } : {}) }, chats: [], users: [] });
    const denied = () => { throw telegramError('CHAT_ADMIN_REQUIRED', 'channels.GetParticipant'); };
    const leaveThen = async (atPreview: () => unknown, atConfirm: () => unknown) => {
      gw.tg.on('channels.GetParticipant', atPreview);
      const reply = await user_a.call('tg_manage', { op: 'leave', chat: '@fixture_group' });
      gw.tg.on('channels.GetParticipant', atConfirm);
      return confirm(approvalIdOf(reply.text));
    };
    // A role Telegram named only now, and an owner who handed the chat over.
    expect((await leaveThen(denied, participant('ChannelParticipantAdmin'))).text).toContain('is an admin of @fixture_group (supergroup, 3 members) now, which the preview did not say');
    expect((await leaveThen(participant('ChannelParticipantCreator'), participant('ChannelParticipantAdmin'))).text).toContain('is an admin of @fixture_group (supergroup, 3 members) now');
    // A role the preview named that cannot be read again.
    const unread = await leaveThen(participant('ChannelParticipant'), denied);
    expect(unread.text).toContain('Telegram did not say whether the account is still in @fixture_group (supergroup, 3 members), or its role there (CHAT_ADMIN_REQUIRED). Nothing was done.');
    expect(unread.text).not.toContain('join');
    // A wait stops even a leave whose role was unknown.
    const waited = await leaveThen(denied, () => { throw new GatewayError('FLOOD_WAIT', 'Wait.', { retryAfter: 30 }); });
    expect(waited.text).toContain('FLOOD_WAIT');
    expect(gw.tg.callsOf('channels.LeaveChannel')).toHaveLength(0);

    // A basic group where the account became an admin.
    knowBasicGroup();
    const self = gw.storage.accounts.get('agent')!.tgUserId;
    const basic = (className: string) => () => ({ fullChat: { className: 'ChatFull', participants: { className: 'ChatParticipants', participants: [{ className, userId: bigInt(String(self)) }] } },
      chats: [{ className: 'Chat', id: bigInt(77), title: 'Old Group', participantsCount: 3 }], users: [] });
    gw.tg.on('messages.GetFullChat', basic('ChatParticipant'));
    const group77 = await user_a.call('tg_manage', { op: 'leave', chat: BASIC });
    gw.tg.on('messages.GetFullChat', basic('ChatParticipantAdmin'));
    expect((await confirm(approvalIdOf(group77.text))).text).toContain('The account is an admin of "Old Group"');
    expect(gw.tg.callsOf('messages.DeleteChatUser')).toHaveLength(0);
  });

  it('holds a request that does not carry the role and the username to the strictest reading', async () => {
    const telegramUserId = gw.storage.accounts.get('agent')!.tgUserId;
    const bare = () => gw.services.writeGate.approvals.request({ userId: 'user_a', accountId: 'agent', kind: 'leave', title: 'Leave @fixture_group.',
      payload: { accountId: 'agent', chatKey: channelKey(GROUP), telegramUserId, label: '@fixture_group' } }).id;
    // The chat is known to the account.
    await user_a.call('tg_get_message', { link: 'https://t.me/fixture_group/70' });
    gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantAdmin', adminRights: { className: 'ChatAdminRights' } }, chats: [], users: [] }));
    expect((await confirm(bare())).text).toContain('is an admin of @fixture_group now');
    gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipant' }, chats: [], users: [] }));
    gw.tg.on('channels.GetChannels', () => ({ chats: [group({ username: undefined })] }));
    expect((await confirm(bare())).text).toContain('has no public username any more');
    expect(gw.tg.callsOf('channels.LeaveChannel')).toHaveLength(0);
  });

  it('stops a leave whose role was unknown when the account is signed in as another Telegram user', async () => {
    gw.tg.on('channels.GetParticipant', () => { throw telegramError('CHAT_ADMIN_REQUIRED', 'channels.GetParticipant'); });
    const reply = await user_a.call('tg_manage', { op: 'leave', chat: '@fixture_group' });
    (gw.tg as unknown as { whoami: () => Promise<unknown> }).whoami = async () => ({ tgUserId: '2002', username: 'other', displayName: 'Other' });
    expect((await confirm(approvalIdOf(reply.text))).text).toContain('The active Telegram account changed.');
    expect(gw.tg.callsOf('channels.LeaveChannel')).toHaveLength(0);
  });

  it('sends nothing for a chat the account is no longer in', async () => {
    const reply = await user_a.call('tg_manage', { op: 'leave', chat: '@fixture_group' });
    gw.tg.on('channels.GetParticipant', () => { throw telegramError('USER_NOT_PARTICIPANT', 'channels.GetParticipant'); });
    expect((await confirm(approvalIdOf(reply.text))).text).toBe('Done: The account is no longer a member of @fixture_group (supergroup, 3 members), so nothing was sent.');
    expect(gw.tg.callsOf('channels.LeaveChannel')).toHaveLength(0);
    expect(store().writesSince('agent', 'leave', 0)).toBe(0);
  });

  it('reads membership from what Telegram answers, and says when it does not name the role', async () => {
    const notMember = (handler: () => unknown) => {
      gw.tg.on('channels.GetParticipant', handler);
      return user_a.call('tg_manage', { op: 'leave', chat: '@fixture_group' });
    };
    expect((await notMember(() => ({ participant: { className: 'ChannelParticipantLeft', peer: { className: 'PeerUser', userId: 1n } }, chats: [], users: [] }))).text)
      .toContain('is not a member of @fixture_group');
    expect((await notMember(() => ({ participant: { className: 'ChannelParticipantBanned', peer: { className: 'PeerUser', userId: 1n }, bannedRights: { className: 'ChatBannedRights', viewMessages: true } }, chats: [], users: [] }))).text)
      .toContain('is not a member of @fixture_group');
    expect((await notMember(() => { throw telegramError('CHANNEL_PRIVATE', 'channels.GetParticipant'); })).text).toContain('is not a member of @fixture_group');
    expect((await notMember(() => { throw telegramError('CHAT_FORBIDDEN', 'channels.GetParticipant'); })).text).toContain('is not a member of @fixture_group');
    expect((await notMember(() => ({ participant: { className: 'ChannelParticipantBanned', peer: { className: 'PeerUser', userId: 1n }, left: true, bannedRights: { className: 'ChatBannedRights' } }, chats: [], users: [] }))).text)
      .toContain('is not a member of @fixture_group');
    // A restriction that leaves reading is membership.
    const restricted = await notMember(() => ({ participant: { className: 'ChannelParticipantBanned', peer: { className: 'PeerUser', userId: 1n }, bannedRights: { className: 'ChatBannedRights', sendMessages: true } }, chats: [], users: [] }));
    expect(restricted.text).toContain('Leave @fixture_group (supergroup, 3 members).');
    await user_a.call('tg_confirm', { approval_id: approvalIdOf(restricted.text), action: 'reject' });
    // A wait is passed on, not taken for an answer.
    const waited = await notMember(() => { throw new GatewayError('FLOOD_WAIT', 'Wait.', { retryAfter: 30 }); });
    expect(waited.isError).toBe(true);
    expect(waited.text).toContain('FLOOD_WAIT');
    // An error that says nothing of membership leaves the role unknown, and the preview says so.
    const unknown = await notMember(() => { throw telegramError('CHAT_ADMIN_REQUIRED', 'channels.GetParticipant'); });
    expect(unknown.text).toContain('Leave @fixture_group (supergroup, 3 members). Telegram did not say whether the account is an admin of it.');
    expect((await confirm(approvalIdOf(unknown.text))).text).toBe('Done: The account left @fixture_group (supergroup, 3 members).');

    // A basic group the account cannot see any more.
    knowBasicGroup();
    gw.tg.on('messages.GetFullChat', () => ({ fullChat: { className: 'ChatFull', participants: { className: 'ChatParticipantsForbidden', chatId: bigInt(77) } },
      chats: [{ className: 'ChatForbidden', id: bigInt(77), title: 'Old Group' }], users: [] }));
    expect((await user_a.call('tg_manage', { op: 'leave', chat: BASIC })).text).toContain('The account is not a member of "Old Group"');
  });

  it('says when membership could not be read for the status of a leave whose reply was lost', async () => {
    gw.tg.on('channels.LeaveChannel', () => { throw new GatewayError('UNAVAILABLE', 'Connection interrupted during the write. Check its status.', { outcomeUnknown: true }); });
    const reply = await user_a.call('tg_manage', { op: 'leave', chat: '@fixture_group' });
    await confirm(approvalIdOf(reply.text));
    gw.tg.on('channels.GetParticipant', () => { throw telegramError('CHAT_ADMIN_REQUIRED', 'channels.GetParticipant'); });
    expect((await status(approvalIdOf(reply.text))).text).toContain('Telegram could not be read now (CHAT_PRIVATE): read the chat before preparing it again.');
  });
});

describe('tg_manage: preparation and read-back edges', () => {
  it('prepares one request when the same action is asked twice at once', async () => {
    const [first, second] = await Promise.all([
      user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/10' }),
      user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/10' }),
    ]);
    expect([first, second].filter(reply => !reply.isError)).toHaveLength(1);
    expect([first, second].find(reply => reply.isError)!.text).toContain('Deleting this message is already prepared');
  });

  it('takes the chat of a delete and a vote by its title', async () => {
    gw.tg.on('messages.GetDialogs', () => ({ className: 'messages.Dialogs', messages: [], users: [], chats: [channel(), group()],
      dialogs: [GROUP, CHANNEL].map(id => ({ className: 'Dialog', peer: { className: 'PeerChannel', channelId: BigInt(id) }, topMessage: 70, readInboxMaxId: 70, unreadCount: 0 })) }));
    expect((await user_a.call('tg_manage', { op: 'delete', chat: 'Fixture Channel', id: 10 })).text).toContain('Delete https://t.me/fixture_channel/10');
    expect((await user_a.call('tg_manage', { op: 'vote', chat: 'Fixture Group', id: 70, answers: [1] })).text).toContain('Vote for answer 1 in the poll of https://t.me/fixture_group/70');
  });

  it('says what the read-back of a pin and a vote could not show', async () => {
    gw.tg.on('messages.UpdatePinnedMessage', () => { chatOf(channelKey(CHANNEL)).delete(10); return { className: 'Updates', updates: [] }; });
    const pin = await user_a.call('tg_manage', { op: 'pin', link: 'https://t.me/fixture_channel/10' });
    expect((await confirm(approvalIdOf(pin.text))).text).toBe('Done: Message https://t.me/fixture_channel/10 is pinned. Read back: Telegram no longer returns the message.');

    gw.tg.on('messages.SendVote', () => { put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([], {}, true, true), message: '' })); return { className: 'Updates', updates: [] }; });
    const vote = await user_a.call('tg_manage', { op: 'vote', chat: '@fixture_group', id: 70, answers: [2] });
    expect((await confirm(approvalIdOf(vote.text))).text)
      .toBe('Done: This account voted for 2 in the poll of https://t.me/fixture_group/70. Read back: Telegram did not say how this account voted.');
  });

  it('applies the checks of a preview at confirmation when Telegram names the vote only then', async () => {
    gw.tg.on('messages.SendVote', () => ({ className: 'Updates', updates: [] }));
    put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([], {}, true, true), message: '' }));
    const same = await user_a.call('tg_manage', { op: 'vote', chat: '@fixture_group', id: 70, answers: [3] });
    expect(same.text).toContain('Telegram did not say whether this account voted');
    put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([3]), message: '' }));
    expect((await confirm(approvalIdOf(same.text))).text).toBe('Done: This account already voted for 3 in the poll of https://t.me/fixture_group/70, so nothing was sent.');

    put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([], { quiz: true }, true, true), message: '' }));
    const quiz = await user_a.call('tg_manage', { op: 'vote', chat: '@fixture_group', id: 70, answers: [2] });
    put(channelKey(GROUP), rawMessage(GROUP, 70, { media: poll([1], { quiz: true }), message: '' }));
    const refused = await confirm(approvalIdOf(quiz.text));
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('This account already voted for 1, and a vote in this quiz cannot be changed or taken back. Nothing was voted.');
    expect(gw.tg.callsOf('messages.SendVote')).toHaveLength(0);
  });

  it('recovers other kinds after a restart as before, and survives a journal that cannot be written', async () => {
    gw.tg.on('messages.SendReaction', () => ({ className: 'Updates', updates: [] }));
    const react = await user_a.call('tg_react', { link: 'https://t.me/fixture_channel/10', emoji: '👍' });
    const remove = await user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/10' });
    for (const reply of [react, remove]) store().transitionApproval(approvalIdOf(reply.text), ['pending'], 'executing');
    const journal = store().recordWrite.bind(store());
    store().recordWrite = () => { throw new Error('disk full'); };
    expect(gw.services.writeGate.approvals.recover()).toBe(2);
    store().recordWrite = journal;
    const reacted = store().getApproval(approvalIdOf(react.text))!;
    expect(reacted.state).toBe('failed');
    expect(reacted.result?.outcome_unknown).toBeUndefined();
    expect(String(reacted.result?.error)).toContain('The outcome is unknown: check in Telegram before repeating it.');
    const removed = (await status(approvalIdOf(remove.text))).text;
    expect(removed.match(/The outcome is unknown/g)).toHaveLength(1);
    expect(removed).toContain('Telegram still returns the message: it was not deleted.');
  });
});

describe('tg_manage: status after an unknown outcome', () => {
  beforeEach(() => {
    gw.tg.on('channels.DeleteMessages', () => ({ className: 'messages.AffectedMessages', pts: 1, ptsCount: 1 }));
  });

  it('passes a wait on with its seconds, rather than asking to read the chat at once', async () => {
    gw.tg.on('channels.DeleteMessages', () => { throw new GatewayError('UNAVAILABLE', 'Connection interrupted during the write. Check its status.', { outcomeUnknown: true }); });
    const reply = await user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/10' });
    await confirm(approvalIdOf(reply.text));
    gw.tg.on('channels.GetMessages', () => { throw new GatewayError('FLOOD_WAIT', 'Wait.', { retryAfter: 900 }); });
    const seen = await status(approvalIdOf(reply.text));
    expect(seen.isError).toBe(true);
    expect(seen.text).toContain(`The outcome of request ${approvalIdOf(reply.text)} is unknown, and Telegram asks to wait 900 seconds before what it did can be read.`);
    expect(seen.text).toContain('retry_after: 900');
  });

  it('says once that the outcome of a write cut off by a deadline is unknown', async () => {
    gw.tg.on('messages.UpdatePinnedMessage', () => {
      throw new GatewayError('TIMEOUT', 'Deadline exceeded. The outcome is UNKNOWN: the action may already have been applied. Check before repeating it.', { outcomeUnknown: true });
    });
    const reply = await user_a.call('tg_manage', { op: 'pin', link: 'https://t.me/fixture_channel/10' });
    await confirm(approvalIdOf(reply.text));
    const seen = (await status(approvalIdOf(reply.text))).text;
    expect(seen.match(/outcome is unknown/gi)).toHaveLength(1);
    expect(seen).toContain('The message is not pinned: it was not done.');
  });

  it('journals once an action sent before a restart cut off its read-back', async () => {
    const reply = await user_a.call('tg_manage', { op: 'delete', link: 'https://t.me/fixture_channel/10' });
    await confirm(approvalIdOf(reply.text));
    expect(store().writesSince('agent', 'delete', 0)).toBe(1);
    // The process stopped after the journal entry, before the request was marked done.
    store().transitionApproval(approvalIdOf(reply.text), ['executed'], 'executing');
    expect(gw.services.writeGate.approvals.recover()).toBe(1);
    expect(store().writesSince('agent', 'delete', 0)).toBe(1);
  });
});
