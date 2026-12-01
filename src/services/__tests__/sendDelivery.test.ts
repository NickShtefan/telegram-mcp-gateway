import bigInt from 'big-integer';
import { Api, type TelegramClient } from 'teleproto';
import { RPCMessageToError } from 'teleproto/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addUser } from '../../cli/admin.js';
import type { ClientPool } from '../../core/clientPool.js';
import { AccountLimiter } from '../../core/limiter.js';
import { createLogger } from '../../core/log.js';
import { TgGateway } from '../../core/tg.js';
import { SqliteStorage } from '../../storage/sqlite.js';
import { SendStore, type IntentRecord } from '../../writegate/sendStore.js';
import { WriteStore } from '../../writegate/store.js';
import type { HistoryService } from '../history.js';
import { SendService } from '../send.js';
import { planDigest, type TextPlan } from '../sendPayload.js';
import type { WriteService } from '../write.js';

/**
 * The send executor on the real account lane: the limiter, its deadline and the single-attempt
 * invoke decide which failures are definite and which leave the outcome open. Only the network
 * client is a double.
 */
const GROUP = '-1000000000600';
const silent = createLogger('test', { level: 'silent' });
const plan: TextPlan = { contract: 1, kind: 'text', account: 'agent', telegram_user_id: '1001', chat: GROUP, text: 'Delivered once', entities: [],
  link_preview: null, reply_to: null, topic: null, silent: false, clear_draft: false, schedule_at: null, verify: 'required', max_stars: 0 };

let storage: SqliteStorage;
let store: SendStore;
let journal: WriteStore;
let send: SendService;
let onFatal: ReturnType<typeof vi.fn<(reason: string) => void>>;
let invoke: ReturnType<typeof vi.fn<(...args: any[]) => any>>;
let client: { connected: boolean; invoke: unknown; onReconnecting(cb: () => void): () => void; onDisconnect(cb: () => void): () => void };
let reconnecting: Array<() => void>;
let delivered: Api.Message | null;

function accepted(request: Api.messages.SendMessage) {
  delivered = new Api.Message({ id: 55, peerId: new Api.PeerChannel({ channelId: bigInt(600) }), date: 1, message: request.message, out: true,
    fromId: new Api.PeerUser({ userId: bigInt(1001) }) });
  return { className: 'Updates', chats: [], users: [], updates: [{ className: 'UpdateMessageID', id: 55, randomId: request.randomId }, { className: 'UpdateNewChannelMessage', message: delivered }] };
}

beforeEach(() => {
  storage = new SqliteStorage({ path: ':memory:' });
  addUser(storage, { id: 'user_a', accounts: ['agent'] });
  storage.entities.putMany([{ accountId: 'agent', peerKey: GROUP, kind: 'channel', accessHash: '77', username: 'fixture_group', title: 'Group', meta: { megagroup: true } }]);
  store = new SendStore(storage);
  journal = new WriteStore(storage);
  onFatal = vi.fn<(reason: string) => void>();
  reconnecting = [];
  delivered = null;
  invoke = vi.fn<(...args: any[]) => any>(async (request: Api.messages.SendMessage) => accepted(request));
  client = { connected: true, invoke, onReconnecting: cb => { reconnecting.push(cb); return () => undefined; }, onDisconnect: () => () => undefined };
  const pool = { getClient: async () => client as unknown as TelegramClient, identity: () => ({ tgUserId: '1001', username: 'agent_acc', displayName: 'Agent' }),
    markUnauthorized: async () => undefined, restartIfDisconnected: () => false } as unknown as ClientPool;
  const limiter = new AccountLimiter({ onFatal, log: silent, minIntervalMs: 0, defaultDeadlineMs: 80 });
  const tg = new TgGateway({ pool, limiter, entities: storage.entities, log: silent });
  send = new SendService({
    tg, store, journal, now: () => Date.now(), minLeadSeconds: 30, log: silent, profileCanWrite: () => true, mentionUser: () => null,
    chat: (_user, account, key) => storage.entities.get(account, key)!,
    write: { assertCanMessage: () => undefined, contentLimits: async () => ({ length: 4096 }), checkOutgoingEntities: async () => undefined } as unknown as WriteService,
    history: { byIds: async () => ({ messages: [], raw: delivered ? [delivered] : [], total: 0, nextOffsetId: null }) } as unknown as HistoryService,
  });
});

afterEach(() => storage.close());

function claimed(): IntentRecord {
  const intent = store.create({ id: 'in_0123456789ab', userId: 'user_a', accountId: 'agent', telegramUserId: '1001', chatKey: GROUP, kind: 'text', contract: 1,
    digest: planDigest(plan), requestDigest: 'r'.repeat(64), idemKey: 'k1:test', idemAuto: true, expiresAt: Date.now() + 60_000,
    plan: plan as unknown as Record<string, unknown>, preview: ['preview'], randomIds: [['123456789']] });
  store.transition(intent.id, ['prepared'], 'executing');
  return intent;
}
const rpc = (errorCode: number, errorMessage: string) => RPCMessageToError({ errorCode, errorMessage } as never, { className: 'messages.SendMessage' } as never);
const step = () => store.steps('in_0123456789ab')[0]!;

describe('send executor on the real account lane', () => {
  it('submits once with the journaled request ID and no SDK retries, then verifies', async () => {
    const outcome = await send.execute(claimed(), plan);
    expect(outcome).toMatchObject({ state: 'verified', result: { message_id: 55, namespace: 'published', differences: [] } });
    expect(invoke).toHaveBeenCalledTimes(1);
    const [request, , options] = invoke.mock.calls[0]!;
    expect(String(request.randomId)).toBe('123456789');
    expect(options).toMatchObject({ maxRetryCount: 0 });
    expect(step()).toMatchObject({ state: 'verified', messageId: 55 });
    expect(journal.writesSince('agent', 'send', 0)).toBe(1);
  });

  it.each([
    ['a refusal by Telegram', () => { throw rpc(403, 'CHAT_WRITE_FORBIDDEN'); }, 'not_sent'],
    ['a rate limit, which is never waited out or retried', () => { throw rpc(420, 'FLOOD_WAIT_30'); }, 'not_sent'],
    ['slow mode in the chat', () => { throw rpc(420, 'SLOWMODE_WAIT_15'); }, 'not_sent'],
    ['a server error after the request left', () => { throw rpc(500, 'INTERNAL'); }, 'unknown'],
    ['a transport error', () => { throw new Error('socket hang up'); }, 'unknown'],
    ['a duplicate request ID without the message', () => { throw rpc(400, 'RANDOM_ID_DUPLICATE'); }, 'unknown'],
  ])('%s is %s', async (_name, behave, state) => {
    invoke.mockImplementation(async () => behave());
    const outcome = await send.execute(claimed(), plan);
    expect(outcome.state).toBe(state);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(step().state).toBe(state);
    expect(onFatal).not.toHaveBeenCalled();
    // A possibly delivered message counts against the daily limits; a refused one does not.
    expect(journal.writesSince('agent', 'send', 0)).toBe(state === 'unknown' ? 1 : 0);
  });

  it('carries retry_after of a rate limit into the refusal', async () => {
    invoke.mockImplementation(async () => { throw rpc(420, 'FLOOD_WAIT_30'); });
    const outcome = await send.execute(claimed(), plan);
    expect(outcome.error).toMatchObject({ code: 'FLOOD_WAIT', retryAfter: 30 });
    expect(outcome.result).toMatchObject({ code: 'FLOOD_WAIT', retry_after: 30 });
  });

  it('a connection that is not ready refuses before anything is submitted', async () => {
    client.connected = false;
    const outcome = await send.execute(claimed(), plan);
    expect(outcome.state).toBe('not_sent');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('a reconnect while the request is in flight leaves the outcome unknown', async () => {
    invoke.mockImplementation((_request: unknown, _dc: unknown, options: { abortSignal: AbortSignal }) => new Promise((_resolve, reject) => {
      options.abortSignal.addEventListener('abort', () => reject(options.abortSignal.reason));
      setTimeout(() => reconnecting.forEach(cb => cb()), 5);
    }));
    const outcome = await send.execute(claimed(), plan);
    expect(outcome.state).toBe('unknown');
    expect(step().state).toBe('unknown');
  });

  it('a request that never returns hits the lane deadline: unknown, and the process is asked to restart', async () => {
    invoke.mockImplementation(() => new Promise(() => undefined));
    const outcome = await send.execute(claimed(), plan);
    expect(outcome.state).toBe('unknown');
    expect(onFatal).toHaveBeenCalledTimes(1);
    expect(step().state).toBe('unknown');
  });

  it('a grant revoked while the request waits in the lane stops it before submission', async () => {
    let allowed = true;
    const service = new SendService({ ...(send as unknown as { deps: ConstructorParameters<typeof SendService>[0] }).deps, profileCanWrite: () => allowed });
    const intent = claimed();
    invoke.mockImplementation(async (request: Api.messages.SendMessage) => accepted(request));
    // Preflight passes, then the grant goes away before the lane admits the request.
    const original = store.updateStep.bind(store);
    vi.spyOn(store, 'updateStep').mockImplementation((id, s, member, patch) => { if (patch.state === 'submitting') allowed = false; original(id, s, member, patch); });
    const outcome = await service.execute(intent, plan);
    expect(outcome).toMatchObject({ state: 'not_sent', result: { code: 'ACCESS_DENIED' } });
    expect(invoke).not.toHaveBeenCalled();
  });
});
