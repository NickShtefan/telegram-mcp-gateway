import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { rawChannel, rawUser } from '../../__tests__/helpers/fakeTg.js';
import { GatewayError } from '../../core/errors.js';

const GROUP = 700;
const CHANNEL = 800;
const ALL = ['core', 'write'];
const MINE = 'From: @mychannel (channel, ID -1000000000800), written by';

let gw: TestGateway;
let agent: TestClient;
let posts: Map<number, Api.Message>;
let queue: Map<number, Api.Message>;
let nextId: number;
/** The senders Telegram offers the account in the group. */
let offered: Array<{ peer: Api.TypePeer; premiumRequired?: boolean }>;
/** The chats Telegram describes with the senders. */
let described: () => Array<Record<string, unknown>>;
/** Who Telegram makes the author of a message: the sender the request named, unless a test changes it. */
let author: (req: any) => Api.TypePeer | undefined;
/** Runs before Telegram takes a message: a test can make it refuse one. */
let onSend: (req: any) => void;
let premium: boolean;

const group = () => rawChannel(GROUP, { username: 'fixture_group', title: 'Fixture Group', megagroup: true, broadcast: false });
const mine = () => rawChannel(CHANNEL, { username: 'mychannel', title: 'My Channel' });
const other = () => rawChannel(801, { username: 'premiumchannel', title: 'Premium Channel' });
const secret = () => rawChannel(802, { username: 'secretchannel', title: 'Secret Channel' });
const groupPeer = () => new Api.PeerChannel({ channelId: bigInt(GROUP) });
const channelPeer = (id: number) => new Api.PeerChannel({ channelId: bigInt(id) });
const json = (value: unknown) => JSON.stringify(value);
const sends = () => gw.tg.calls.filter(call => /^messages\.(Send|Forward)/.test(call.className));
const sendAsCalls = () => gw.tg.calls.filter(call => call.className === 'channels.GetSendAs').length;
const senderOf = (call: { request: unknown }) => (call.request as any).sendAs?.channelId?.toString();

function deliver(req: any) {
  onSend(req);
  const id = nextId++;
  const scheduled = req.scheduleDate !== undefined;
  const message = new Api.Message({ id, peerId: groupPeer(), date: scheduled ? req.scheduleDate : 1, message: req.message ?? '', entities: req.entities ?? [], out: true, fromId: author(req),
    silent: req.silent, replyTo: req.replyTo ? new Api.MessageReplyHeader({ replyToMsgId: req.replyTo.replyToMsgId }) : undefined });
  (scheduled ? queue : posts).set(id, message);
  return { className: 'Updates', chats: [], users: [], updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId },
    { className: scheduled ? 'UpdateNewScheduledMessage' : 'UpdateNewChannelMessage', message }] };
}

beforeEach(async () => {
  posts = new Map();
  queue = new Map();
  nextId = 100;
  premium = false;
  onSend = () => undefined;
  author = req => (req.sendAs ? channelPeer(Number(req.sendAs.channelId)) : new Api.PeerUser({ userId: bigInt(1001) }));
  offered = [{ peer: new Api.PeerUser({ userId: bigInt(1001) }) }, { peer: channelPeer(CHANNEL) }, { peer: channelPeer(801), premiumRequired: true }, { peer: channelPeer(802) }];
  described = () => [mine(), other(), secret()];
  gw = makeTestGateway({ now: () => Date.UTC(2026, 11, 2, 12, 0, 0) });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  gw.tg.on('contacts.ResolveUsername', (req: { username: string }) => (req.username === 'fixture_channel'
    ? { peer: { className: 'PeerChannel', channelId: BigInt(500) }, chats: [rawChannel(500, { username: 'fixture_channel' })], users: [] }
    : req.username === 'fixture_user' ? { peer: { className: 'PeerUser', userId: BigInt(2002) }, chats: [], users: [rawUser(2002, { username: 'fixture_user' })] }
      : { peer: { className: 'PeerChannel', channelId: BigInt(GROUP) }, chats: [group()], users: [] }));
  gw.tg.on('channels.GetChannels', () => ({ chats: [group()] }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium }]);
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('channels.GetSendAs', () => ({ className: 'channels.SendAsPeers', peers: offered.map(item => new Api.SendAsPeer({ peer: item.peer, premiumRequired: item.premiumRequired })),
    chats: described(), users: [] }));
  for (const name of ['messages.SendMessage', 'messages.SendMedia']) gw.tg.on(name, req => deliver(req));
  gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(item => (posts.has(item.id) ? [posts.get(item.id)!] : [])), chats: [group()], users: [] }));
  gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => ({ messages: req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : [])), chats: [group()], users: [] }));
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
  vi.restoreAllMocks();
});

const prepare = (content: string | undefined, request: Record<string, unknown>, chat = '@fixture_group') =>
  agent.call('tg_send', { op: 'prepare', chat, ...(content !== undefined ? { content } : {}), request_json: json(request) });
const prepareParts = (request: Record<string, unknown>) => agent.call('tg_send', { op: 'prepare', chat: '@fixture_group', request_json: json(request) });
const confirm = (reply: ToolReply) => agent.call('tg_confirm', { approval_id: reply.structured!.approval_id });
const notOffered = (id: number) => { offered = offered.filter(item => item.peer.className !== 'PeerChannel' || Number((item.peer as Api.PeerChannel).channelId) !== id); };
const deny = (target: string) => gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target, effect: 'deny' });

describe('sending as a channel', () => {
  it('names the channel on the From line, sends as it and reads the sender back', async () => {
    const reply = await prepare('Hello from the channel', { send_as: '@mychannel' });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toMatch(/From: @mychannel \(channel, ID -1000000000800\), written by account agent[^,\n]*, Telegram ID 1001: the chat shows this sender, not the account\./);
    expect(sends()).toHaveLength(0);
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified' });
    expect((sends()[0]!.request as any).sendAs).toMatchObject({ className: 'InputPeerChannel', channelId: bigInt(CHANNEL) });
    // Telegram made the account the author after all: the read-back says so.
    author = () => new Api.PeerUser({ userId: bigInt(1001) });
    const second = await prepare('Second', { send_as: CHANNEL });
    expect((await confirm(second)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['sender'] });
    // A message that arrives without an author is the group's own, not the channel's.
    author = () => undefined;
    const third = await prepare('Third', { send_as: CHANNEL });
    expect((await confirm(third)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['sender'] });
  });

  it('takes the channel by its ID, its key or its handle in any case, and the account itself as no other sender', async () => {
    for (const [index, sendAs] of ['800', -1000000000800, '-1000000000800', 'MyChannel', ' @mychannel '].entries()) {
      const reply = await prepare(`Spelling ${index}`, { send_as: sendAs });
      expect(reply.text, String(sendAs)).toContain(MINE);
    }
    const self = await prepare('As myself', { send_as: '1001' });
    expect(self.text).toMatch(/From: account agent[^,\n]*, Telegram ID 1001\./);
    await confirm(self);
    expect((sends().at(-1)!.request as any).sendAs).toBeUndefined();
    expect((await prepare('x', { send_as: '@' })).text).toContain('Telegram does not offer "@" as a sender here.');
  });

  it('matches a handle Telegram gives in capitals, and quotes a title that has no handle', async () => {
    described = () => [rawChannel(CHANNEL, { username: 'MyChannel', title: 'My Channel' }), rawChannel(802, { title: 'Say "hi" here' }), other()];
    const reply = await prepare('Capitals', { send_as: 'MYCHANNEL' });
    expect(reply.text).toContain(MINE);
    expect((await prepare('x', { send_as: '@stranger' })).text).toContain(`"Say 'hi' here" (channel, ID -1000000000802)`);
  });

  it('refuses a sender Telegram does not offer, and a chat that offers none', async () => {
    expect((await prepare('x', { send_as: '@stranger' })).text).toContain('Telegram does not offer "@stranger" as a sender here. It offers: @mychannel (channel, ID -1000000000800), '
      + '@premiumchannel (channel, ID -1000000000801, Premium accounts only), @secretchannel (channel, ID -1000000000802).');
    expect((await prepare('x', { send_as: '@mychannel' }, '@fixture_channel')).text).toContain('request_json.send_as applies to a group where Telegram offers the account other senders');
    expect((await prepare('x', { send_as: '@mychannel', draft: true })).text).toContain('request_json.send_as does not apply to a draft.');
    expect(sends()).toHaveLength(0);
  });

  it('asks Telegram nothing about senders in a private chat', async () => {
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: 'fixture_user', effect: 'allow' });
    expect((await prepare('x', { send_as: '@mychannel' }, '@fixture_user')).text).toContain('This chat offers none.');
    const reference = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_user', request_json: json({ kind: 'text' }) });
    expect(reference.text).not.toContain('Senders offered here');
    expect(sendAsCalls()).toBe(0);
  });

  it('refuses a sender for Premium accounts only to an account without Premium', async () => {
    const refused = await prepare('Premium', { send_as: '@premiumchannel' });
    expect(refused.text).toContain('Telegram offers @premiumchannel (channel, ID -1000000000801, Premium accounts only) as a sender to Premium accounts only, and this account has no Premium.');
    premium = true;
    const reply = await prepare('Premium', { send_as: '@premiumchannel' });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('From: @premiumchannel (channel, ID -1000000000801), written by');
  });

  it('refuses a number that is the ID of the account and of an offered channel', async () => {
    offered.push({ peer: channelPeer(1001) });
    described = () => [mine(), other(), secret(), rawChannel(1001, { title: 'Same Number' })];
    const reply = await prepare('Ambiguous', { send_as: 1001 });
    expect(reply.text).toContain(`"1001" is the ID of the account and of "Same Number" (channel, ID -1000000001001). Write the channel's key -1000000001001, or omit send_as to send as the account.`);
    expect((await prepare('Channel', { send_as: '-1000000001001' })).text).toContain('From: "Same Number" (channel, ID -1000000001001), written by');
  });

  it('sends as the group itself, the account anonymous, and takes a message without an author as the group\'s', async () => {
    offered.push({ peer: groupPeer() });
    author = () => undefined;
    const reply = await prepare('Anonymous', { send_as: '@fixture_group' });
    expect(reply.text).toContain('From: @fixture_group (this group itself, the account stays anonymous, ID -1000000000700), written by');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified' });
    expect(senderOf(sends().at(-1)!)).toBe(String(GROUP));
    author = () => groupPeer();
    expect((await confirm(await prepare('Anonymous again', { send_as: '@fixture_group' }))).structured).toMatchObject({ state: 'verified' });
  });

  it('checks the sender again at confirmation, and the right to write as it', async () => {
    const reply = await prepare('Checked again', { send_as: '@mychannel' });
    notOffered(CHANNEL);
    const refused = await confirm(reply);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('WRITE_FORBIDDEN');
    expect(refused.text).toContain('Telegram does not offer -1000000000800 as a sender to this account in this chat.');
    expect(sends()).toHaveLength(0);
    // A profile that may not write to the channel may not write as it either, also when the rule comes after the preview.
    offered.push({ peer: channelPeer(CHANNEL) });
    const later = await prepare('Denied later', { send_as: '@mychannel' });
    deny('-1000000000800');
    expect((await confirm(later)).isError).toBe(true);
    expect((await prepare('Denied', { send_as: '@mychannel' })).isError).toBe(true);
    expect(sends()).toHaveLength(0);
  });

  it('offers only the senders the profile may write as', async () => {
    deny('-1000000000802');
    const reference = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_group', request_json: json({ kind: 'text' }) });
    expect(reference.text).toContain('Senders offered here besides the account: @mychannel (channel, ID -1000000000800), @premiumchannel (channel, ID -1000000000801, Premium accounts only) (Telegram).');
    expect(reference.text).not.toContain('secretchannel');
    const refused = await prepare('x', { send_as: '@stranger' });
    expect(refused.text).toContain('It offers: @mychannel');
    expect(refused.text).not.toContain('secretchannel');
    deny('-1000000000800');
    deny('-1000000000801');
    expect((await prepare('x', { send_as: '@stranger' })).text).toContain('Telegram does not offer "@stranger" as a sender here. None of the senders it offers is open to this profile.');
  });

  it('never offers the account itself, also to a profile that may write to it', async () => {
    gw.tg.on('channels.GetSendAs', () => ({ className: 'channels.SendAsPeers', peers: offered.map(item => new Api.SendAsPeer({ peer: item.peer, premiumRequired: item.premiumRequired })),
      chats: described(), users: [rawUser(1001, { username: 'agent_acc', self: true })] }));
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: '1001', effect: 'allow' });
    const reference = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_group', request_json: json({ kind: 'text' }) });
    const line = (text: string, start: string) => text.split('\n').find(row => row.includes(start)) ?? '';
    expect(line(reference.text, 'Senders offered here')).toContain('besides the account: @mychannel');
    expect(line(reference.text, 'Senders offered here')).not.toContain('1001');
    const refused = (await prepare('x', { send_as: '@stranger' })).text;
    expect(line(refused, 'It offers:')).toContain('@mychannel');
    expect(line(refused, 'It offers:')).not.toContain('1001');
  });

  it('stops the send when the right to write as the channel goes while the request waits for the queue', async () => {
    const reply = await prepare('Waiting', { send_as: '@mychannel' });
    const invoke = gw.tg.invoke.bind(gw.tg);
    vi.spyOn(gw.tg, 'invoke').mockImplementation((account, request, options) => {
      if ((request as { className?: string }).className === 'messages.SendMessage') deny('-1000000000800');
      return invoke(account, request, options);
    });
    const done = await confirm(reply);
    expect(done.structured?.state === 'verified', done.text).toBe(false);
    expect(sends()).toHaveLength(0);
  });

  it('reads a scheduled message back with its sender', async () => {
    const reply = await prepare('Later', { send_as: '@mychannel', schedule: { in: '2h' } });
    expect(reply.text).toContain(MINE);
    expect((await confirm(reply)).structured).toMatchObject({ state: 'scheduled_verified' });
    expect(senderOf(sends().at(-1)!)).toBe(String(CHANNEL));
    author = () => new Api.PeerUser({ userId: bigInt(1001) });
    expect((await confirm(await prepare('Later 2', { send_as: '@mychannel', schedule: { in: '2h' } }))).structured).toMatchObject({ differences: ['sender'] });
  });

  it('reads the senders once at preparation and once at confirmation', async () => {
    const reply = await prepare('Count', { send_as: '@mychannel' });
    expect(sendAsCalls()).toBe(1);
    await confirm(reply);
    expect(sendAsCalls()).toBe(2);
  });
});

describe('a repeated request with a sender', () => {
  it('is another request than the same text sent as the account, either way round', async () => {
    const first = await prepare('Hello', {});
    await confirm(first);
    const second = await prepare('Hello', { send_as: '@mychannel' });
    expect(second.text).toContain(MINE);
    expect(second.structured!.intent_id).not.toBe(first.structured!.intent_id);
    const third = await prepare('Hello', {});
    expect(third.structured!.intent_id).toBe(first.structured!.intent_id);
    const fourth = await prepare('Bye', { send_as: '@mychannel' });
    const fifth = await prepare('Bye', {});
    expect(fifth.structured!.approval_id).not.toBe(fourth.structured!.approval_id);
    expect(fifth.text).toMatch(/From: account agent[^,\n]*, Telegram ID 1001\./);
  });

  it('is a conflict under the same idempotency key with another sender', async () => {
    await confirm(await prepare('Hello', { idempotency_key: 'k1' }));
    const second = await prepare('Hello', { idempotency_key: 'k1', send_as: '@mychannel' });
    expect(second.text).toContain('IDEMPOTENCY_CONFLICT');
  });

  it('is the same request in another spelling of the same handle or ID', async () => {
    const first = await prepare('Hello', { send_as: '@MyChannel' });
    expect((await prepare('Hello', { send_as: 'mychannel' })).structured!.intent_id).toBe(first.structured!.intent_id);
    const byId = await prepare('By ID', { send_as: 800 });
    expect((await prepare('By ID', { send_as: '-1000000000800' })).structured!.intent_id).toBe(byId.structured!.intent_id);
  });
});

describe('a request of several parts sent as a channel', () => {
  it('sends every part as the same channel, and takes the key only next to the parts', async () => {
    const reply = await prepareParts({ send_as: '@mychannel', parts: [{ text: 'One' }, { text: 'Two', reply_to: { part: 1 } }] });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain(MINE);
    // The senders are read once for the whole request.
    expect(sendAsCalls()).toBe(1);
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified' });
    expect(sends().map(senderOf)).toEqual(['800', '800']);
    const inPart = await prepareParts({ parts: [{ text: 'One', send_as: '@mychannel' }, { text: 'Two' }] });
    expect(inPart.text).toContain('request_json.parts.0.send_as holds for the whole request: write it next to "parts".');
  });

  it('sends the rest of an interrupted request as the same channel', async () => {
    const reply = await prepareParts({ send_as: '@mychannel', parts: [{ text: 'One' }, { text: 'Two' }, { text: 'Three' }] });
    onSend = req => { if (req.message === 'Two') throw new GatewayError('FLOOD_WAIT', 'Too many requests.', { telegramCode: 'FLOOD_WAIT_45', retryAfter: 45 }); };
    expect((await confirm(reply)).structured).toMatchObject({ state: 'partial' });
    onSend = () => undefined;
    const rest = await agent.call('tg_send', { op: 'resume', request_json: json({ intent_id: reply.structured!.intent_id }) });
    expect(rest.isError, rest.text).toBe(false);
    expect(rest.text).toContain(MINE);
    expect((await confirm(rest)).structured).toMatchObject({ state: 'verified' });
    expect(sends().slice(-2).map(senderOf)).toEqual(['800', '800']);
  });

  it('refuses a rest of one part when the channel is no longer offered', async () => {
    const reply = await prepareParts({ send_as: '@mychannel', parts: [{ text: 'One' }, { text: 'Two' }] });
    onSend = req => { if (req.message === 'Two') throw new GatewayError('FLOOD_WAIT', 'Too many requests.', { telegramCode: 'FLOOD_WAIT_45', retryAfter: 45 }); };
    await confirm(reply);
    onSend = () => undefined;
    const rest = await agent.call('tg_send', { op: 'resume', request_json: json({ intent_id: reply.structured!.intent_id }) });
    expect(rest.text).toContain(MINE);
    notOffered(CHANNEL);
    expect((await confirm(rest)).isError).toBe(true);
    expect(sends().filter(call => (call.request as any).message === 'Two')).toHaveLength(1);
  });
});

describe('the senders in the reference', () => {
  it('lists the senders a group offers, and leaves the line out where Telegram does not answer', async () => {
    const reference = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_group', request_json: json({ kind: 'text' }) });
    expect(reference.text).toContain('Senders offered here besides the account: @mychannel (channel, ID -1000000000800), @premiumchannel (channel, ID -1000000000801, Premium accounts only), '
      + '@secretchannel (channel, ID -1000000000802) (Telegram). Name one with "send_as" in request_json.');
    gw.tg.on('channels.GetSendAs', () => { throw new Error('unavailable'); });
    const without = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_group', request_json: json({ kind: 'text' }) });
    expect(without.isError).toBe(false);
    expect(without.text).not.toContain('Senders offered here');
  });

  it('asks Telegram nothing about senders for a draft', async () => {
    const reference = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_group', request_json: json({ kind: 'draft' }) });
    expect(reference.text).not.toContain('Senders offered here');
    expect(sendAsCalls()).toBe(0);
  });
});

describe('the sender in the request Telegram receives', () => {
  it('is serialized by every request the gateway sends', () => {
    const peer = new Api.InputPeerChannel({ channelId: bigInt(CHANNEL), accessHash: bigInt(5601) });
    const requests = [
      new Api.messages.SendMessage({ peer: new Api.InputPeerSelf(), message: 'x', randomId: bigInt(1) }),
      new Api.messages.SendMedia({ peer: new Api.InputPeerSelf(), media: new Api.InputMediaDice({ emoticon: '🎲' }), message: '', randomId: bigInt(1) }),
      new Api.messages.SendMultiMedia({ peer: new Api.InputPeerSelf(), multiMedia: [] }),
      new Api.messages.ForwardMessages({ fromPeer: new Api.InputPeerSelf(), toPeer: new Api.InputPeerSelf(), id: [1], randomId: [bigInt(1)] }),
    ];
    for (const request of requests) {
      const before = (request.getBytes() as Buffer).length;
      (request as { sendAs?: Api.TypeInputPeer }).sendAs = peer;
      expect((request.getBytes() as Buffer).length, request.className).toBeGreaterThan(before);
    }
  });
});
