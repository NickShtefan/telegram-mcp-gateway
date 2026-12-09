import { describe, expect, it } from 'vitest';
import { QueuePublished } from '../queuePublished.js';

/** A journal of one chat whose steps move only when a test lets them, and that says whether a request there is being sent. */
function journal() {
  const state = { sending: false, known: new Set<number>(), moved: [] as Array<[number, number]>, removed: [] as number[], published: [] as Array<Array<[number, number]>> };
  const store = {
    publishProcessed: (_account: string, _user: string, _chat: string, pairs: Array<[number, number]>) => {
      state.published.push(pairs);
      const moved = pairs.filter(([entry]) => state.known.has(entry));
      for (const [entry] of moved) state.known.delete(entry);
      state.moved.push(...moved);
      return moved;
    },
    removeProcessed: (_account: string, _user: string, _chat: string, entries: number[]) => {
      const noted = entries.filter(entry => state.known.has(entry));
      state.removed.push(...noted);
      return noted;
    },
    sending: () => state.sending,
  };
  return { state, store };
}
const log = { info: () => undefined, error: () => undefined } as never;

describe('Telegram\'s word about entries of a schedule queue', () => {
  it('keeps what it says while a request of the chat is sent, and applies only what came after that request left', () => {
    let clock = 1_000_000;
    const { state, store } = journal();
    const words = new QueuePublished({ store, now: () => clock, log });
    state.sending = true;
    // A word that came before the request was sent is about another entry: it is never applied to this request.
    words.observe('agent', '1001', '-1001', [7], [70]);
    clock += 10;
    const sentAt = clock;
    clock += 10;
    words.observe('agent', '1001', '-1001', [8], [80]);
    state.known.add(7);
    state.known.add(8);
    words.replay('agent', '1001', '-1001', sentAt);
    expect(state.moved).toEqual([[8, 80]]);
    // Another chat, account or Telegram user keeps its own words.
    words.observe('agent', '1001', '-1002', [9], [90]);
    state.known.add(9);
    words.replay('agent', '1001', '-1001', sentAt);
    words.replay('agent', '2002', '-1002', 0);
    expect(state.moved).toEqual([[8, 80]]);
    words.replay('agent', '1001', '-1002', 0);
    expect(state.moved).toEqual([[8, 80], [9, 90]]);
  });

  it('keeps nothing while no request of the chat is sent, and forgets what it kept after two minutes, in every chat', () => {
    let clock = 0;
    const { state, store } = journal();
    const words = new QueuePublished({ store, now: () => clock, log });
    words.observe('agent', '1001', '-1001', [7], [70]);
    state.sending = true;
    words.observe('agent', '1001', '-1002', [8], [80]);
    state.known.add(7);
    state.known.add(8);
    words.replay('agent', '1001', '-1001', 0);
    expect(state.moved).toEqual([]);
    clock += 120_000;
    // A word in any chat prunes what every chat kept too long.
    words.observe('agent', '1001', '-1003', [9], [90]);
    const calls = state.published.length;
    words.replay('agent', '1001', '-1002', 0);
    expect(state.published).toHaveLength(calls);
    expect(state.moved).toEqual([]);
  });

  it('notes entries Telegram removed without naming a post, and takes no pair that is not one to one', () => {
    const { state, store } = journal();
    const words = new QueuePublished({ store, now: () => 0, log });
    state.known.add(7);
    words.observe('agent', '1001', '-1001', [7, 7, 0], undefined);
    words.observe('agent', '1001', '-1001', [7], []);
    expect(state.removed).toEqual([7, 7]);
    for (const [entries, sent] of [[[7], [0]], [[7], [-1]], [[7, 7], [70, 71]], [[7, 8], [70, 70]], [[7, 8], [70]], [[Number.MAX_SAFE_INTEGER + 2], [70]]] as Array<[number[], number[]]>) {
      words.observe('agent', '1001', '-1001', entries, sent);
    }
    expect(state.moved).toEqual([]);
    expect(state.published.flat()).toEqual([]);
  });
});
