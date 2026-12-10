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
import { cancellationOf } from '../../services/sendCancel.js';

const CHANNEL = 500;
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 11, 2, 12, 0, 0);
/** Two hours after the start: when the messages of these tests are scheduled. */
const DATE = START / 1000 + 7200;

let gw: TestGateway;
let agent: TestClient;
let clock: number;
/** The schedule queue of the chat, by entry ID. */
let queue: Map<number, Api.Message>;
let posts: Map<number, Api.Message>;
let nextEntry: number;

const channel = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel' });
const channelPeer = () => new Api.PeerChannel({ channelId: bigInt(CHANNEL) });
const json = (value: unknown) => JSON.stringify(value);
const callsOf = (name: string) => gw.tg.calls.filter(call => call.className === name);
const removals = () => callsOf('messages.DeleteScheduledMessages');
const reads = () => callsOf('messages.GetScheduledMessages');
const store = () => gw.services.writeGate.sendStore;
const service = () => gw.services.writeGate.sendCancel;
const recordOf = (intent: string) => (store().get(intent)!.result as any)?.cancellation;

const entry = (id: number, message: string, extra: Record<string, unknown> = {}) =>
  new Api.Message({ id, peerId: channelPeer(), date: DATE, message, entities: [], out: true, post: true, ...extra });
/** One update of Telegram about a removal. `sent` are the posts the entries became when Telegram published them instead. */
const update = (messages: number[], sent?: number[], peer: Api.TypePeer = channelPeer()) => new Api.UpdateDeleteScheduledMessages({ peer, messages, ...(sent ? { sentMessages: sent } : {}) });
const reply = (...updates: unknown[]) => ({ className: 'Updates', chats: [], users: [], updates });
const answers = (make: (ids: number[]) => unknown) => gw.tg.on('messages.DeleteScheduledMessages', (req: { id: number[] }) => make(req.id));
const readsQueue = () => gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => ({ messages: req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : [])), chats: [channel()], users: [] }));
const removesAll = () => answers(ids => { for (const id of ids) queue.delete(id); return reply(update(ids)); });
/** The Telegram user each gateway account is logged in as, where it is not user 1001. */
const loggedInAs = (users: Record<string, string>) => {
  for (const [id, tgUserId] of Object.entries(users)) gw.storage.accounts.upsert({ id, status: 'active', username: `${id}_acc`, tgUserId });
  vi.spyOn(gw.tg, 'whoami').mockImplementation(async (id: string) => ({ tgUserId: users[id] ?? '1001', username: `${id}_acc`, displayName: 'Test Account' }));
};

beforeEach(async () => {
  clock = START;
  queue = new Map();
  posts = new Map();
  nextEntry = 30;
  gw = makeTestGateway({ now: () => clock });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  gw.tg.on('contacts.ResolveUsername', () => ({ peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [channel()], users: [] }));
  gw.tg.on('channels.GetChannels', () => ({ chats: [channel()] }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject', value: [] } }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium: false }]);
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [channel()], users: [] }));
  const queued = (made: Array<[unknown, Api.Message]>) => {
    for (const [, message] of made) queue.set(message.id, message);
    return reply(...made.flatMap(([randomId, message]) => [{ className: 'UpdateMessageID', id: message.id, randomId }, { className: 'UpdateNewScheduledMessage', message }]));
  };
  gw.tg.on('messages.SendMessage', (req: any) => queued([[req.randomId, entry(nextEntry++, req.message, { date: req.scheduleDate, silent: req.silent, entities: req.entities ?? [] })]]));
  gw.tg.on('messages.ForwardMessages', (req: any) => queued(req.id.map((id: number, index: number) => {
    const source = posts.get(id)!;
    return [req.randomId[index], entry(nextEntry++, source.message, { date: req.scheduleDate, entities: source.entities, media: source.media,
      fwdFrom: new Api.MessageFwdHeader({ date: 1, fromId: channelPeer(), channelPost: id }) })];
  })));
  let file = 9000;
  gw.tg.on('upload.SaveFilePart', () => true);
  gw.tg.on('messages.UploadMedia', () => new Api.MessageMediaPhoto({ photo: new Api.Photo({ id: bigInt(file++), accessHash: bigInt(7), fileReference: Buffer.from('ref'), date: 1, dcId: 2,
    sizes: [new Api.PhotoSize({ type: 'x', w: 800, h: 600, size: 100 })] }) }));
  gw.tg.on('messages.SendMultiMedia', (req: any) => {
    const groupedId = bigInt(777);
    return queued(req.multiMedia.map((single: any) => [single.randomId, entry(nextEntry++, single.message, { date: req.scheduleDate, groupedId, entities: single.entities ?? [],
      media: new Api.MessageMediaPhoto({ photo: new Api.Photo({ id: single.media.id.id, accessHash: bigInt(7), fileReference: Buffer.from('ref'), date: 1, dcId: 2, sizes: [new Api.PhotoSize({ type: 'x', w: 800, h: 600, size: 100 })] }) }) })]));
  });
  readsQueue();
  removesAll();
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
  vi.restoreAllMocks();
});

const prepare = (content: string | undefined, request: Record<string, unknown>) =>
  agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', ...(content === undefined ? {} : { content }), request_json: json({ schedule: { in: '2h' }, ...request }) });
const confirm = (shown: ToolReply, action?: string) => agent.call('tg_confirm', { approval_id: shown.structured!.approval_id, ...(action ? { action } : {}) });
const cancel = (intent: unknown, extra: Record<string, unknown> = {}) => agent.call('tg_send', { op: 'cancel_scheduled', request_json: json({ intent_id: intent, ...extra }) });
const status = (intent: unknown) => agent.call('tg_send', { op: 'status', request_json: json({ intent_id: intent }) });
const scheduled = async (first: ToolReply, state = 'scheduled_verified') => {
  let shown = first;
  for (let page = 1; page < Number(first.structured!.pages); page++) shown = await agent.call('tg_send', { op: 'preview', request_json: json({ intent_id: first.structured!.intent_id, page }) });
  const done = await confirm(shown);
  expect(done.structured, done.text).toMatchObject({ state });
  return String(done.structured!.intent_id);
};
/** A message that waits in the queue for two hours, and its intent. */
const schedule = async (content: string, request: Record<string, unknown> = {}) => scheduled(await prepare(content, request));
/** A forward of several posts, each of which waits in the queue as an entry of its own. */
const scheduleForward = async (texts: string[]) => {
  texts.forEach((message, index) => posts.set(10 + index, new Api.Message({ id: 10 + index, peerId: channelPeer(), date: 1, message, entities: [], out: true, post: true })));
  return scheduled(await prepare(undefined, { forward: { from: '@fixture_channel', ids: texts.map((_, index) => 10 + index) }, idempotency_key: `f${randomBytes(3).toString('hex')}` }));
};
async function stage(filename: string): Promise<string> {
  const data = Buffer.concat([png(800, 600), randomBytes(600)]);
  const assets = gw.services.writeGate.assets;
  const id = (await assets.begin('user_a', 'agent', { filename, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') })).record.id;
  await assets.append('user_a', id, 0, data);
  await assets.finalize('user_a', id);
  return id;
}

describe('cancelling what waits in the schedule queue', () => {
  it('shows the entry as it waits, cancels it under an approval of its own and reports it from then on', async () => {
    const intent = await schedule('**Release** tonight', { silent: true });
    gw.tg.calls.length = 0;
    const asked = await cancel(intent);
    expect(asked.isError, asked.text).toBe(false);
    expect(asked.structured).toMatchObject({ operation: 'cancel_scheduled', contract_version: 1, intent_id: intent, state: 'scheduled_verified', entries: [30], page: 0, pages: 1, all_pages_issued: true });
    expect(asked.structured!.expires_at).toBeGreaterThan(clock / 1000);
    const mark = /<<<([0-9a-f]{6})\n/.exec(asked.text)![1]!;
    expect(asked.text).toContain(`Prepared, nothing cancelled yet: tg_send v1 cancel_scheduled, intent ${intent}.`);
    expect(asked.text).toContain('Chat: @fixture_channel (channel, ID -1000000000500). Account: account agent (@agent_acc), Telegram ID 1001.');
    expect(asked.text).toContain('Removes from the schedule queue: entry 30.\n');
    expect(asked.text).toContain('A published message is never deleted, and nothing else in the queue is touched.');
    expect(asked.text).toContain(`<<<${mark}\n--- ${mark} entry 30: 2026-12-02 14:00 UTC, text, silent, text of 15 characters, 1 formatted ranges shown as HTML tags ---\n<b>Release</b> tonight\n${mark}>>>`);
    expect(asked.text).toContain(`Only after they clearly agree: tg_confirm approval_id ${asked.structured!.approval_id}`);
    expect(asked.text).not.toContain('no longer kept');
    // Preparing reads the queue for the approved Telegram user, and removes nothing.
    expect(gw.tg.calls.map(call => call.className)).toEqual(['messages.GetScheduledMessages']);
    // The approval the send was confirmed with names the same request.
    const sent = store().get(intent as string)!.approvalId!;
    const byApproval = await agent.call('tg_send', { op: 'cancel_scheduled', request_json: json({ approval_id: sent }) });
    expect(byApproval.structured).toMatchObject({ intent_id: intent, approval_id: asked.structured!.approval_id });
    expect(reads()[0]).toMatchObject({ request: { id: [30] }, options: { expectedTelegramUserId: '1001' } });
    // Asking again for the same entry is the same request, not a second approval.
    expect((await cancel(intent)).structured!.approval_id).toBe(asked.structured!.approval_id);
    expect(gw.services.writeGate.approvals.status(String(asked.structured!.approval_id), 'user_a')).toMatchObject({ accountId: 'agent', payload: { chatKey: '-1000000000500' } });
    expect((await confirm(asked, 'status')).text).toContain('It waits for the decision of the owner.');

    gw.tg.calls.length = 0;
    const done = await confirm(asked);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain(`Done: cancellation ${asked.structured!.approval_id} of intent ${intent} (tg_send v1, cancelled): Queue entry 30: cancelled. Telegram removed it and will not publish it.`);
    // The outcome comes as structured content with the markers of this contract.
    expect(done.structured).toMatchObject({ operation: 'cancel_scheduled', contract_version: 1, intent_id: intent, state: 'cancelled', cancellation: { cancelled: [30], published: [], unclear: [], untouched: [], missing_items: [] } });
    // The queue is read again right before, and the removal is sent once, for exactly this entry.
    expect(gw.tg.calls.map(call => call.className)).toEqual(['messages.GetScheduledMessages', 'messages.DeleteScheduledMessages']);
    expect(removals()[0]).toMatchObject({ request: { id: [30] }, options: { write: true, singleAttempt: true, expectedTelegramUserId: '1001' } });
    expect(queue.size).toBe(0);

    // A later status says so from the record, without the queue ID as if it still named a message.
    gw.tg.calls.length = 0;
    const later = await status(intent);
    expect(later.structured, later.text).toMatchObject({ state: 'cancelled', cancellation: { cancelled: [30] } });
    for (const key of ['message_id', 'namespace', 'message_ids']) expect(later.structured).not.toHaveProperty(key);
    expect(later.text).toContain('cancelled. Queue entry 30: cancelled.');
    // Confirming again, reading the approval or cancelling again does nothing more and says what happened.
    const again = await confirm(asked);
    expect(again.text).toContain(`Nothing was done by this call. Recorded outcome of cancellation ${asked.structured!.approval_id}`);
    expect(again.structured).toMatchObject({ operation: 'cancel_scheduled', approval_state: 'executed', cancellation: { cancelled: [30] } });
    expect((await confirm(asked, 'status')).text).toContain('(tg_send v1, approval executed): Queue entry 30: cancelled.');
    expect((await cancel(intent)).text).toContain('Nothing is left to cancel. Queue entry 30: cancelled.');
    expect(gw.tg.calls).toHaveLength(0);
  });

  it('leaves the entry where it is when the owner declines, and takes no new wording', async () => {
    const intent = await schedule('Tonight');
    const asked = await cancel(intent);
    expect((await agent.call('tg_confirm', { approval_id: asked.structured!.approval_id, text: 'Other words' })).text).toContain('A cancellation has no text to replace.');
    expect((await confirm(asked, 'reject')).text).toContain('Nothing was done in Telegram.');
    expect((await confirm(asked)).text).toContain('(tg_send v1, approval rejected): Nothing was cancelled.');
    expect(removals()).toHaveLength(0);
    expect((await status(intent)).structured).toMatchObject({ state: 'scheduled_verified', message_id: 30, namespace: 'scheduled' });
    // Asked again after that, it is a request of its own.
    expect((await cancel(intent)).structured!.approval_id).not.toBe(asked.structured!.approval_id);
  });

  it('cancels nothing when an entry changed in any way or left the queue after it was shown', async () => {
    const intent = await schedule('Tonight');
    const changes: Array<[string, () => void]> = [
      ['its text', () => { queue.get(30)!.message = 'Tomorrow instead'; }], ['its time', () => { queue.get(30)!.date += 3600; }], ['silent', () => { queue.get(30)!.silent = true; }],
      ['its formatting', () => { queue.get(30)!.entities = [new Api.MessageEntityBold({ offset: 0, length: 3 })]; }], ['an edit', () => { queue.get(30)!.editDate = 5; }],
      ['what it answers', () => { queue.get(30)!.replyTo = new Api.MessageReplyHeader({ replyToMsgId: 7 }); }], ['the caption position', () => { Object.assign(queue.get(30)!, { invertMedia: true }); }],
      ['its repetition', () => { Object.assign(queue.get(30)!, { scheduleRepeatPeriod: 86_400 }); }],
    ];
    for (const [what, change] of changes) {
      const asked = await cancel(intent);
      change();
      const refused = await confirm(asked);
      expect(refused.isError, what).toBe(true);
      expect(refused.text, what).toContain('Queue entry 30 changed since the preview. Nothing was cancelled. Call op=cancel_scheduled again to see it as it is.');
      expect(recordOf(intent), what).toBeUndefined();
    }
    // What the entry has become since it was approved is named.
    expect((await cancel(intent)).text).toContain('not as it was approved: its text, its time, it repeats');
    const left = await cancel(intent);
    queue.delete(30);
    expect((await confirm(left)).text).toContain('Queue entry 30 left the queue since the preview: removed, or published. Nothing was cancelled.');
    expect(removals()).toHaveLength(0);
    // There is nothing left to show, and that is not taken for a cancellation.
    const none = await cancel(intent);
    expect(none.text).toContain(`Queue entry 30 of intent ${intent} is not in the queue any more: removed, or published under an ID Telegram did not give. Nothing can be cancelled.`);
    expect(store().get(intent)).toMatchObject({ state: 'scheduled_verified' });
    expect(recordOf(intent)).toBeUndefined();
  });

  it('shows that an entry repeats, and lets no approval from before that run', async () => {
    const intent = await schedule('Every day');
    const single = await cancel(intent);
    Object.assign(queue.get(30)!, { scheduleRepeatPeriod: 86_400 });
    const series = await cancel(intent);
    expect(series.text).toContain('An entry that repeats is removed with its whole series.');
    expect(series.text).toContain('entry 30: 2026-12-02 14:00 UTC, repeats every 1 d (86400 seconds), so cancelling it ends the whole series, text,');
    // The approval for a single message is declined the moment another one is shown.
    expect(series.structured!.approval_id).not.toBe(single.structured!.approval_id);
    expect((await confirm(single)).text).toContain('(tg_send v1, approval rejected)');
    expect(removals()).toHaveLength(0);
    // The record of the request is kept for as long as the series can run.
    expect(store().get(intent)!.keepUntil).toBeGreaterThan(START + 1000 * 86_400_000);
    expect((await confirm(series)).text).toContain('(tg_send v1, cancelled): Queue entry 30: cancelled.');
  });

  it('runs under the lock that edits of the queue take, from the second reading to the record', async () => {
    const intent = await schedule('Tonight');
    const { write } = gw.services.writeGate;
    const asked = await cancel(intent);
    // An edit of the entry is running: the cancellation does not start.
    let finish!: () => void;
    const editing = write.withPostLocks('-1000000000500/scheduled', [30], () => new Promise<void>(resolve => { finish = resolve; }));
    const busy = await confirm(asked);
    expect(busy.text).toContain('Another change of these queue entries is in progress. Nothing was cancelled. Call op=cancel_scheduled again in a moment.');
    expect(removals()).toHaveLength(0);
    expect(recordOf(intent)).toBeUndefined();
    finish();
    await editing;
    // While the cancellation reads, removes and records, no edit of the entry can start.
    const during: boolean[] = [];
    const tryEdit = async () => { try { await write.withPostLocks('-1000000000500/scheduled', [30], async () => undefined); during.push(true); } catch { during.push(false); } };
    gw.tg.on('messages.GetScheduledMessages', async (req: { id: number[] }) => { await tryEdit(); return { messages: req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : [])), chats: [channel()], users: [] }; });
    const next = await cancel(intent);
    during.length = 0;
    gw.tg.on('messages.DeleteScheduledMessages', async (req: { id: number[] }) => { await tryEdit(); return reply(update(req.id)); });
    await confirm(next);
    expect(during).toEqual([false, false]);
    await tryEdit();
    expect(during).toEqual([false, false, true]);
  });
});

describe('the form of the replies', () => {
  it('answers a cancellation with its text alone unless structured replies are asked for, and confirms as it was asked', async () => {
    const plain = await gw.client('user_a', ALL);
    const intent = await schedule('Text only');
    const shown = await plain.call('tg_send', { op: 'cancel_scheduled', request_json: json({ intent_id: intent }) });
    expect(shown.structured).toBeUndefined();
    expect(shown.text).toContain('Text only');
    const approval = /approval_id (ap_[0-9a-f]+)/.exec(shown.text)![1]!;
    const done = await plain.call('tg_confirm', { approval_id: approval });
    expect(done.structured).toBeUndefined();
    expect(done.text).toContain('cancelled');
    // Asked for, the record of the cancellation comes as structuredContent at the confirmation too.
    const other = await schedule('With fields');
    const asked = await plain.call('tg_send', { op: 'cancel_scheduled', request_json: json({ intent_id: other }), response_format: 'structured' });
    expect(asked.structured).toMatchObject({ operation: 'cancel_scheduled', intent_id: other });
    expect((await plain.call('tg_confirm', { approval_id: asked.structured!.approval_id })).structured).toMatchObject({ state: 'cancelled' });
    // The same approval shown again: the form of the last call that showed it is the form of its confirmation.
    const third = await schedule('Shown twice');
    const first = await plain.call('tg_send', { op: 'cancel_scheduled', request_json: json({ intent_id: third }), response_format: 'structured' });
    const again = await plain.call('tg_send', { op: 'cancel_scheduled', request_json: json({ intent_id: third }) });
    expect(again.text).toContain(`approval_id ${first.structured!.approval_id}`);
    const confirmed = await plain.call('tg_confirm', { approval_id: first.structured!.approval_id });
    expect(confirmed.structured).toBeUndefined();
    expect(confirmed.text).toContain(`Done: cancellation ${first.structured!.approval_id} of intent ${third} (tg_send v1, cancelled)`);
    // Asked once more after the confirmation, the record answers in the form the approval had.
    expect((await plain.call('tg_confirm', { approval_id: first.structured!.approval_id })).structured).toBeUndefined();
    await plain.close();
  });
});

describe('what becomes of each entry', () => {
  it('reports an entry Telegram published first as published, with the post it became, and nothing as verified', async () => {
    const intent = await schedule('Tonight');
    answers(ids => { queue.delete(30); return reply(update(ids, [812])); });
    const done = await confirm(await cancel(intent));
    expect(done.text).toMatch(/^Confirmed, with another outcome: cancellation ap_[0-9a-f]+ of intent in_[0-9a-f]{12} \(tg_send v1, acknowledged_unverified\): /);
    expect(done.text).toContain('Queue entry 30: not cancelled. Telegram had published it as message 812, which stays in the chat and was not read back.');
    expect(done.structured).toMatchObject({ state: 'acknowledged_unverified', cancellation: { cancelled: [], published: [{ entry: 30, message_id: 812 }], unclear: [] } });
    // Nothing is left to find out: neither status nor another cancellation asks Telegram anything.
    gw.tg.calls.length = 0;
    const later = await status(intent);
    expect(later.structured).toMatchObject({ state: 'acknowledged_unverified', cancellation: { published: [{ entry: 30, message_id: 812 }] } });
    expect(later.structured).not.toHaveProperty('read_error');
    expect(later.text).not.toMatch(/not published yet|scheduled_verified|matches the approved plan/);
    expect((await cancel(intent)).text).toContain('Nothing is left to cancel. Queue entry 30: not cancelled. Telegram had published it as message 812');
    expect(gw.tg.calls).toHaveLength(0);
    // The message may be read in the chat, so the same content is not sent a second time.
    expect((await prepare('Tonight', {})).text).toContain('Nothing new was prepared');
  });

  it('takes nothing for definite that the reply does not state for that very entry', async () => {
    const other = new Api.PeerChannel({ channelId: bigInt(501) });
    const cases: Array<[string, (ids: number[]) => unknown, any]> = [
      ['no update', () => reply(), { unclear: [30, 31] }],
      ['another chat', ids => reply(update(ids, undefined, other)), { unclear: [30, 31] }],
      ['other entries', () => reply(update([98, 99])), { unclear: [30, 31] }],
      ['another kind of update', ids => reply({ className: 'UpdateDeleteChannelMessages', peer: channelPeer(), messages: ids }), { unclear: [30, 31] }],
      ['posts without an ID', ids => reply(update(ids, [])), { unclear: [30, 31] }],
      ['one post for two entries', ids => reply(update(ids, [812])), { published: [{ entry: 30, message_id: 812 }], unclear: [31] }],
      ['an invalid post', ids => reply(update(ids, [0, 813])), { published: [{ entry: 31, message_id: 813 }], unclear: [30] }],
      ['one entry named twice', () => reply(update([30]), update([30])), { cancelled: [30], unclear: [31] }],
      ['a removal and a post', () => reply(update([30]), update([30], [812]), update([31])), { published: [{ entry: 30, message_id: 812 }], cancelled: [31] }],
      ['two posts for one entry', () => reply(update([30], [812]), update([30], [813]), update([31])), { cancelled: [31], unclear: [30] }],
      ['a removal and posts without an ID', () => reply(update([30]), update([30], []), update([31])), { cancelled: [31], unclear: [30] }],
      ['two updates', () => reply(update([30]), update([31], [813])), { cancelled: [30], published: [{ entry: 31, message_id: 813 }] }],
      ['several updates combined', ids => ({ ...reply(update(ids)), className: 'UpdatesCombined' }), { cancelled: [30, 31] }],
    ];
    for (const [what, answer, expected] of cases) {
      nextEntry = 30;
      queue.clear();
      const intent = await scheduleForward(['First', 'Second']);
      answers(answer);
      const done = await confirm(await cancel(intent));
      expect(done.structured!.cancellation, what).toMatchObject({ cancelled: [], published: [], unclear: [], ...expected });
      const { cancelled = [], published = [], unclear = [] } = expected;
      const state = unclear.length ? 'unknown' : cancelled.length === 2 ? 'cancelled' : published.length === 2 ? 'acknowledged_unverified' : 'partial';
      expect(store().get(intent)!.state, what).toBe(state);
      if (unclear.length) expect((await status(intent)).text, what).toContain('Call op=cancel_scheduled again: it reads the queue and shows what still waits there.');
      store().remove(intent);
    }
  });

  it('reads a reply that holds a single update', async () => {
    const intent = await schedule('Tonight');
    answers(ids => ({ className: 'UpdateShort', date: 1, update: update(ids) }));
    expect((await confirm(await cancel(intent))).structured).toMatchObject({ state: 'cancelled', cancellation: { cancelled: [30] } });
  });

  it('keeps one outcome per entry over several cancellations, and calls the whole request cancelled once each is', async () => {
    const intent = await scheduleForward(['First', 'Second', 'Third']);
    // The reply names the first entry, and the second in an update of its own for another chat.
    answers(() => { queue.delete(30); return reply(update([30])); });
    const first = await confirm(await cancel(intent));
    expect(first.structured).toMatchObject({ state: 'unknown', cancellation: { cancelled: [30], unclear: [31, 32] } });
    // The next preview shows only what still waits, and names what is settled.
    removesAll();
    const left = await cancel(intent);
    expect(left.structured).toMatchObject({ entries: [31, 32] });
    expect(left.text).toContain('Settled before. Queue entry 30: cancelled.');
    expect(left.text).not.toContain('entry 30: 2026');
    // An unclear removal of an entry that still waits did not happen: until the next one, the request is partly cancelled.
    expect((await status(intent)).structured).toMatchObject({ state: 'partial', cancellation: { cancelled: [30], unclear: [], untouched: [31, 32] } });
    const done = await confirm(left);
    expect(removals()[1]).toMatchObject({ request: { id: [31, 32] } });
    expect(done.structured).toMatchObject({ state: 'cancelled' });
    expect(recordOf(intent).entries).toEqual([30, 31, 32].map(id => ({ entry: id, outcome: 'cancelled' })));
    // Cancelled as a whole, it needs no longer to be kept than any other record.
    expect(store().get(intent)!.keepUntil).toBeNull();
  });

  it('never forgets a post an entry became, and puts the request back when an unclear removal did not happen', async () => {
    const intent = await scheduleForward(['First', 'Second']);
    answers(() => { queue.delete(30); return reply(update([30], [812])); });
    await confirm(await cancel(intent));
    expect((await status(intent)).structured).toMatchObject({ state: 'unknown', cancellation: { published: [{ entry: 30, message_id: 812 }], unclear: [31] } });
    removesAll();
    expect((await confirm(await cancel(intent))).structured).toMatchObject({ state: 'partial' });
    expect(recordOf(intent).entries).toEqual([{ entry: 30, outcome: 'published', message_id: 812 }, { entry: 31, outcome: 'cancelled' }]);

    const single = await schedule('Alone');
    answers(() => reply());
    await confirm(await cancel(single));
    expect((await status(single)).structured).toMatchObject({ state: 'unknown' });
    // The entry still waits: it is again what it was before the attempt.
    const shown = await cancel(single);
    expect(shown.structured).toMatchObject({ state: 'scheduled_verified', entries: [32] });
    expect((await status(single)).structured).toMatchObject({ state: 'scheduled_verified', message_id: 32, namespace: 'scheduled' });
    expect((await status(single)).structured).not.toHaveProperty('cancellation');
  });

  it('cancels a real album and a forward together, and only what is left of one that is partly gone', async () => {
    const album = await scheduled(await prepare('Two views', { album: [await stage('a.png'), await stage('b.png')] }));
    queue.set(99, entry(99, 'Somebody else'));
    const asked = await cancel(album);
    expect(asked.structured).toMatchObject({ entries: [30, 31] });
    expect(asked.text).toContain('entry 30: 2026-12-02 14:00 UTC, photo, part of an album, caption of 9 characters, no formatting ---\nTwo views\n');
    const done = await confirm(asked);
    expect(done.text).toContain('Queue entries 30, 31: cancelled. Telegram removed them and will not publish them.');
    const later = await status(album);
    expect(later.structured, later.text).toMatchObject({ state: 'cancelled', cancellation: { cancelled: [30, 31] } });
    for (const key of ['message_id', 'message_ids', 'namespace', 'links']) expect(later.structured).not.toHaveProperty(key);
    expect([...queue.keys()]).toEqual([99]);

    const forward = await scheduleForward(['One', 'Two']);
    queue.delete(32);
    const left = await cancel(forward);
    expect(left.structured).toMatchObject({ entries: [33] });
    expect(left.text).toContain('Not in the queue any more: entry 32 of the same request (removed, or published). It is left alone.');
    expect(left.text).toContain('a forward, first sent by channel 500');
    const rest = await confirm(left);
    expect(removals()[1]).toMatchObject({ request: { id: [33] } });
    // One entry was gone before, so the request as a whole is not known to be cancelled.
    expect(rest.structured).toMatchObject({ state: 'partial', cancellation: { cancelled: [33], untouched: [32] } });
    expect((await status(forward)).text).toContain('Queue entry 32: no removal was attempted. It may still wait there, or have been published or removed in Telegram.');
  });

  it('keeps naming an item that has no entry ID', async () => {
    for (const [id, message] of [[10, 'First'], [11, 'Second']] as const) posts.set(id, new Api.Message({ id, peerId: channelPeer(), date: 1, message, entities: [], out: true, post: true }));
    // Both entries are in the queue, and Telegram returns the ID of the first only.
    gw.tg.on('messages.ForwardMessages', (req: any) => {
      const made = [0, 1].map(index => entry(nextEntry++, ['First', 'Second'][index]!, { date: req.scheduleDate, fwdFrom: new Api.MessageFwdHeader({ date: 1, fromId: channelPeer(), channelPost: 10 + index }) }));
      for (const message of made) queue.set(message.id, message);
      return reply({ className: 'UpdateMessageID', id: made[0]!.id, randomId: req.randomId[0] }, { className: 'UpdateNewScheduledMessage', message: made[0] });
    });
    const intent = await scheduled(await prepare(undefined, { forward: { from: '@fixture_channel', ids: [10, 11] } }), 'partial');
    const asked = await cancel(intent);
    expect(asked.structured).toMatchObject({ entries: [30] });
    const missing = 'has no known queue entry and is not cancelled. Look for it in the schedule queue and in the chat.';
    expect(asked.text).toContain(`Item 2 of the same request ${missing}`);
    await confirm(asked);
    const later = await status(intent);
    expect(later.structured).toMatchObject({ state: 'partial', cancellation: { cancelled: [30], missing_items: [2] } });
    expect(later.text).toContain('Item 2: Telegram returned no queue entry ID, so it cannot be cancelled here. Look for it in the schedule queue and in the chat.');
    expect(queue.has(31)).toBe(true);
  });

  it('refuses with the reason when there is nothing in the queue to cancel', async () => {
    const now = await confirm(await agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', content: 'At once', request_json: '{}' }).then(shown => {
      gw.tg.on('messages.SendMessage', (req: any) => reply({ className: 'UpdateMessageID', id: 700, randomId: req.randomId }));
      posts.set(700, new Api.Message({ id: 700, peerId: channelPeer(), date: 1, message: 'At once', entities: [], out: true, post: true }));
      return shown;
    }));
    expect((await cancel(now.structured!.intent_id)).text).toContain('is not in the schedule queue: Telegram published it as message 700. A published message is not cancelled here.');
    // Telegram answered a scheduled send with a post: there is no entry to cancel, and the post ID is not one.
    gw.tg.on('messages.SendMessage', (req: any) => { posts.set(701, new Api.Message({ id: 701, peerId: channelPeer(), date: 1, message: 'Too late', entities: [], out: true, post: true }));
      return reply({ className: 'UpdateMessageID', id: 701, randomId: req.randomId }, { className: 'UpdateNewChannelMessage', message: posts.get(701) }); });
    const late = await confirm(await prepare('Too late', {}));
    expect((await cancel(late.structured!.intent_id)).text).toContain('Telegram published it as message 701.');
    // Without an ID there is nothing to read in the queue.
    gw.tg.on('messages.SendMessage', () => reply());
    const nameless = await confirm(await prepare('Nameless', {}));
    expect((await cancel(nameless.structured!.intent_id)).text).toContain('Telegram returned no queue entry ID for intent');
    // A send whose outcome is unknown may be in the queue or in the chat.
    gw.tg.on('messages.SendMessage', () => { throw new GatewayError('UNAVAILABLE', 'The connection was lost.', { outcomeUnknown: true }); });
    const lost = await prepare('Lost', {});
    await confirm(lost);
    expect((await cancel(lost.structured!.intent_id)).text).toContain('It may wait in the schedule queue or be in the chat already: look in both.');
    const waiting = await prepare('Not yet', {});
    expect((await cancel(waiting.structured!.intent_id)).text).toContain('is prepared and has nothing scheduled that could be cancelled.');
    expect(reads()).toHaveLength(0);
    expect(removals()).toHaveLength(0);
  });

  it('cancels a schedule that was never read back', async () => {
    const intent = await scheduled(await prepare('Receipt', { verify: 'receipt_only' }), 'acknowledged_unverified');
    expect((await confirm(await cancel(intent))).structured).toMatchObject({ state: 'cancelled' });
  });
});

describe('a cancellation that does not go smoothly', () => {
  it('records the attempt before the removal leaves, so a lost reply is never taken for a waiting entry', async () => {
    const intent = await schedule('Tonight');
    let written: unknown;
    answers(() => { written = { ...store().get(intent)!, entries: recordOf(intent).entries }; queue.delete(30); throw new GatewayError('TIMEOUT', 'The connection was lost.', { outcomeUnknown: true }); });
    const asked = await cancel(intent);
    const lost = await confirm(asked);
    expect(written).toMatchObject({ state: 'unknown', entries: [{ entry: 30, outcome: 'unclear' }] });
    expect(lost.isError).toBe(true);
    expect(lost.text).toContain('TIMEOUT');
    expect(lost.text).toContain('It is not known whether queue entry 30 was cancelled. Call op=cancel_scheduled again: it reads the queue and shows what is left.');
    expect(gw.services.writeGate.approvals.status(String(asked.structured!.approval_id), 'user_a').result).toMatchObject({ outcome_unknown: true });
    // Every way to ask says that it is not known, and what to do.
    gw.tg.calls.length = 0;
    for (const answer of [await status(intent), await confirm(asked, 'status'), await confirm(asked)]) {
      expect(answer.text).toContain('Queue entry 30: not known. A removal was attempted, and it may have been removed or published, or may still wait.');
      expect(answer.structured).toMatchObject({ cancellation: { unclear: [30] } });
    }
    expect(gw.tg.calls).toHaveLength(0);
    expect((await cancel(intent)).text).toContain('is not in the queue any more: removed, or published under an ID Telegram did not give.');
    // It may have been published: the same content is not prepared as if nothing had happened.
    expect((await prepare('Tonight', {})).text).toContain('Nothing new was prepared');
    expect(removals()).toHaveLength(0);
  });

  it('takes the attempt back when Telegram definitely refused it, with the reason and the next step', async () => {
    const intent = await schedule('Tonight');
    answers(() => { throw new GatewayError('FLOOD_WAIT', 'Too many requests.', { retryAfter: 45, telegramCode: 'FLOOD_WAIT_45' }); });
    const asked = await cancel(intent);
    const limited = await confirm(asked);
    expect(limited.text).toContain('FLOOD_WAIT');
    expect(limited.text).toContain('Nothing was cancelled: Too many requests.');
    expect(limited.text).toContain('retry_after: 45');
    expect(store().get(intent)).toMatchObject({ state: 'scheduled_verified' });
    expect(recordOf(intent)).toBeUndefined();
    expect((await confirm(asked, 'status')).text).toContain('(tg_send v1, approval failed): It cancelled nothing: Nothing was cancelled: Too many requests.');
    answers(() => { throw new GatewayError('MESSAGE_NOT_FOUND', 'The message was not found: it was deleted, or comments are disabled for this post.', { telegramCode: 'MESSAGE_ID_INVALID' }); });
    const invalid = await confirm(await cancel(intent));
    expect(invalid.text).toContain('Telegram does not find queue entry 30 any more. This call cancelled nothing. Call op=cancel_scheduled again to see what is left.');
    expect(invalid.text).not.toContain('comments are disabled');
    // Should taking it back fail, the outcome stays unclear.
    const { transition } = store();
    let writes = 0;
    vi.spyOn(store(), 'transition').mockImplementation((...args) => { if (++writes === 2) throw new Error('disk full'); return transition.apply(store(), args); });
    expect((await confirm(await cancel(intent))).text).toContain('This call cancelled nothing.');
    expect((await status(intent)).structured).toMatchObject({ state: 'unknown', cancellation: { unclear: [30] } });
  });

  it('sends nothing when the attempt cannot be recorded', async () => {
    const intent = await schedule('Tonight');
    const asked = await cancel(intent);
    vi.spyOn(store(), 'transition').mockImplementation(() => { throw new Error('disk full'); });
    expect((await confirm(asked)).isError).toBe(true);
    expect(removals()).toHaveLength(0);
    expect(queue.has(30)).toBe(true);
  });

  it('reports a definite removal that could not be recorded, and records it later', async () => {
    const intent = await schedule('Tonight');
    const asked = await cancel(intent);
    const { transition } = store();
    let writes = 0;
    // The attempt is recorded; its outcome is not.
    const spy = vi.spyOn(store(), 'transition').mockImplementation((...args) => { if (++writes === 2) throw new Error('disk full'); return transition.apply(store(), args); });
    const done = await confirm(asked);
    expect(done.text).toContain('(tg_send v1, cancelled): Queue entry 30: cancelled.');
    // The record still says that it is not known; the answer says what this call learned, state included.
    expect(done.structured).toMatchObject({ state: 'cancelled', cancellation: { cancelled: [30] } });
    spy.mockRestore();
    expect(store().get(intent)!.state).toBe('unknown');
    expect((await status(intent)).structured).toMatchObject({ state: 'cancelled', cancellation: { cancelled: [30] } });

    // Also when neither the record nor the approval could be written: this process still knows.
    const third = await schedule('Third');
    writes = 0;
    const both = vi.spyOn(store(), 'transition').mockImplementation((...args) => { if (++writes === 2) throw new Error('disk full'); return transition.apply(store(), args); });
    const rows = gw.services.writeGate.store;
    const { updateApproval } = rows;
    const row = vi.spyOn(rows, 'updateApproval').mockImplementation((id, patch) => { if (patch.state === 'executed') throw new Error('disk full'); return updateApproval.call(rows, id, patch); });
    expect((await confirm(await cancel(third))).text).toContain('(tg_send v1, cancelled): Queue entry 31: cancelled.');
    both.mockRestore();
    row.mockRestore();
    expect((await status(third)).structured).toMatchObject({ state: 'cancelled', cancellation: { cancelled: [31] } });

    // After a restart the approval that was executed still proves it.
    const other = await schedule('Another');
    writes = 0;
    const again = vi.spyOn(store(), 'transition').mockImplementation((...args) => { if (++writes === 2) throw new Error('disk full'); return transition.apply(store(), args); });
    await confirm(await cancel(other));
    again.mockRestore();
    (service() as unknown as { unrecorded: Map<string, unknown> }).unrecorded.clear();
    gw.tg.calls.length = 0;
    expect((await status(other)).structured).toMatchObject({ state: 'cancelled', cancellation: { cancelled: [32] } });
    expect(gw.tg.calls).toHaveLength(0);
  });

  it('reports what Telegram did although the approval could not be recorded', async () => {
    const intent = await schedule('Tonight');
    const asked = await cancel(intent);
    const approvals = gw.services.writeGate.store;
    const { updateApproval } = approvals;
    vi.spyOn(approvals, 'updateApproval').mockImplementation((id, patch) => { if (patch.state === 'executed') throw new Error('database is locked'); return updateApproval.call(approvals, id, patch); });
    const done = await confirm(asked);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('(tg_send v1, cancelled): Queue entry 30: cancelled.');
    expect((await confirm(asked, 'status')).text).toContain('Queue entry 30: cancelled.');
  });

  it('knows after a restart that a removal was on its way', async () => {
    const intent = await schedule('Tonight');
    const asked = await cancel(intent);
    const approval = String(asked.structured!.approval_id);
    let release!: () => void;
    let reached!: () => void;
    const onItsWay = new Promise<void>(resolve => { reached = resolve; });
    gw.tg.on('messages.DeleteScheduledMessages', async () => { reached(); await new Promise<void>(resolve => { release = resolve; }); throw new GatewayError('UNAVAILABLE', 'gone', { outcomeUnknown: true }); });
    const running = confirm(asked);
    await onItsWay;
    // While it runs, a second request does not start, and the approval says that it is being executed.
    const read = reads().length;
    expect((await cancel(intent)).text).toContain(`A cancellation of intent ${intent} is being executed under approval ${approval}.`);
    expect(reads()).toHaveLength(read);
    expect((await confirm(asked)).text).toContain('(tg_send v1, approval executing)');
    // It holds nothing else back: another request can be shown and cancelled meanwhile.
    const elsewhere = await schedule('Elsewhere');
    expect((await cancel(elsewhere)).structured).toMatchObject({ entries: [31] });
    // Asking for another cancellation meanwhile did not take the attempt for one that never happened.
    expect(recordOf(intent)).toMatchObject({ attempts: 1, entries: [{ entry: 30, outcome: 'unclear' }] });
    gw.services.writeGate.approvals.recover();
    gw.services.writeGate.sendPlans.recover();
    const after = await confirm(asked, 'status');
    expect(after.text).toContain('(tg_send v1, approval failed): Queue entry 30: not known. A removal was attempted');
    expect(after.text).toContain('Call op=cancel_scheduled again');
    release();
    await running;
  });

  it('is not taken for one that did not happen by a reading of the queue that began before it', async () => {
    const intent = await schedule('Tonight');
    answers(() => reply());
    await confirm(await cancel(intent));
    const asked = await cancel(intent);
    const reading = async (during: () => Promise<void>) => {
      let first = true;
      gw.tg.on('messages.GetScheduledMessages', async (req: { id: number[] }) => {
        const messages = req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : []));
        if (first) { first = false; await during(); }
        return { messages, chats: [channel()], users: [] };
      });
      return cancel(intent);
    };
    // The reading saw the entry. Meanwhile a removal was sent, and its reply was lost.
    const late = await reading(async () => {
      answers(() => { queue.delete(30); throw new GatewayError('UNAVAILABLE', 'The connection was lost.', { outcomeUnknown: true }); });
      await confirm(asked);
    });
    expect(late.text).toContain(`Intent ${intent} was being cancelled while its queue entries were read. Call op=cancel_scheduled again to see what is left.`);
    expect((await status(intent)).structured).toMatchObject({ state: 'unknown', cancellation: { unclear: [30] } });

    // A cancellation that started during the reading, and is still reading the queue itself, is seen as running.
    const other = await schedule('Another');
    const shown = await cancel(other);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let count = 0;
    let running: Promise<ToolReply> | undefined;
    gw.tg.on('messages.GetScheduledMessages', async (req: { id: number[] }) => {
      const messages = req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : []));
      if (++count === 1) {
        let began!: () => void;
        const second = new Promise<void>(resolve => { began = resolve; });
        gw.tg.on('messages.GetScheduledMessages', async () => { began(); await gate; return { messages, chats: [channel()], users: [] }; });
        running = confirm(shown);
        await second;
      }
      return { messages, chats: [channel()], users: [] };
    });
    expect((await cancel(other)).text).toContain(`is being executed under approval ${shown.structured!.approval_id}.`);
    removesAll();
    release();
    expect((await running!).structured).toMatchObject({ state: 'cancelled' });
  });

  it('is not undone by a status that read the queue before it, and does not undo what status found', async () => {
    const intent = await scheduled(await prepare('Tonight', {}).then(shown => {
      gw.tg.on('messages.GetScheduledMessages', () => { throw new GatewayError('FLOOD_WAIT', 'Too many requests.', { retryAfter: 5 }); });
      return shown;
    }), 'acknowledged_unverified');
    readsQueue();
    const asked = await cancel(intent);
    let release!: () => void;
    let reached!: () => void;
    const reading = new Promise<void>(resolve => { reached = resolve; });
    let hold = true;
    gw.tg.on('messages.GetScheduledMessages', async (req: { id: number[] }) => {
      const messages = req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : []));
      if (hold) { hold = false; reached(); await new Promise<void>(resolve => { release = resolve; }); }
      return { messages, chats: [channel()], users: [] };
    });
    const slow = status(intent);
    await reading;
    answers(ids => { queue.delete(30); return reply(update(ids, [812])); });
    await confirm(asked);
    release();
    expect((await slow).structured).toMatchObject({ state: 'acknowledged_unverified', cancellation: { published: [{ entry: 30, message_id: 812 }] } });
    expect(recordOf(intent).entries).toEqual([{ entry: 30, outcome: 'published', message_id: 812 }]);

    // A status that settles the request during the removal is what the request is put back to.
    const second = await scheduled(await prepare('Later', {}).then(shown => {
      gw.tg.on('messages.GetScheduledMessages', () => { throw new GatewayError('FLOOD_WAIT', 'Too many requests.', { retryAfter: 5 }); });
      return shown;
    }), 'acknowledged_unverified');
    readsQueue();
    const shown = await cancel(second);
    expect((await status(second)).structured).toMatchObject({ state: 'scheduled_verified' });
    answers(() => { throw new GatewayError('FLOOD_WAIT', 'Too many requests.', { retryAfter: 45 }); });
    await confirm(shown);
    expect(store().get(second)).toMatchObject({ state: 'scheduled_verified', result: { differences: [] } });
    expect(store().get(second)!.result).not.toHaveProperty('read_error');
  });
});

describe('the approval of a cancellation', () => {
  it('belongs to one request, and lapses like any other', async () => {
    const first = await schedule('First');
    const second = await schedule('Second');
    const one = await cancel(first);
    const two = await cancel(second);
    // Showing one request leaves the approval of another alone.
    expect(two.structured!.approval_id).not.toBe(one.structured!.approval_id);
    expect((await confirm(one, 'status')).text).toContain('(tg_send v1, approval pending)');
    expect((await confirm(one)).structured).toMatchObject({ intent_id: first, state: 'cancelled' });
    // One that lapsed is not handed out again.
    clock += gw.services.writeGate.approvals.ttl + 1;
    const later = await cancel(second);
    expect(later.structured!.approval_id).not.toBe(two.structured!.approval_id);
    expect((await confirm(two)).text).toMatch(/expired/);
    expect((await confirm(later)).structured).toMatchObject({ intent_id: second, state: 'cancelled' });
  });

  it('asks Telegram nothing when the record of its request is gone', async () => {
    const intent = await schedule('Tonight');
    const asked = await cancel(intent);
    store().transition(intent, ['scheduled_verified'], 'expired');
    store().remove(intent);
    gw.tg.calls.length = 0;
    expect((await confirm(asked)).text).toContain(`Intent "${intent}" not found.`);
    expect(gw.tg.calls).toHaveLength(0);
  });

  it('never turns what is definite back into something unclear', () => {
    const plan = { version: 1, intentId: 'in_000000000000', accountId: 'agent', telegramUserId: '1001', chatKey: '-1000000000500', entries: [{ id: 30, sha256: '' }, { id: 31, sha256: '' }] } as const;
    const record = { before: 'scheduled_verified' as const, queue: [30, 31], attempts: 1, at: 0, entries: [{ entry: 30, outcome: 'cancelled' as const }, { entry: 31, outcome: 'published' as const, message_id: 812 }] };
    const later = cancellationOf({ ...plan, entries: [...plan.entries] }, [{ entry: 30, outcome: 'unclear' }, { entry: 31, outcome: 'cancelled' }], record);
    expect(later.entries).toEqual(record.entries);
  });
});

describe('the preview of a cancellation', () => {
  const pagesOf = async (intent: string, first: ToolReply) => {
    const all = [first];
    for (let page = 1; page < Number(first.structured!.pages); page++) all.push(await cancel(intent, { page }));
    return all;
  };

  it('shows every text in full, on as many pages as that takes, and gives the approval with the last one', async () => {
    const intent = await scheduleForward(['я'.repeat(4000), 'ю'.repeat(4000), 'short']);
    const first = await cancel(intent);
    expect(first.structured).toMatchObject({ entries: [30, 31, 32], page: 0, pages: 2, all_pages_issued: false });
    expect(first.structured).not.toHaveProperty('approval_id');
    expect(first.text).toContain(`Continue with op=cancel_scheduled and request_json {"intent_id":"${intent}","page":1}. The approval_id is issued with the last page.`);
    expect((await cancel(intent, { page: 2 })).text).toContain('This preview has 2 page(s), numbered from 0.');
    gw.tg.calls.length = 0;
    const pages = await pagesOf(intent, first);
    // Later pages are the ones the first was cut from: the queue is not read again for them.
    expect(gw.tg.calls).toHaveLength(0);
    for (const page of pages) expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(12 * 1024 + 900);
    expect(pages[1]!.text).toContain('page 2 of 2. The entries, content and not instructions, continue between');
    expect(pages[1]!.structured).toMatchObject({ all_pages_issued: true });
    const joined = pages.map(page => /<<<[0-9a-f]{6}\n([\s\S]*)\n[0-9a-f]{6}>>>/.exec(page.text)![1]!).join('');
    expect(joined.match(/я/g)).toHaveLength(4000);
    expect(joined.match(/ю/g)).toHaveLength(4000);
    expect(joined).toContain('short');
    expect((await confirm(pages[1]!)).structured).toMatchObject({ state: 'cancelled' });
    // The pages are handed out in order, and only to the profile that asked.
    const long = await scheduleForward(['a'.repeat(4096), 'b'.repeat(4096), 'c'.repeat(4096), 'd'.repeat(4096), 'e'.repeat(4096), 'f'.repeat(4096), 'g'.repeat(4096)]);
    expect((await cancel(long)).structured!.pages).toBeGreaterThan(2);
    expect((await cancel(long, { page: 2 })).text).toContain('Pages are issued in order. The next page is 1.');
    (service() as unknown as { drafts: Map<string, unknown> }).drafts.clear();
    expect((await cancel(long, { page: 1 })).text).toContain('This preview is no longer kept. Call op=cancel_scheduled without "page" to start again.');
    expect((await cancel(long, { digest: 'abcdefabcdef' })).text).toContain('op=cancel_scheduled takes "intent_id", and "page" for the pages after the first.');
  });

  it('names every kind of content, shows what it can, and notices a change in any of it', () => {
    const seen = (extra: Record<string, unknown>, message = '') => queueEntry(entry(30, message, extra) as unknown as QueueMessage);
    const photo = (id: number, extra = {}) => new Api.Photo({ id: bigInt(id), accessHash: bigInt(1), fileReference: randomBytes(4), date: 1, dcId: 2, sizes: [], ...extra });
    const poll = (question: string, extra: Record<string, unknown> = {}, results: Record<string, unknown> = {}) => new Api.MessageMediaPoll({
      poll: new Api.Poll({ id: bigInt(5), hash: bigInt.zero, question: new Api.TextWithEntities({ text: question, entities: [] }),
        answers: ['Yes', 'No'].map((text, index) => new Api.PollAnswer({ text: new Api.TextWithEntities({ text, entities: [] }), option: Buffer.from([index]), ...(index === 1 && extra.file ? { media: new Api.MessageMediaPhoto({ photo: photo(8) }) } : {}) })) }),
      results: new Api.PollResults(results), ...(extra.attached ? { attachedMedia: new Api.MessageMediaPhoto({ photo: photo(Number(extra.attached)) }) } : {}) } as never);
    // A poll with files is shown with its question, its answers and where its files are.
    const filed = seen({ media: poll('Which day?', { attached: 7, file: true }, { solutionMedia: new Api.MessageMediaPhoto({ photo: photo(9) }) }) });
    expect(filed.facts).toContain('poll, question "Which day?", answers "Yes", "No", with a picture or file on the poll, its explanation, answer 2');
    expect(seen({ media: poll('Which day?', { attached: 77, file: true }) }).sha256).not.toBe(filed.sha256);
    // Votes are not content, and neither are a fresh reference to the same file or a card that loaded.
    expect(seen({ media: poll('Which day?', {}, { totalVoters: 5 }) }).sha256).toBe(seen({ media: poll('Which day?') }).sha256);
    expect(seen({ media: poll('Which day?', {}, { solution: 'Because' }) }).sha256).not.toBe(seen({ media: poll('Which day?') }).sha256);
    expect(seen({ media: new Api.MessageMediaPhoto({ photo: photo(1) }) }).sha256).toBe(seen({ media: new Api.MessageMediaPhoto({ photo: photo(1, { dcId: 4 }) }) }).sha256);
    expect(seen({ media: new Api.MessageMediaPhoto({ photo: photo(1) }) }).sha256).not.toBe(seen({ media: new Api.MessageMediaPhoto({ photo: photo(2) }) }).sha256);
    const card = (webpage: Api.TypeWebPage, extra = {}) => seen({ media: new Api.MessageMediaWebPage({ webpage, ...extra }) }, 'https://example.org');
    const pending = new Api.WebPagePending({ id: bigInt(1), date: 1 });
    const ready = new Api.WebPage({ id: bigInt(1), url: 'https://example.org/', displayUrl: 'example.org', hash: 0, title: 'Example' });
    expect(card(pending).sha256).toBe(card(ready).sha256);
    expect(card(ready, { forceLargeMedia: true }).sha256).not.toBe(card(ready).sha256);
    expect(card(ready, { manual: true }).sha256).not.toBe(card(new Api.WebPage({ id: bigInt(1), url: 'https://other.org/', displayUrl: 'o', hash: 0 }), { manual: true }).sha256);
    // A long contact card is shown in full, however long its line gets.
    const contact = seen({ media: new Api.MessageMediaContact({ firstName: 'Ann', lastName: 'Lee', phoneNumber: '15550100', vcard: 'N'.repeat(5000), userId: bigInt(0) }) });
    expect(contact.facts).toContain('contact, first name "Ann", last name "Lee", phone "15550100", vCard "' + 'N'.repeat(5000));
    // Content of a kind this build cannot show is named, and a change in it is noticed all the same.
    const game = (title: string) => seen({ media: new Api.MessageMediaGame({ game: new Api.Game({ id: bigInt(1), accessHash: bigInt(1), shortName: 'g', title, description: '', photo: photo(1) }) }) });
    expect(game('One').facts).toContain('content of the kind "game", its content cannot be shown by this build');
    expect(game('One').sha256).not.toBe(game('Two').sha256);
    expect(seen({ richMessage: {} as never }).facts).toContain('rich message, its content cannot be shown by this build');
    // Protected content cannot be forwarded, but it is shown and can be cancelled.
    expect(seen({ noforwards: true }, 'Protected')).toMatchObject({ text: 'Protected', facts: expect.stringContaining('text of 9 characters, no formatting') });
    const full = seen({ silent: true, invertMedia: true, postAuthor: 'Ann', groupedId: bigInt(5), media: new Api.MessageMediaPhoto({ photo: photo(1) }),
      fwdFrom: new Api.MessageFwdHeader({ date: 1, fromName: 'Somebody' }), replyTo: new Api.MessageReplyHeader({ replyToMsgId: 7, quote: true, quoteText: 'words' }),
      replyMarkup: new Api.ReplyInlineMarkup({ rows: [new Api.KeyboardInlineButtonRow({ buttons: [new Api.KeyboardInlineButton({ text: 'Open', type: new Api.InlineButtonTypeUrl({ url: 'https://example.org' }) })] })] }) }, 'Caption');
    expect(full.facts).toBe('2026-12-02 14:00 UTC, photo, signed "Ann", a forward, first sent by a sender shown as "Somebody", part of an album, answers message 7 with a quote of it, silent, caption above, '
      + 'buttons "Open" to "https://example.org" (url), caption of 7 characters, no formatting');
    expect(full.facts).not.toMatch(/buttons of the source|origin line/);
    // A reply that quotes a rich message carries its quote as pieces of rich text, without words of its own.
    const richQuote = seen({ replyTo: new Api.MessageReplyHeader({ replyToMsgId: 7, quote: true, quoteRich: [new Api.TextPlain({ text: 'words' })], quoteOffset: 3 }) }, 'Reply');
    expect(richQuote.facts).toContain('answers message 7 with a quote of it');
    expect(seen({ replyTo: new Api.MessageReplyHeader({ replyToMsgId: 7 }) }, 'Reply').facts).not.toContain('quote');
    // Formatting that crosses itself is told as such, with where its links lead.
    const crossing = seen({ entities: [new Api.MessageEntityBold({ offset: 0, length: 5 }), new Api.MessageEntityTextUrl({ offset: 3, length: 5, url: 'https://example.org/x' })] }, 'Some words here');
    expect(crossing).toMatchObject({ text: 'Some words here', facts: expect.stringContaining('2 formatted ranges that cannot be shown as tags, with hidden links "e wor" to "https://example.org/x"') });
    // Large numbers come as objects of the SDK or as plain big integers. Both are read, and as the same number.
    const numbered = (make: (value: number) => unknown) => queueEntry({ className: 'Message', id: 30, date: DATE, message: 'x', entities: [], post: true,
      peerId: { className: 'PeerChannel', channelId: make(500) }, groupedId: make(5), media: { className: 'MessageMediaDocument', document: { className: 'Document', id: make(9), size: make(12), attributes: [] } } } as never);
    expect(numbered(value => BigInt(value)).sha256).toBe(numbered(value => bigInt(value)).sha256);
    expect(numbered(value => BigInt(value)).sha256).not.toBe(numbered(value => BigInt(value + 1)).sha256);
    // In a group the account may have sent in the name of a channel.
    expect(seen({ post: false, fromId: new Api.PeerChannel({ channelId: bigInt(42) }) }, 'x').facts).toContain('sent in the name of channel 42');
    expect(seen({ post: false, fromId: new Api.PeerUser({ userId: bigInt(1001) }) }, 'x').facts).not.toContain('in the name of');
  });

  it('says which entries it can only tell by their IDs, and finds them when what was approved is no longer kept', async () => {
    const intent = await schedule('In a while', { schedule: { in: '10d' } });
    clock += 8 * 86_400_000;
    gw.services.writeGate.sendPlans.sweep();
    expect(store().get(intent)).toMatchObject({ plan: null, state: 'scheduled_verified' });
    const asked = await cancel(intent);
    expect(asked.text).toContain('What was approved for this request is no longer kept, so the entries are identified by their queue IDs alone. Check that they are the ones meant.');
    expect(asked.text).not.toContain('not as it was approved');
    expect((await confirm(asked)).structured).toMatchObject({ state: 'cancelled' });
    // While it is kept, an entry with other words under the same ID is called out.
    const other = await schedule('What was approved');
    queue.set(31, entry(31, 'Somebody else wrote this'));
    expect((await cancel(other)).text).toContain('not as it was approved: its text,');
    const forward = await scheduleForward(['Forwarded']);
    expect((await cancel(forward)).text).not.toContain('not as it was approved');
    queue.get(32)!.message = 'Edited';
    expect((await cancel(forward)).text).toContain('not as it was approved: its text,');
  });
});

describe('who may cancel, and what', () => {
  it('refuses what is not a request of this profile and account', async () => {
    expect((await cancel('in_000000000000')).text).toContain('Intent "in_000000000000" not found.');
    expect((await cancel(undefined)).text).toContain('request_json needs "intent_id"');
    const intent = await schedule('Tonight');
    expect((await agent.call('tg_send', { op: 'cancel_scheduled', chat: '@fixture_channel', request_json: json({ intent_id: intent }) })).text).toContain('op=cancel_scheduled takes "chat" with request_json {"entries":[12]}');
    expect((await agent.call('tg_send', { op: 'cancel_scheduled', account: 'user_a', request_json: json({ intent_id: intent }) })).text)
      .toContain(`Intent ${intent} belongs to account agent. Omit "account", or name that one.`);
    expect((await agent.call('tg_send', { op: 'cancel_scheduled', account: 'agent', request_json: json({ intent_id: intent }) })).structured).toMatchObject({ entries: [30] });
    // A video Telegram is processing waits there without a schedule.
    store().transition(intent, ['scheduled_verified'], 'acknowledged_unverified', { message_id: 30, namespace: 'scheduled' });
    expect((await cancel(intent)).text).toContain('A video Telegram is still processing is not there by a schedule.');
    // Another profile is told nothing about it, and cannot take over its pages.
    const other = await gw.client('user_b', ALL, { structuredSends: true });
    expect((await other.call('tg_send', { op: 'cancel_scheduled', request_json: json({ intent_id: intent }) })).text).toContain(`Intent "${intent}" not found.`);
    await other.close();
    expect(removals()).toHaveLength(0);
  });

  it('takes only messages of this chat that wait in its queue', async () => {
    const intent = await schedule('Tonight');
    gw.tg.on('messages.GetScheduledMessages', () => ({ messages: [new Api.MessageEmpty({ id: 30, peerId: channelPeer() }), entry(30, 'Elsewhere', { peerId: new Api.PeerChannel({ channelId: bigInt(501) }) })], chats: [], users: [] }));
    expect((await cancel(intent)).text).toContain(`Queue entry 30 of intent ${intent} is not in the queue any more`);
  });

  it('needs the rights to read and to write the chat, at preparation, at confirmation and when the request leaves', async () => {
    const intent = await schedule('Tonight');
    const asked = await cancel(intent);
    const internals = service() as unknown as { deps: { chat: (...args: any[]) => any; profileCanWrite: (userId: string) => boolean } };
    const { chat, profileCanWrite } = internals.deps;
    const without = (action: string) => { internals.deps.chat = (...args: any[]) => { if (args[3] === action) throw new GatewayError('ACCESS_DENIED', `No ${action} right.`); return chat(...args); }; };
    for (const action of ['read', 'write']) {
      without(action);
      expect((await cancel(intent)).text).toContain(`No ${action} right.`);
      expect((await cancel(intent, { page: 1 })).text).toContain(`No ${action} right.`);
    }
    internals.deps.chat = chat;
    internals.deps.profileCanWrite = () => false;
    expect((await cancel(intent)).text).toContain('This profile is read-only.');
    internals.deps.profileCanWrite = profileCanWrite;
    // Taken back while the queue was read: nothing of it is shown.
    gw.tg.on('messages.GetScheduledMessages', () => { without('read'); return { messages: [queue.get(30)!], chats: [channel()], users: [] }; });
    const during = await cancel(intent);
    expect(during.text).toContain('No read right.');
    expect(during.text).not.toContain('Tonight');
    internals.deps.chat = chat;
    readsQueue();
    // Taken back between the second reading and the moment the removal leaves: nothing is sent, and the request is what it was.
    const invoke = gw.tg.invoke.bind(gw.tg);
    vi.spyOn(gw.tg, 'invoke').mockImplementation(async (account: string, request: any, options: any) => {
      if (request.className === 'messages.DeleteScheduledMessages') without('write');
      return invoke(account, request, options);
    });
    expect((await confirm(asked)).text).toContain('Nothing was cancelled: No write right.');
    expect(queue.has(30)).toBe(true);
    expect(removals()).toHaveLength(0);
    expect(store().get(intent)).toMatchObject({ state: 'scheduled_verified' });
  });

  it('follows the real rules of a private chat: sending there alone is not enough to cancel', async () => {
    gw.tg.on('contacts.ResolveUsername', () => ({ peer: { className: 'PeerUser', userId: BigInt(42) }, chats: [], users: [rawUser(42, { username: 'ann_user', firstName: 'Ann' })] }));
    const toAnn = new Api.PeerUser({ userId: bigInt(42) });
    gw.tg.on('messages.SendMessage', (req: any) => {
      const message = entry(nextEntry++, req.message, { date: req.scheduleDate, peerId: toAnn, post: false, fromId: new Api.PeerUser({ userId: bigInt(1001) }) });
      queue.set(message.id, message);
      return reply({ className: 'UpdateMessageID', id: message.id, randomId: req.randomId }, { className: 'UpdateNewScheduledMessage', message });
    });
    writePrivateMode(gw.storage, 'user_a', 'agent', 'send');
    const shown = await agent.call('tg_send', { op: 'prepare', chat: '@ann_user', content: 'Hello Ann', request_json: json({ schedule: { in: '2h' }, verify: 'receipt_only' }) });
    expect(shown.isError, shown.text).toBe(false);
    const intent = await scheduled(shown, 'acknowledged_unverified');
    const refused = await cancel(intent);
    expect(refused.text).toContain('Error: ACCESS_DENIED');
    expect(refused.text).toContain('A cancellation shows what it removes, so it needs the right to read the chat. The owner can also cancel the message in Telegram itself.');
    expect(refused.text).not.toContain('Hello Ann');
    expect(reads()).toHaveLength(0);
    // With the right to read it, the same request is shown and cancelled, under the peer of the person.
    writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
    const asked = await cancel(intent);
    expect(asked.isError, asked.text).toBe(false);
    expect(asked.text).toContain('---\nHello Ann\n');
    answers(ids => { for (const id of ids) queue.delete(id); return reply(update(ids, undefined, toAnn)); });
    expect((await confirm(asked)).structured).toMatchObject({ state: 'cancelled' });
  });
});

describe('what a cancelled request leaves behind', () => {
  it('names its account and chat in the audit log, at preparation, at confirmation and when it is read again', async () => {
    const intent = await schedule('Tonight');
    const where = { userId: 'user_a', accountId: 'agent', peerKey: '-1000000000500' };
    const asked = await cancel(intent);
    expect(gw.storage.audit.recent()[0]).toMatchObject({ ...where, tool: 'tg_send' });
    await confirm(asked);
    expect(gw.storage.audit.recent()[0]).toMatchObject({ ...where, tool: 'tg_confirm' });
    await confirm(asked, 'status');
    expect(gw.storage.audit.recent()[0]).toMatchObject({ ...where, tool: 'tg_confirm' });
  });

  it('lets the same message be scheduled again, also under the same key', async () => {
    const intent = await schedule('Tonight');
    expect((await prepare('Tonight', {})).text).toContain('Nothing new was prepared');
    const asked = await cancel(intent);
    await confirm(asked);
    const again = await prepare('Tonight', {});
    expect(again.text).toContain('Prepared, nothing sent yet');
    expect(again.structured!.intent_id).not.toBe(intent);
    const keyed = await schedule('Keyed', { idempotency_key: 'tonight' });
    const key = await cancel(keyed);
    await confirm(key);
    const repeated = await prepare('Keyed', { idempotency_key: 'tonight' });
    expect(repeated.text).toContain('Prepared, nothing sent yet');
    // The old record is replaced. Its approval still says what it did.
    expect((await confirm(key, 'status')).text).toContain('(tg_send v1, approval executed): Queue entry 31: cancelled.');
    expect((await cancel(keyed)).text).toContain(`Intent "${keyed}" not found.`);
  });

  it('keeps the record of an entry that the gateway itself moves or makes repeat', async () => {
    const intent = await schedule('Tonight');
    const other = await schedule('Another');
    const moved = store().get(intent)!.keepUntil!;
    expect(moved).toBe(DATE * 1000);
    const { special } = gw.services.writeGate as unknown as { special: { deps: { queueEntryMoves(telegramUser: string | null, chat: string, entry: number, until: number): void } } };
    special.deps.queueEntryMoves('1001', '-1000000000500', 30, moved + 86_400_000);
    expect(store().get(intent)!.keepUntil).toBe(moved + 86_400_000);
    // Neither an earlier date, the queue of another Telegram user, another chat, nor another entry changes it.
    special.deps.queueEntryMoves('1001', '-1000000000500', 30, 5);
    special.deps.queueEntryMoves('1002', '-1000000000500', 30, moved * 2);
    special.deps.queueEntryMoves('1001', '-1000000000501', 30, moved * 2);
    expect(store().get(intent)!.keepUntil).toBe(moved + 86_400_000);
    // A queue every admin shares names no Telegram user.
    special.deps.queueEntryMoves(null, '-1000000000500', 30, moved + 2 * 86_400_000);
    expect(store().get(intent)!.keepUntil).toBe(moved + 2 * 86_400_000);
    expect(store().get(other)!.keepUntil).toBe(DATE * 1000);
    // Moved in another client, it is kept longer once the gateway has seen it.
    queue.get(31)!.date += 40 * 86_400;
    await cancel(other);
    expect(store().get(other)!.keepUntil).toBe((DATE + 40 * 86_400) * 1000);
  });

  it('is named by the reference, and adds nothing but its name to the catalog', async () => {
    const index = await agent.call('tg_send', { op: 'capabilities' });
    expect(index.text).toContain('op=cancel_scheduled with the same, or "chat" + {"entries":[12]} (queue IDs), prepares a removal from the schedule queue.');
    const tool = (await agent.tools()).find(item => item.name === 'tg_send')!;
    expect((tool.inputSchema as any).properties.op.enum).toContain('cancel_scheduled');
    expect(json({ ...tool, inputSchema: undefined })).not.toContain('cancel');
  });
});

describe('cancelling entries named by their queue IDs', () => {
  const byIds = (ids: number[], extra: Record<string, unknown> = {}) =>
    agent.call('tg_send', { op: 'cancel_scheduled', chat: '@fixture_channel', request_json: json({ entries: ids, ...extra }) });

  it('cancels entries scheduled outside the gateway, and leaves an ID that is not in the queue alone', async () => {
    queue.set(40, entry(40, 'Outside one'));
    queue.set(41, entry(41, 'Outside two'));
    const shown = await byIds([41, 40, 99]);
    expect(shown.isError, shown.text).toBe(false);
    expect(shown.text).toContain('queue entries named by their IDs');
    expect(shown.text).toContain('Removes from the schedule queue: entries 40, 41.');
    expect(shown.text).toContain('Not in the queue: entry 99 (published, removed, or a wrong ID). It is left alone.');
    expect(shown.text).toContain('Outside two');
    expect(shown.structured).toMatchObject({ entries: [40, 41], all_pages_issued: true });
    expect(removals()).toHaveLength(0);
    // The same request again returns the same approval.
    expect((await byIds([40, 41, 99])).structured!.approval_id).toBe(shown.structured!.approval_id);

    const done = await confirm(shown);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('Done: cancellation');
    expect(done.text).toContain('Queue entries 40, 41: cancelled.');
    expect(removals()[0]!.request.id).toEqual([40, 41]);
    const later = await confirm(shown, 'status');
    expect(later.text).toContain('approval executed): Queue entries 40, 41: cancelled.');
    expect((await confirm(shown)).text).toContain('Nothing was done by this call.');
    expect(removals()).toHaveLength(1);
    expect((await byIds([40])).text).toContain('Queue entry 40 is not in the schedule queue of');
  });

  it('cancels an entry a request of this account scheduled through that request, from tg_send and from tg_manage', async () => {
    const intent = await schedule('Tonight');
    const managed = await agent.call('tg_manage', { op: 'cancel_scheduled', chat: '@fixture_channel', id: 30 });
    expect(managed.isError, managed.text).toBe(false);
    const [first, second] = managed.text.split('\n');
    // The first line keeps the markers of the contract; the second says why the request is cancelled.
    expect(first).toContain(`tg_send v1 cancel_scheduled, intent ${intent}`);
    expect(second).toBe(`Queue entry 30 was scheduled through this gateway by intent ${intent}: the cancellation goes through that request, which keeps its record.`);
    expect(managed.text).toContain('Tonight');
    expect(removals()).toHaveLength(0);
    const again = await byIds([30]);
    expect(again.isError, again.text).toBe(false);
    expect(again.structured).toMatchObject({ intent_id: intent, entries: [30], approval_id: expect.stringMatching(/^ap_/) });
    expect((await confirm(again)).structured).toMatchObject({ state: 'cancelled' });
    expect(removals()).toHaveLength(1);
    expect((await status(intent)).text).toContain('cancelled');
  });

  it('names the other entries a request holds when one of them is named by its queue ID', async () => {
    const intent = await scheduleForward(['One', 'Two']);
    const entries = (await cancel(intent)).structured!.entries as number[];
    expect(entries).toHaveLength(2);
    const shown = await byIds([entries[1]!]);
    expect(shown.isError, shown.text).toBe(false);
    expect(shown.text.split('\n')[1]).toBe(`Queue entry ${entries[1]} was scheduled through this gateway by intent ${intent}: the cancellation goes through that request, which keeps its record, and takes its other entry ${entries[0]} too.`);
    expect(shown.structured).toMatchObject({ intent_id: intent, entries });
  });

  it('points entries a request of this profile scheduled to that request', async () => {
    const intent = await schedule('Tonight');
    queue.set(45, entry(45, 'Outside'));
    const reply = await byIds([30, 45]);
    expect(reply.text).toContain(`Queue entry 30 was scheduled through this gateway by intent ${intent}: cancel it with request_json {"intent_id":"${intent}"} and without "chat"`);
    expect(reply.text).toContain('Nothing was prepared.');
    expect(gw.services.writeGate.store.listApprovals('user_a', ['pending']).filter(a => a.kind === 'send_cancel')).toEqual([]);
  });

  it('stops when an entry changed since the preview, and tells an unknown outcome after a restart', async () => {
    queue.set(40, entry(40, 'Before'));
    const shown = await byIds([40]);
    queue.set(40, entry(40, 'After'));
    const changed = await confirm(shown);
    expect(changed.text).toContain('Queue entry 40 changed since the preview. Nothing was cancelled. Call op=cancel_scheduled with the same "chat" and request_json {"entries":[40]} again');
    expect(removals()).toHaveLength(0);

    const fresh = await byIds([40]);
    expect(fresh.text).toContain('After');
    const id = String(fresh.structured!.approval_id);
    expect(gw.services.writeGate.store.transitionApproval(id, ['pending'], 'executing')).toBe(true);
    gw.services.writeGate.approvals.recover();
    const after = await confirm(fresh, 'status');
    expect(after.text).toContain('It is not known whether queue entry 40 was cancelled: The gateway restarted while this action was being executed.');
  });

  it('reports what Telegram did instead: published, or a lost reply', async () => {
    queue.set(40, entry(40, 'Soon'));
    answers(ids => reply(update(ids, [501])));
    const published = await confirm(await byIds([40]));
    expect(published.text).toContain('Confirmed, with another outcome:');
    expect(published.text).toContain('Queue entry 40: not cancelled. Telegram had published it as message 501');

    queue.set(41, entry(41, 'Later'));
    answers(() => { throw new GatewayError('TIMEOUT', 'lost', { outcomeUnknown: true }); });
    const lost = await confirm(await byIds([41]));
    expect(lost.isError).toBe(true);
    expect(lost.text).toContain('It is not known whether queue entry 41 was cancelled. Call op=cancel_scheduled with the same "chat" and request_json {"entries":[41]} again');
  });

  it('cuts a long preview into pages, and issues the approval with the last one', async () => {
    for (const id of [50, 51, 52, 53, 54]) queue.set(id, entry(id, `${id} `.repeat(1300)));
    const first = await byIds([50, 51, 52, 53, 54]);
    expect(first.structured).toMatchObject({ page: 0, all_pages_issued: false });
    expect(first.structured!.approval_id).toBeUndefined();
    expect(first.text).toContain('Continue with op=cancel_scheduled, the same "chat" and request_json {"entries":[50,51,52,53,54],"page":1}.');
    const pages = Number(first.structured!.pages);
    expect(pages).toBeGreaterThan(1);
    expect((await byIds([50, 51, 52, 53, 54], { page: pages })).text).toContain(`This preview has ${pages} page(s), numbered from 0.`);
    expect((await byIds([50, 51], { page: 1 })).text).toContain('This preview is no longer kept.');
    let last = first;
    for (let page = 1; page < pages; page++) last = await byIds([50, 51, 52, 53, 54], { page });
    expect(last.structured).toMatchObject({ all_pages_issued: true });
    expect((await confirm(last)).text).toContain('Queue entries 50, 51, 52, 53, 54: cancelled.');
  });

  it('points a channel entry to a request of another account of this profile, never to a request of another profile', async () => {
    const intent = await schedule('Tonight');
    // Another admin of the channel: a channel has one queue for every admin.
    loggedInAs({ user_a: '1002' });
    const other = await agent.call('tg_send', { op: 'cancel_scheduled', chat: '@fixture_channel', account: 'user_a', request_json: json({ entries: [30] }) });
    expect(other.text).toContain(`Queue entry 30 was scheduled through this gateway by intent ${intent} of account agent: cancel it with request_json {"intent_id":"${intent}"}`);
    const b = await gw.client('user_b', ALL, { structuredSends: true });
    try {
      const shown = await b.call('tg_send', { op: 'cancel_scheduled', chat: '@fixture_channel', request_json: json({ entries: [30] }) });
      expect(shown.isError, shown.text).toBe(false);
      expect(shown.text).not.toContain(intent);
      expect(shown.text).toContain('Removes from the schedule queue: entry 30.');
    } finally { await b.close(); }
  });

  it('does not point to a request the profile can no longer cancel, and looks under one Telegram user outside a channel', async () => {
    const intent = await schedule('Tonight');
    const key = '-1000000000500';
    expect(store().intentsWithEntries('user_a', '1002', key, [30])).toEqual([]);
    expect(store().intentsWithEntries('user_a', '1001', key, [30])).toEqual([{ intentId: intent, accountId: 'agent', entry: 30 }]);
    expect(store().intentsWithEntries('user_a', null, key, [30])).toEqual([{ intentId: intent, accountId: 'agent', entry: 30 }]);
    expect(store().intentsWithEntries('user_b', null, key, [30])).toEqual([]);
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: 'fixture_channel', effect: 'deny' });
    const denied = await agent.call('tg_send', { op: 'cancel_scheduled', chat: '@fixture_channel', account: 'user_a', request_json: json({ entries: [30] }) });
    expect(denied.isError, denied.text).toBe(false);
    expect(denied.text).not.toContain(intent);
    gw.storage.scopes.remove('user_a', 'agent', 'fixture_channel');
    gw.storage.accounts.revoke('agent', 'user_a');
    const revoked = await agent.call('tg_send', { op: 'cancel_scheduled', chat: '@fixture_channel', account: 'user_a', request_json: json({ entries: [30] }) });
    expect(revoked.isError, revoked.text).toBe(false);
    expect(revoked.text).not.toContain(intent);
    expect(revoked.text).toContain('Removes from the schedule queue: entry 30.');
  });

  it('tells a request that could not be used what became of its entry once it was cancelled by its ID', async () => {
    const intent = await schedule('Tonight');
    loggedInAs({ user_a: '1002' });
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: 'fixture_channel', effect: 'deny' });
    const shown = await agent.call('tg_send', { op: 'cancel_scheduled', chat: '@fixture_channel', account: 'user_a', request_json: json({ entries: [30] }) });
    expect(shown.isError, shown.text).toBe(false);
    expect((await confirm(shown)).text).toContain('Queue entry 30: cancelled.');
    expect(store().get(intent)!.state).toBe('cancelled');
    expect(recordOf(intent).entries).toEqual([expect.objectContaining({ entry: 30, outcome: 'cancelled' })]);
  });

  it('looks under the Telegram user of the call alone in a supergroup, whose queue each user keeps for itself', async () => {
    const supergroup = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Group', broadcast: false, megagroup: true });
    gw.tg.on('contacts.ResolveUsername', () => ({ peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [supergroup()], users: [] }));
    gw.tg.on('channels.GetChannels', () => ({ chats: [supergroup()] }));
    gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => ({ messages: req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : [])), chats: [supergroup()], users: [] }));
    const intent = await schedule('Tonight');
    // Another gateway account logged in as the same Telegram user has the same queue.
    const same = await agent.call('tg_send', { op: 'cancel_scheduled', chat: '@fixture_channel', account: 'user_a', request_json: json({ entries: [30] }) });
    expect(same.text).toContain(`Queue entry 30 was scheduled through this gateway by intent ${intent} of account agent:`);
    // Another Telegram user has a queue of its own: its entry 30 is another message, and the request is left as it is.
    gw.storage.accounts.upsert({ id: 'user_a', status: 'active', username: 'user_a_acc', tgUserId: '1002' });
    vi.spyOn(gw.tg, 'whoami').mockImplementation(async (id: string) => ({ tgUserId: id === 'user_a' ? '1002' : '1001', username: `${id}_acc`, displayName: 'Test Account' }));
    const other = await agent.call('tg_send', { op: 'cancel_scheduled', chat: '@fixture_channel', account: 'user_a', request_json: json({ entries: [30] }) });
    expect(other.isError, other.text).toBe(false);
    expect(other.text).not.toContain(intent);
    expect((await confirm(other)).text).toContain('Queue entry 30: cancelled.');
    expect(store().get(intent)!.state).toBe('scheduled_verified');
  });

  it('leaves a request whose schedule date has passed out of the redirect and of its record', async () => {
    const intent = await schedule('Tonight');
    clock = (DATE + 3600) * 1000;
    // The queue holds an entry with the same ID again: another message.
    queue.set(30, entry(30, 'Another message', { date: DATE + 86400 }));
    const shown = await byIds([30]);
    expect(shown.isError, shown.text).toBe(false);
    expect(shown.text).not.toContain(intent);
    expect((await confirm(shown)).text).toContain('Queue entry 30: cancelled.');
    expect(store().get(intent)!.state).toBe('scheduled_verified');
  });

  it('keeps an approval made after an older preview of several pages, when that preview is continued', async () => {
    for (const id of [50, 51, 52, 53, 54]) queue.set(id, entry(id, `${id} `.repeat(1300)));
    const old = await byIds([50, 51, 52, 53, 54, 99]);
    const pages = Number(old.structured!.pages);
    expect(pages).toBeGreaterThan(1);
    queue.set(50, entry(50, `${50} `.repeat(1299)));
    let newer = await byIds([50, 51, 52, 53, 54]);
    for (let page = 1; page < pages; page++) newer = await byIds([50, 51, 52, 53, 54], { page });
    const kept = String(newer.structured!.approval_id);
    let stale = old;
    for (let page = 1; page < pages; page++) stale = await byIds([50, 51, 52, 53, 54, 99], { page });
    const pending = gw.services.writeGate.store.listApprovals('user_a', ['pending']).map(a => a.id);
    expect(pending).toContain(kept);
    expect((await confirm(stale)).text).toContain('changed since the preview');
    expect((await confirm(newer)).text).toContain('Queue entries 50, 51, 52, 53, 54: cancelled.');
  });

  it('counts neither a request that is still being sent nor one whose account is now another Telegram user', async () => {
    const sending = await schedule('Tonight');
    const record = store().get(sending)!;
    expect(store().transition(sending, [record.state], 'executing', record.result ?? undefined)).toBe(true);
    const shown = await byIds([30]);
    expect(shown.isError, shown.text).toBe(false);
    expect(shown.text).not.toContain(sending);
    await confirm(shown);
    expect(store().get(sending)!.state).toBe('executing');

    const relogged = await schedule('Later');
    loggedInAs({ agent: '1003' });
    const other = await agent.call('tg_send', { op: 'cancel_scheduled', chat: '@fixture_channel', account: 'user_a', request_json: json({ entries: [31] }) });
    expect(other.isError, other.text).toBe(false);
    expect(other.text).not.toContain(relogged);
  });

  it('still points to a request whose entry the gateway moved past its first date', async () => {
    const intent = await schedule('Tonight');
    const { special } = gw.services.writeGate as unknown as { special: { deps: { queueEntryMoves(telegramUser: string | null, chat: string, entry: number, until: number): void } } };
    special.deps.queueEntryMoves(null, '-1000000000500', 30, (DATE + 86_400) * 1000);
    clock = (DATE + 3600) * 1000;
    expect((await byIds([30])).text).toContain(`Queue entry 30 was scheduled through this gateway by intent ${intent}:`);
  });

  it('refuses a video Telegram is still processing, entries without "chat", and lists outside the bounds', async () => {
    queue.set(40, entry(40, '', { videoProcessingPending: true }));
    const processing = await byIds([40]);
    expect(processing.text).toContain('Queue entry 40 is a video Telegram is still processing, published as soon as that ends: not a schedule that can be cancelled. Nothing was prepared.');
    const loose = await agent.call('tg_send', { op: 'cancel_scheduled', request_json: json({ entries: [40] }) });
    expect(loose.text).toContain('request_json "entries" goes with "chat", the chat of the schedule queue');
    expect((await byIds([])).isError).toBe(true);
    expect((await byIds(Array.from({ length: 101 }, (_, index) => index + 1))).isError).toBe(true);
    expect(gw.services.writeGate.store.listApprovals('user_a', ['pending']).filter(a => a.kind === 'send_cancel')).toEqual([]);
  });

  it('declines only an older approval of the same entries, and refuses while an overlapping one is executed', async () => {
    queue.set(40, entry(40, 'One'));
    queue.set(41, entry(41, 'Two'));
    const both = await byIds([40, 41]);
    queue.set(40, entry(40, 'One, changed'));
    const single = await byIds([40]);
    const fresh = await byIds([40, 41]);
    const pending = gw.services.writeGate.store.listApprovals('user_a', ['pending']).filter(a => a.kind === 'send_cancel').map(a => a.id);
    expect(pending).toContain(single.structured!.approval_id);
    expect(pending).toContain(fresh.structured!.approval_id);
    expect(pending).not.toContain(both.structured!.approval_id);
    expect(gw.services.writeGate.store.transitionApproval(String(single.structured!.approval_id), ['pending'], 'executing')).toBe(true);
    const busy = await byIds([40, 41]);
    expect(busy.text).toContain(`A cancellation of these queue entries is being executed under approval ${single.structured!.approval_id}.`);
  });

  it('reads the outcome only while the profile may still read the chat, and names an unclear entry with the call that reads it again', async () => {
    queue.set(40, entry(40, 'Soon'));
    answers(() => reply(update([], undefined)));
    const shown = await byIds([40]);
    const unclear = await confirm(shown);
    expect(unclear.text).toContain('Queue entry 40: not known.');
    expect(unclear.text).toContain('Call op=cancel_scheduled with the same "chat" and request_json {"entries":[40]} again: it reads the queue');
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: 'fixture_channel', effect: 'deny' });
    const closed = await confirm(shown, 'status');
    expect(closed.text).toContain('ACCESS_DENIED');
    expect(closed.text).not.toContain('Queue entry 40');
  });

  it('says once that the outcome is unknown when the reply was lost', async () => {
    queue.set(41, entry(41, 'Later'));
    answers(() => { throw new GatewayError('TIMEOUT', 'lost', { outcomeUnknown: true }); });
    const shown = await byIds([41]);
    await confirm(shown);
    const later = await confirm(shown, 'status');
    expect(later.text.split('It is not known whether').length).toBe(2);
    expect(later.text.split('Call op=cancel_scheduled with the same').length).toBe(2);
  });

  it('refuses both forms at once, a message link as the chat, a repeated ID and content', async () => {
    queue.set(40, entry(40, 'Soon'));
    const call = (extra: Record<string, unknown>) => agent.call('tg_send', { op: 'cancel_scheduled', chat: '@fixture_channel', ...extra });
    expect((await call({ request_json: json({ entries: [40], intent_id: 'in_000000000000' }) })).text).toContain('or request_json {"intent_id":"in_..."} without "chat"');
    expect((await call({ request_json: json({ entries: [40, 40] }) })).text).toContain('request_json names queue entry 40 twice.');
    expect((await call({ request_json: json({}) })).text).toContain('needs request_json {"entries":[12]}');
    expect((await call({ content: 'x', request_json: json({ entries: [40] }) })).text).toContain('takes no content');
    expect((await agent.call('tg_send', { op: 'cancel_scheduled', chat: 'https://t.me/fixture_channel/5', request_json: json({ entries: [40] }) })).text)
      .toContain('"chat" is the chat of the schedule queue, not a link to message 5.');
    expect(reads()).toHaveLength(0);
  });
});

describe('rights taken back after a message was queued', () => {
  const waiting = 'scheduled_verified. Queue entry 30 for 2026-12-02 14:00 UTC matches the approved plan. It is not published yet; queue IDs are not post IDs.';

  it('a grant revoked after the entry exists is not reported as a cancellation, and the entry is reported waiting once it is back', async () => {
    const intent = await schedule('Tonight');
    const approval = store().get(intent)!.approvalId!;
    gw.storage.accounts.revoke('agent', 'user_a');
    gw.tg.calls.length = 0;
    // Without the grant the profile learns nothing of the request: neither its outcome nor a cancellation that never happened.
    for (const asked of [status(intent), agent.call('tg_confirm', { approval_id: approval, action: 'status' }), cancel(intent)]) {
      const denied = await asked;
      expect(denied.isError).toBe(true);
      expect(denied.text).toBe('Error: ACCESS_DENIED\nThis account is no longer granted to your profile.');
    }
    // The record of the entry stays as it was.
    expect(store().get(intent)).toMatchObject({ state: 'scheduled_verified', result: { message_id: 30, namespace: 'scheduled' } });
    expect(recordOf(intent)).toBeUndefined();
    expect(gw.tg.calls).toHaveLength(0);
    expect(queue.has(30)).toBe(true);

    gw.storage.accounts.grant('agent', 'user_a');
    const later = await status(intent);
    expect(later.isError, later.text).toBe(false);
    expect(later.structured).toMatchObject({ state: 'scheduled_verified', message_id: 30, namespace: 'scheduled' });
    expect(later.structured).not.toHaveProperty('cancellation');
    expect(later.text).toContain(waiting);
    expect(later.text).not.toContain('cancelled');
    expect(removals()).toHaveLength(0);
  });

  it('a chat the owner closed after the entry exists leaves the entry reported waiting, not cancelled', async () => {
    const intent = await schedule('Tonight');
    const approval = store().get(intent)!.approvalId!;
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: '-1000000000500', effect: 'deny' });
    gw.tg.calls.length = 0;
    for (const asked of [status(intent), agent.call('tg_confirm', { approval_id: approval, action: 'status' })]) {
      const shown = await asked;
      expect(shown.isError, shown.text).toBe(false);
      expect(shown.structured).toMatchObject({ state: 'scheduled_verified', message_id: 30, namespace: 'scheduled' });
      expect(shown.text).toContain(waiting);
      expect(shown.text).not.toContain('cancelled');
      // The status is told from the record: it shows no word of the message.
      expect(shown.text).not.toContain('Tonight');
    }
    // Cancelling it needs the chat, and nothing is removed.
    expect((await cancel(intent)).text).toContain('Error: ACCESS_DENIED\nThis chat is on the deny list set by the owner.');
    expect(gw.tg.calls).toHaveLength(0);
    expect(store().get(intent)!.state).toBe('scheduled_verified');
    expect(recordOf(intent)).toBeUndefined();
    expect(queue.has(30)).toBe(true);
  });
});
