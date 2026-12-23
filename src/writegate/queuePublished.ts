/**
 * What Telegram says, unasked, about entries of a schedule queue that left it: `updateDeleteScheduledMessages` names the entries, and with
 * `sent_messages` the message each one became when Telegram published it. The gateway keeps only what concerns its own messages that
 * Telegram answered with a queue entry although no schedule was asked for, and its scheduled rich messages that did not read back as
 * approved from the queue. It asks Telegram nothing for it: an update it did not receive, while it was not running, is not looked for.
 */
import type { Logger } from '../core/log.js';
import type { SendStore } from './sendStore.js';

/** How long a published entry is remembered for a request whose acknowledgement is still being journaled. */
const PENDING_MS = 120_000;
/** At most this many such entries per chat. */
const PENDING_MAX = 64;

export interface QueuePublishedDeps {
  store: Pick<SendStore, 'publishProcessed' | 'removeProcessed' | 'sending'>;
  now: () => number;
  log: Logger;
}

const valid = (id: number | undefined): id is number => Number.isSafeInteger(id) && id! > 0;

/**
 * The entries of one update with the messages they became. An entry or a message named twice, or an ID that is not one, says nothing
 * certain about it: such a pair is left out.
 */
function pairsOf(entries: number[], sent: number[]): Array<[number, number]> {
  const count = (list: number[], id: number): number => list.filter(item => item === id).length;
  return entries.flatMap((entry, index): Array<[number, number]> => {
    const post = sent[index];
    return valid(entry) && valid(post) && count(entries, entry) === 1 && count(sent, post) === 1 ? [[entry, post]] : [];
  });
}

export class QueuePublished {
  /** Entries Telegram published in a chat while a request there was being sent, by account, Telegram user and chat. */
  private readonly pending = new Map<string, Array<{ pair: [number, number]; at: number }>>();

  constructor(private readonly deps: QueuePublishedDeps) {}

  /**
   * Telegram removed `entries` from the schedule queue of a chat; `sent` are the messages they became, in the same order, when it
   * published them. Without them it published none of them: an entry of the gateway's is then noted as removed. An update whose
   * messages do not match its entries one to one names nothing and is not kept.
   */
  observe(accountId: string, telegramUserId: string, chatKey: string, entries: number[], sent: number[] | undefined): void {
    if (entries.length === 0) return;
    try {
      if (!sent || sent.length === 0) {
        const removed = [...new Set(entries.filter(valid))];
        const noted = this.deps.store.removeProcessed(accountId, telegramUserId, chatKey, removed);
        if (noted.length) this.deps.log.info('queue entries the gateway follows were removed unpublished', { account: accountId, entries: noted.length });
        return;
      }
      if (sent.length !== entries.length) return;
      const pairs = pairsOf(entries, sent);
      if (!pairs.length) return;
      const moved = this.deps.store.publishProcessed(accountId, telegramUserId, chatKey, pairs);
      const left = pairs.filter(([entry]) => !moved.some(([done]) => done === entry));
      const now = this.deps.now();
      this.prune(now);
      // The reply that named the entry may still be on its way to the journal: what a request of this chat may need is kept a moment.
      if (left.length && this.deps.store.sending(accountId, chatKey)) {
        const key = `${accountId}\n${telegramUserId}\n${chatKey}`;
        const kept = [...(this.pending.get(key) ?? []), ...left.map(pair => ({ pair, at: now }))];
        this.pending.set(key, kept.slice(-PENDING_MAX));
      }
      if (moved.length) this.deps.log.info('queue entries the gateway follows were published', { account: accountId, entries: moved.length });
    } catch (err) {
      this.deps.log.error('could not record what became of queue entries', { account: accountId, error: (err as Error).message });
    }
  }

  /**
   * A request of this chat, sent at `since`, journaled its queue entries: what Telegram said of entries a moment earlier applies now,
   * but only what it said after that request was sent.
   */
  replay(accountId: string, telegramUserId: string, chatKey: string, since: number): void {
    const key = `${accountId}\n${telegramUserId}\n${chatKey}`;
    this.prune(this.deps.now());
    const kept = (this.pending.get(key) ?? []).filter(item => item.at >= since);
    if (!kept.length) return;
    try {
      const moved = this.deps.store.publishProcessed(accountId, telegramUserId, chatKey, kept.map(item => item.pair));
      const left = (this.pending.get(key) ?? []).filter(item => !moved.some(([entry]) => entry === item.pair[0]));
      if (left.length) this.pending.set(key, left);
      else this.pending.delete(key);
    } catch (err) {
      this.deps.log.error('could not record what became of queue entries', { account: accountId, error: (err as Error).message });
    }
  }

  /** Entries remembered longer than a request takes to journal its acknowledgement are forgotten, in every chat. */
  private prune(now: number): void {
    for (const [key, items] of this.pending) {
      const kept = items.filter(item => now - item.at < PENDING_MS);
      if (kept.length) this.pending.set(key, kept);
      else this.pending.delete(key);
    }
  }
}
