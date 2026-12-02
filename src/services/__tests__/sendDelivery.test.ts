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
import { planDigest, type AlbumPlan, type MediaPlan, type TextPlan } from '../sendPayload.js';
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
    tg, store, journal, now: () => Date.now(), minLeadSeconds: 30, log: silent, profileCanWrite: () => true, mentionUser: () => null, assets: undefined as never, direct: undefined as never,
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

  it('a send that follows an upload waits for the next minute of a full queue instead of discarding the transfer', async () => {
    vi.useFakeTimers();
    try {
      const bytes = 4 * 512 * 1024;
      const media: MediaPlan = { ...(({ link_preview: _card, ...rest }) => rest)(plan), kind: 'media', verify: 'receipt_only', caption_above: false,
        media: { asset: 'as_0123456789ab', sha256: 'a'.repeat(64), bytes, filename: 'archive.bin', as: 'document', mime: 'application/octet-stream',
          width: null, height: null, duration: null, spoiler: false, title: null, performer: null, ttl_seconds: null } };
      const deps = (send as unknown as { deps: ConstructorParameters<typeof SendService>[0] }).deps;
      const pool = { getClient: async () => client as unknown as TelegramClient, identity: () => ({ tgUserId: '1001', username: 'agent_acc', displayName: 'Agent' }),
        markUnauthorized: async () => undefined, restartIfDisconnected: () => false } as unknown as ClientPool;
      // Four calls a minute and no reserve: the four parts of the file fill the minute exactly.
      const limiter = new AccountLimiter({ onFatal, log: silent, minIntervalMs: 0, perMinute: 4, interactiveReserve: 0 });
      const service = new SendService({ ...deps, tg: new TgGateway({ pool, limiter, entities: storage.entities, log: silent }),
        write: { ...deps.write, mediaLimits: async () => ({ caption: 1024, parts: 4000, premium: false }) } as unknown as WriteService,
        assets: { resolve: () => [{ sha256: media.media.sha256, bytes }],
          openForSend: async () => ({ read: async (offset: number, length: number) => Buffer.alloc(Math.min(length, bytes - offset)), verify: () => undefined, close: async () => undefined }),
        } as unknown as ConstructorParameters<typeof SendService>[0]['assets'] });
      invoke.mockImplementation(async (request: { className: string; randomId: unknown }) => (request.className === 'upload.SaveFilePart' ? true
        : { className: 'Updates', chats: [], users: [], updates: [{ className: 'UpdateMessageID', id: 56, randomId: request.randomId }] }));
      const intent = store.create({ id: 'in_abcdef012345', userId: 'user_a', accountId: 'agent', telegramUserId: '1001', chatKey: GROUP, kind: 'media', contract: 1,
        digest: planDigest(media), requestDigest: 'm'.repeat(64), idemKey: 'k1:media', idemAuto: true, expiresAt: Date.now() + 600_000,
        plan: media as unknown as Record<string, unknown>, preview: ['preview'], randomIds: [['987654321']] });
      store.transition(intent.id, ['prepared'], 'executing');

      const running = service.execute(intent, media);
      await vi.advanceTimersByTimeAsync(30_000);
      // The file is up and the minute is used: the send request is still waiting, not refused.
      expect(invoke.mock.calls.map(call => call[0].className)).toEqual(Array(4).fill('upload.SaveFilePart'));
      expect(store.steps(intent.id)[0]!.state).toBe('submitting');
      await vi.advanceTimersByTimeAsync(31_000);
      const outcome = await running;
      expect(outcome).toMatchObject({ state: 'acknowledged_unverified', result: { message_id: 56, reason: 'receipt_only' } });
      expect(invoke.mock.calls.map(call => call[0].className).filter(name => name === 'messages.SendMedia')).toHaveLength(1);
      expect(onFatal).not.toHaveBeenCalled();

      // With the queue's own reserve (a fifth of the minute) the parts of a file never use the last calls,
      // so the send follows the upload at once and an agent call still gets through.
      invoke.mockClear();
      const reserved = new AccountLimiter({ onFatal, log: silent, minIntervalMs: 0, perMinute: 5 });
      const gateway = new TgGateway({ pool, limiter: reserved, entities: storage.entities, log: silent });
      const second = new SendService({ ...(service as unknown as { deps: ConstructorParameters<typeof SendService>[0] }).deps, tg: gateway });
      const next = store.create({ id: 'in_abcdef012346', userId: 'user_a', accountId: 'agent', telegramUserId: '1001', chatKey: GROUP, kind: 'media', contract: 1,
        digest: planDigest(media), requestDigest: 'n'.repeat(64), idemKey: 'k1:media2', idemAuto: true, expiresAt: Date.now() + 600_000,
        plan: media as unknown as Record<string, unknown>, preview: ['preview'], randomIds: [['987654322']] });
      store.transition(next.id, ['prepared'], 'executing');
      const sending = second.execute(next, media);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await sending).toMatchObject({ state: 'acknowledged_unverified' });
      expect(invoke.mock.calls.map(call => call[0].className)).toEqual([...Array(4).fill('upload.SaveFilePart'), 'messages.SendMedia']);
      expect(reserved.status('agent').callsInWindow).toBe(5);
    } finally {
      vi.useRealTimers();
    }
  });
  it('sends an album as one request on the account lane: every file uploaded and stored first, one request ID per item, no retry', async () => {
    const { link_preview: _card, text: _text, entities: _entities, ...shared } = plan;
    const file = (asset: string, filename: string): AlbumPlan['items'][number] => ({ text: '', entities: [], media: { asset, sha256: 'a'.repeat(64), bytes: 1000, filename,
      as: 'document', mime: 'application/octet-stream', width: null, height: null, duration: null, spoiler: false, title: null, performer: null, ttl_seconds: null } });
    const album: AlbumPlan = { ...shared, kind: 'album', verify: 'receipt_only', caption_above: false, items: [file('as_0123456789ab', 'one.bin'), file('as_ba9876543210', 'two.bin')] };
    const deps = (send as unknown as { deps: ConstructorParameters<typeof SendService>[0] }).deps;
    const service = new SendService({ ...deps,
      write: { ...deps.write, mediaLimits: async () => ({ caption: 1024, parts: 4000, premium: false }) } as unknown as WriteService,
      assets: { resolve: () => album.items.map(item => ({ sha256: item.media.sha256, bytes: item.media.bytes })),
        openForSend: async () => ({ read: async (offset: number, length: number) => Buffer.alloc(Math.min(length, 1000 - offset)), verify: () => undefined, close: async () => undefined }),
      } as unknown as ConstructorParameters<typeof SendService>[0]['assets'] });
    let kept = 0;
    invoke.mockImplementation(async (request: any) => {
      if (request.className === 'upload.SaveFilePart') return true;
      if (request.className === 'messages.UploadMedia') {
        return new Api.MessageMediaDocument({ document: new Api.Document({ id: bigInt(900 + kept++), accessHash: bigInt(1), fileReference: Buffer.from('r'), date: 1, dcId: 2,
          mimeType: 'application/octet-stream', size: bigInt(1000), attributes: [] }) });
      }
      return { className: 'Updates', chats: [], users: [], updates: request.multiMedia.map((single: { randomId: unknown }, index: number) => ({ className: 'UpdateMessageID', id: 70 + index, randomId: single.randomId })) };
    });
    const intent = store.create({ id: 'in_a1b2c3d4e5f6', userId: 'user_a', accountId: 'agent', telegramUserId: '1001', chatKey: GROUP, kind: 'album', contract: 1,
      digest: planDigest(album), requestDigest: 'a'.repeat(64), idemKey: 'k1:album', idemAuto: true, expiresAt: Date.now() + 60_000,
      plan: album as unknown as Record<string, unknown>, preview: ['preview'], randomIds: [['111', '222']] });
    store.transition(intent.id, ['prepared'], 'executing');

    const outcome = await service.execute(intent, album);
    expect(outcome).toMatchObject({ state: 'acknowledged_unverified', result: { message_id: 70, message_ids: [70, 71], reason: 'receipt_only' } });
    expect(invoke.mock.calls.map(call => call[0].className)).toEqual(['upload.SaveFilePart', 'messages.UploadMedia', 'upload.SaveFilePart', 'messages.UploadMedia', 'messages.SendMultiMedia']);
    const [request, , options] = invoke.mock.calls[4]!;
    expect(request.multiMedia.map((single: { randomId: { toString(): string } }) => single.randomId.toString())).toEqual(['111', '222']);
    expect(request.multiMedia.map((single: { media: { id: { id: { toString(): string } } } }) => single.media.id.id.toString())).toEqual(['900', '901']);
    // The album request is submitted once; the store requests before it may be retried by the lane because they send nothing.
    expect(options).toMatchObject({ maxRetryCount: 0 });
    expect(invoke.mock.calls[1]![2]).not.toMatchObject({ maxRetryCount: 0 });
    expect(store.steps(intent.id).map(step => [step.state, step.messageId])).toEqual([['acknowledged', 70], ['acknowledged', 71]]);
    expect(journal.writesSince('agent', 'send', 0)).toBe(2);

    // A refusal of the album request is definite for every item and counts nothing.
    invoke.mockImplementation(async (request: any) => {
      if (request.className === 'messages.SendMultiMedia') throw rpc(403, 'CHAT_WRITE_FORBIDDEN');
      if (request.className === 'upload.SaveFilePart') return true;
      return new Api.MessageMediaDocument({ document: new Api.Document({ id: bigInt(950), accessHash: bigInt(1), fileReference: Buffer.from('r'), date: 1, dcId: 2,
        mimeType: 'application/octet-stream', size: bigInt(1000), attributes: [] }) });
    });
    const second = store.create({ id: 'in_a1b2c3d4e5f7', userId: 'user_a', accountId: 'agent', telegramUserId: '1001', chatKey: GROUP, kind: 'album', contract: 1,
      digest: planDigest(album), requestDigest: 'b'.repeat(64), idemKey: 'k1:album2', idemAuto: true, expiresAt: Date.now() + 60_000,
      plan: album as unknown as Record<string, unknown>, preview: ['preview'], randomIds: [['333', '444']] });
    store.transition(second.id, ['prepared'], 'executing');
    expect((await service.execute(second, album)).state).toBe('not_sent');
    expect(store.steps(second.id).map(step => step.state)).toEqual(['not_sent', 'not_sent']);
    expect(journal.writesSince('agent', 'send', 0)).toBe(2);
    expect(onFatal).not.toHaveBeenCalled();
  });
});
