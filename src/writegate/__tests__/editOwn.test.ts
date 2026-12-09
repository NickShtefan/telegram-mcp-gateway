import { Api } from 'teleproto';
import { BinaryReader } from 'teleproto/extensions/BinaryReader';
import bigInt from 'big-integer';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestGateway, type TestClient, type TestGateway } from '../../__tests__/helpers/gateway.js';
import { rawChannel, rawMessage, rawUser } from '../../__tests__/helpers/fakeTg.js';
import { classifyError } from '../../core/errors.js';
import { writePrivateMode } from '../../policy/scopes.js';
import { lockScope } from '../../services/write.js';

const CHANNEL = 500;
const GROUP = 600;
const FRIEND = 42;
/** A basic group: its messages share the ID space of the account's private chats. */
const BASIC = '-77';
const ALL = ['core', 'write'];

let gw: TestGateway;
let client: TestClient;
/** Messages of each chat by ID, as Telegram returns them now. */
let messages: Map<string, Map<number, Record<string, unknown>>>;

const channel = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel' });
const group = () => rawChannel(GROUP, { broadcast: false, megagroup: true, username: 'fixture_group', title: 'Fixture Group' });
const friend = () => rawUser(FRIEND, { username: 'friend', firstName: 'Friend' });
const channelKey = (id: number) => `-100${'0'.repeat(10 - String(id).length)}${id}`;
const chatOf = (key: string) => messages.get(key) ?? new Map<number, Record<string, unknown>>();
const put = (key: string, message: Record<string, unknown>) => { messages.set(key, chatOf(key).set(message.id as number, message)); };
const keyOf = (peer: { className: string; channelId?: unknown; userId?: unknown; chatId?: unknown }) =>
  peer.className === 'InputPeerChannel' ? channelKey(Number(String(peer.channelId)))
    : peer.className === 'InputPeerUser' ? String(peer.userId) : `-${String(peer.chatId)}`;
const approvalIdOf = (text: string): string => text.match(/approval_id\W+(ap_[0-9a-f]+)/)![1]!;
const fix = (find: string, replacement: string) => ({ op: 'replace_range', request_json: JSON.stringify({ find, replacement }) });
const confirm = (approvalId: string) => client.call('tg_confirm', { approval_id: approvalId });
const knowBasicGroup = () => gw.storage.entities.put({ accountId: 'agent', peerKey: BASIC, kind: 'chat', accessHash: null, username: null, title: 'Old Group', meta: { participants: 3 } });
const replyHeader = () => new Api.MessageReplyHeader({ replyToMsgId: 79, replyToTopId: 79 });

beforeEach(async () => {
  messages = new Map();
  gw = makeTestGateway();
  gw.config.toolsets = ALL;
  client = await gw.client('user_a', ALL);
  gw.tg.on('contacts.ResolveUsername', (req: { username: string }) => {
    if (req.username === 'friend') return { peer: { className: 'PeerUser', userId: BigInt(FRIEND) }, chats: [], users: [friend()] };
    const [chat, id] = req.username === 'fixture_group' ? [group(), GROUP] : [channel(), CHANNEL];
    return { peer: { className: 'PeerChannel', channelId: BigInt(id) }, chats: [chat], users: [] };
  });
  gw.tg.on('channels.GetMessages', (req: { channel: { channelId: unknown }; id: Array<{ id: number }> }) => ({
    messages: req.id.map(({ id }) => chatOf(channelKey(Number(String(req.channel.channelId)))).get(id) ?? { className: 'MessageEmpty', id }),
    chats: [channel(), group()], users: [],
  }));
  gw.tg.on('messages.GetMessages', (req: { id: Array<{ id: number }> }) => ({
    messages: req.id.map(({ id }) => chatOf(String(FRIEND)).get(id) ?? chatOf(BASIC).get(id) ?? { className: 'MessageEmpty', id }), chats: [], users: [friend()],
  }));
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' }, chats: [], users: [] }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('messages.EditMessage', (req: Api.messages.EditMessage) => {
    const decoded = new BinaryReader(req.getBytes()).tgReadObject() as Api.messages.EditMessage;
    const message = chatOf(keyOf(req.peer as never)).get(req.id)!;
    Object.assign(message, { message: decoded.message, entities: decoded.entities ?? [], editDate: 1_800_000_100 });
    return { className: 'Updates', updates: [] };
  });
});

afterEach(async () => {
  await client.close();
  gw.cleanup();
});

describe('tg_edit_post: messages of this account outside broadcast channels', () => {
  it('edits a message of this account in a supergroup in place, without reading admin rights', async () => {
    put(channelKey(GROUP), rawMessage(GROUP, 70, { out: true, message: 'Meet at 5 pm', fromId: new Api.PeerUser({ userId: bigInt(1001) }) }));
    const preview = await client.call('tg_edit_post', { link: 'https://t.me/fixture_group/70', ...fix('5 pm', '6 pm') });
    expect(preview.isError, preview.text).toBe(false);
    const id = approvalIdOf(preview.text);
    expect(gw.services.writeGate.store.getApproval(id)!.preview).toBe('Edit the original message of this account in place.');
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(0);

    const done = await confirm(id);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('verified');
    const request = gw.tg.last('messages.EditMessage').request;
    expect(request.peer.className).toBe('InputPeerChannel');
    expect(String(request.peer.channelId)).toBe(String(GROUP));
    expect(request).toMatchObject({ id: 70, message: 'Meet at 6 pm' });
    expect(gw.tg.callsOf('channels.GetParticipant')).toHaveLength(0);
    expect(gw.services.writeGate.store.writesSince('agent', 'edit', 0)).toBe(1);
  });

  it('rewrites a message of this account in a supergroup with "content", keeping its formatting and adding bold', async () => {
    put(channelKey(GROUP), rawMessage(GROUP, 71, { out: true, message: 'Meet at 5 pm', fromId: new Api.PeerUser({ userId: bigInt(1001) }),
      entities: [new Api.MessageEntityItalic({ offset: 0, length: 4 })] }));
    const preview = await client.call('tg_edit_post', { link: 'https://t.me/fixture_group/71', content: 'Meet at **6 pm**' });
    expect(preview.isError, preview.text).toBe(false);
    expect(preview.text).toContain('after the edit: <i>Meet</i> at <b>6 pm</b>');
    const done = await confirm(approvalIdOf(preview.text));
    expect(done.text).toContain('outcome: verified');
    const request = gw.tg.last('messages.EditMessage').request;
    expect(request).toMatchObject({ id: 71, message: 'Meet at 6 pm' });
    expect(request.entities.map((e: Api.TypeMessageEntity) => [e.className, e.offset, e.length])).toEqual([['MessageEntityItalic', 0, 4], ['MessageEntityBold', 8, 4]]);
  });

  it('refuses a message someone else sent in a group, and a service message', async () => {
    put(channelKey(GROUP), rawMessage(GROUP, 71, { message: 'Theirs', fromId: new Api.PeerUser({ userId: bigInt(5) }) }));
    put(channelKey(GROUP), { className: 'MessageService', id: 72, peerId: new Api.PeerChannel({ channelId: bigInt(GROUP) }), date: 1_790_000_000,
      action: new Api.MessageActionPinMessage() });
    const theirs = await client.call('tg_edit_post', { chat: '@fixture_group', id: 71, ...fix('Theirs', 'Mine') });
    expect(theirs.text).toContain('Message #71 was not sent by this account. In a group or a private chat, an account edits only its own messages.');
    // A view of it serves an edit: the message is read as it is instead of refused, and the read says why.
    for (const view of ['special', 'content', 'edit']) {
      const read = await client.call('tg_get_message', { chat: '@fixture_group', id: 71, view });
      expect(read.isError, read.text).toBe(false);
      expect(read.text, view).toContain(`Note: Message #71 was not sent by this account. view=${view} serves an edit, so the message is read as it is.`);
      expect(read.text, view).toContain('Theirs');
    }
    const service = await client.call('tg_edit_post', { chat: '@fixture_group', id: 72, ...fix('x', 'y') });
    expect(service.isError).toBe(true);
    expect(service.text).toContain('Message #72 is a service message of the chat: it cannot be edited.');
    expect(gw.services.writeGate.store.listApprovals('user_a', ['pending'])).toEqual([]);
  });

  it('refuses a private chat open for sending only: an edit shows the message it changes', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'send');
    put(String(FRIEND), { className: 'Message', id: 6, out: true, peerId: new Api.PeerUser({ userId: bigInt(FRIEND) }), date: 1_790_000_000, message: 'Hi' });
    expect((await client.call('tg_edit_post', { chat: '@friend', id: 6, ...fix('Hi', 'Hey') })).text).toContain('Error: ACCESS_DENIED');
    expect(gw.tg.callsOf('messages.GetMessages')).toHaveLength(0);
    // Its schedule queue is content of the chat as well.
    expect((await client.call('tg_get_message', { chat: '@friend', view: 'scheduled' })).text).toContain('Error: ACCESS_DENIED');
    expect((await client.call('tg_send', { op: 'cancel_scheduled', chat: '@friend', request_json: JSON.stringify({ entries: [3] }) })).text).toContain('ACCESS_DENIED');
    expect(gw.tg.callsOf('messages.GetScheduledHistory')).toHaveLength(0);
    expect(gw.tg.callsOf('messages.GetScheduledMessages')).toHaveLength(0);
  });

  it('edits a message of this account in a private chat and in a basic group', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
    put(String(FRIEND), { className: 'Message', id: 6, out: true, peerId: new Api.PeerUser({ userId: bigInt(FRIEND) }), date: 1_790_000_000, message: 'See you tomorow' });
    const dm = await client.call('tg_edit_post', { chat: '@friend', id: 6, ...fix('tomorow', 'tomorrow') });
    expect(dm.isError, dm.text).toBe(false);
    expect((await confirm(approvalIdOf(dm.text))).text).toContain('verified');
    expect(gw.tg.last('messages.EditMessage').request).toMatchObject({ id: 6, message: 'See you tomorrow', peer: { className: 'InputPeerUser' } });

    knowBasicGroup();
    put(BASIC, { className: 'Message', id: 8, out: true, peerId: new Api.PeerChat({ chatId: bigInt(77) }), date: 1_790_000_000, message: 'teh plan' });
    const basic = await client.call('tg_edit_post', { chat: BASIC, id: 8, ...fix('teh', 'the') });
    expect(basic.isError, basic.text).toBe(false);
    expect((await confirm(approvalIdOf(basic.text))).text).toContain('verified');
    expect(gw.tg.last('messages.EditMessage').request).toMatchObject({ id: 8, message: 'the plan', peer: { className: 'InputPeerChat' } });
    expect(gw.tg.callsOf('channels.GetParticipant')).toHaveLength(0);
  });

  it('replaces the whole text of an own message with the older plain text, naming the chat', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
    put(String(FRIEND), { className: 'Message', id: 9, out: true, peerId: new Api.PeerUser({ userId: bigInt(FRIEND) }), date: 1_790_000_000,
      message: 'Hello there', entities: [new Api.MessageEntityBold({ offset: 0, length: 5 }), new Api.MessageEntityItalic({ offset: 6, length: 5 })] });
    const preview = await client.call('tg_edit_post', { chat: '@friend', id: 9, text: 'Bye now', link_preview: false });
    expect(preview.isError, preview.text).toBe(false);
    expect(preview.text).toContain('Current text:');
    expect(preview.text).toContain('Replace the text of message #9 of this account in @friend');
    expect((await confirm(approvalIdOf(preview.text))).text).toContain('Edited');
    expect(gw.tg.last('messages.EditMessage').request).toMatchObject({ id: 9, message: 'Bye now', peer: { className: 'InputPeerUser' } });
  });

  it('edits a comment of this account by the link of the comment', async () => {
    gw.tg.on('channels.GetFullChannel', () => ({ fullChat: { className: 'ChannelFull', linkedChatId: BigInt(GROUP) }, chats: [channel(), group()] }));
    gw.tg.on('messages.GetDiscussionMessage', () => ({ messages: [rawMessage(GROUP, 79, { message: 'Our post' })], chats: [group(), channel()], users: [] }));
    put(channelKey(GROUP), rawMessage(GROUP, 80, { out: true, message: 'my coment', replyTo: replyHeader() }));
    const preview = await client.call('tg_edit_post', { link: 'https://t.me/fixture_channel/10?comment=80', ...fix('coment', 'comment') });
    expect(preview.isError, preview.text).toBe(false);
    expect((await confirm(approvalIdOf(preview.text))).text).toContain('verified');
    const request = gw.tg.last('messages.EditMessage').request;
    expect(String(request.peer.channelId)).toBe(String(GROUP));
    expect(request).toMatchObject({ id: 80, message: 'my comment' });
  });

  it('explains that Telegram no longer lets an old message be edited', async () => {
    put(channelKey(GROUP), rawMessage(GROUP, 73, { out: true, message: 'Old news' }));
    gw.tg.on('messages.EditMessage', () => { throw classifyError({ errorMessage: 'MESSAGE_EDIT_TIME_EXPIRED' }, { write: true }); });
    const preview = await client.call('tg_edit_post', { chat: '@fixture_group', id: 73, ...fix('Old', 'New') });
    const reply = await confirm(approvalIdOf(preview.text));
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain('can be edited only for a limited time after it was sent');
  });

  it('takes a media source only from a channel post, and refuses a topic link to a channel post', async () => {
    put(channelKey(GROUP), rawMessage(GROUP, 74, { out: true, message: 'Photo soon' }));
    const media = await client.call('tg_edit_post', { link: 'https://t.me/fixture_group/74', op: 'replace_media',
      request_json: JSON.stringify({ media_source: 'https://t.me/fixture_group/71' }) });
    expect(media.text).toContain('Use a direct link to a published broadcast post for a Telegram media source.');
    const topic = await client.call('tg_edit_post', { link: 'https://t.me/fixture_channel/3/10', ...fix('a', 'b') });
    expect(topic.text).toContain('A channel post has no topic');
  });

  it('lists the schedule queue of a group and of a private chat, and moves an own entry of a group', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
    const now = Math.floor(Date.now() / 1000);
    const queued = { [channelKey(GROUP)]: [rawMessage(GROUP, 3, { out: true, date: now + 7200, message: 'Later in the group' })],
      [String(FRIEND)]: [{ className: 'Message', id: 4, out: true, peerId: new Api.PeerUser({ userId: bigInt(FRIEND) }), date: now + 3600, message: 'Later to a friend' }] };
    gw.tg.on('messages.GetScheduledHistory', (req: { peer: never }) => ({ messages: queued[keyOf(req.peer)] ?? [], chats: [group()], users: [friend()] }));
    gw.tg.on('messages.GetScheduledMessages', (req: { peer: never; id: number[] }) => ({
      messages: (queued[keyOf(req.peer)] ?? []).filter(m => req.id.includes(m.id as number)), chats: [group()], users: [friend()] }));
    gw.tg.on('updates.GetState', () => ({ date: Math.floor(Date.now() / 1000) }));
    gw.tg.on('users.GetUsers', () => [new Api.User({ id: bigInt(1001), premium: false })]);
    const listed = await client.call('tg_get_message', { chat: '@fixture_group', view: 'scheduled' });
    expect(listed.isError, listed.text).toBe(false);
    expect(listed.text).toContain('Later in the group');
    expect(listed.text).toContain('- id: 3');
    const dm = await client.call('tg_get_message', { chat: '@friend', view: 'scheduled' });
    expect(dm.text).toContain('Later to a friend');

    gw.tg.on('messages.EditMessage', (req: Api.messages.EditMessage) => {
      const entry = queued[keyOf(req.peer as never)]!.find(m => m.id === req.id)!;
      entry.date = req.scheduleDate;
      return { className: 'Updates', updates: [] };
    });
    const moved = await client.call('tg_edit_post', { op: 'edit_scheduled', chat: '@fixture_group', id: 3,
      request_json: JSON.stringify({ special_options_json: { schedule_date: now + 10800 } }) });
    expect(moved.isError, moved.text).toBe(false);
    const done = await confirm(approvalIdOf(moved.text));
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('Observed scheduled message: verified');
    expect(gw.tg.last('messages.EditMessage').request).toMatchObject({ id: 3, scheduleDate: now + 10800, peer: { className: 'InputPeerChannel' } });
    expect(gw.tg.callsOf('channels.GetParticipant')).toHaveLength(0);
  });

  it('changes the attachment of an own message in a group, and verifies and records the edit', async () => {
    const photo = (spoiler: boolean) => new Api.MessageMediaPhoto({ spoiler, photo: new Api.Photo({ id: bigInt(9), accessHash: bigInt(5), fileReference: Buffer.from('ref'), date: 1, dcId: 1, sizes: [] }) });
    put(channelKey(GROUP), rawMessage(GROUP, 76, { out: true, message: 'Look', media: photo(false), fromId: new Api.PeerUser({ userId: bigInt(1001) }) }));
    gw.tg.on('messages.EditMessage', (req: Api.messages.EditMessage) => {
      const sent = new BinaryReader(req.getBytes()).tgReadObject() as Api.messages.EditMessage;
      chatOf(channelKey(GROUP)).get(req.id)!.media = photo((sent.media as Api.InputMediaPhoto).spoiler === true);
      return { className: 'Updates', updates: [] };
    });
    const prepared = await client.call('tg_edit_post', { link: 'https://t.me/fixture_group/76', op: 'replace_media', request_json: JSON.stringify({ media_options: { spoiler: true } }) });
    expect(prepared.isError, prepared.text).toBe(false);
    expect(gw.services.writeGate.store.getApproval(approvalIdOf(prepared.text))!.preview).toBe('Edit the attachment on the original message of this account.');
    const done = await confirm(approvalIdOf(prepared.text));
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('outcome: verified');
    expect(gw.services.writeGate.store.writesSince('agent', 'edit', 0)).toBe(1);
  });

  it('formats words and moves a hidden link of an own message in a private chat', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
    put(String(FRIEND), { className: 'Message', id: 12, out: true, peerId: new Api.PeerUser({ userId: bigInt(FRIEND) }), date: 1_790_000_000,
      message: 'Read the notes', entities: [new Api.MessageEntityTextUrl({ offset: 9, length: 5, url: 'https://example.org/old' })] });
    const formatted = await client.call('tg_edit_post', { chat: '@friend', id: 12, op: 'add_format', request_json: JSON.stringify({ find: 'Read', style: 'bold' }) });
    expect(formatted.isError, formatted.text).toBe(false);
    const bold = await confirm(approvalIdOf(formatted.text));
    expect(bold.text).toContain('Observed message #12: verified');
    const moved = await client.call('tg_edit_post', { chat: '@friend', id: 12, op: 'replace_link_url',
      request_json: JSON.stringify({ old_url: 'https://example.org/old', new_url: 'https://example.org/new' }) });
    expect(moved.isError, moved.text).toBe(false);
    expect((await confirm(approvalIdOf(moved.text))).text).toContain('verified');
    const sent = new BinaryReader(gw.tg.last('messages.EditMessage').request.getBytes()).tgReadObject() as Api.messages.EditMessage;
    expect(sent.entities!.map(e => e.className)).toEqual(expect.arrayContaining(['MessageEntityBold', 'MessageEntityTextUrl']));
    expect((sent.entities!.find(e => e.className === 'MessageEntityTextUrl') as Api.MessageEntityTextUrl).url).toBe('https://example.org/new');
  });

  it('takes a comment link as the chat when "id" names the comment, and refuses the ID of its post', async () => {
    gw.tg.on('channels.GetFullChannel', () => ({ fullChat: { className: 'ChannelFull', linkedChatId: BigInt(GROUP) }, chats: [channel(), group()] }));
    gw.tg.on('messages.GetDiscussionMessage', () => ({ messages: [rawMessage(GROUP, 79, { message: 'Our post' })], chats: [group(), channel()], users: [] }));
    put(channelKey(GROUP), rawMessage(GROUP, 80, { out: true, message: 'my coment', replyTo: replyHeader() }));
    const named = await client.call('tg_edit_post', { chat: 'https://t.me/fixture_channel/10?comment=80', id: 80, ...fix('coment', 'comment') });
    expect(named.isError, named.text).toBe(false);
    expect(named.text).toContain('Message 80 of chat');
    const post = await client.call('tg_edit_post', { chat: 'https://t.me/fixture_channel/10?comment=80', id: 10, ...fix('coment', 'comment') });
    expect(post.text).toContain('"chat" links to message 80, and "id" is 10: pass one.');
  });

  it('cancels an entry of the queue of a group by its queue ID, and reads the queue of a chat named by its title', async () => {
    const now = Math.floor(Date.now() / 1000);
    const waiting = new Map([[6, rawMessage(GROUP, 6, { out: true, date: now + 7200, message: 'Reminder from the app' })]]);
    gw.tg.on('messages.GetScheduledHistory', () => ({ messages: [...waiting.values()], chats: [group()], users: [] }));
    gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => ({ messages: req.id.flatMap(id => (waiting.has(id) ? [waiting.get(id)!] : [])), chats: [group()], users: [] }));
    gw.tg.on('messages.DeleteScheduledMessages', (req: { id: number[] }) => {
      for (const id of req.id) waiting.delete(id);
      return { className: 'Updates', chats: [], users: [], updates: [new Api.UpdateDeleteScheduledMessages({ peer: new Api.PeerChannel({ channelId: bigInt(GROUP) }), messages: req.id })] };
    });
    gw.tg.on('users.GetUsers', () => [new Api.User({ id: bigInt(1001), premium: false })]);
    const peer = { className: 'PeerChannel', channelId: BigInt(GROUP) };
    gw.tg.on('messages.GetDialogs', (req: { folderId?: number }) => (req.folderId === 1
      ? { className: 'messages.Dialogs', dialogs: [], messages: [], chats: [], users: [] }
      : { className: 'messages.Dialogs', dialogs: [{ className: 'Dialog', peer, topMessage: 1, unreadCount: 0 }],
        messages: [{ className: 'Message', id: 1, date: 1_790_000_000, peerId: peer }], chats: [group()], users: [] }));
    const listed = await client.call('tg_get_message', { chat: '@fixture_group', view: 'scheduled' });
    expect(listed.text).toContain('An entry is cancelled with tg_manage op=cancel_scheduled, this "chat" and its "id"');
    const titled = await client.call('tg_get_message', { chat: 'Fixture Group', view: 'scheduled' });
    expect(titled.isError, titled.text).toBe(false);
    expect(titled.text).toContain('Reminder from the app');
    // A model looks for the removal among the actions on messages: tg_manage prepares the very cancellation tg_send does.
    const managed = await client.call('tg_manage', { op: 'cancel_scheduled', chat: '@fixture_group', id: 6 });
    expect(managed.isError, managed.text).toBe(false);
    expect(managed.text).toContain('Removes from the schedule queue: entry 6.');
    const shown = await client.call('tg_send', { op: 'cancel_scheduled', chat: '@fixture_group', request_json: JSON.stringify({ entries: [6] }) });
    expect(shown.isError, shown.text).toBe(false);
    expect(approvalIdOf(shown.text)).toBe(approvalIdOf(managed.text));
    expect((await client.call('tg_manage', { op: 'cancel_scheduled', chat: '@fixture_group' })).text).toContain('op=cancel_scheduled takes "chat" and "id"');
    // A queue ID given to op=delete finds no message, and the refusal says where the removal is.
    expect((await client.call('tg_manage', { op: 'delete', chat: '@fixture_group', id: 6 })).text).toContain('op=cancel_scheduled removes it by its queue ID');
    // Only a deletion is pointed to the queue; a link names a published message, not a queue entry.
    expect((await client.call('tg_manage', { op: 'pin', chat: '@fixture_group', id: 6 })).text).not.toContain('op=cancel_scheduled');
    expect((await client.call('tg_manage', { op: 'cancel_scheduled', chat: 'https://t.me/fixture_group/92', id: 6 })).text)
      .toContain('"chat" is the chat of the schedule queue, not a link to message 92: give the chat, and the queue ID as "id". A published message is deleted with op=delete.');
    expect((await client.call('tg_manage', { op: 'capabilities' })).text).toContain('- cancel_scheduled: "chat" and "id"');
    const done = await confirm(approvalIdOf(shown.text));
    expect(done.text).toContain('Queue entry 6: cancelled.');
    expect(String(gw.tg.last('messages.DeleteScheduledMessages').request.peer.channelId)).toBe(String(GROUP));
  });

  it('cancels an entry of the queue of a private chat by its queue ID', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
    const now = Math.floor(Date.now() / 1000);
    const peer = new Api.PeerUser({ userId: bigInt(FRIEND) });
    const waiting = new Map([[4, { className: 'Message', id: 4, out: true, peerId: peer, date: now + 3600, message: 'Happy birthday!' }]]);
    gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => ({ messages: req.id.flatMap(id => (waiting.has(id) ? [waiting.get(id)!] : [])), chats: [], users: [friend()] }));
    gw.tg.on('messages.DeleteScheduledMessages', (req: { id: number[] }) => {
      for (const id of req.id) waiting.delete(id);
      return { className: 'Updates', chats: [], users: [], updates: [new Api.UpdateDeleteScheduledMessages({ peer, messages: req.id })] };
    });
    gw.tg.on('users.GetUsers', () => [new Api.User({ id: bigInt(1001), premium: false })]);
    const shown = await client.call('tg_send', { op: 'cancel_scheduled', chat: '@friend', request_json: JSON.stringify({ entries: [4] }) });
    expect(shown.isError, shown.text).toBe(false);
    expect(shown.text).toContain('Happy birthday!');
    const done = await confirm(approvalIdOf(shown.text));
    expect(done.text).toContain('Queue entry 4: cancelled.');
    expect(gw.tg.last('messages.DeleteScheduledMessages').request.peer.className).toBe('InputPeerUser');
  });

  it('holds off an edit and a cancellation in a private chat while the same Telegram user changes the same message or entry', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
    const { write } = gw.services.writeGate;
    put(String(FRIEND), { className: 'Message', id: 13, out: true, peerId: new Api.PeerUser({ userId: bigInt(FRIEND) }), date: 1_790_000_000, message: 'Lock me' });
    const edit = await client.call('tg_edit_post', { chat: '@friend', id: 13, ...fix('Lock', 'Hold') });
    let release!: () => void;
    const held = write.withPostLocks(lockScope('1001', String(FRIEND)), [13], () => new Promise<void>(resolve => { release = resolve; }));
    expect((await confirm(approvalIdOf(edit.text))).text).toContain('Another edit of this message is in progress');
    release();
    await held;

    const peer = new Api.PeerUser({ userId: bigInt(FRIEND) });
    gw.tg.on('messages.GetScheduledMessages', () => ({ messages: [{ className: 'Message', id: 4, out: true, peerId: peer, date: Math.floor(Date.now() / 1000) + 3600, message: 'Later' }], chats: [], users: [friend()] }));
    gw.tg.on('users.GetUsers', () => [new Api.User({ id: bigInt(1001), premium: false })]);
    const cancel = await client.call('tg_send', { op: 'cancel_scheduled', chat: '@friend', request_json: JSON.stringify({ entries: [4] }) });
    const queueHeld = write.withPostLocks(`${lockScope('1001', String(FRIEND))}/scheduled`, [4], () => new Promise<void>(resolve => { release = resolve; }));
    expect((await confirm(approvalIdOf(cancel.text))).text).toContain('Another change of these queue entries is in progress.');
    release();
    await queueHeld;
    expect(gw.tg.callsOf('messages.EditMessage')).toHaveLength(0);
    expect(gw.tg.callsOf('messages.DeleteScheduledMessages')).toHaveLength(0);
  });

  it('closes a poll this account sent in a group', async () => {
    const text = (value: string) => new Api.TextWithEntities({ text: value, entities: [] });
    const poll = (closed: boolean) => new Api.MessageMediaPoll({ poll: new Api.Poll({ id: bigInt(54), creator: true, closed, hash: bigInt(closed ? 88 : 10), question: text('Which?'),
      answers: ['A', 'B'].map((answer, i) => new Api.PollAnswer({ text: text(answer), option: Buffer.from([i]) })) }), results: new Api.PollResults({ totalVoters: 3 }) });
    put(channelKey(GROUP), rawMessage(GROUP, 75, { out: true, message: '', media: poll(false), fromId: new Api.PeerUser({ userId: bigInt(1001) }) }));
    gw.tg.on('messages.EditMessage', (req: Api.messages.EditMessage) => {
      chatOf(channelKey(GROUP)).get(req.id)!.media = poll(true);
      return { className: 'Updates', updates: [] };
    });
    const prepared = await client.call('tg_edit_post', { op: 'close_poll', link: 'https://t.me/fixture_group/75' });
    expect(prepared.isError, prepared.text).toBe(false);
    const done = await confirm(approvalIdOf(prepared.text));
    expect(done.text).toContain('Observed published message: verified');
    expect(gw.tg.last('messages.EditMessage').request.media.className).toBe('InputMediaPoll');
  });
});

describe('edit locks', () => {
  it('share a channel or supergroup between Telegram users, and keep a private chat or basic group apart for each', () => {
    for (const key of ['-1000000000500', '-1001234567890', '-1010000000000']) expect(lockScope('1', key)).toBe(lockScope('2', key));
    for (const key of ['42', '-77', '-1001234567']) expect(lockScope('1', key)).not.toBe(lockScope('2', key));
  });
});
