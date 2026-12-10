import { beforeEach, describe, expect, it } from 'vitest';
import { addUser } from '../../cli/admin.js';
import { NAMESPACE_MS, namespaceOf, retainedSince } from '../../services/sendPayload.js';
import { SqliteStorage } from '../../storage/sqlite.js';
import { SendStore, type IntentState } from '../sendStore.js';

const START = Date.UTC(2026, 11, 3, 12, 0, 0);
const CHAT = '-1000000000500';
/** Far past both key namespaces of START. */
const LATER = START + 3 * NAMESPACE_MS;

let clock: number;
let store: SendStore;
let serial: number;

beforeEach(() => {
  clock = START;
  serial = 0;
  const storage = new SqliteStorage({ path: ':memory:' });
  addUser(storage, { id: 'user_a', accounts: ['agent'] });
  store = new SendStore(storage, () => clock);
});

/** A record of one message, settled in `state`, under a client key unless one is generated from the content. */
function record(state: IntentState, options: { kind?: string; key?: string; digest?: string; members?: number } = {}): string {
  const id = `intent-${++serial}`;
  const key = options.key ?? `auto-${serial}`;
  store.create({
    id, userId: 'user_a', accountId: 'agent', telegramUserId: '1001', chatKey: CHAT, kind: options.kind ?? 'message', contract: 1,
    digest: `plan-${serial}`, requestDigest: options.digest ?? `request-${serial}`, idemKey: `${namespaceOf(clock)}:${key}`,
    idemAuto: options.key === undefined, expiresAt: clock + 3_600_000, plan: { text: 'private words' }, preview: ['private words'],
    randomIds: [Array.from({ length: options.members ?? 1 }, (_, member) => `${serial}${member}`)],
  });
  store.transition(id, ['prepared'], state, {});
  return id;
}

const sweep = () => store.pruneTombstones(retainedSince(clock));

describe('records housekeeping keeps past both key namespaces', () => {
  it('keeps a message whose outcome is unknown or partial, and lets every other settled record go', () => {
    const unknown = record('unknown');
    const partial = record('partial', { kind: 'parts' });
    const verified = record('verified');
    const rejected = record('rejected');
    clock = LATER;
    sweep();
    expect(store.get(unknown)).toMatchObject({ state: 'unknown' });
    expect(store.get(partial)).toMatchObject({ state: 'partial' });
    expect(store.get(verified)).toBeNull();
    expect(store.get(rejected)).toBeNull();
  });

  it('lets a draft go whatever its outcome: a draft duplicates nothing in a chat', () => {
    const draft = record('unknown', { kind: 'draft' });
    clock = LATER;
    sweep();
    expect(store.get(draft)).toBeNull();
  });
});

describe('a kept record names no live entry of the schedule queue', () => {
  /** A partial album that came back as queue entries 30 and 31, long ago. */
  function oldQueued(): string {
    const id = record('partial', { kind: 'album', members: 2 });
    store.updateStep(id, 0, 0, { state: 'acknowledged', messageId: 30, namespace: 'scheduled' });
    store.updateStep(id, 0, 1, { state: 'acknowledged', messageId: 31, namespace: 'scheduled' });
    store.keepUntil(id, START + 86_400_000);
    return id;
  }

  it('answers for its entries while they may still be in the queue', () => {
    const old = oldQueued();
    expect(store.intentsWithEntries('user_a', '1001', CHAT, [30])).toEqual([{ intentId: old, accountId: 'agent', entry: 30 }]);
    clock = START + 2 * 86_400_000;
    // Still inside the key namespaces: the row may describe a live entry.
    expect(store.intentsWithEntries('user_a', '1001', CHAT, [30])).toHaveLength(1);
  });

  it('does not claim entry IDs a later request got, once it is kept only as duplicate protection', () => {
    const old = oldQueued();
    clock = LATER;
    sweep();
    expect(store.get(old)).toMatchObject({ state: 'partial' });
    // Queue IDs of a chat come round again: entry 30 now belongs to nothing this profile knows.
    expect(store.intentsWithEntries('user_a', '1001', CHAT, [30, 31])).toEqual([]);
    // Moving entry 30 now keeps nothing of the old row.
    store.keepEntryUntil('1001', CHAT, 30, LATER + 86_400_000);
    expect(store.get(old)!.keepUntil).toBe(START + 86_400_000);
  });

  it('lets a video that came back as a reused entry ID take its post', () => {
    oldQueued();
    clock = LATER;
    sweep();
    const video = record('acknowledged_unverified');
    store.updateStep(video, 0, 0, { state: 'acknowledged', messageId: 30, namespace: 'scheduled', evidence: { processing: true, processing_at: clock } });
    expect(store.publishProcessed('agent', '1001', CHAT, [[30, 700]])).toEqual([[30, 700]]);
    expect(store.steps(video)[0]).toMatchObject({ messageId: 700, namespace: 'published', evidence: { queue_id: 30 } });
  });

  it('still keeps two live requests that name one entry apart, as before', () => {
    const first = record('acknowledged_unverified');
    const second = record('acknowledged_unverified');
    for (const id of [first, second]) store.updateStep(id, 0, 0, { state: 'acknowledged', messageId: 30, namespace: 'scheduled', evidence: { processing: true, processing_at: clock } });
    expect(store.publishProcessed('agent', '1001', CHAT, [[30, 700]])).toEqual([]);
  });
});

describe('a client key looked up in any namespace', () => {
  it('prefers the record of the same request when old rows under one key differ', () => {
    const same = record('unknown', { key: 'shared', digest: 'request-A' });
    clock = START + 2 * NAMESPACE_MS;
    const other = record('unknown', { key: 'shared', digest: 'request-B' });
    expect(store.byBareKey('user_a', 'agent', CHAT, 'shared', 'request-A')!.id).toBe(same);
    expect(store.byBareKey('user_a', 'agent', CHAT, 'shared', 'request-B')!.id).toBe(other);
    // With no match the newest answers, and a key the gateway generated is never one.
    expect(store.byBareKey('user_a', 'agent', CHAT, 'shared', 'request-C')!.id).toBe(other);
    record('unknown', { digest: 'request-A' });
    expect(store.byBareKey('user_a', 'agent', CHAT, `auto-${serial}`, 'request-A')).toBeNull();
  });
});

describe('the ledger of Stars', () => {
  const reserve = (intentId: string, step: number, stars: number, bounds: { root?: string; cap?: number; dayMax?: number } = {}) =>
    store.reserveStars({ intentId, step, rootId: bounds.root ?? intentId, accountId: 'agent', stars, cap: bounds.cap ?? 100, dayMax: bounds.dayMax ?? 100 });

  it('keeps a chain of requests to its cap and the account to its day, counting what is reserved', () => {
    expect(reserve('a', 0, 3, { cap: 5 })).toBeNull();
    // The rest of the same request shares its cap: 3 reserved, 3 more is over 5.
    expect(reserve('b', 0, 3, { root: 'a', cap: 5 })).toEqual({ bound: 'cap', used: 3 });
    expect(reserve('b', 0, 2, { root: 'a', cap: 5 })).toBeNull();
    expect(store.starsOfChain('a')).toEqual({ settled: 0, reserved: 5, offered: 0 });
    // Another request has a cap of its own, and the day of the account counts both.
    expect(reserve('c', 0, 4, { dayMax: 8 })).toEqual({ bound: 'day', used: 5 });
    expect(reserve('c', 0, 3, { dayMax: 8 })).toBeNull();
    expect(store.starsToday('agent')).toEqual({ settled: 0, reserved: 8, offered: 0 });
    expect(store.starsToday('other')).toEqual({ settled: 0, reserved: 0, offered: 0 });
  });

  it('settles what Telegram accepted, gives back what it refused and keeps the rest reserved', () => {
    reserve('a', 0, 2);
    reserve('a', 1, 3);
    reserve('a', 2, 4);
    store.settleStars('a', 0);
    store.releaseStars('a', 1);
    expect(store.starsOfIntent('a')).toEqual({ settled: 2, reserved: 4, offered: 0 });
    // Settled Stars are never given back, and released ones never counted again.
    store.releaseStars('a', 0);
    store.settleStars('a', 1);
    expect(store.starsOfIntent('a')).toEqual({ settled: 2, reserved: 4, offered: 0 });
    // One step is reserved once.
    expect(() => reserve('a', 2, 1)).toThrow();
    // A released reservation frees its room in the cap and in the day.
    expect(reserve('b', 0, 94, { root: 'a', cap: 100 })).toBeNull();
    expect(reserve('b', 1, 1, { root: 'a', cap: 100 })).toEqual({ bound: 'cap', used: 100 });
  });

  it('counts each UTC day apart and forgets days long past', () => {
    clock = Date.UTC(2026, 11, 3, 23, 59, 59);
    reserve('a', 0, 5, { dayMax: 5 });
    clock = Date.UTC(2026, 11, 4, 0, 0, 0);
    expect(store.starsToday('agent')).toEqual({ settled: 0, reserved: 0, offered: 0 });
    expect(reserve('b', 0, 5, { dayMax: 5 })).toBeNull();
    clock += 399 * 86_400_000;
    expect(store.pruneStars()).toBe(0);
    clock += 2 * 86_400_000;
    expect(store.pruneStars()).toBe(2);
    expect(store.starsOfIntent('a')).toEqual({ settled: 0, reserved: 0, offered: 0 });
  });
});
