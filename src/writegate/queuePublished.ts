/**
 * What Telegram says, unasked, about entries of a schedule queue that it published: `updateDeleteScheduledMessages` with `sent_messages`
 * names the message each entry became. The gateway keeps only what concerns its own requests whose video Telegram was still processing,
 * and asks Telegram nothing for it: an update it did not receive, while it was not running, is not looked for.
 */
import type { Logger } from '../core/log.js';
import type { SendStore } from './sendStore.js';

/** How long a published entry is remembered for a request whose acknowledgement is still being journaled. */
const PENDING_MS = 120_000;
/** At most this many such entries per chat. */
const PENDING_MAX = 64;

export interface QueuePublishedDeps {
  store: Pick<SendStore, 'publishProcessed' | 'sending'>;
  now: () => number;
  log: Logger;
}

export class QueuePublished {
  /** Entries Telegram published in a chat while a request there was being sent, by account, Telegram user and chat. */
  private readonly pending = new Map<string, Array<{ pair: [number, number]; at: number }>>();

  constructor(private readonly deps: QueuePublishedDeps) {}

  /**
   * Telegram removed `entries` from the schedule queue of a chat; `sent` are the messages they became, in the same order, when it
   * published them. An update without them, or with another count, names no message and is not kept.
   */
  observe(accountId: string, telegramUserId: string, chatKey: string, entries: number[], sent: number[] | undefined): void {
    if (!sent || sent.length !== entries.length || entries.length === 0) return;
    const pairs = entries.map((entry, index): [number, number] => [entry, sent[index]!]);
    try {
      const moved = this.deps.store.publishProcessed(accountId, telegramUserId, chatKey, pairs);
      const left = pairs.filter(([entry]) => !moved.some(([done]) => done === entry));
      // The reply that named the entry may still be on its way to the journal: what a request of this chat may need is kept a moment.
      if (left.length && this.deps.store.sending(accountId, chatKey)) {
        const key = `${accountId}\n${telegramUserId}\n${chatKey}`;
        const now = this.deps.now();
        const kept = [...(this.pending.get(key) ?? []).filter(item => now - item.at < PENDING_MS), ...left.map(pair => ({ pair, at: now }))];
        this.pending.set(key, kept.slice(-PENDING_MAX));
      }
      if (moved.length) this.deps.log.info('queue entries of processed videos were published', { account: accountId, entries: moved.length });
    } catch (err) {
      this.deps.log.error('could not record published queue entries', { account: accountId, error: (err as Error).message });
    }
  }

  /** A request of this chat journaled its queue entries: what Telegram said of them a moment earlier applies now. */
  replay(accountId: string, telegramUserId: string, chatKey: string): void {
    const key = `${accountId}\n${telegramUserId}\n${chatKey}`;
    const now = this.deps.now();
    const kept = (this.pending.get(key) ?? []).filter(item => now - item.at < PENDING_MS);
    if (!kept.length) { this.pending.delete(key); return; }
    try {
      const moved = this.deps.store.publishProcessed(accountId, telegramUserId, chatKey, kept.map(item => item.pair));
      const left = kept.filter(item => !moved.some(([entry]) => entry === item.pair[0]));
      if (left.length) this.pending.set(key, left);
      else this.pending.delete(key);
    } catch (err) {
      this.deps.log.error('could not record published queue entries', { account: accountId, error: (err as Error).message });
    }
  }
}
