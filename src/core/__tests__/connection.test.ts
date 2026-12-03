import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Api } from 'teleproto';
import bigInt from 'big-integer';
import { AuthKey } from 'teleproto/crypto/AuthKey';
import { MTProtoSender, UpdateConnectionState, type RequestState } from 'teleproto/network';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addUser } from '../../cli/admin.js';
import { createRuntime, type Runtime } from '../../runtime.js';
import { buildServices } from '../../services/index.js';
import { createMcpServer } from '../../mcp/server.js';
import { SqliteStorage } from '../../storage/sqlite.js';
import { defaultClientFactory } from '../clientPool.js';
import { seal } from '../crypto.js';
import { createLogger } from '../log.js';

const log = createLogger('connection-test', { level: 'silent' });
const account = 'fixture_account';
const secret = 'synthetic-test-secret';
let home: string;
let storage: SqliteStorage;
const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
  vi.useFakeTimers();
  home = mkdtempSync(join(tmpdir(), 'tg-connection-'));
  storage = new SqliteStorage({ path: ':memory:' });
  storage.accounts.upsert({ id: account });
  storage.sessions.put(account, seal('SYNTHETIC_SESSION', secret));
  addUser(storage, { id: 'fixture_user', accounts: [account] });
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  storage.close();
  rmSync(home, { recursive: true, force: true });
  vi.useRealTimers();
});

/** Real pinned teleproto session state machine, with every socket replaced by memory. */
async function harness() {
  const network = { online: true, failures: 0, dials: 0, sends: 0 };
  // The session talks to its connection only through these members: it dials, writes packets, waits for
  // packets and closes. Packets are accepted and never answered, so a sent request stays pending.
  class FakeConnection {
    readonly socket = { lastDataAt: 0 };
    private open = false;
    private wake: (() => void) | undefined;
    async connect() {
      network.dials++;
      if (!network.online || network.failures-- > 0) throw new Error('ENETUNREACH: synthetic network outage');
      this.open = true;
    }
    async disconnect() { this.open = false; this.wake?.(); }
    async send(_data: Buffer) {
      if (!this.open) throw new Error('ENOTCONN: synthetic connection closed');
      network.sends++;
    }
    recv(): Promise<Buffer> {
      return new Promise((_resolve, reject) => {
        if (!this.open) return reject(new Error('ENOTCONN: synthetic connection closed'));
        this.wake = () => reject(new Error('ECONNRESET: synthetic connection closed'));
      });
    }
    clone() { return new FakeConnection(); }
    toString() { return 'synthetic-network-no-sockets'; }
  }

  const client = defaultClientFactory({ session: '', apiId: 12345, apiHash: 'a'.repeat(32), log });
  const key = new AuthKey();
  await key.setKey(Buffer.alloc(256, 7));
  // The options the client gives its own main session, without the reconnect probe (getMe and a catch-up).
  const sender = new MTProtoSender(key, {
    logger: client._log, dcId: 2, client, isMainSender: true,
    retries: client._connectionRetries, reconnectRetries: client._reconnectRetries,
    autoReconnect: client._autoReconnect, connectTimeout: client._timeout, securityChecks: true,
    updateCallback: (_client, update) => client.updateManager.receive(update),
    lifecycleCallback: event => client._handleConnectionLifecycle(event),
    nextConnection: () => new FakeConnection() as never,
  });
  client._sender = sender;
  client._connectedDeferred.resolve();
  const connect = vi.spyOn(client, 'connect').mockImplementation(async () => sender.connect(new FakeConnection() as never, false));
  const getMe = vi.spyOn(client, 'getMe').mockImplementation(async () => {
    client._selfInputPeer = new Api.InputPeerUser({ userId: bigInt(123), accessHash: bigInt.zero });
    return new Api.User({ id: bigInt(123), username: account, firstName: 'Fixture' });
  });
  const destroy = vi.spyOn(client, 'destroy');
  const factory = vi.fn(() => client);
  const exit = vi.fn();
  const runtime = createRuntime({
    home, dbPath: ':memory:', filesDir: join(home, 'files'), host: '127.0.0.1', port: 0,
    toolsets: ['core'], apiId: 12345, apiHash: 'a'.repeat(32), writeLimits: {},
  }, { storage, clientFactory: factory, sessionSecret: secret, exit, fatalGraceMs: 10, log, limiter: { minIntervalMs: 0 } });
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await runtime.close(); } };
  cleanups.push(close);
  // Requests the session queued, in order, to find a write on the wire.
  const queued: RequestState[] = [];
  const enqueue = sender.addStateToQueue.bind(sender);
  vi.spyOn(sender, 'addStateToQueue').mockImplementation(state => { queued.push(state); enqueue(state); });
  // Service messages the session queued itself, such as an acknowledgement or a dropped answer.
  const service: RequestState[] = [];
  const queue = (sender as unknown as { queue: { pushService(state: RequestState): void; requeue(states: RequestState[]): void } }).queue;
  const push = queue.pushService.bind(queue);
  vi.spyOn(queue, 'pushService').mockImplementation(state => { service.push(state); push(state); });
  // Requests the session put back to be sent again, which never passes addStateToQueue.
  const requeued: RequestState[] = [];
  const requeue = queue.requeue.bind(queue);
  vi.spyOn(queue, 'requeue').mockImplementation(states => { requeued.push(...states); requeue(states); });
  return { network, client, sender, connect, getMe, destroy, factory, exit, runtime, close, queued, service, requeued };
}

/** Advances fake time in small steps until the condition holds, so pacing details do not matter. */
async function until(condition: () => boolean, limitMs = 120_000): Promise<void> {
  for (let spent = 0; !condition(); spent += 100) {
    if (spent >= limitMs) throw new Error('condition not reached in synthetic time');
    await vi.advanceTimersByTimeAsync(100);
  }
}

/** The class of a request, inside the layer and connection wrappers the session adds to its first one. */
function classOf(state: RequestState): string | undefined {
  let request = state.request as { className?: string; query?: unknown };
  while (request.query && typeof request.query === 'object') request = request.query as typeof request;
  return request.className;
}

/** The request of this class once the session wrote it and waits for its answer. */
function sent(h: Awaited<ReturnType<typeof harness>>, className: string): RequestState {
  const state = h.queued.find(item => classOf(item) === className);
  if (!state?.msgId || !h.sender.pending.get(state.msgId)) throw new Error(`${className} was not sent`);
  return state;
}

async function statusClient(runtime: Runtime) {
  const services = buildServices(runtime);
  const { server } = createMcpServer({ services, principal: services.access.principalOf('fixture_user'), toolsets: ['core'], version: 'test', log });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const sdk = new Client({ name: 'status-test', version: '1' });
  await server.connect(b);
  await sdk.connect(a);
  cleanups.push(async () => { await sdk.close(); await server.close(); });
  return async () => {
    const reply = await sdk.callTool({ name: 'tg_status', arguments: {} });
    return (reply.content as Array<{ type: string; text?: string }>).map(block => block.text ?? '').join('\n');
  };
}

describe('network loss and supervisor recovery', () => {
  it('checks the bound identity inside the account lane immediately before dispatch', async () => {
    const h = await harness();
    await h.runtime.pool.getClient(account);
    let release!: () => void;
    const held = h.runtime.tg.withClient(account, 'hold lane', () => new Promise<void>(resolve => { release = resolve; }));
    await vi.advanceTimersByTimeAsync(0);
    const invoke = vi.spyOn(h.client, 'invoke');
    const rejected = expect(h.runtime.tg.invoke(account, new Api.messages.EditMessage({
      peer: new Api.InputPeerSelf(), id: 4, message: 'Synthetic fixture',
    }), { write: true, singleAttempt: true, expectedTelegramUserId: '123' })).rejects.toMatchObject({ code: 'EDIT_CONFLICT', outcomeUnknown: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.runtime.tg.laneStatus(account).queued).toBe(1);
    const identity = vi.spyOn(h.runtime.pool, 'identity').mockReturnValue({ tgUserId: '456', username: null, displayName: null });
    release();
    await vi.advanceTimersByTimeAsync(0);
    await held;
    await rejected;
    expect(identity).toHaveBeenCalledWith(account, h.client);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('cancels a sent conditional edit when the connection drops, so the reconnect does not send it again', async () => {
    const h = await harness();
    await h.runtime.pool.getClient(account);
    const edit = h.runtime.tg.invoke(account, new Api.messages.EditMessage({
      peer: new Api.InputPeerSelf(), id: 4, message: 'Synthetic fixture',
    }), { write: true, singleAttempt: true });
    const rejected = expect(edit).rejects.toMatchObject({ outcomeUnknown: true });
    await until(() => h.queued.some(state => state.msgId && h.sender.pending.get(state.msgId)));
    const write = sent(h, 'messages.EditMessage');
    h.sender.reconnect();
    await rejected;
    await until(() => h.sender.lifecycle === 'connected');
    expect(write.cancelled).toBe(true);
    expect(h.sender.pending.get(write.msgId!)).toBeUndefined();
    expect((h.sender as unknown as { queue: { requests: RequestState[] } }).queue.requests).not.toContain(write);
    // Telegram is asked to drop the answer; the edit itself is queued once and never again.
    expect(h.queued.filter(state => state === write)).toHaveLength(1);
    expect(h.requeued).not.toContain(write);
    expect(h.service.some(state => classOf(state) === 'RpcDropAnswer' && (state.request as { reqMsgId?: unknown }).reqMsgId === write.msgId)).toBe(true);
  });

  it('ends a write sent once when the server starts a new session, while an ordinary read is sent again', async () => {
    const h = await harness();
    await h.runtime.pool.getClient(account);
    const edit = h.runtime.tg.invoke(account, new Api.messages.EditMessage({
      peer: new Api.InputPeerSelf(), id: 4, message: 'Synthetic fixture',
    }), { write: true, singleAttempt: true });
    const rejected = expect(edit).rejects.toMatchObject({ code: 'UNAVAILABLE', outcomeUnknown: true });
    await until(() => h.queued.some(state => state.msgId && h.sender.pending.get(state.msgId)));
    // The first request of the session carries the layer and connection wrappers.
    const write = sent(h, 'messages.EditMessage');
    expect(write.request.className).toBe('InvokeWithLayer');
    // An ordinary request waiting for its answer at the same time, outside the account lane.
    void h.client.invoke(new Api.help.GetConfig()).catch(() => undefined);
    await until(() => h.queued.some(state => classOf(state) === 'help.GetConfig' && state.msgId !== undefined && h.sender.pending.get(state.msgId) !== undefined));
    const read = sent(h, 'help.GetConfig');
    // The server lost the old session: both requests were sent before the new one began.
    const firstMsgId = bigInt.max(write.containerId ?? write.msgId!, read.containerId ?? read.msgId!).add(4);
    (h.sender as unknown as { router: { newSession(created: Api.NewSessionCreated): void } }).router
      .newSession(new Api.NewSessionCreated({ firstMsgId, uniqueId: bigInt(77), serverSalt: bigInt(5) }));
    expect(h.requeued).toContain(read);
    expect(h.requeued).not.toContain(write);
    await rejected;
    expect(h.sender.pending.get(write.msgId!)).toBeUndefined();
    expect(h.queued.filter(state => state === write)).toHaveLength(1);
    expect(h.exit).not.toHaveBeenCalled();
  });
  it('reports lazy, connecting, connected and reconnecting states without status RPCs', async () => {
    const h = await harness();
    const status = await statusClient(h.runtime);
    expect(await status()).toContain('connection: not connected (lazy');
    expect(h.factory).not.toHaveBeenCalled();
    const ready = h.runtime.pool.getClient(account);
    expect(h.runtime.pool.connectionState(account)).toBe('connecting');
    await ready;
    expect(await status()).toContain('session active | connection: connected');
    h.network.failures = 2;
    h.sender.reconnect();
    await until(() => h.sender.lifecycle === 'reconnecting');
    expect(await status()).toContain('connection: reconnecting');
    await until(() => h.sender.lifecycle === 'connected');
    expect(h.network.dials).toBe(4);
    expect(await status()).toContain('connection: connected');
    expect(h.getMe).toHaveBeenCalledTimes(1);
    expect(h.factory).toHaveBeenCalledTimes(1);
    expect(h.exit).not.toHaveBeenCalled();
  });

  it('restarts after exhausted background retries even with no tool call pending', async () => {
    const h = await harness();
    const status = await statusClient(h.runtime);
    await h.runtime.pool.getClient(account);
    h.network.online = false;
    h.sender.reconnect();
    await until(() => h.exit.mock.calls.length > 0);
    expect(h.sender.lifecycle).toBe('dead');
    // One dial before the loss, then the five reconnect attempts the client factory allows.
    expect(h.network.dials).toBe(6);
    expect(h.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(await status()).toContain('session active | connection: gateway restart required');
    h.network.online = true;
    await expect(h.runtime.pool.getClient(account)).rejects.toMatchObject({ code: 'UNAVAILABLE', outcomeUnknown: false });
    expect(h.connect).toHaveBeenCalledTimes(1);
    expect(h.factory).toHaveBeenCalledTimes(1);
    expect(h.exit).toHaveBeenCalledTimes(1);

    // Model a supervisor restart: close the old owner before creating a new one.
    await h.close();
    expect(h.destroy).toHaveBeenCalledTimes(1);
    const next = await harness();
    await next.runtime.pool.getClient(account);
    expect(next.runtime.pool.connectionState(account)).toBe('connected');
    expect(next.network.dials).toBe(1);
    expect(next.exit).not.toHaveBeenCalled();
  });

  it('preserves an unknown in-flight write outcome and never replays it after network loss', async () => {
    const h = await harness();
    await h.runtime.pool.getClient(account);
    const invoke = vi.spyOn(h.client, 'invoke');
    const write = h.runtime.tg.invoke(account, new Api.messages.SendMessage({ peer: new Api.InputPeerSelf(), message: 'Synthetic fixture', randomId: bigInt.one }), { write: true });
    const failed = expect(write).rejects.toMatchObject({ code: 'UNAVAILABLE', outcomeUnknown: true });
    // The fake transport accepts the write; its reply stays pending.
    await until(() => h.queued.some(state => state.msgId && h.sender.pending.get(state.msgId)));
    expect(h.sender.hasPendingWork).toBe(true);
    const wire = sent(h, 'messages.SendMessage');
    const queued = h.runtime.tg.invoke(account, new Api.messages.SendMessage({ peer: new Api.InputPeerSelf(), message: 'Never dispatched', randomId: bigInt(2) }), { write: true });
    const notSent = expect(queued).rejects.toMatchObject({ code: 'UNAVAILABLE', outcomeUnknown: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.runtime.tg.laneStatus(account).queued).toBe(1);
    h.network.online = false;
    const sends = h.network.sends;
    h.sender.reconnect();
    await until(() => h.exit.mock.calls.length > 0);
    await failed;
    await notSent;
    h.network.online = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(h.queued.filter(state => state === wire)).toHaveLength(1);
    // Nothing reached the network after the loss: the write was not sent a second time.
    expect(h.network.sends).toBe(sends);
    expect(h.exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('does not restart during ordinary shutdown or an authorization-key recovery event', async () => {
    const h = await harness();
    await h.runtime.pool.getClient(account);
    // teleproto also emits broken before it drops an authorization key the server does not know.
    h.client.updateManager.receive(new UpdateConnectionState(UpdateConnectionState.broken));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.runtime.pool.connectionState(account)).toBe('connected');
    await h.close();
    await vi.advanceTimersByTimeAsync(100);
    expect(h.exit).not.toHaveBeenCalled();
  });

  it('detects a terminal sender on reuse even if its failure event was missed', async () => {
    const h = await harness();
    await h.runtime.pool.getClient(account);
    await h.client.disconnect();
    expect(h.runtime.pool.connectionState(account)).toBe('restart_required');
    await expect(h.runtime.pool.getClient(account)).rejects.toMatchObject({ code: 'UNAVAILABLE', outcomeUnknown: false });
    await vi.advanceTimersByTimeAsync(20);
    expect(h.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(h.factory).toHaveBeenCalledTimes(1);
  });

  it('preserves an authoritative Telegram rejection instead of making its outcome unknown', async () => {
    const h = await harness();
    await h.runtime.pool.getClient(account);
    vi.spyOn(h.client, 'invoke').mockImplementationOnce(async () => {
      await h.client.disconnect();
      throw new Error('CHAT_WRITE_FORBIDDEN');
    });
    await expect(h.runtime.tg.invoke(account, new Api.help.GetConfig(), { write: true })).rejects.toMatchObject({ code: 'WRITE_FORBIDDEN', outcomeUnknown: false });
  });
});
