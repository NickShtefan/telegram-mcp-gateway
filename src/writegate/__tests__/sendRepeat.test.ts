import { createHash, randomBytes } from 'node:crypto';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rawChannel, rawUser } from '../../__tests__/helpers/fakeTg.js';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { png } from '../../__tests__/helpers/mediaFiles.js';
import { GatewayError } from '../../core/errors.js';
import { writePrivateMode } from '../../policy/scopes.js';
import { queueEntry, type QueueMessage } from '../../services/queueEntry.js';
import { WHEN_ONLINE } from '../../services/sendPayload.js';

const CHANNEL = 500;
const ANN = 42;
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 11, 2, 12, 0, 0);
/** Two hours after the start: the first time of the series of these tests. */
const DATE = START / 1000 + 7200;
const DAY = 86_400;
const WEEK = 604_800;

let gw: TestGateway;
let agent: TestClient;
let clock: number;
/** The schedule queue of each chat, by entry ID. */
let queue: Map<number, Api.Message>;
/** Messages delivered at once, by ID. */
let posts: Map<number, Api.Message>;
let nextEntry: number;
let premium: boolean;
/** What Ann's account shows this account of when she was last online. */
let annStatus: Record<string, unknown> | undefined;
/** Whether Telegram delivers a "when online" message at once, as it does to a recipient who is online. */
let deliverAtOnce: boolean;
/** Whether Telegram stores the repeat period it was asked for. */
let keepsPeriod: boolean;

const channel = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel' });
const channelPeer = () => new Api.PeerChannel({ channelId: bigInt(CHANNEL) });
const annPeer = () => new Api.PeerUser({ userId: bigInt(ANN) });
const json = (value: unknown) => JSON.stringify(value);
const callsOf = (name: string) => gw.tg.calls.filter(call => call.className === name);
const sent = (name = 'messages.SendMessage') => callsOf(name).map(call => call.request as any);
const store = () => gw.services.writeGate.sendStore;
const recordOf = (intent: string) => (store().get(intent)!.result as any)?.cancellation;
const resultOf = (done: ToolReply) => store().get(String(done.structured!.intent_id))!.result as any;

const entry = (id: number, message: string, extra: Record<string, unknown> = {}) =>
  new Api.Message({ id, peerId: channelPeer(), date: DATE, message, entities: [], out: true, post: true, ...extra });
const reply = (...updates: unknown[]) => ({ className: 'Updates', chats: [], users: [], updates });

beforeEach(async () => {
  clock = START;
  queue = new Map();
  posts = new Map();
  nextEntry = 30;
  premium = true;
  annStatus = { className: 'UserStatusOffline', wasOnline: START / 1000 - 600 };
  deliverAtOnce = false;
  keepsPeriod = true;
  gw = makeTestGateway({ now: () => clock });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
  gw.tg.on('contacts.ResolveUsername', (req: { username: string }) => (req.username === 'ann_user'
    ? { peer: { className: 'PeerUser', userId: BigInt(ANN) }, chats: [], users: [rawUser(ANN, { username: 'ann_user', firstName: 'Ann' })] }
    : req.username === 'helper_bot' ? { peer: { className: 'PeerUser', userId: BigInt(77) }, chats: [], users: [rawUser(77, { username: 'helper_bot', bot: true })] }
      : req.username === 'agent_acc' ? { peer: { className: 'PeerUser', userId: BigInt(1001) }, chats: [], users: [rawUser(1001, { username: 'agent_acc', self: true })] }
        : { peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [channel()], users: [] }));
  gw.tg.on('channels.GetChannels', () => ({ chats: [channel()] }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject', value: [] } }));
  gw.tg.on('users.GetUsers', (req: { id: Array<{ className: string }> }) => (req.id[0]?.className === 'InputUserSelf'
    ? [{ className: 'User', id: bigInt(1001), premium }]
    : [{ ...rawUser(ANN, { username: 'ann_user', firstName: 'Ann' }), ...(annStatus ? { status: annStatus } : {}) }]));
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [channel()], users: [] }));
  gw.tg.on('messages.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [], users: [rawUser(ANN, { username: 'ann_user' })] }));
  const queued = (made: Array<[unknown, Api.Message]>) => {
    for (const [, message] of made) queue.set(message.id, message);
    return reply(...made.flatMap(([randomId, message]) => [{ className: 'UpdateMessageID', id: message.id, randomId }, { className: 'UpdateNewScheduledMessage', message }]));
  };
  const made = (req: any, extra: Record<string, unknown> = {}) => {
    const toAnn = req.peer.className === 'InputPeerUser';
    const where = toAnn ? { peerId: annPeer(), post: false, fromId: new Api.PeerUser({ userId: bigInt(1001) }) } : {};
    if (toAnn && req.scheduleDate === WHEN_ONLINE && deliverAtOnce) {
      const message = entry(9001, req.message, { ...where, date: START / 1000, ...extra });
      posts.set(message.id, message);
      return reply({ className: 'UpdateMessageID', id: message.id, randomId: req.randomId }, { className: 'UpdateNewMessage', message });
    }
    return queued([[req.randomId, entry(nextEntry++, req.message, { ...where, date: req.scheduleDate, entities: req.entities ?? [],
      ...(keepsPeriod && req.scheduleRepeatPeriod ? { scheduleRepeatPeriod: req.scheduleRepeatPeriod } : {}), ...extra })]]);
  };
  gw.tg.on('messages.SendMessage', (req: any) => made(req));
  gw.tg.on('messages.SendMedia', (req: any) => made(req, { media: new Api.MessageMediaDice({ value: 0, emoticon: req.media.emoticon }) }));
  gw.tg.on('messages.ForwardMessages', (req: any) => queued(req.id.map((id: number, index: number) => {
    const source = posts.get(id)!;
    return [req.randomId[index], entry(nextEntry++, source.message, { date: req.scheduleDate, entities: source.entities,
      ...(req.scheduleRepeatPeriod ? { scheduleRepeatPeriod: req.scheduleRepeatPeriod } : {}), fwdFrom: new Api.MessageFwdHeader({ date: 1, fromId: channelPeer(), channelPost: id }) })];
  })));
  gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => ({ messages: req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : [])), chats: [channel()], users: [] }));
  gw.tg.on('messages.GetScheduledHistory', () => ({ messages: [...queue.values()], chats: [channel()], users: [] }));
  gw.tg.on('messages.DeleteScheduledMessages', (req: { id: number[]; peer: { className: string } }) => {
    for (const id of req.id) queue.delete(id);
    return reply(new Api.UpdateDeleteScheduledMessages({ peer: req.peer.className === 'InputPeerUser' ? annPeer() : channelPeer(), messages: req.id }));
  });
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
  vi.restoreAllMocks();
});

const SERIES = { in: '2h', repeat: '1d', acknowledge_unbounded: true };
const prepare = (content: string | undefined, request: Record<string, unknown>, chat = '@fixture_channel') =>
  agent.call('tg_send', { op: 'prepare', chat, ...(content === undefined ? {} : { content }), request_json: json(request) });
const confirm = (shown: ToolReply) => agent.call('tg_confirm', { approval_id: shown.structured!.approval_id });
const cancel = (intent: unknown) => agent.call('tg_send', { op: 'cancel_scheduled', request_json: json({ intent_id: intent }) });
const status = (intent: unknown) => agent.call('tg_send', { op: 'status', request_json: json({ intent_id: intent }) });
const refusal = async (content: string | undefined, request: Record<string, unknown>, chat?: string): Promise<string> => {
  const shown = await prepare(content, request, chat);
  expect(shown.isError, shown.text).toBe(true);
  return shown.text;
};
async function stage(filename: string): Promise<string> {
  const data = Buffer.concat([png(800, 600), randomBytes(600)]);
  const assets = gw.services.writeGate.assets;
  const id = (await assets.begin('user_a', 'agent', { filename, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') })).record.id;
  await assets.append('user_a', id, 0, data);
  await assets.finalize('user_a', id);
  return id;
}

describe('a scheduled message that repeats', () => {
  it('shows the first time, the period in seconds and that it has no end, and sends the period', async () => {
    const shown = await prepare('Weekly digest', { schedule: { at: DATE, repeat: 'weekly', acknowledge_unbounded: true } });
    expect(shown.isError, shown.text).toBe(false);
    expect(shown.text).toContain(`When: first at 2026-12-02 14:00 UTC`);
    expect(shown.text).toContain(`then again every 7 d (${WEEK} seconds) at the same UTC time, with no end: until the entry is cancelled with op=cancel_scheduled, or Telegram stops it.`);
    expect(shown.text).toContain('Result: 1 entry in the Telegram schedule queue, published at each of these times; every time it passes, Telegram publishes a message and moves the entry to a new queue ID.');
    const done = await confirm(shown);
    expect(done.structured, done.text).toMatchObject({ state: 'scheduled_verified' });
    expect(resultOf(done)).toMatchObject({ schedule_date: DATE, schedule_repeat_period: WEEK });
    expect(done.text).toContain(`Queue entry 30, first at 2026-12-02 14:00 UTC and then every 7 d (${WEEK} seconds) with no end, matches the approved plan.`);
    expect(sent()[0]).toMatchObject({ scheduleDate: DATE, scheduleRepeatPeriod: WEEK });
    // The record is kept with no end: nothing says when the series stops.
    expect(store().get(String(done.structured!.intent_id))!.keepUntil).toBe(2_147_483_647_000);
  });

  it('reads the period as seconds, a delay or a word, and only the periods Telegram takes', async () => {
    for (const [written, seconds] of [[86_400, DAY], ['604800', WEEK], ['2w', 1_209_600], ['2 weeks', 1_209_600], ['30d', 2_592_000], ['monthly', 2_592_000], ['quarterly', 7_862_400], ['365d', 31_536_000]] as const) {
      const shown = await prepare(`Every ${written}`, { schedule: { in: '2h', repeat: written, acknowledge_unbounded: true } });
      expect(shown.text, String(written)).toContain(`(${seconds} seconds)`);
    }
    for (const written of ['1h', 3600, '3d', 'hourly', '1M']) {
      expect(await refusal('Often', { schedule: { in: '2h', repeat: written, acknowledge_unbounded: true } }), String(written))
        .toContain('schedule.repeat is a period Telegram repeats by: "1d" (86400 seconds), "1w" (604800)');
    }
  });

  it('needs the acknowledgement that the series has no end, and a first time', async () => {
    expect(await refusal('Daily', { schedule: { in: '2h', repeat: '1d' } })).toContain('Add "acknowledge_unbounded":true to the schedule once the owner wants such a series.');
    expect(await refusal('Daily', { schedule: { in: '2h', acknowledge_unbounded: true } })).toContain('request_json.schedule.acknowledge_unbounded goes with "repeat".');
    expect(await refusal('Daily', { schedule: { repeat: '1d', acknowledge_unbounded: true } })).toContain('request_json.schedule takes exactly one of "at" (a date-time), "in" (a delay such as "2h") or "when_online": true.');
    expect(await refusal('Daily', { schedule: { in: '2h', at: DATE } })).toContain('takes exactly one of');
    expect(await refusal('Daily', { schedule: { when_online: true, repeat: '1d', acknowledge_unbounded: true } }, '@ann_user'))
      .toContain('a message sent when the recipient is next online does not repeat');
    expect(sent()).toHaveLength(0);
  });

  it('comes only from an account with Premium, before the approval and again at confirmation', async () => {
    premium = false;
    expect(await refusal('Daily', { schedule: SERIES })).toContain('Only an account with Telegram Premium schedules a message that repeats, and this one has none now.');
    premium = true;
    const shown = await prepare('Daily', { schedule: SERIES });
    premium = false;
    const done = await confirm(shown);
    expect(done.isError, done.text).toBe(true);
    expect(done.text).toContain('Only an account with Telegram Premium schedules a message that repeats');
    expect(sent()).toHaveLength(0);
  });

  it('explains a refusal of Telegram about the account or the period', async () => {
    gw.tg.on('messages.SendMessage', () => { throw new GatewayError('TELEGRAM_ERROR', 'PREMIUM_ACCOUNT_REQUIRED', { telegramCode: 'PREMIUM_ACCOUNT_REQUIRED' }); });
    const done = await confirm(await prepare('Daily', { schedule: SERIES }));
    expect(done.text).toContain('Only an account with Telegram Premium schedules a message that repeats. (Telegram: PREMIUM_ACCOUNT_REQUIRED)');
  });

  it('reports a series that Telegram did not store with the approved period', async () => {
    keepsPeriod = false;
    const done = await confirm(await prepare('Daily', { schedule: SERIES }));
    expect(done.structured, done.text).toMatchObject({ state: 'acknowledged_unverified', differences: ['repeat'] });
  });

  it('repeats a forward of one message and a dice, but not an album or a forward of several messages', async () => {
    for (const id of [10, 11]) posts.set(id, new Api.Message({ id, peerId: channelPeer(), date: 1, message: `Post ${id}`, entities: [], out: true, post: true }));
    const one = await confirm(await prepare(undefined, { forward: { from: '@fixture_channel', ids: [10] }, schedule: SERIES }));
    expect(one.structured, one.text).toMatchObject({ state: 'scheduled_verified' });
    expect(resultOf(one)).toMatchObject({ schedule_repeat_period: DAY });
    expect(sent('messages.ForwardMessages')[0]).toMatchObject({ scheduleRepeatPeriod: DAY });
    expect(await refusal(undefined, { forward: { from: '@fixture_channel', ids: [10, 11] }, schedule: SERIES }))
      .toContain('Telegram repeats a forward of one message only, and this one forwards 2. Forward one message per request, or omit "repeat".');
    const dice = await confirm(await prepare(undefined, { dice: '🎲', schedule: SERIES }));
    expect(dice.structured, dice.text).toMatchObject({ state: 'scheduled_verified' });
    expect(sent('messages.SendMedia')[0]).toMatchObject({ scheduleRepeatPeriod: DAY });
    const album = [await stage('a.png'), await stage('b.png')];
    expect(await refusal(undefined, { album, schedule: SERIES })).toContain('Telegram repeats one message, not an album.');
  });

  it('refuses a poll with a timer in a series: every later poll would keep the closing date of the first', async () => {
    expect(await refusal('Lunch?', { poll: { answers: ['Yes', 'No'], close_in: '1h' }, schedule: SERIES }))
      .toContain('request_json.poll.close_in: a poll that repeats has no timer, since Telegram gives every later poll of the series the closing date of the first one');
    expect(await refusal('Lunch?', { poll: { answers: ['Yes', 'No'], close_at: '2030-01-01T10:00:00Z' }, schedule: SERIES })).toContain('request_json.poll.close_at: a poll that repeats has no timer');
  });

  it('is cancelled by its request before its first time, with the whole series', async () => {
    const intent = String((await confirm(await prepare('Daily', { schedule: SERIES }))).structured!.intent_id);
    const asked = await cancel(intent);
    expect(asked.text).toContain('An entry that repeats is removed with its whole series.');
    expect(asked.text).toContain(`repeats every 1 d (${DAY} seconds), so cancelling it ends the whole series`);
    expect(asked.text).not.toContain('not as it was approved');
    expect((await confirm(asked)).structured).toMatchObject({ state: 'cancelled' });
    expect(queue.size).toBe(0);
  });

  it('is cancelled by its request after a time passed, under the queue ID Telegram moved the series to', async () => {
    const done = await confirm(await prepare('Daily', { schedule: SERIES }));
    const intent = String(done.structured!.intent_id);
    // The first time passes: Telegram publishes the message and keeps the series as a new entry one period later.
    clock = (DATE + 60) * 1000;
    queue.delete(30);
    queue.set(31, entry(31, 'Daily', { date: DATE + DAY, scheduleRepeatPeriod: DAY }));
    queue.set(32, entry(32, 'Another', { date: DATE + DAY, scheduleRepeatPeriod: DAY }));
    expect((await status(intent)).text).toContain('That time has passed: Telegram published the message and keeps the series under a new queue ID each time');
    const asked = await cancel(intent);
    expect(asked.isError, asked.text).toBe(false);
    expect(asked.text).toContain('The series was scheduled as queue entry 30. A time of it has passed: Telegram published the message then, and the series waits as entry 31 now.');
    expect(asked.text).not.toContain('not as it was approved');
    expect(asked.text).not.toContain('Not in the queue any more');
    expect(asked.structured).toMatchObject({ entries: [31] });
    expect((await confirm(asked)).structured).toMatchObject({ state: 'cancelled' });
    expect([...queue.keys()]).toEqual([32]);
    expect(recordOf(intent)).toMatchObject({ queue: [31], entries: [{ entry: 31, outcome: 'cancelled' }] });
    expect((await cancel(intent)).text).toContain('Nothing is left to cancel. Queue entry 31: cancelled.');
  });

  it('names the entries that could continue a series when it cannot tell them apart, and finds none with another text', async () => {
    const intent = String((await confirm(await prepare('Daily', { schedule: SERIES }))).structured!.intent_id);
    clock = (DATE + 60) * 1000;
    queue.delete(30);
    queue.set(31, entry(31, 'Daily, edited', { date: DATE + DAY, scheduleRepeatPeriod: DAY }));
    expect((await cancel(intent)).text).toContain('Queue entry 30 of intent');
    queue.set(33, entry(33, 'Daily', { date: DATE + DAY, scheduleRepeatPeriod: DAY }));
    queue.set(34, entry(34, 'Daily', { date: DATE + 2 * DAY, scheduleRepeatPeriod: DAY }));
    const refused = await cancel(intent);
    expect(refused.text).toContain('2 entries of the queue could continue its series: queue IDs 33, 34. They cannot be told apart.');
  });

  it('marks a waiting entry whose period differs from the approved one', () => {
    const shown = queueEntry(entry(40, 'Daily', { scheduleRepeatPeriod: WEEK }) as unknown as QueueMessage, ['it repeats every 604800 seconds']);
    expect(shown.facts).toContain('not as it was approved: it repeats every 604800 seconds');
  });
});

describe('a message sent when the recipient is next online', () => {
  it('waits in the queue of a private chat, with what the preview says about a recipient who is online already', async () => {
    const shown = await prepare('Call me when you are back', { schedule: 'when_online' }, '@ann_user');
    expect(shown.isError, shown.text).toBe(false);
    expect(shown.text).toContain('When: as soon as the recipient is next online; if they are online at confirmation, Telegram may deliver it at once. Result: 1 entry in the Telegram schedule queue until then, or a message delivered at once.');
    const done = await confirm(shown);
    expect(done.structured, done.text).toMatchObject({ state: 'scheduled_verified', namespace: 'scheduled' });
    expect(resultOf(done)).toMatchObject({ schedule_date: WHEN_ONLINE });
    expect(done.text).toContain('Queue entry 30 matches the approved plan and waits until the recipient is next online; Telegram delivers it then.');
    expect(sent()[0]).toMatchObject({ scheduleDate: WHEN_ONLINE });
    expect(sent()[0].scheduleRepeatPeriod).toBeUndefined();
    // It is cancelled like any entry, and shown with what it waits for.
    const asked = await cancel(String(done.structured!.intent_id));
    expect(asked.text).toContain('entry 30: when the recipient is next online,');
    expect(asked.text).not.toContain('not as it was approved');
    expect((await confirm(asked)).structured).toMatchObject({ state: 'cancelled' });
  });

  it('is verified as delivered when Telegram delivers it at once to a recipient who is online', async () => {
    annStatus = { className: 'UserStatusOnline', expires: START / 1000 + 300 };
    deliverAtOnce = true;
    const done = await confirm(await prepare('Are you there?', { schedule: { when_online: true } }, '@ann_user'));
    expect(done.structured, done.text).toMatchObject({ state: 'verified', message_id: 9001, namespace: 'published' });
    expect(done.text).toContain('The recipient was online, so Telegram delivered it at once.');
  });

  it('is refused before the approval where Telegram cannot wait: a hidden last-seen time, a bot, a group or channel, Saved Messages', async () => {
    for (const hidden of [{ className: 'UserStatusRecently' }, { className: 'UserStatusLastWeek' }, undefined]) {
      annStatus = hidden;
      expect(await refusal('Hi', { schedule: 'when online' }, '@ann_user')).toContain('This person does not let this account see when they were last online');
    }
    expect(await refusal('Hi', { schedule: 'when_online' }, '@helper_bot')).toContain('A bot shows no online status');
    expect(await refusal('Hi', { schedule: 'when_online' })).toContain('"when_online" is for a private chat with a person; Telegram takes it in no group or channel.');
    expect(await refusal('Hi', { schedule: 'when_online' }, '@agent_acc')).toContain('In Saved Messages Telegram delivers a "when_online" message at once.');
    expect(await refusal('Lunch?', { poll: { answers: ['Yes', 'No'], close_in: '1h' }, schedule: 'when_online' }, '@ann_user'))
      .toContain('a poll sent when the recipient is next online has no timer');
    expect(sent()).toHaveLength(0);
  });

  it('sends nothing again when Telegram answers that the last-seen time became hidden', async () => {
    const shown = await prepare('Hi', { schedule: 'when_online' }, '@ann_user');
    gw.tg.on('messages.SendMessage', () => { throw new GatewayError('TELEGRAM_ERROR', 'SCHEDULE_STATUS_PRIVATE', { telegramCode: 'SCHEDULE_STATUS_PRIVATE' }); });
    const done = await confirm(shown);
    expect(done.isError, done.text).toBe(true);
    expect(done.text).toContain('Telegram sends "when_online" only to a person whose exact last-seen time this account sees, and this one hides it now.');
    expect(store().get(String(shown.structured!.intent_id))).toMatchObject({ state: 'not_sent' });
    expect(sent()).toHaveLength(1);
  });
});
