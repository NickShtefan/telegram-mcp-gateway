import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { rawChannel, rawUser } from '../../__tests__/helpers/fakeTg.js';
import { forwardedMessage } from '../../__tests__/helpers/forwarded.js';
import { GatewayError } from '../../core/errors.js';
import { writePrivateMode } from '../../policy/scopes.js';
import { describeOutcome } from '../../services/sendPlan.js';

/** A person who charges for messages, one who does not, a group that charges its members and a group to forward from. */
const ANN = 42;
const BOB = 43;
const GROUP = 700;
const SOURCE = 600;
const SELF = 1001;
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 11, 10, 12, 0, 0);

let gw: TestGateway;
let agent: TestClient;
let clock: number;
/** What Ann charges per message, as her record shows it and as Telegram's requirements say it. */
let annShows: number;
let annAsks: number;
/** What the group charges its members, and whether the account administers it. */
let groupAsks: number;
let admin: boolean;
/** Stars the account holds. */
let balance: number;
/** A refusal Telegram gives the next send, or an error whose outcome is unknown. */
let refusal: string | undefined;
let lost: boolean;
/** The text of a message Telegram refuses, as it refuses one too many at once. */
let refuseText: string | undefined;
let refuseCode: string;
/** Whether the account has Telegram Premium, and what runs after each message Telegram accepts. */
let premium: boolean;
let afterSend: () => void;
let messages: Map<string, Api.Message>;
let nextId: number;

const ann = () => rawUser(ANN, { username: 'ann_user', firstName: 'Ann', ...(annShows > 0 ? { sendPaidMessagesStars: BigInt(annShows) } : {}) });
const bob = () => rawUser(BOB, { username: 'bob_user', firstName: 'Bob' });
const group = () => rawChannel(GROUP, { broadcast: false, megagroup: true, username: 'paid_group', title: 'Paid Group',
  ...(groupAsks > 0 ? { sendPaidMessagesStars: BigInt(groupAsks) } : {}), ...(admin ? { adminRights: { className: 'ChatAdminRights', postMessages: true } } : {}) });
const source = () => rawChannel(SOURCE, { broadcast: false, megagroup: true, username: 'source_group', title: 'Source' });
const json = (value: unknown) => JSON.stringify(value);
const peerKey = (peer: any) => (peer.className === 'PeerUser' || peer.className === 'InputPeerUser' ? `u${String(peer.userId)}` : `c${String(peer.channelId)}`);
const peerOf = (peer: any) => (peer.className === 'InputPeerUser' ? new Api.PeerUser({ userId: bigInt(String(peer.userId)) }) : new Api.PeerChannel({ channelId: bigInt(String(peer.channelId)) }));
const sends = () => ['messages.SendMessage', 'messages.SendMedia', 'messages.SendMultiMedia', 'messages.ForwardMessages'].flatMap(name => gw.tg.callsOf(name));
const paid = (method = 'messages.SendMessage') => (gw.tg.last(method).request as { allowPaidStars?: unknown }).allowPaidStars;
const ledger = () => gw.services.writeGate.sendStore.starsToday('agent');

function store(message: Api.Message, peer: any): Api.Message {
  messages.set(`${peerKey(peer)}:${message.id}`, message);
  return message;
}

function deliver(req: any) {
  if (lost) throw new Error('socket closed');
  if (refuseText !== undefined && req.message === refuseText) {
    throw new GatewayError(refuseCode.startsWith('FLOOD_WAIT') ? 'FLOOD_WAIT' : 'PAYMENT_REQUIRED', 'Refused.', { telegramCode: refuseCode, ...(refuseCode.startsWith('FLOOD_WAIT') ? { retryAfter: 45 } : {}) });
  }
  if (refusal) throw new GatewayError('TELEGRAM_ERROR', `Telegram error: ${refusal}`, { telegramCode: refusal });
  const message = store(new Api.Message({ id: nextId++, peerId: peerOf(req.peer), date: Math.floor(clock / 1000), message: req.message ?? '', entities: req.entities ?? [], out: true,
    ...(req.peer.className === 'InputPeerChannel' ? { fromId: new Api.PeerUser({ userId: bigInt(SELF) }) } : {}) } as never), req.peer);
  afterSend();
  return { className: 'Updates', chats: [], users: [], updates: [{ className: 'UpdateMessageID', id: message.id, randomId: req.randomId },
    { className: req.peer.className === 'InputPeerChannel' ? 'UpdateNewChannelMessage' : 'UpdateNewMessage', message }] };
}

beforeEach(async () => {
  clock = START;
  annShows = 2;
  annAsks = 2;
  groupAsks = 3;
  admin = false;
  balance = 50;
  refusal = undefined;
  lost = false;
  refuseText = undefined;
  refuseCode = 'FLOOD_WAIT_45';
  premium = false;
  afterSend = () => undefined;
  messages = new Map();
  nextId = 900;
  gw = makeTestGateway({ now: () => clock });
  gw.config.toolsets = ALL;
  gw.config.starsDayMax = 10;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
  gw.tg.on('contacts.ResolveUsername', (req: { username: string }) => {
    if (req.username === 'ann_user') return { peer: { className: 'PeerUser', userId: BigInt(ANN) }, chats: [], users: [ann()] };
    if (req.username === 'bob_user') return { peer: { className: 'PeerUser', userId: BigInt(BOB) }, chats: [], users: [bob()] };
    const id = req.username === 'source_group' ? SOURCE : GROUP;
    return { peer: { className: 'PeerChannel', channelId: BigInt(id) }, chats: [id === SOURCE ? source() : group()], users: [] };
  });
  gw.tg.on('users.GetRequirementsToContact', (req: { id: Array<{ userId: unknown }> }) => req.id.map(user => (Number(String(user.userId)) === ANN && annAsks > 0
    ? { className: 'RequirementToContactPaidMessages', starsAmount: BigInt(annAsks) } : { className: 'RequirementToContactEmpty' })));
  gw.tg.on('payments.GetStarsStatus', () => ({ className: 'payments.StarsStatus', balance: { className: 'StarsAmount', amount: BigInt(balance), nanos: 0 }, chats: [], users: [] }));
  gw.tg.on('channels.GetChannels', (req: { id: Array<{ channelId: unknown }> }) => ({ chats: req.id.map(item => (Number(String(item.channelId)) === SOURCE ? source() : group())), users: [] }));
  gw.tg.on('channels.GetFullChannel', (req: { channel: { channelId: unknown } }) => ({ fullChat: { className: 'ChannelFull', id: BigInt(Number(String(req.channel.channelId))) },
    chats: [Number(String(req.channel.channelId)) === SOURCE ? source() : group()], users: [] }));
  gw.tg.on('channels.GetParticipant', () => ({ participant: admin ? { className: 'ChannelParticipantAdmin', adminRights: { className: 'ChatAdminRights' } } : { className: 'ChannelParticipantSelf', userId: BigInt(SELF), date: 1 } }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject', value: [] } }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(SELF), premium }]);
  gw.tg.on('users.GetFullUser', (req: { id: { userId: unknown } }) => ({ fullUser: { className: 'UserFull', id: bigInt(Number(String(req.id.userId))) }, chats: [], users: [ann(), bob()] }));
  gw.tg.on('messages.SendMessage', req => deliver(req));
  gw.tg.on('messages.ForwardMessages', (req: any) => {
    if (refusal) throw new GatewayError('TELEGRAM_ERROR', `Telegram error: ${refusal}`, { telegramCode: refusal });
    const updates: unknown[] = [];
    (req.id as number[]).forEach((id, index) => {
      const original = messages.get(`c${SOURCE}:${id}`)!;
      const copy = forwardedMessage(original, req, { id: nextId++, peerId: peerOf(req.toPeer), now: Math.floor(clock / 1000), origin: new Api.PeerChannel({ channelId: bigInt(SOURCE) }), sender: new Api.PeerUser({ userId: bigInt(SELF) }) });
      store(copy, req.toPeer);
      updates.push({ className: 'UpdateMessageID', id: copy.id, randomId: req.randomId[index] }, { className: 'UpdateNewMessage', message: copy });
    });
    return { className: 'Updates', chats: [], users: [], updates };
  });
  gw.tg.on('messages.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(item => [...messages.entries()]
    .filter(([key]) => key.startsWith('u') && key.endsWith(`:${item.id}`)).map(([, message]) => message)), chats: [], users: [ann(), bob()] }));
  gw.tg.on('channels.GetMessages', (req: { channel: { channelId: unknown }; id: Array<{ id: number }> }) => ({
    messages: req.id.flatMap(item => { const found = messages.get(`c${String(req.channel.channelId)}:${item.id}`); return found ? [found] : []; }), chats: [group(), source()], users: [ann(), bob()] }));
  for (const id of [120, 121]) {
    store(new Api.Message({ id, peerId: new Api.PeerChannel({ channelId: bigInt(SOURCE) }), date: Math.floor(START / 1000) - 3600, message: `Release note ${id}`, fromId: new Api.PeerUser({ userId: bigInt(BOB) }) } as never),
      { className: 'PeerChannel', channelId: SOURCE });
  }
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
  vi.restoreAllMocks();
});

const prepare = (content: string | undefined, request: Record<string, unknown>, chat = '@ann_user') =>
  agent.call('tg_send', { op: 'prepare', chat, ...(content !== undefined ? { content } : {}), request_json: json(request) });
const confirm = (reply: ToolReply) => agent.call('tg_confirm', { approval_id: reply.structured!.approval_id });
const refused = async (request: Record<string, unknown>, chat = '@ann_user', content: string | undefined = 'Hello'): Promise<string> => {
  const reply = await prepare(content, request, chat);
  expect(reply.isError, json(request) + ' ' + reply.text).toBe(true);
  return reply.text;
};

describe('a message that costs Stars', () => {
  it('is refused until the owner allows spending, and until the request names enough', async () => {
    gw.config.starsDayMax = 0;
    expect(await refused({})).toContain('costs 2 Stars (2 in all), and this gateway spends no Stars: the owner turns that on with TG_MCP_STARS_DAY_MAX');
    // Naming a price does not get around the setting.
    expect(await refused({ max_stars: 5 })).toContain('this gateway spends no Stars');
    gw.config.starsDayMax = 10;
    expect(await refused({})).toContain('costs 2 Stars (2 in all). Add "max_stars":2 to request_json: the most this request may spend');
    expect(await refused({ max_stars: 1 })).toContain('Add "max_stars":2 to request_json, which says 1');
    expect(await refused({ max_stars: -1 })).toContain('max_stars');
    expect(await refused({ max_stars: 1.5 })).toContain('max_stars');
    expect(sends()).toHaveLength(0);
    expect(ledger()).toEqual({ settled: 0, reserved: 0, offered: 0 });
  });

  it('is refused when the day of the account has no room, when the account holds too few Stars, and when it is scheduled', async () => {
    gw.config.starsDayMax = 1;
    expect(await refused({ max_stars: 2 })).toContain('account agent has 1 of the 1 Stars the owner allows it in a UTC day left (TG_MCP_STARS_DAY_MAX)');
    gw.config.starsDayMax = 10;
    balance = 1;
    const low = await prepare('Hello', { max_stars: 2 });
    expect(low.text).toContain('PAYMENT_REQUIRED');
    expect(low.text).toContain('account agent holds 1 Stars. The owner tops the balance up in Telegram.');
    balance = 50;
    expect(await refused({ max_stars: 2, schedule: '2h' })).toContain('Telegram schedules no paid message. Send it without "schedule".');
    expect(sends()).toHaveLength(0);
  });

  it('states the price in the preview and pays exactly that, once', async () => {
    const reply = await prepare('Hello, Ann', { max_stars: 5 });
    expect(reply.isError, reply.text).toBeFalsy();
    expect(reply.text).toContain('Stars: 2 per message to @ann_user (user, ID 42), paid by account agent');
    expect(reply.text).toContain('paid by account agent, which holds 50. This request may spend at most 5 ("max_stars"); today (UTC) the account has spent or reserved 0 of the 10 the owner allows.');
    expect(reply.text).toContain('A price above 2 at confirmation stops the send.');
    const done = await confirm(reply);
    expect(done.structured).toMatchObject({ state: 'verified', stars: { spent: 2 } });
    expect(done.text).toContain('Stars paid: 2.');
    expect(String(paid())).toBe('2');
    expect(ledger()).toEqual({ settled: 2, reserved: 0, offered: 0 });
    // The status of the request says the same.
    const status = await agent.call('tg_send', { op: 'status', intent_id: done.structured!.intent_id });
    expect(status.text).toContain('Stars paid: 2.');
  });

  it('pays for each message of a forward', async () => {
    const reply = await prepare(undefined, { forward: { from: '@source_group', ids: [120, 121] }, max_stars: 4 });
    expect(reply.text).toContain('Stars: 2 per message to @ann_user (user, ID 42), 2 messages, 4 in all');
    expect((await confirm(reply)).structured).toMatchObject({ stars: { spent: 4 } });
    expect(String(paid('messages.ForwardMessages'))).toBe('4');
    // The same forward again returns the earlier result, whatever it names as its cap: nothing is paid twice.
    expect((await prepare(undefined, { forward: { from: '@source_group', ids: [120, 121] }, max_stars: 3 })).text).toContain('Nothing new was prepared. This request repeats intent');
    expect(gw.tg.callsOf('messages.ForwardMessages')).toHaveLength(1);
    const short = await prepare(undefined, { forward: { from: '@source_group', ids: [120, 121] }, max_stars: 3, idempotency_key: 'again' });
    expect(short.text).toContain('Add "max_stars":4 to request_json, which says 3');
  });

  it('stops at confirmation when the price rose, and sends at the lower price when it fell', async () => {
    const rose = await prepare('Hello', { max_stars: 5 });
    annAsks = 3;
    const stopped = await confirm(rose);
    expect(stopped.text).toContain('A message here costs 3 Stars now, 2 when the owner approved it. Nothing was sent. Prepare the request again with "max_stars" to approve the price.');
    expect(sends()).toHaveLength(0);
    expect(ledger()).toEqual({ settled: 0, reserved: 0, offered: 0 });
    annAsks = 2;
    const fell = await prepare('Hello again', { max_stars: 5 });
    annAsks = 1;
    expect((await confirm(fell)).structured).toMatchObject({ stars: { spent: 1 } });
    expect(String(paid())).toBe('1');
    // A person who stopped charging gets the message free: nothing is reserved and the request names no Stars.
    const free = await prepare('Free now', { max_stars: 5 });
    annAsks = 0;
    const sent = await confirm(free);
    expect(sent.structured!.stars).toBeUndefined();
    expect(paid()).toBeUndefined();
    expect(ledger()).toEqual({ settled: 1, reserved: 0, offered: 0 });
  });

  it('gives the reserved Stars back when Telegram refuses, and keeps them when the outcome is unknown', async () => {
    const asked = await prepare('Hello', { max_stars: 5 });
    refusal = 'ALLOW_PAYMENT_REQUIRED_4';
    const refusedSend = await confirm(asked);
    expect(refusedSend.text).toContain('Telegram asks 4 Stars per message here, more than the 2 the owner approved. Nothing was sent. Prepare the request again with "max_stars" to approve the price');
    expect(ledger()).toEqual({ settled: 0, reserved: 0, offered: 0 });
    refusal = 'BALANCE_TOO_LOW';
    expect((await confirm(await prepare('Hello 2', { max_stars: 5 }))).text).toContain('The account holds too few Stars for this send. Nothing was sent.');
    expect(ledger()).toEqual({ settled: 0, reserved: 0, offered: 0 });
    refusal = undefined;
    lost = true;
    const third = await prepare('Hello 3', { max_stars: 5 });
    const unknown = await confirm(third);
    expect(unknown.text).toContain('Telegram did not return a definitive result. It may have paid 2 Stars, which stay counted against "max_stars" and the day of the account.');
    const status = await agent.call('tg_send', { op: 'status', intent_id: third.structured!.intent_id });
    expect(status.structured).toMatchObject({ state: 'unknown', stars: { spent: 0, unknown: 2 } });
    expect(status.text).toContain('Stars paid: 0; 2 more may have been paid and stay counted.');
    // Stars that may have been paid count against the day.
    expect(ledger()).toEqual({ settled: 0, reserved: 2, offered: 0 });
  });

  it('shares the cap among the parts of a request and with the rest that resumes it, at the price of the moment', async () => {
    expect((await prepare(undefined, { parts: [{ text: 'First' }, { text: 'Second' }], max_stars: 3 })).text).toContain('Add "max_stars":4 to request_json, which says 3');
    const reply = await prepare(undefined, { parts: [{ text: 'First' }, { text: 'Second' }], max_stars: 4 });
    const root = reply.structured!.intent_id as string;
    expect(reply.text).toContain('Stars: 2 per message to @ann_user (user, ID 42), 2 messages, 4 in all');
    refuseText = 'Second';
    const stopped = await confirm(reply);
    expect(stopped.structured).toMatchObject({ state: 'partial', stars: { spent: 2 } });
    expect(gw.tg.callsOf('messages.SendMessage').map(call => String((call.request as { allowPaidStars?: unknown }).allowPaidStars))).toEqual(['2', '2']);
    // The refused part paid nothing: its reservation was given back.
    expect(ledger()).toEqual({ settled: 2, reserved: 0, offered: 0 });
    refuseText = undefined;
    const resume = () => agent.call('tg_send', { op: 'resume', request_json: json({ intent_id: root }) });
    // At a higher price the rest costs more than the cap has left: it goes as a new request.
    annAsks = 3;
    expect((await resume()).text).toContain(`The rest of intent ${root} costs 3 Stars (3 per message, 1 message), and the request has 2 of its "max_stars" 4 left. Send the unsent parts as a new request with "max_stars":3.`);
    annAsks = 2;
    const rest = await resume();
    expect(rest.isError, rest.text).toBeFalsy();
    expect(rest.text).toContain('Stars: 2 per message to @ann_user (user, ID 42) now, 1 message, paid by account agent, which holds 50. Of the 4 the request may spend ("max_stars"), 2 are paid: this rest may spend the 2 left; '
      + 'today (UTC) the account has spent or reserved 2 of the 10 the owner allows. A price above 2 at confirmation stops it.');
    // A price that rose before the confirmation stops the rest, and says how to approve it again.
    annAsks = 3;
    expect((await confirm(rest)).text).toContain(`A message here costs 3 Stars now, 2 when the owner approved it. Nothing was sent. op=resume with intent ${root} prepares the unsent parts again at the price of the moment`);
    // A lower one is approved as it is.
    annAsks = 1;
    const again = await resume();
    expect(again.text).toContain('Stars: 1 per message to @ann_user (user, ID 42) now (2 when the request was approved), 1 message');
    expect((await confirm(again)).structured).toMatchObject({ state: 'verified', stars: { spent: 1 } });
    expect(ledger()).toEqual({ settled: 3, reserved: 0, offered: 0 });
  });

  it('turns a free request of several parts that met a price into a new request with "max_stars"', async () => {
    annShows = 0;
    annAsks = 0;
    const reply = await prepare(undefined, { parts: [{ text: 'First' }, { text: 'Second' }] });
    expect(reply.text).not.toContain('Stars');
    const root = reply.structured!.intent_id as string;
    refuseText = 'Second';
    refuseCode = 'ALLOW_PAYMENT_REQUIRED_2';
    annAsks = 2;
    const stopped = await confirm(reply);
    expect(stopped.structured).toMatchObject({ state: 'partial' });
    expect(stopped.text).toContain('Telegram asks 2 Stars per message here. Nothing was sent. op=resume prepares the unsent parts at the price of the moment, within what "max_stars" has left');
    // The rest reads the price, though the record of the person shows none, and the request named no cap.
    expect((await agent.call('tg_send', { op: 'resume', request_json: json({ intent_id: root }) })).text)
      .toContain(`The rest of intent ${root} costs 2 Stars (2 per message, 1 message), and the request has 0 of its "max_stars" 0 left. Send the unsent parts as a new request with "max_stars":2.`);
    // While the owner allows no spending, the reply says that instead.
    gw.config.starsDayMax = 0;
    const blocked = await prepare(undefined, { parts: [{ text: 'Third' }, { text: 'Fourth' }] });
    refuseText = 'Fourth';
    expect((await confirm(blocked)).text).toContain('Telegram asks 2 Stars per message here. Nothing was sent. This gateway spends no Stars: the owner turns that on with TG_MCP_STARS_DAY_MAX');
  });

  it('does not answer a request that names "max_stars" with an approval still waiting under another cap', async () => {
    annShows = 0;
    annAsks = 0;
    const free = await prepare('Hi Ann', {});
    annShows = 2;
    annAsks = 2;
    const repeated = await prepare('Hi Ann', { max_stars: 2 });
    expect(repeated.isError).toBe(true);
    expect(repeated.text).toContain(`This request repeats intent ${free.structured!.intent_id}, which waits for approval with "max_stars" 0, with no Stars in its preview. Reject that one (tg_confirm with action=reject), then prepare again; or add a new "idempotency_key".`);
    const keyed = await prepare('Hi Ann', { max_stars: 2, idempotency_key: 'paid-hi' });
    expect(keyed.text).toContain('Stars: 2 per message');
    // The same cap is the same request: the approval waiting is returned.
    expect((await prepare('Hi Ann', { max_stars: 2, idempotency_key: 'paid-hi' })).text).toContain('Nothing new was prepared.');
  });

  it('refuses a paid message that repeats on a schedule', async () => {
    premium = true;
    expect(await refused({ max_stars: 2, schedule: { in: '1d', repeat: '1w' } })).toContain('Telegram schedules no paid message. Send it without "schedule".');
  });

  it('writes the reservation with the record that the request leaves, or neither', async () => {
    const store = gw.services.writeGate.sendStore;
    const real = store.updateSteps.bind(store);
    const spy = vi.spyOn(store, 'updateSteps').mockImplementation((id, patches) => {
      if (patches[0]!.patch.state === 'submitting') throw new Error('disk full');
      return real(id, patches);
    });
    await confirm(await prepare('Hello', { max_stars: 2 }));
    expect(sends()).toHaveLength(0);
    expect(ledger()).toEqual({ settled: 0, reserved: 0, offered: 0 });
    spy.mockRestore();
    // Telegram accepted it, and the record of the payment could not be written: the Stars stay counted.
    vi.spyOn(store, 'settleStars').mockImplementation(() => { throw new Error('disk full'); });
    const done = await confirm(await prepare('Hello again', { max_stars: 2 }));
    expect(done.structured).toMatchObject({ state: 'verified', stars: { spent: 0, unknown: 2 } });
    expect(done.text).toContain('Stars paid: 0; 2 more may have been paid and stay counted.');
    expect(ledger()).toEqual({ settled: 0, reserved: 2, offered: 0 });
  });

  it('stops the parts after one that the day has no room for', async () => {
    gw.config.starsDayMax = 4;
    const reply = await prepare(undefined, { parts: [{ text: 'First' }, { text: 'Second' }], max_stars: 4 });
    afterSend = () => { gw.config.starsDayMax = 3; };
    const stopped = await confirm(reply);
    expect(stopped.structured).toMatchObject({ state: 'partial', stars: { spent: 2 } });
    expect(stopped.text).toContain('Part 2: This send costs 2 Stars, and the account has spent or reserved 2 of the 3 the owner allows it in a UTC day (TG_MCP_STARS_DAY_MAX). Nothing was sent (ACCESS_DENIED).');
    expect(gw.tg.callsOf('messages.SendMessage')).toHaveLength(1);
    expect(ledger()).toEqual({ settled: 2, reserved: 0, offered: 0 });
  });

  it('lets one of two paid sends confirmed at once take the last room of the day, and stops the other before it leaves', async () => {
    gw.config.starsDayMax = 3;
    const first = await prepare('One', { max_stars: 2 });
    const second = await prepare('Two', { max_stars: 2 });
    // Both confirmations read the price before either reserves: each saw room for its 2 Stars, and only the reservation decides.
    let reads = 0;
    let both!: () => void;
    const met = new Promise<void>(resolve => { both = resolve; });
    gw.tg.on('users.GetRequirementsToContact', async () => {
      if (++reads === 2) both();
      await met;
      return [{ className: 'RequirementToContactPaidMessages', starsAmount: BigInt(2) }];
    });
    const done = await Promise.all([confirm(first), confirm(second)]);
    expect(reads).toBe(2);
    const states = done.map(reply => reply.structured?.state ?? null);
    expect(states.filter(state => state === 'verified')).toHaveLength(1);
    const late = done[states.indexOf('verified') === 0 ? 1 : 0]!;
    expect(late.isError).toBe(true);
    expect(late.text).toContain('This send costs 2 Stars, and the account has spent or reserved 2 of the 3 the owner allows it in a UTC day (TG_MCP_STARS_DAY_MAX). Nothing was sent.');
    expect(sends()).toHaveLength(1);
    expect(paid()).toEqual(bigInt(2));
    expect(ledger()).toEqual({ settled: 2, reserved: 0, offered: 0 });
    const lateIntent = String((states.indexOf('verified') === 0 ? second : first).structured!.intent_id);
    expect(gw.services.writeGate.sendStore.get(lateIntent)!.state).toBe('not_sent');
  });

  it('resumes a paid request after a restart within its first cap, and keeps what was spent or may have been', async () => {
    gw.config.starsDayMax = 20;
    const plans = gw.services.writeGate.sendPlans;
    const restart = () => {
      // The executor that was running is gone with its process: only the journal is read.
      (plans as unknown as { outcomes: Map<string, unknown> }).outcomes.clear();
      return plans.recover();
    };
    const resume = (root: unknown) => agent.call('tg_send', { op: 'resume', request_json: json({ intent_id: root }) });
    // The process stops while the second part reads its price: the first part is paid and delivered, nothing of the rest has left.
    const reply = await prepare(undefined, { parts: [{ text: 'First' }, { text: 'Second' }, { text: 'Third' }], max_stars: 6 });
    const root = String(reply.structured!.intent_id);
    let reads = 0;
    let frozen!: () => void;
    const stopped = new Promise<void>(resolve => { frozen = resolve; });
    gw.tg.on('users.GetRequirementsToContact', () => {
      if (++reads === 2) { frozen(); return new Promise(() => undefined); }
      return [{ className: 'RequirementToContactPaidMessages', starsAmount: BigInt(annAsks) }];
    });
    plans.confirmWaitMs = 40;
    expect((await confirm(reply)).text).toContain('Confirmed and still running');
    await stopped;
    expect(ledger()).toEqual({ settled: 2, reserved: 0, offered: 0 });
    expect(restart()).toBe(1);
    const after = await agent.call('tg_send', { op: 'status', request_json: json({ intent_id: root }) });
    expect(after.structured, after.text).toMatchObject({ state: 'partial', stars: { spent: 2 }, parts: [{ part: 1, state: 'verified' }, { part: 2, state: 'not_sent' }, { part: 3, state: 'not_sent' }] });
    // The restart gave nothing back and took nothing more.
    expect(ledger()).toEqual({ settled: 2, reserved: 0, offered: 0 });
    gw.tg.on('users.GetRequirementsToContact', (req: { id: unknown[] }) => req.id.map(() => ({ className: 'RequirementToContactPaidMessages', starsAmount: BigInt(annAsks) })));
    // The rest keeps the cap of the request: at a higher price it does not fit what is left, and the spent Stars are not counted as unspent.
    annAsks = 3;
    expect((await resume(root)).text).toContain(`The rest of intent ${root} costs 6 Stars (3 per message, 2 messages), and the request has 4 of its "max_stars" 6 left. Send the unsent parts as a new request with "max_stars":6.`);
    annAsks = 2;
    const rest = await resume(root);
    expect(rest.isError, rest.text).toBeFalsy();
    expect(rest.text).toContain('Of the 6 the request may spend ("max_stars"), 2 are paid: this rest may spend the 4 left;');
    expect((await confirm(rest)).structured).toMatchObject({ state: 'verified', stars: { spent: 4 } });
    expect(ledger()).toEqual({ settled: 6, reserved: 0, offered: 0 });
    expect(gw.tg.callsOf('messages.SendMessage').map(call => (call.request as { message: string }).message)).toEqual(['First', 'Second', 'Third']);

    // The process stops while the second part is on its way, after its Stars were reserved: that charge is not known and stays counted.
    clock += 60_000;
    const lost = await prepare(undefined, { parts: [{ text: 'Fourth' }, { text: 'Fifth' }], max_stars: 4 });
    const lostRoot = String(lost.structured!.intent_id);
    let onWay!: () => void;
    const sending = new Promise<void>(resolve => { onWay = resolve; });
    gw.tg.on('messages.SendMessage', (req: any) => {
      if (req.message === 'Fifth') { onWay(); return new Promise(() => undefined); }
      return deliver(req);
    });
    expect((await confirm(lost)).text).toContain('Confirmed and still running');
    await sending;
    expect(ledger()).toEqual({ settled: 8, reserved: 2, offered: 0 });
    expect(restart()).toBe(1);
    const unknown = await agent.call('tg_send', { op: 'status', request_json: json({ intent_id: lostRoot }) });
    expect(unknown.structured, unknown.text).toMatchObject({ state: 'partial', stars: { spent: 2, unknown: 2 }, parts: [{ part: 1, state: 'verified' }, { part: 2, state: 'unknown' }] });
    // The reservation of the part whose outcome is unknown is neither released nor settled, and nothing resumes it.
    expect(ledger()).toEqual({ settled: 8, reserved: 2, offered: 0 });
    const refusedRest = await resume(lostRoot);
    expect(refusedRest.isError).toBe(true);
    expect(refusedRest.text).toContain(`It is not known whether all of part 2 of intent ${lostRoot} arrived, so the rest is not sent after it.`);
    expect(ledger()).toEqual({ settled: 8, reserved: 2, offered: 0 });
    expect(gw.tg.callsOf('messages.SendMessage')).toHaveLength(5);
  });

  it('counts the Stars of every request against the day of the account', async () => {
    gw.config.starsDayMax = 5;
    await confirm(await prepare('One', { max_stars: 2 }));
    await confirm(await prepare('Two', { max_stars: 2 }));
    expect(ledger()).toEqual({ settled: 4, reserved: 0, offered: 0 });
    expect(await refused({ max_stars: 2 })).toContain('has 1 of the 5 Stars the owner allows it in a UTC day left');
    // Two approvals made before the day filled: the one confirmed second finds no room and sends nothing.
    gw.config.starsDayMax = 7;
    const first = await prepare('Three', { max_stars: 2 });
    const second = await prepare('Four', { max_stars: 2 });
    await confirm(first);
    const late = await confirm(second);
    expect(late.text).toContain('This send costs 2 Stars, and the account has spent or reserved 6 of the 7 the owner allows it in a UTC day (TG_MCP_STARS_DAY_MAX). Nothing was sent.');
    expect(ledger()).toEqual({ settled: 6, reserved: 0, offered: 0 });
    // The owner turning spending off stops an approval made before.
    clock += 1000;
    gw.config.starsDayMax = 20;
    const approved = await prepare('Six', { max_stars: 2 });
    gw.config.starsDayMax = 0;
    expect((await confirm(approved)).text).toContain('This send costs 2 Stars, and this gateway spends no Stars now (owner setting TG_MCP_STARS_DAY_MAX). Nothing was sent.');
    gw.config.starsDayMax = 7;
    // The next UTC day starts empty.
    clock = Date.UTC(2026, 11, 11, 0, 0, 1);
    expect((await confirm(await prepare('Five', { max_stars: 2 }))).structured).toMatchObject({ stars: { spent: 2 } });
    expect(ledger()).toEqual({ settled: 2, reserved: 0, offered: 0 });
  });

  it('charges a member of a group that asks for Stars, and not its admin', async () => {
    expect(await refused({}, '@paid_group')).toContain('costs 3 Stars (3 in all). Add "max_stars":3');
    const reply = await prepare('Hello, group', { max_stars: 3 }, '@paid_group');
    expect((await confirm(reply)).structured).toMatchObject({ stars: { spent: 3 } });
    expect(String(paid())).toBe('3');
    admin = true;
    const free = await prepare('Hello as admin', { max_stars: 3 }, '@paid_group');
    expect(free.text).toContain('No Stars: a message to @paid_group');
    expect((await confirm(free)).structured!.stars).toBeUndefined();
    expect(paid()).toBeUndefined();
  });

  it('reads no price for a free chat unless the request names one', async () => {
    const reply = await prepare('Hello, Bob', {}, '@bob_user');
    expect(gw.tg.callsOf('users.GetRequirementsToContact')).toHaveLength(0);
    expect(gw.tg.callsOf('payments.GetStarsStatus')).toHaveLength(0);
    expect((await confirm(reply)).structured!.stars).toBeUndefined();
    const named = await prepare('Hello again, Bob', { max_stars: 3 }, '@bob_user');
    expect(named.text).toContain('No Stars: a message to @bob_user');
    expect(named.text).toContain('"max_stars" 3 spends nothing');
  });

  it('a draft costs nothing and takes no "max_stars"', async () => {
    const reply = await prepare('Draft text', { draft: true, max_stars: 2 });
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain('max_stars');
  });

  it('describes spending among the capabilities of a destination', async () => {
    const text = async (chat: string) => (await agent.call('tg_send', { op: 'capabilities', chat })).text;
    expect(await text('@ann_user')).toContain('Spending: 10 more Stars for this account today (owner setting TG_MCP_STARS_DAY_MAX), with "max_stars" in the request. A message here costs 2 Stars (Telegram).');
    expect(await text('@bob_user')).toContain('Spending: 10 more Stars for this account today (owner setting TG_MCP_STARS_DAY_MAX), with "max_stars" in the request.');
    gw.config.starsDayMax = 0;
    expect(await text('@ann_user')).toContain('Spending: none, this gateway spends no Stars (owner setting TG_MCP_STARS_DAY_MAX). A message here costs 2 Stars (Telegram).');
    gw.config.starsDayMax = 10;
    // The creator or an admin of a group that charges its members pays nothing.
    expect(await text('@paid_group')).toContain('A message here costs 3 Stars (Telegram).');
    admin = true;
    expect(await text('@paid_group')).toContain('Messages here are free (Telegram).');
    // The price is a hint: a reading that fails leaves it out, not the reference.
    gw.tg.on('users.GetRequirementsToContact', () => { throw new GatewayError('FLOOD_WAIT', 'Too many requests.', { telegramCode: 'FLOOD_WAIT_30', retryAfter: 30 }); });
    const failed = await agent.call('tg_send', { op: 'capabilities', chat: '@ann_user' });
    expect(failed.isError).toBeFalsy();
    expect(failed.text).toContain('Spending: 10 more Stars for this account today');
    expect(failed.text).not.toContain('A message here costs');
    // A draft is never paid for.
    expect((await agent.call('tg_send', { op: 'capabilities', chat: '@ann_user', request_json: json({ kind: 'draft' }) })).text).not.toContain('Spending');
  });
});

describe('describeOutcome', () => {
  it('adds the Stars a request paid to what it says of the request', () => {
    expect(describeOutcome('verified', { message_id: 5, stars: { spent: 2 } }, START)).toContain('Stars paid: 2.');
    expect(describeOutcome('verified', { message_id: 5 }, START)).not.toContain('Stars');
  });
});
