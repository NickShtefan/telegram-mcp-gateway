/**
 * Staging of files a client uploads for publishing. Bytes arrive in bounded chunks through the
 * authenticated ingress and live in a private directory of the gateway under gateway-chosen names.
 * The client's file name is a label only. An asset becomes usable after the gateway itself has
 * verified its size and SHA-256. Staging never contacts Telegram: uploads to Telegram happen while
 * a confirmed plan executes.
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { GatewayError } from '../core/errors.js';
import type { Logger } from '../core/log.js';
import type { AssetRecord, AssetStore } from '../writegate/assetStore.js';
import { sniffMedia, type RandomRead } from './mediaSniff.js';
import { fileNameProblem } from './sendPayload.js';

function invalid(message: string): never { throw new GatewayError('INVALID_ARGUMENT', message); }

export interface AssetPolicy {
  /** Largest single file the owner lets a client stage. */
  fileMaxBytes: number;
  /** Staged bytes one profile may hold at a time, including uploads in progress. */
  quotaBytes: number;
  /** Uploads one profile may have in progress. */
  activeUploads: number;
  /** Largest chunk the ingress accepts. */
  chunkBytes: number;
  /** An upload with no new chunk for this long is discarded. */
  idleMs: number;
  /** A finalized asset no plan holds is discarded after this long. An upload may also take no longer than this in all. */
  ttlMs: number;
  /** Once its message is delivered, a staged file is kept this long for another send. */
  afterSendMs: number;
  /**
   * Directories of the client's machine the owner lets the upload helper read files from, each absolute or starting with `~`.
   * Empty: the helper's working directory alone. The helper asks the daemon for them; a client's own environment cannot widen them.
   */
  sourceRoots: string[];
}

/** 2000 MiB is what Telegram accepts from a non-Premium account: 4000 parts of 512 KiB. */
export const DEFAULT_ASSET_POLICY: AssetPolicy = {
  fileMaxBytes: 2000 * 1024 * 1024, quotaBytes: 4096 * 1024 * 1024, activeUploads: 8, chunkBytes: 4 * 1024 * 1024,
  idleMs: 60 * 60_000, ttlMs: 24 * 3_600_000, afterSendMs: 60 * 60_000, sourceRoots: [],
};

export type AssetLifecycle = 'uploading' | 'finalized' | 'referenced' | 'in_use';

export interface AssetView {
  record: AssetRecord;
  lifecycle: AssetLifecycle;
  /** Plans that may still execute with the asset. */
  holders: string[];
  /** The declaration matched a file that is already staged: nothing needs to be transferred. */
  reused?: boolean;
}

export interface AssetDeclaration {
  filename: string;
  bytes: number;
  sha256: string;
}

export interface AssetServiceDeps {
  store: AssetStore;
  /** Private staging directory, created and owned by the gateway. */
  dir: string;
  policy?: Partial<AssetPolicy>;
  /** Throws when the profile may not stage files for this account right now. */
  authorize(userId: string, accountId: string): void;
  now?: () => number;
  log: Logger;
  /** Whether the owner lets requests name files by URL (TG_MCP_URL_FILES): only then do the hints offer it. */
  urlFiles?: () => boolean;
}

const HASH_READ = 256 * 1024;

export class AssetService {
  readonly policy: AssetPolicy;
  private readonly now: () => number;
  private readonly busy = new Map<string, Promise<unknown>>();
  private prepared = false;

  constructor(private readonly deps: AssetServiceDeps) {
    const custom = Object.fromEntries(Object.entries(deps.policy ?? {}).filter(([, v]) => typeof v === 'number'));
    this.policy = { ...DEFAULT_ASSET_POLICY, ...custom, sourceRoots: [...(deps.policy?.sourceRoots ?? [])] };
    this.now = deps.now ?? (() => Date.now());
  }

  private path(id: string, part: boolean): string {
    return join(this.deps.dir, id + (part ? '.part' : '.bin'));
  }

  /** The staging directory exists, is a real directory of this process and is closed to other users. */
  private async directory(): Promise<void> {
    if (!this.prepared) await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
    const st = await lstat(this.deps.dir);
    const foreign = typeof process.getuid === 'function' && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0);
    if (!st.isDirectory() || st.isSymbolicLink() || foreign) {
      throw new GatewayError('UNAVAILABLE', 'The gateway staging directory is not private. The owner has to check it.');
    }
    this.prepared = true;
  }

  /** One writer per asset at a time: chunks, finalization and removal never interleave. */
  private serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (this.busy.get(id) ?? Promise.resolve()).then(work, work);
    const settled = run.catch(() => undefined).finally(() => { if (this.busy.get(id) === settled) this.busy.delete(id); });
    this.busy.set(id, settled);
    return run;
  }

  /** An asset of this profile. Another profile's asset is indistinguishable from a missing one. */
  /** How a file is staged again: by tg-mcp upload, and by URL only where the owner lets the daemon download. */
  private restage(): string {
    return this.deps.urlFiles?.() ? 'with tg-mcp upload or by its https URL in the request' : 'with tg-mcp upload';
  }

  private own(userId: string, id: string): AssetRecord {
    const record = /^as_[0-9a-f]{12}$/.test(id) ? this.deps.store.get(id) : null;
    if (!record || record.userId !== userId) throw new GatewayError('NOT_FOUND', `Asset "${id}" not found.`);
    this.deps.authorize(userId, record.accountId);
    return record;
  }

  private view(record: AssetRecord): AssetView {
    const holders = this.deps.store.holders(record.id);
    const lifecycle: AssetLifecycle = record.state === 'uploading' ? 'uploading'
      : this.deps.store.inUse(record.id) ? 'in_use' : holders.length ? 'referenced' : 'finalized';
    return { record, lifecycle, holders };
  }

  private async discard(record: AssetRecord): Promise<void> {
    this.deps.store.remove(record.id);
    for (const part of [true, false]) await unlink(this.path(record.id, part)).catch(() => undefined);
  }

  /**
   * Reserve a staging slot for one declared file, or answer with the file when exactly these bytes
   * under this name are already staged. Nothing is written to Telegram.
   */
  async begin(userId: string, accountId: string, declared: AssetDeclaration): Promise<AssetView> {
    this.deps.authorize(userId, accountId);
    const { filename, bytes, sha256 } = declared;
    const name = fileNameProblem(filename);
    if (name) invalid(`filename is ${name}.`);
    if (!Number.isSafeInteger(bytes) || bytes <= 0) invalid('bytes is the exact file size, a positive integer.');
    if (bytes > this.policy.fileMaxBytes) invalid(`The file is ${bytes} bytes; this gateway stages files up to ${this.policy.fileMaxBytes} bytes (owner setting).`);
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) invalid('sha256 is the lowercase hex SHA-256 of the file.');
    await this.directory();
    // From here to the insert nothing waits, so declarations made at the same moment cannot pass the limits together.
    const staged = this.deps.store.findFinalized(userId, accountId, { sha256, bytes, filename });
    if (staged) {
      this.deps.store.extend(staged.id, this.now() + this.policy.ttlMs);
      return { ...this.view(this.deps.store.get(staged.id)!), reused: true };
    }
    const usage = this.deps.store.usage(userId);
    const listing = 'tg_send op=upload_status lists the staged files of this profile and op=upload_abort removes one.';
    if (usage.uploading >= this.policy.activeUploads) {
      throw new GatewayError('LIMIT_REACHED', `This profile already has ${usage.uploading} uploads in progress, the gateway limit. Finish or abort one first: ${listing}`);
    }
    if (usage.bytes + bytes > this.policy.quotaBytes) {
      throw new GatewayError('LIMIT_REACHED', `Staging this file would exceed the profile quota of ${this.policy.quotaBytes} bytes (${usage.bytes} in use). Remove files that are no longer needed: ${listing}`);
    }
    const id = `as_${randomBytes(6).toString('hex')}`;
    // The record exists before its file, so housekeeping never sees an unexplained file.
    const record = this.deps.store.create({ id, userId, accountId, filename, bytes, sha256, expiresAt: this.now() + this.policy.idleMs });
    try {
      const file = await open(this.path(id, true), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      await file.close();
    } catch (err) {
      this.deps.store.remove(id);
      throw err;
    }
    return this.view(record);
  }

  /** Append one chunk at the current write position. A chunk at any other offset is refused with the position to resume from. */
  append(userId: string, id: string, offset: number, chunk: Buffer): Promise<AssetView> {
    return this.serial(id, async () => {
      const record = this.own(userId, id);
      if (record.state !== 'uploading') invalid(`Asset ${id} is already finalized.`);
      if (record.expiresAt <= this.now()) {
        await this.discard(record);
        throw new GatewayError('LIMIT_REACHED', `Upload ${id} was idle too long and was discarded. Start it again.`);
      }
      if (offset !== record.received) {
        throw new GatewayError('EDIT_CONFLICT', `Upload ${id} continues at offset ${record.received}, not ${offset}.`);
      }
      if (chunk.length === 0 || chunk.length > this.policy.chunkBytes) invalid(`A chunk carries 1 to ${this.policy.chunkBytes} bytes.`);
      if (record.received + chunk.length > record.bytes) invalid(`The chunk exceeds the declared size of ${record.bytes} bytes.`);
      await this.directory();
      const file = await open(this.path(id, true), constants.O_WRONLY | constants.O_NOFOLLOW);
      try {
        const st = await file.stat();
        if (!st.isFile() || st.nlink !== 1 || st.size !== record.received) throw new GatewayError('UNAVAILABLE', 'The staged file changed outside the gateway. Abort this upload.');
        await file.write(chunk, 0, chunk.length, record.received);
      } finally {
        await file.close();
      }
      // An upload stays alive while chunks arrive, but not beyond the lifetime of a staged file.
      const expiresAt = Math.min(this.now() + this.policy.idleMs, record.createdAt + this.policy.ttlMs);
      if (!this.deps.store.advance(id, record.received, record.received + chunk.length, expiresAt)) {
        throw new GatewayError('EDIT_CONFLICT', `Upload ${id} moved on meanwhile. Ask for its status and continue from there.`);
      }
      return this.view(this.deps.store.get(id)!);
    });
  }

  /** Verify size and digest from the staged bytes, read the media type from them and make the asset usable. */
  finalize(userId: string, id: string): Promise<AssetView> {
    return this.serial(id, async () => {
      const record = this.own(userId, id);
      if (record.state === 'finalized') return this.view(record);
      if (record.received !== record.bytes) invalid(`Upload ${id} has ${record.received} of ${record.bytes} bytes.`);
      await this.directory();
      // A crash between the rename below and the record update leaves the verified name with an unfinished record.
      let partial = true;
      let file: FileHandle;
      try {
        file = await open(this.path(id, true), constants.O_RDONLY | constants.O_NOFOLLOW);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        partial = false;
        file = await open(this.path(id, false), constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
          throw new GatewayError('NOT_FOUND', `The staged bytes of ${id} are gone. Abort this upload and stage the file again.`);
        });
      }
      let sniffed;
      try {
        const st = await file.stat();
        const hash = createHash('sha256');
        const buffer = Buffer.alloc(HASH_READ);
        let position = 0;
        for (;;) {
          const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
          if (bytesRead === 0) break;
          hash.update(buffer.subarray(0, bytesRead));
          position += bytesRead;
        }
        if (!st.isFile() || st.nlink !== 1 || position !== record.bytes || hash.digest('hex') !== record.sha256) {
          await file.close();
          await this.discard(record);
          throw new GatewayError('EDIT_CONFLICT', `The staged bytes of ${id} do not match the declared size and SHA-256. The upload was discarded.`);
        }
        sniffed = await sniffMedia(this.reader(file), record.bytes);
      } finally {
        await file.close().catch(() => undefined);
      }
      if (partial) await rename(this.path(id, true), this.path(id, false));
      this.deps.store.finalize(id, sniffed, this.now() + this.policy.ttlMs);
      return this.view(this.deps.store.get(id)!);
    });
  }

  private reader(file: FileHandle): RandomRead {
    return async (offset, length) => {
      if (offset < 0 || length <= 0) return Buffer.alloc(0);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    };
  }

  status(userId: string, id: string): AssetView {
    return this.view(this.own(userId, id));
  }

  /** Every staged file of this profile on accounts it still holds, with the space they occupy. */
  list(userId: string): { assets: AssetView[]; bytes: number; quotaBytes: number } {
    const assets: AssetView[] = [];
    for (const record of this.deps.store.list(userId)) {
      try { this.deps.authorize(userId, record.accountId); } catch { continue; }
      assets.push(this.view(record));
    }
    return { assets, bytes: this.deps.store.usage(userId).bytes, quotaBytes: this.policy.quotaBytes };
  }

  /** Remove a staged asset. Refused while a plan that may still run holds it. */
  abort(userId: string, id: string): Promise<AssetView> {
    return this.serial(id, async () => {
      const view = this.view(this.own(userId, id));
      const holding = this.deps.store.holding(id);
      if (holding.length) {
        const waiting = holding.filter(h => h.state === 'prepared').slice(0, 5)
          .map(h => (h.approvalId ? `tg_confirm approval_id ${h.approvalId} action=reject` : `intent ${h.intentId}, whose preview lapses on its own`));
        const running = holding.filter(h => h.state !== 'prepared').slice(0, 5).map(h => h.intentId);
        throw new GatewayError('ASSET_IN_USE', `Asset ${id} is held by ${holding.length} plan(s) that can still run.`
          + (waiting.length ? ` Decline the waiting ones first: ${waiting.join('; ')}.` : '')
          + (running.length ? ` Being sent now: ${running.join(', ')}; read the result with op=status, then abort.` : ''));
      }
      await this.discard(view.record);
      return view;
    });
  }

  /**
   * The messages of these files are delivered: unheld files are kept a short while for another send, then lapse. `by` is the plan or
   * approval that delivered them, which holds them no longer.
   */
  delivered(ids: string[], by?: string): void {
    for (const id of ids) {
      if (this.deps.store.holders(id).every(holder => holder === by)) this.deps.store.shorten(id, this.now() + this.policy.afterSendMs);
    }
  }

  /** Finalized assets of this profile and account for a new plan. Refuses a missing, foreign, unfinished or lapsed asset. */
  resolve(userId: string, accountId: string, ids: string[]): AssetRecord[] {
    return ids.map(id => {
      let record: AssetRecord;
      try { record = this.own(userId, id); } catch (err) {
        if (!(err instanceof GatewayError) || err.code !== 'NOT_FOUND') throw err;
        throw new GatewayError('NOT_FOUND', `Asset "${id}" not found: it was removed, or lapsed ${Math.round(this.policy.ttlMs / 3_600_000)} hours after staging. `
          + `Stage the file again, ${this.restage()}; a repeat of an earlier request is still recognized by the file content.`);
      }
      if (record.accountId !== accountId) invalid(`Asset ${id} was staged for account ${record.accountId}. Stage it for this account.`);
      if (record.state !== 'finalized') invalid(`Asset ${id} is still uploading: ${record.received} of ${record.bytes} bytes.`);
      if (record.expiresAt <= this.now() && this.deps.store.holders(id).length === 0) invalid(`Asset ${id} has expired. Stage the file again, ${this.restage()}.`);
      return record;
    });
  }

  /**
   * Open a finalized asset for one execution. `read` returns consecutive parts; `verify` recomputes
   * the digest of everything that was read and fails when the staged bytes differ from the approved ones.
   */
  async openForSend(record: Pick<AssetRecord, 'id' | 'bytes' | 'sha256'>): Promise<{ read: RandomRead; verify(): void; close(): Promise<void> }> {
    await this.directory();
    const file = await open(this.path(record.id, false), constants.O_RDONLY | constants.O_NOFOLLOW).catch(err => {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      throw new GatewayError('NOT_FOUND', `The staged file of asset ${record.id} is gone. Nothing was sent. Stage the file again, ${this.restage()}, and prepare the request again.`);
    });
    const st = await file.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size !== record.bytes) {
      await file.close();
      throw new GatewayError('EDIT_CONFLICT', `The staged file of asset ${record.id} is not the approved one. Nothing was sent.`);
    }
    const hash = createHash('sha256');
    let expected = 0;
    const raw = this.reader(file);
    return {
      read: async (offset, length) => {
        const part = await raw(offset, length);
        // The digest covers the bytes in file order, exactly once.
        if (offset === expected) { hash.update(part); expected += part.length; }
        return part;
      },
      verify: () => {
        if (expected !== record.bytes || hash.digest('hex') !== record.sha256) {
          throw new GatewayError('EDIT_CONFLICT', `The staged bytes of asset ${record.id} changed after approval. Nothing was sent.`);
        }
      },
      close: () => file.close(),
    };
  }

  /** Housekeeping: drop idle uploads, lapsed assets no runnable plan holds, and files without a record. */
  async sweep(): Promise<number> {
    let removed = 0;
    for (const candidate of this.deps.store.removable()) {
      await this.serial(candidate.id, async () => {
        // Decided again inside the lane: a declaration may have renewed the file, or a plan may hold it by now.
        const record = this.deps.store.get(candidate.id);
        if (!record || record.expiresAt > this.now() || this.deps.store.holders(record.id).length) return;
        await this.discard(record);
        removed++;
      });
    }
    try {
      // The directory is read before the records: a file declared meanwhile has its record by the time the records are read.
      const names = await readdir(this.deps.dir);
      const known = new Set(this.deps.store.ids());
      for (const name of names) {
        const id = /^(as_[0-9a-f]{12})\.(?:part|bin)$/.exec(name)?.[1];
        if (id && !known.has(id) && !this.busy.has(id)) await unlink(join(this.deps.dir, name)).catch(() => undefined);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.deps.log.warn('staging sweep failed', { error: (err as Error).message });
    }
    return removed;
  }
}
