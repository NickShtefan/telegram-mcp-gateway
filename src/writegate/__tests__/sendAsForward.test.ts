import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { rawChannel } from '../../__tests__/helpers/fakeTg.js';
import { forwardedMessage } from '../../__tests__/helpers/forwarded.js';

const GROUP = 700;
const CHANNEL = 800;
const SOURCE = 900;
const ALL = ['core', 'write'];
const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

let gw: TestGateway;
let agent: TestClient;
let chats: Map<number, Map<number, Api.Message>>;
let queue: Map<number, Api.Message>;
let nextId: number;
let author: (req: any) => Api.TypePeer | undefined;

const group = () => rawChannel(GROUP, { username: 'fixture_group', title: 'Fixture Group', megagroup: true, broadcast: false });
const mine = () => rawChannel(CHANNEL, { username: 'mychannel', title: 'My Channel' });
const source = () => rawChannel(SOURCE, { username: 'source', title: 'Source' });
const peerOf = (id: number) => new Api.PeerChannel({ channelId: bigInt(id) });
const json = (value: unknown) => JSON.stringify(value);
const shown = (id: number) => (id === SOURCE ? source() : id === CHANNEL ? mine() : group());

function forward(req: any) {
  const from = Number(req.fromPeer.channelId);
  const scheduled = req.scheduleDate !== undefined;
  const updates: unknown[] = [];
  (req.id as number[]).forEach((id, index) => {
    const original = chats.get(from)!.get(id)!;
    const message = forwardedMessage(original, req, { id: nextId++, peerId: peerOf(GROUP), now: Math.floor(NOW / 1000), origin: peerOf(from), sender: author(req) });
    (scheduled ? queue : chats.get(GROUP)!).set(message.id, message);
    updates.push({ className: 'UpdateMessageID', id: message.id, randomId: req.randomId[index] }, { className: scheduled ? 'UpdateNewScheduledMessage' : 'UpdateNewChannelMessage', message });
  });
  return { className: 'Updates', chats: [], users: [], updates };
}

beforeEach(async () => {
  chats = new Map([[GROUP, new Map()], [SOURCE, new Map()]]);
  queue = new Map();
  nextId = 100;
  author = req => (req.sendAs ? new Api.PeerChannel({ channelId: bigInt(req.sendAs.channelId) }) : new Api.PeerUser({ userId: bigInt(1001) }));
  gw = makeTestGateway({ now: () => NOW });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  gw.tg.on('contacts.ResolveUsername', (req: { username: string }) => (req.username === 'source'
    ? { peer: { className: 'PeerChannel', channelId: BigInt(SOURCE) }, chats: [source()], users: [] }
    : { peer: { className: 'PeerChannel', channelId: BigInt(GROUP) }, chats: [group()], users: [] }));
  gw.tg.on('channels.GetChannels', (req: { id: Array<{ channelId: unknown }> }) => ({ chats: req.id.map(item => shown(Number(item.channelId))), users: [] }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('channels.GetSendAs', () => ({ className: 'channels.SendAsPeers', peers: [new Api.SendAsPeer({ peer: new Api.PeerUser({ userId: bigInt(1001) }) }), new Api.SendAsPeer({ peer: peerOf(CHANNEL) })], chats: [mine()], users: [] }));
  gw.tg.on('channels.GetMessages', (req: { channel: { channelId: unknown }; id: Array<{ id: number }> }) => {
    const held = chats.get(Number(req.channel.channelId))!;
    return { messages: req.id.flatMap(item => (held.has(item.id) ? [held.get(item.id)!] : [])), chats: [shown(Number(req.channel.channelId))], users: [] };
  });
  gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => ({ messages: req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : [])), chats: [group()], users: [] }));
  gw.tg.on('messages.ForwardMessages', req => forward(req));
  chats.get(SOURCE)!.set(120, new Api.Message({ id: 120, peerId: peerOf(SOURCE), date: Math.floor(NOW / 1000) - 3600, message: 'Release 1.2 is out', post: true }));
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
  vi.restoreAllMocks();
});

const prepare = (extra: Record<string, unknown>) => agent.call('tg_send', { op: 'prepare', chat: '@fixture_group', request_json: json({ forward: { from: '@source', ids: [120] }, ...extra }) });
const confirm = (reply: ToolReply) => agent.call('tg_confirm', { approval_id: reply.structured!.approval_id });

describe('a forward sent as a channel', () => {
  it('carries the sender, says it in the preview and reads it back', async () => {
    const reply = await prepare({ send_as: '@mychannel' });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('From: @mychannel (channel, ID -1000000000800), written by');
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified' });
    expect((gw.tg.last('messages.ForwardMessages').request as any).sendAs).toMatchObject({ className: 'InputPeerChannel' });
  });

  it('takes a forward that arrives from the account as a difference', async () => {
    author = () => new Api.PeerUser({ userId: bigInt(1001) });
    const reply = await prepare({ send_as: '@mychannel' });
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'acknowledged_unverified', differences: ['item 1: sender'] });
  });

  it('schedules a copy as the channel and reads it back', async () => {
    const reply = await agent.call('tg_send', { op: 'prepare', chat: '@fixture_group', request_json: json({ forward: { from: '@source', ids: [120], as: 'copy' }, send_as: '@mychannel', schedule: { in: '3h' } }) });
    expect(reply.isError, reply.text).toBe(false);
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'scheduled_verified' });
    expect((gw.tg.last('messages.ForwardMessages').request as any).sendAs).toMatchObject({ className: 'InputPeerChannel' });
  });
});
