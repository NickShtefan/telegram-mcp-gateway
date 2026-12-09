/**
 * Staged upload records and the plans that hold them. The bytes live in the gateway's private
 * staging directory; this table is the only index of them.
 */
import type { Sniffed } from '../services/mediaSniff.js';
import type { SqliteStorage } from '../storage/sqlite.js';

type Row = Record<string, unknown>;
const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const num = (v: unknown): number => (typeof v === 'bigint' ? Number(v) : Number(v ?? 0));

export type AssetState = 'uploading' | 'finalized';

export interface AssetRecord {
  id: string;
  userId: string;
  accountId: string;
  /** Display name declared by the client. Never used as a path. */
  filename: string;
  bytes: number;
  sha256: string;
  received: number;
  state: AssetState;
  sniffed: Sniffed | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

/** Plan states in which the staged bytes may still be read by an executor. */
const HOLDING = "('prepared', 'executing')";
/**
 * Approvals of an edit that replaces an attachment with a staged file: waiting for the owner and not lapsed, or being carried out.
 * They hold the file as a plan does; the approval names it in its payload, as the upload handle "asset:<id>". `?` is the asset ID,
 * then the time now.
 */
const EDITS = `SELECT a.id AS id, a.id AS approval, CASE a.state WHEN 'pending' THEN 'prepared' ELSE a.state END AS state, a.created_at AS created_at
  FROM approvals a WHERE a.kind = 'replace_media' AND json_extract(a.payload, '$.upload.name') = 'asset:' || ?
  AND (a.state = 'executing' OR (a.state = 'pending' AND a.expires_at > ?))`;

export class AssetStore {
  constructor(private readonly db: SqliteStorage, private readonly now: () => number = () => Date.now()) {}

  private map(r: Row): AssetRecord {
    let sniffed: Sniffed | null = null;
    try { sniffed = typeof r.sniffed === 'string' && r.sniffed ? JSON.parse(r.sniffed) as Sniffed : null; } catch { sniffed = null; }
    return {
      id: str(r.id), userId: str(r.user_id), accountId: str(r.account_id), filename: str(r.filename), bytes: num(r.bytes), sha256: str(r.sha256),
      received: num(r.received), state: str(r.state) as AssetState, sniffed, createdAt: num(r.created_at), updatedAt: num(r.updated_at), expiresAt: num(r.expires_at),
    };
  }

  create(asset: Pick<AssetRecord, 'id' | 'userId' | 'accountId' | 'filename' | 'bytes' | 'sha256' | 'expiresAt'>): AssetRecord {
    const ts = this.now();
    this.db.prepare(
      `INSERT INTO send_assets (id, user_id, account_id, filename, bytes, sha256, received, state, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'uploading', ?, ?, ?)`,
    ).run(asset.id, asset.userId, asset.accountId, asset.filename, asset.bytes, asset.sha256, ts, ts, asset.expiresAt);
    return this.get(asset.id)!;
  }

  get(id: string): AssetRecord | null {
    const row = this.db.prepare('SELECT * FROM send_assets WHERE id = ?').get(id) as Row | undefined;
    return row ? this.map(row) : null;
  }

  /** Advance the write position only from the expected one: two writers cannot both extend the same offset. */
  advance(id: string, from: number, to: number, expiresAt: number): boolean {
    return num(this.db.prepare("UPDATE send_assets SET received = ?, updated_at = ?, expires_at = ? WHERE id = ? AND state = 'uploading' AND received = ?")
      .run(to, this.now(), expiresAt, id, from).changes) > 0;
  }

  finalize(id: string, sniffed: Sniffed, expiresAt: number): boolean {
    return num(this.db.prepare("UPDATE send_assets SET state = 'finalized', sniffed = ?, updated_at = ?, expires_at = ? WHERE id = ? AND state = 'uploading'")
      .run(JSON.stringify(sniffed), this.now(), expiresAt, id).changes) > 0;
  }

  remove(id: string): void {
    this.db.prepare('DELETE FROM send_assets WHERE id = ?').run(id);
  }

  ids(): string[] {
    return (this.db.prepare('SELECT id FROM send_assets').all() as Row[]).map(r => str(r.id));
  }

  /** Every staged file of a profile, oldest first. */
  list(userId: string): AssetRecord[] {
    return (this.db.prepare('SELECT * FROM send_assets WHERE user_id = ? ORDER BY created_at, id').all(userId) as Row[]).map(r => this.map(r));
  }

  /** A verified staged file with exactly these bytes and this name, so the same file need not be staged twice. */
  findFinalized(userId: string, accountId: string, file: Pick<AssetRecord, 'sha256' | 'bytes' | 'filename'>): AssetRecord | null {
    const row = this.db.prepare(
      "SELECT * FROM send_assets WHERE user_id = ? AND account_id = ? AND sha256 = ? AND bytes = ? AND filename = ? AND state = 'finalized' ORDER BY created_at DESC LIMIT 1",
    ).get(userId, accountId, file.sha256, file.bytes, file.filename) as Row | undefined;
    return row ? this.map(row) : null;
  }

  /** Keep a staged file at least until `expiresAt`. */
  extend(id: string, expiresAt: number): void {
    this.db.prepare('UPDATE send_assets SET expires_at = MAX(expires_at, ?), updated_at = ? WHERE id = ?').run(expiresAt, this.now(), id);
  }

  /** Let a staged file lapse no later than `expiresAt`. */
  shorten(id: string, expiresAt: number): void {
    this.db.prepare('UPDATE send_assets SET expires_at = MIN(expires_at, ?), updated_at = ? WHERE id = ?').run(expiresAt, this.now(), id);
  }

  /** Space and upload slots a profile currently occupies. */
  usage(userId: string): { uploading: number; bytes: number } {
    const row = this.db.prepare("SELECT COUNT(CASE WHEN state = 'uploading' THEN 1 END) AS uploading, COALESCE(SUM(bytes), 0) AS bytes FROM send_assets WHERE user_id = ?").get(userId) as Row;
    return { uploading: num(row.uploading), bytes: num(row.bytes) };
  }

  /**
   * Bind the assets of a new plan. Called inside the transaction that creates the plan. Returns the
   * asset that was removed while the plan was being prepared, if there is one: the plan must then not be created.
   */
  hold(intentId: string, assetIds: string[]): string | null {
    for (const assetId of new Set(assetIds)) {
      if (this.db.prepare("SELECT 1 AS ok FROM send_assets WHERE id = ? AND state = 'finalized'").get(assetId) === undefined) return assetId;
      this.db.prepare('INSERT OR IGNORE INTO send_asset_refs (asset_id, intent_id) VALUES (?, ?)').run(assetId, intentId);
    }
    return null;
  }

  /** Plans that may still execute with this asset. */
  holders(assetId: string): string[] {
    return this.holding(assetId).map(holder => holder.intentId);
  }

  /** The same plans with what the owner needs to release them: the approval of a waiting plan, the state of a running one. */
  holding(assetId: string): Array<{ intentId: string; approvalId: string | null; state: string }> {
    return (this.db.prepare(
      `SELECT r.intent_id AS id, i.approval_id AS approval, i.state AS state, i.created_at AS created_at FROM send_asset_refs r JOIN send_intents i ON i.id = r.intent_id
       WHERE r.asset_id = ? AND i.state IN ${HOLDING} UNION ALL ${EDITS} ORDER BY created_at`,
    ).all(assetId, assetId, this.now()) as Row[]).map(r => ({ intentId: str(r.id), approvalId: r.approval === null || r.approval === undefined ? null : str(r.approval), state: str(r.state) }));
  }

  /** A finalized, unexpired file of this profile and account with exactly these bytes: the one named by `asset`, else one under the same name, else the newest. */
  matching(userId: string, accountId: string, file: { asset: string; sha256: string; bytes: number; filename: string }): string | null {
    const found = this.list(userId).filter(item => item.accountId === accountId && item.state === 'finalized' && item.expiresAt > this.now()
      && item.sha256 === file.sha256 && item.bytes === file.bytes);
    return (found.find(item => item.id === file.asset) ?? found.find(item => item.filename === file.filename) ?? found.at(-1))?.id ?? null;
  }

  /** Staged files of a plan. */
  assetsOf(intentId: string): string[] {
    return (this.db.prepare('SELECT asset_id AS id FROM send_asset_refs WHERE intent_id = ?').all(intentId) as Row[]).map(r => str(r.id));
  }

  /** Whether a running plan is reading the asset right now. */
  inUse(assetId: string): boolean {
    return this.holding(assetId).some(holder => holder.state === 'executing');
  }

  /** Assets past their lifetime that no plan can still execute with. */
  removable(): AssetRecord[] {
    return (this.db.prepare(
      `SELECT a.* FROM send_assets a WHERE a.expires_at <= ? AND NOT EXISTS (
         SELECT 1 FROM send_asset_refs r JOIN send_intents i ON i.id = r.intent_id WHERE r.asset_id = a.id AND i.state IN ${HOLDING})`,
    ).all(this.now()) as Row[]).map(r => this.map(r)).filter(record => this.holding(record.id).length === 0);
  }
}
