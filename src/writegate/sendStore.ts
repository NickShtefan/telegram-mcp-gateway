/**
 * Publishing intents and their delivery journal. An intent row is written once by
 * `prepare`: its plan and digest never change. Runtime observations (state, IDs,
 * evidence) live in separate columns and in `send_steps`.
 */
import { CONTENT_RETENTION_MS, retainedSince, WHEN_ONLINE } from '../services/sendPayload.js';
import type { SqliteStorage } from '../storage/sqlite.js';

type Row = Record<string, unknown>;
const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : Number(v ?? 0));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : num(v));
/**
 * How long after a message came back as a queue entry the gateway takes Telegram's word of the post it became. Telegram processes a video
 * in minutes; a word that comes much later more likely speaks of another entry that has the same ID by now.
 */
export const PROCESSING_MS = 24 * 3600_000;
function json<T>(v: unknown, fallback: T): T {
  if (typeof v !== 'string' || v === '') return fallback;
  try { return JSON.parse(v) as T; } catch { return fallback; }
}

/**
 * prepared: previewed, nothing sent. executing: claimed by one confirmation.
 * not_sent: definite refusal with no delivery. acknowledged_unverified: Telegram accepted it, read-back
 * is missing or differs. verified / scheduled_verified: the exact message or queue entry was read back.
 * partial: some messages of an album exist and others came back without an ID, or some parts of a request are in the chat and others are not.
 * unknown: the request may or may not have reached Telegram.
 * cancelled: every entry it had in the schedule queue was removed under an approval of its own.
 */
export type IntentState = 'prepared' | 'executing' | 'not_sent' | 'acknowledged_unverified' | 'verified'
  | 'scheduled_verified' | 'partial' | 'unknown' | 'rejected' | 'expired' | 'cancelled';

/** planned: never submitted. submitting: durable uncertain network boundary. */
export type StepState = 'planned' | 'submitting' | 'acknowledged' | 'verified' | 'not_sent' | 'unknown';

export interface IntentRecord {
  id: string;
  userId: string;
  accountId: string;
  telegramUserId: string;
  chatKey: string;
  kind: string;
  contract: number;
  digest: string;
  /** Digest of the request as written, used to recognize a repeated call. */
  requestDigest: string;
  idemKey: string;
  idemAuto: boolean;
  /** Canonical approved plan; null once private content has been pruned. */
  plan: Record<string, unknown> | null;
  preview: string[] | null;
  pages: number;
  pagesIssued: number;
  approvalId: string | null;
  state: IntentState;
  result: Record<string, unknown> | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  /** A settled row stays at least until this moment. */
  keepUntil: number | null;
}

export interface StepRecord {
  intentId: string;
  step: number;
  member: number;
  randomId: string;
  state: StepState;
  messageId: number | null;
  namespace: 'published' | 'scheduled' | null;
  evidence: Record<string, unknown> | null;
  updatedAt: number;
}

export type NewIntent = Pick<IntentRecord, 'id' | 'userId' | 'accountId' | 'telegramUserId' | 'chatKey' | 'kind' | 'contract'
  | 'digest' | 'requestDigest' | 'idemKey' | 'idemAuto' | 'expiresAt'> & { plan: Record<string, unknown>; preview: string[]; randomIds: string[][] };

/** The UTC day a reservation of Stars counts in, as the owner's day limit counts days. */
export function starsDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/** Days the ledger of Stars is kept: long past any day limit, any resume of a request and any question of the owner about it. */
export const STARS_KEPT_DAYS = 400;

/**
 * The step under which a request records the Stars it offers for a suggested post: Telegram takes them later, if and when the other side
 * approves the post, so they stay reserved and count against the cap of the request and the day of the account like any reservation.
 */
export const OFFER_STEP = -1;

/**
 * What a chain of requests, or an account in a day, has spent: accepted by Telegram, and possibly spent by a request of unknown fate or
 * offered for a suggested post. `offered` is the part of `reserved` that was offered.
 */
export interface StarsUse {
  settled: number;
  reserved: number;
  offered: number;
}

/** How long Telegram's word of an entry, and the entry itself, may take to arrive where they are looked for. */
const WORD_MS = 120_000;
/** SQL that holds for a step (`s`) whose queue entry is not known to have left the queue: one that left it holds its queue ID no more. */
const STILL_QUEUED = "json_extract(s.evidence, '$.queue_removed') IS NULL AND json_extract(s.evidence, '$.queue_gone') IS NULL";

export class SendStore {
  constructor(private readonly db: SqliteStorage, private readonly now: () => number = () => Date.now()) {}

  /**
   * SQL that keeps a request (`alias`) whose queue entries may still be live: one housekeeping would keep anyway. A record kept past the
   * key horizon only as duplicate protection (an unknown or partial outcome) names no live entry: queue IDs of a chat may come round again.
   */
  private live(alias: string): { sql: string; params: number[] } {
    const now = this.now();
    return { sql: `(${alias}.created_at >= ? OR ${alias}.keep_until >= ? OR ${alias}.state IN ('prepared', 'executing'))`, params: [retainedSince(now), now] };
  }

  /**
   * SQL that holds for a request (`send_intents`) whose scheduled rich message the gateway follows to its post, and that was published, or
   * is due, at or after the moment bound to it: what is needed to compare the post is kept that much longer.
   */
  private static readonly FOLLOWED = `(kind = 'rich' AND state = 'acknowledged_unverified' AND id IN (SELECT s.intent_id FROM send_steps s WHERE ${STILL_QUEUED}
    AND json_extract(s.evidence, '$.processing') = 1 AND CASE WHEN s.namespace = 'published' THEN s.updated_at ELSE json_extract(s.evidence, '$.processing_at') END >= ?))`;

  private mapIntent(r: Row): IntentRecord {
    return {
      id: str(r.id), userId: str(r.user_id), accountId: str(r.account_id), telegramUserId: str(r.tg_user_id),
      chatKey: str(r.chat_key), kind: str(r.kind), contract: num(r.contract), digest: str(r.digest), requestDigest: str(r.request_digest),
      idemKey: str(r.idem_key), idemAuto: num(r.idem_auto) === 1,
      plan: json<Record<string, unknown> | null>(r.plan, null), preview: json<string[] | null>(r.preview, null),
      pages: num(r.pages), pagesIssued: num(r.pages_issued), approvalId: strOrNull(r.approval_id),
      state: str(r.state) as IntentState, result: json<Record<string, unknown> | null>(r.result, null),
      createdAt: num(r.created_at), updatedAt: num(r.updated_at), expiresAt: num(r.expires_at), keepUntil: numOrNull(r.keep_until),
    };
  }

  private mapStep(r: Row): StepRecord {
    return {
      intentId: str(r.intent_id), step: num(r.step), member: num(r.member), randomId: str(r.random_id),
      state: str(r.state) as StepState, messageId: numOrNull(r.message_id),
      namespace: strOrNull(r.namespace) as StepRecord['namespace'], evidence: json<Record<string, unknown> | null>(r.evidence, null),
      updatedAt: num(r.updated_at),
    };
  }

  /** Write the intent and every step identity in one transaction. `randomIds[step][member]`. */
  create(intent: NewIntent): IntentRecord {
    const ts = this.now();
    this.db.transaction(() => {
      this.db.prepare(
        `INSERT INTO send_intents (id, user_id, account_id, tg_user_id, chat_key, kind, contract, digest, request_digest, idem_key, idem_auto,
           plan, preview, pages, pages_issued, state, created_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'prepared', ?, ?, ?)`,
      ).run(intent.id, intent.userId, intent.accountId, intent.telegramUserId, intent.chatKey, intent.kind, intent.contract,
        intent.digest, intent.requestDigest, intent.idemKey, Number(intent.idemAuto), JSON.stringify(intent.plan), JSON.stringify(intent.preview),
        intent.preview.length, ts, ts, intent.expiresAt);
      intent.randomIds.forEach((members, step) => members.forEach((randomId, member) => {
        this.db.prepare(`INSERT INTO send_steps (intent_id, step, member, random_id, state, updated_at) VALUES (?, ?, ?, ?, 'planned', ?)`)
          .run(intent.id, step, member, randomId, ts);
      }));
    });
    return this.get(intent.id)!;
  }

  get(id: string): IntentRecord | null {
    const row = this.db.prepare('SELECT * FROM send_intents WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapIntent(row) : null;
  }

  byApproval(approvalId: string): IntentRecord | null {
    const row = this.db.prepare('SELECT * FROM send_intents WHERE approval_id = ?').get(approvalId) as Row | undefined;
    return row ? this.mapIntent(row) : null;
  }

  byKey(userId: string, accountId: string, chatKey: string, idemKey: string): IntentRecord | null {
    const row = this.db.prepare('SELECT * FROM send_intents WHERE user_id = ? AND account_id = ? AND chat_key = ? AND idem_key = ?')
      .get(userId, accountId, chatKey, idemKey) as Row | undefined;
    return row ? this.mapIntent(row) : null;
  }

  /**
   * The record a bare client key names in any namespace: the newest one of the same request, else the newest one. Records of older
   * namespaces are gone unless housekeeping keeps them: an unresolved outcome or a queue entry that is still pending.
   */
  byBareKey(userId: string, accountId: string, chatKey: string, bareKey: string, requestDigest: string): IntentRecord | null {
    const row = this.db.prepare(
      `SELECT * FROM send_intents WHERE user_id = ? AND account_id = ? AND chat_key = ? AND idem_auto = 0
         AND substr(idem_key, instr(idem_key, ':') + 1) = ? ORDER BY request_digest = ? DESC, created_at DESC, rowid DESC LIMIT 1`,
    ).get(userId, accountId, chatKey, bareKey, requestDigest) as Row | undefined;
    return row ? this.mapIntent(row) : null;
  }

  /**
   * Newest gateway-keyed intent for the same request. A recent one matches inside the window; one whose
   * outcome is still unknown, or one that is partly in the chat (an album, a request of several parts), matches for as long as it is kept,
   * because it may already be in the chat.
   */
  latestAuto(userId: string, accountId: string, chatKey: string, requestDigest: string, sinceTs: number): IntentRecord | null {
    const row = this.db.prepare(
      `SELECT * FROM send_intents WHERE user_id = ? AND account_id = ? AND chat_key = ? AND request_digest = ? AND idem_auto = 1
         AND (created_at >= ? OR state IN ('unknown', 'partial')) ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    ).get(userId, accountId, chatKey, requestDigest, sinceTs) as Row | undefined;
    return row ? this.mapIntent(row) : null;
  }

  /** Remove a plan that never reached Telegram, or whose queue entries were cancelled, so its client key can carry a new preview. */
  remove(id: string): void {
    this.db.prepare("DELETE FROM send_intents WHERE id = ? AND state IN ('not_sent', 'rejected', 'expired', 'cancelled')").run(id);
  }

  /** Keep a settled row at least until `ts`: the date of the queue entry it describes. */
  keepUntil(id: string, ts: number | null): void {
    this.db.prepare('UPDATE send_intents SET keep_until = ? WHERE id = ?').run(ts, id);
  }

  /**
   * A queue entry is being moved to `ts` or made to repeat until then: the row that describes it is kept at least as long. `telegramUserId`
   * names the Telegram user whose queue it is; null names every user, for a queue the chat shares between them.
   */
  keepEntryUntil(telegramUserId: string | null, chatKey: string, entry: number, ts: number): void {
    const live = this.live('send_intents');
    this.db.prepare(`UPDATE send_intents SET keep_until = MAX(COALESCE(keep_until, 0), ?) WHERE (? IS NULL OR tg_user_id = ?) AND chat_key = ? AND state != 'cancelled'
      AND ${live.sql} AND id IN (SELECT s.intent_id FROM send_steps s WHERE s.message_id = ? AND s.namespace = 'scheduled' AND ${STILL_QUEUED})`).run(ts, telegramUserId, telegramUserId, chatKey, ...live.params, entry);
  }

  /**
   * Telegram moved a queue entry to `due`, or made it repeat (null), at the request of the gateway: a rich message the gateway follows is
   * followed to its new date, and as a series no longer. When it is not `certain` that it did, the later date is waited for, and nothing
   * is followed less.
   */
  entryMoved(telegramUserId: string | null, chatKey: string, entry: number, due: number | null, certain: boolean): void {
    const live = this.live('i');
    this.db.transaction(() => {
      const rows = this.db.prepare(`SELECT s.intent_id AS id, s.step AS step, s.member AS member, s.evidence AS evidence FROM send_steps s JOIN send_intents i ON i.id = s.intent_id
        WHERE i.kind = 'rich' AND (? IS NULL OR i.tg_user_id = ?) AND i.chat_key = ? AND i.state != 'cancelled' AND ${live.sql} AND s.namespace = 'scheduled' AND s.message_id = ?
        AND ${STILL_QUEUED} AND json_extract(s.evidence, '$.processing') IS NOT NULL`).all(telegramUserId, telegramUserId, chatKey, ...live.params, entry) as Row[];
      for (const row of rows) {
        const known = json<Record<string, unknown>>(row.evidence, {}).processing_at;
        if (certain) this.follow(str(row.id), num(row.step), num(row.member), due);
        else if (due !== null) this.follow(str(row.id), num(row.step), num(row.member), Math.max(due, typeof known === 'number' ? known : 0));
      }
    });
  }

  /**
   * Follow the queue entry of a scheduled rich message to its post (see `processingStep`), due at `due`. null stops following it, and so
   * does the date of a message for when its recipient is next online. `before` is the date known when the entry was read: when another
   * was noted since, the later one holds. An entry that left the queue, or whose step is a post or verified, is not followed. Returns
   * whether the entry is followed now.
   */
  follow(intentId: string, step: number, member: number, due: number | null, before?: unknown): boolean {
    const current = this.steps(intentId).find(s => s.step === step && s.member === member);
    if (!current || current.namespace !== 'scheduled' || current.messageId === null || current.state === 'verified'
      || current.evidence?.queue_removed === true || current.evidence?.queue_gone !== undefined) return false;
    const known = typeof current.evidence?.processing_at === 'number' ? current.evidence.processing_at : null;
    const followed = current.evidence?.processing === true;
    if (due === null || due >= WHEN_ONLINE * 1000) {
      if (current.evidence?.processing !== false) this.updateStep(intentId, step, member, { evidence: { ...current.evidence, processing: false } });
      return false;
    }
    const next = before !== undefined && known !== null && known !== before ? Math.max(known, due) : due;
    if (!followed || next !== known) this.updateStep(intentId, step, member, { evidence: { ...current.evidence, processing: true, processing_at: next } });
    return true;
  }

  /**
   * The queue was read, and the entry of this scheduled message was not there: it is not looked for again, because another message may get
   * its queue ID. Telegram's word of its post may still be on its way (see `processingStep`). An entry noted a moment ago may not show in
   * the queue yet: nothing is noted then.
   */
  noteGone(intentId: string, step: number, member: number): void {
    const current = this.steps(intentId).find(s => s.step === step && s.member === member);
    if (!current || current.namespace !== 'scheduled' || current.evidence?.queue_gone !== undefined || this.now() - current.updatedAt < WORD_MS) return;
    this.updateStep(intentId, step, member, { evidence: { ...current.evidence, queue_gone: this.now() } });
  }

  /**
   * Which requests of this profile put these entries into the schedule queue of the chat, by entry. A cancelled request holds none, and
   * neither does one whose entry is known to have left the queue.
   * `telegramUserId` names the Telegram user whose queue it is; null looks under every user, for a queue the chat shares between them.
   */
  intentsWithEntries(userId: string, telegramUserId: string | null, chatKey: string, entries: number[]): Array<{ intentId: string; accountId: string; entry: number }> {
    if (entries.length === 0) return [];
    const live = this.live('i');
    const rows = this.db.prepare(`SELECT s.intent_id AS intent_id, i.account_id AS account_id, s.message_id AS entry FROM send_steps s JOIN send_intents i ON i.id = s.intent_id
      WHERE i.user_id = ? AND (? IS NULL OR i.tg_user_id = ?) AND i.chat_key = ? AND i.state != 'cancelled' AND ${live.sql} AND s.namespace = 'scheduled' AND ${STILL_QUEUED}
      AND s.message_id IN (${entries.map(() => '?').join(', ')}) ORDER BY s.message_id, i.created_at`)
      .all(userId, telegramUserId, telegramUserId, chatKey, ...live.params, ...entries) as Array<{ intent_id: string; account_id: string; entry: number | bigint }>;
    return rows.map(row => ({ intentId: row.intent_id, accountId: row.account_id, entry: Number(row.entry) }));
  }

  /**
   * Requests of this profile that scheduled a series in the chat and were not cancelled, oldest first. `telegramUserId` names the Telegram
   * user whose queue it is; null looks under every user, for a queue the chat shares between them.
   */
  seriesInChat(userId: string, telegramUserId: string | null, chatKey: string): IntentRecord[] {
    return (this.db.prepare(`SELECT * FROM send_intents WHERE user_id = ? AND (? IS NULL OR tg_user_id = ?) AND chat_key = ? AND state != 'cancelled'
      AND json_extract(result, '$.schedule_repeat_period') IS NOT NULL ORDER BY created_at`).all(userId, telegramUserId, telegramUserId, chatKey) as Row[]).map(r => this.mapIntent(r));
  }

  /**
   * The one step a queue entry of a chat names, when Telegram speaks of it: a message of a request of this account and Telegram user that
   * Telegram answered with a queue entry although no schedule was asked for, noted at most `PROCESSING_MS` ago, or a scheduled rich
   * message that did not read back as approved from the queue, due at most that long ago. An entry that names any other step of the
   * chat as well, of any request or account, names none: queue IDs of a chat may come round again. A step whose request was cancelled,
   * whose entry Telegram said it removed or the gateway found gone a while ago, or whose entry was due before the request in question was
   * made, holds the entry no more.
   */
  private processingStep(accountId: string, telegramUserId: string, chatKey: string, entry: number): Row | null {
    const live = this.live('i');
    const since = this.now() - PROCESSING_MS;
    const rows = (this.db.prepare(`SELECT s.intent_id AS intent_id, s.step AS step, s.member AS member, s.state AS state, s.evidence AS evidence, i.account_id AS account_id, i.tg_user_id AS tg_user_id,
      i.created_at AS created_at, i.keep_until AS keep_until FROM send_steps s JOIN send_intents i ON i.id = s.intent_id
      WHERE i.chat_key = ? AND i.state != 'cancelled' AND (${live.sql} OR (json_extract(s.evidence, '$.processing') = 1 AND json_extract(s.evidence, '$.processing_at') >= ?))
      AND s.namespace = 'scheduled' AND s.message_id = ? AND json_extract(s.evidence, '$.queue_removed') IS NULL
      AND COALESCE(json_extract(s.evidence, '$.queue_gone'), ?) >= ?`).all(chatKey, ...live.params, since, entry, this.now(), this.now() - WORD_MS) as Row[]).map(row => {
      const evidence = json<Record<string, unknown>>(row.evidence, {});
      const noted = evidence.processing === true && typeof evidence.processing_at === 'number' ? evidence.processing_at : null;
      return { row, noted, due: noted ?? numOrNull(row.keep_until) };
    });
    const named = rows.filter(({ row, noted }) => str(row.account_id) === accountId && str(row.tg_user_id) === telegramUserId && row.state !== 'verified' && noted !== null && noted >= since
      && rows.every(other => other.row === row || (other.due !== null && other.due < num(row.created_at))));
    return named.length === 1 ? named[0]!.row : null;
  }

  /**
   * Telegram published entries of the schedule queue of a chat as these messages (`[entry, message]`), and said so in an update. The step
   * such an entry names (see `processingStep`) is now that message: it moves to it, and keeps the entry it came from. No other step is
   * touched. Returns the pairs that moved a step.
   */
  publishProcessed(accountId: string, telegramUserId: string, chatKey: string, pairs: Array<[number, number]>): Array<[number, number]> {
    const moved: Array<[number, number]> = [];
    this.db.transaction(() => {
      for (const [entry, message] of pairs) {
        const row = this.processingStep(accountId, telegramUserId, chatKey, entry);
        if (!row) continue;
        const evidence = { ...json<Record<string, unknown>>(row.evidence, {}), queue_id: entry };
        this.db.prepare(`UPDATE send_steps SET message_id = ?, namespace = 'published', evidence = ?, updated_at = ? WHERE intent_id = ? AND step = ? AND member = ?`)
          .run(message, JSON.stringify(evidence), this.now(), str(row.intent_id), num(row.step), num(row.member));
        moved.push([entry, message]);
      }
    });
    return moved;
  }

  /**
   * Telegram removed entries of the schedule queue of a chat and named no message for them. The step such an entry names (see
   * `processingStep`) stays the entry, noted as removed: no post is named for it. Returns the entries that noted a step.
   */
  removeProcessed(accountId: string, telegramUserId: string, chatKey: string, entries: number[]): number[] {
    const noted: number[] = [];
    this.db.transaction(() => {
      for (const entry of entries) {
        const row = this.processingStep(accountId, telegramUserId, chatKey, entry);
        if (!row) continue;
        const evidence = { ...json<Record<string, unknown>>(row.evidence, {}), queue_removed: true };
        this.db.prepare('UPDATE send_steps SET evidence = ?, updated_at = ? WHERE intent_id = ? AND step = ? AND member = ?')
          .run(JSON.stringify(evidence), this.now(), str(row.intent_id), num(row.step), num(row.member));
        noted.push(entry);
      }
    });
    return noted;
  }

  /** Whether a request of this account to this chat is being sent right now: its acknowledgement may not be journaled yet. */
  sending(accountId: string, chatKey: string): boolean {
    return this.db.prepare(`SELECT 1 FROM send_intents WHERE account_id = ? AND chat_key = ? AND state = 'executing' LIMIT 1`).get(accountId, chatKey) !== undefined;
  }

  steps(intentId: string): StepRecord[] {
    return (this.db.prepare('SELECT * FROM send_steps WHERE intent_id = ? ORDER BY step, member').all(intentId) as Row[]).map(r => this.mapStep(r));
  }

  /** Record that preview pages up to `page` reached the client. Never moves backwards. */
  issuePage(id: string, page: number): void {
    this.db.prepare('UPDATE send_intents SET pages_issued = MAX(pages_issued, ?), updated_at = ? WHERE id = ?').run(page + 1, this.now(), id);
  }

  /** Bind the single approval of this intent; false when another call already bound one. */
  bindApproval(id: string, approvalId: string, expiresAt: number): boolean {
    const result = this.db.prepare('UPDATE send_intents SET approval_id = ?, expires_at = ?, updated_at = ? WHERE id = ? AND approval_id IS NULL')
      .run(approvalId, expiresAt, this.now(), id);
    return num(result.changes) > 0;
  }

  /** Atomic state change; true only when the intent was in one of the expected states. */
  transition(id: string, from: IntentState[], to: IntentState, result?: Record<string, unknown>): boolean {
    const marks = from.map(() => '?').join(', ');
    const outcome = result === undefined
      ? this.db.prepare(`UPDATE send_intents SET state = ?, updated_at = ? WHERE id = ? AND state IN (${marks})`).run(to, this.now(), id, ...from)
      : this.db.prepare(`UPDATE send_intents SET state = ?, result = ?, updated_at = ? WHERE id = ? AND state IN (${marks})`)
        .run(to, JSON.stringify(result), this.now(), id, ...from);
    return num(outcome.changes) > 0;
  }

  updateStep(intentId: string, step: number, member: number, patch: Partial<Pick<StepRecord, 'state' | 'messageId' | 'namespace' | 'evidence'>>): void {
    const current = this.steps(intentId).find(s => s.step === step && s.member === member);
    if (!current) return;
    const evidence = patch.evidence === undefined ? current.evidence : patch.evidence;
    this.db.prepare('UPDATE send_steps SET state = ?, message_id = ?, namespace = ?, evidence = ?, updated_at = ? WHERE intent_id = ? AND step = ? AND member = ?')
      .run(patch.state ?? current.state, patch.messageId === undefined ? current.messageId : patch.messageId,
        patch.namespace === undefined ? current.namespace : patch.namespace, evidence === null ? null : JSON.stringify(evidence),
        this.now(), intentId, step, member);
  }

  /**
   * One boundary for every message of a plan, written together: a failure leaves all of them before it
   * or all of them after it, never a journal that says different things about one request.
   */
  updateSteps(intentId: string, patches: Array<{ step: number; member: number; patch: Parameters<SendStore['updateStep']>[3] }>): void {
    this.db.transaction(() => { for (const item of patches) this.updateStep(intentId, item.step, item.member, item.patch); });
  }

  inState(state: IntentState): IntentRecord[] {
    return (this.db.prepare('SELECT * FROM send_intents WHERE state = ? ORDER BY created_at').all(state) as Row[]).map(r => this.mapIntent(r));
  }

  /** Previews that were never approved in time. Returns the number of expired intents. */
  expire(): number {
    return num(this.db.prepare("UPDATE send_intents SET state = 'expired', updated_at = ? WHERE state = 'prepared' AND expires_at <= ?")
      .run(this.now(), this.now()).changes);
  }

  /**
   * Drop private bodies of settled intents; keep digest, key, state and result. The plan of a scheduled rich message the gateway follows
   * is settled only with its post, so it is kept as long after that was published, or after the date it is due.
   */
  pruneContent(olderThanTs: number): number {
    const settled = "state NOT IN ('prepared', 'executing') AND updated_at < ?";
    return this.db.transaction(() => {
      this.db.prepare(`UPDATE send_intents SET preview = NULL WHERE preview IS NOT NULL AND ${settled}`).run(olderThanTs);
      return num(this.db.prepare(`UPDATE send_intents SET plan = NULL WHERE plan IS NOT NULL AND ${settled} AND NOT ${SendStore.FOLLOWED}`).run(olderThanTs, olderThanTs).changes);
    });
  }

  /**
   * Delete settled rows past the duplicate-protection horizon. A row that describes a schedule queue
   * entry stays until that entry's date has passed, that of a rich message the gateway follows as long
   * as its plan. A row whose outcome is unknown or partial stays:
   * what it sent may be in the chat, so it keeps answering a repeat of its request. The owner sends that
   * content again on purpose under a new client key, and the record quota bounds what is kept. A draft
   * is not kept for that: it duplicates nothing in a chat.
   */
  pruneTombstones(olderThanTs: number): number {
    return num(this.db.prepare(
      `DELETE FROM send_intents WHERE state NOT IN ('prepared', 'executing') AND NOT (state IN ('unknown', 'partial') AND kind != 'draft')
         AND created_at < ? AND (keep_until IS NULL OR keep_until < ?) AND NOT ${SendStore.FOLLOWED}`,
    ).run(olderThanTs, this.now(), this.now() - CONTENT_RETENTION_MS).changes);
  }

  /** Runs `fn` in one transaction of the store: what it writes is written whole or not at all. */
  atomically<T>(fn: () => T): T {
    return this.db.transaction(fn);
  }

  /**
   * Reserve the Stars of one step before its request leaves, in one transaction with the checks: the chain of requests that began with
   * `rootId` keeps to `cap`, and the account to `dayMax` in the UTC day, counting what is settled and what is still reserved. Returns
   * the bound that refuses it, with what was already used against it, or null once the reservation is written.
   */
  reserveStars(input: { intentId: string; step: number; rootId: string; accountId: string; stars: number; cap: number; dayMax: number; offer?: number }):
    { bound: 'cap' | 'day'; used: number } | null {
    const now = this.now();
    const day = starsDay(now);
    const offer = input.offer ?? 0;
    return this.db.transaction(() => {
      const chain = this.starsSum('root_id = ?', [input.rootId]);
      if (chain + input.stars + offer > input.cap) return { bound: 'cap' as const, used: chain };
      const today = this.starsSum('account_id = ? AND day = ?', [input.accountId, day]);
      if (today + input.stars + offer > input.dayMax) return { bound: 'day' as const, used: today };
      const insert = this.db.prepare(`INSERT INTO send_stars (intent_id, step, root_id, account_id, day, stars, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`);
      if (input.stars > 0) insert.run(input.intentId, input.step, input.rootId, input.accountId, day, input.stars, now, now);
      // The Stars offered for a suggested post, recorded apart: they are never settled by the send itself.
      if (offer > 0) insert.run(input.intentId, OFFER_STEP, input.rootId, input.accountId, day, offer, now, now);
      return null;
    });
  }

  private starsSum(where: string, params: string[]): number {
    return num((this.db.prepare(`SELECT COALESCE(SUM(stars), 0) AS n FROM send_stars WHERE ${where} AND state != 'released'`).get(...params) as Row).n);
  }

  /** Telegram accepted the request of the step: what it reserved was spent. */
  settleStars(intentId: string, step: number): void {
    this.db.prepare(`UPDATE send_stars SET state = 'settled', updated_at = ? WHERE intent_id = ? AND step = ? AND state = 'reserved'`).run(this.now(), intentId, step);
  }

  /** Telegram refused the request of the step: nothing was spent. A request of unknown fate is never released. */
  releaseStars(intentId: string, step: number): void {
    this.db.prepare(`UPDATE send_stars SET state = 'released', updated_at = ? WHERE intent_id = ? AND step = ? AND state = 'reserved'`).run(this.now(), intentId, step);
  }

  /** What the chain of requests that began with `rootId` has spent and may have spent. */
  starsOfChain(rootId: string): StarsUse {
    return this.starsUse('root_id = ?', [rootId]);
  }

  /** What one request has spent and may have spent. */
  starsOfIntent(intentId: string): StarsUse {
    return this.starsUse('intent_id = ?', [intentId]);
  }

  /** What the account has spent and may have spent in the UTC day of now. */
  starsToday(accountId: string): StarsUse {
    return this.starsUse('account_id = ? AND day = ?', [accountId, starsDay(this.now())]);
  }

  private starsUse(where: string, params: string[]): StarsUse {
    const row = this.db.prepare(`SELECT COALESCE(SUM(CASE WHEN state = 'settled' THEN stars END), 0) AS settled,
      COALESCE(SUM(CASE WHEN state = 'reserved' THEN stars END), 0) AS reserved,
      COALESCE(SUM(CASE WHEN state = 'reserved' AND step = ${OFFER_STEP} THEN stars END), 0) AS offered FROM send_stars WHERE ${where}`).get(...params) as Row;
    return { settled: num(row.settled), reserved: num(row.reserved), offered: num(row.offered) };
  }

  /** Forget the ledger of days long past. */
  pruneStars(): number {
    return num(this.db.prepare('DELETE FROM send_stars WHERE day < ?').run(starsDay(this.now() - STARS_KEPT_DAYS * 86_400_000)).changes);
  }

  /** Compact rows currently held, for the advertised quota. */
  count(userId: string): number {
    return num((this.db.prepare('SELECT COUNT(*) AS n FROM send_intents WHERE user_id = ?').get(userId) as Row).n);
  }
}
