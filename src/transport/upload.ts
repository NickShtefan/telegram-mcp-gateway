/**
 * Upload ingress of the daemon: the routes a first-party client helper uses to stage a file for
 * publishing. Requests arrive already authenticated and checked for Host and Origin by the HTTP
 * server; every route checks the profile's grants again, because a staging ID is an identifier and
 * never a credential. Bodies are bounded: metadata is small JSON and a chunk is at most one policy
 * chunk. Nothing here contacts Telegram.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { GatewayError, isGatewayError, type GatewayErrorCode } from '../core/errors.js';
import type { Logger } from '../core/log.js';
import type { Principal } from '../policy/access.js';
import type { AssetService, AssetView } from '../services/assets.js';

export interface UploadContext {
  assets: AssetService;
  principal: Principal;
  /** Resolves the requested or default account of this profile, with the access check. */
  account(requested?: string): string;
  readBody(req: IncomingMessage, limit: number): Promise<Buffer>;
  /** Journal of what was staged, finalized or removed, like the journal of tool calls. Chunks are not recorded one by one. */
  audit(entry: { op: 'declare' | 'finalize' | 'abort'; accountId: string | null; args: Record<string, unknown>; startedAt: number; error?: unknown }): void;
  now(): number;
  log: Logger;
}

const STATUS: Partial<Record<GatewayErrorCode, number>> = {
  INVALID_ARGUMENT: 400, ACCESS_DENIED: 403, NOT_FOUND: 404, EDIT_CONFLICT: 409, ASSET_IN_USE: 409, LIMIT_REACHED: 429, UNAVAILABLE: 503,
};
const METADATA_BYTES = 16 * 1024;

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store', ...headers });
  res.end(text);
}

/** What a client may know about its own asset. Paths inside the gateway are never exposed. */
export function describeAsset(view: AssetView): Record<string, unknown> {
  const { record } = view;
  const sniffed = record.sniffed;
  return {
    asset_id: record.id, state: view.lifecycle, filename: record.filename, bytes: record.bytes, received: record.received, sha256: record.sha256,
    account: record.accountId, expires_at: Math.floor(record.expiresAt / 1000),
    ...(sniffed ? { type: sniffed.type, mime: sniffed.mime,
      ...(sniffed.width !== undefined ? { width: sniffed.width, height: sniffed.height } : {}),
      ...(sniffed.duration !== undefined ? { duration: sniffed.duration } : {}),
      ...(sniffed.animated ? { animated: true } : {}), ...(sniffed.opus ? { opus: true } : {}),
      ...(sniffed.hasVideo !== undefined ? { has_video: sniffed.hasVideo, has_audio: sniffed.hasAudio === true } : {}) } : {}),
    ...(view.holders.length ? { held_by: view.holders } : {}),
    ...(view.reused ? { reused: true } : {}),
  };
}

function fail(res: ServerResponse, err: unknown, log: Logger): void {
  if ((err as Error)?.message === 'body dropped') return;
  if ((err as Error)?.message === 'body too large') return send(res, 413, { error: { code: 'INVALID_ARGUMENT', message: 'The request body is larger than this route accepts.' } }, { Connection: 'close' });
  if (isGatewayError(err)) return send(res, STATUS[err.code] ?? 500, { error: { code: err.code, message: err.message } });
  log.error('upload request failed', { error: (err as Error)?.stack ?? String(err) });
  send(res, 500, { error: { code: 'UNAVAILABLE', message: 'Internal gateway error.' } });
}

/** `/upload` routes. The caller has authenticated the bearer token and verified Host and Origin. */
export async function handleUpload(req: IncomingMessage, res: ServerResponse, ctx: UploadContext): Promise<void> {
  const { assets, principal } = ctx;
  const url = new URL(req.url ?? '/', 'http://gateway.invalid');
  const parts = url.pathname.split('/').filter(Boolean);
  const startedAt = ctx.now();
  /** Run one journaled operation: the record names the asset and the outcome, never the bytes. */
  const journaled = async (op: 'declare' | 'finalize' | 'abort', args: Record<string, unknown>, work: () => Promise<AssetView>): Promise<AssetView> => {
    try {
      const view = await work();
      ctx.audit({ op, accountId: view.record.accountId, args: { ...args, asset_id: view.record.id, bytes: view.record.bytes }, startedAt });
      return view;
    } catch (err) {
      ctx.audit({ op, accountId: null, args, startedAt, error: err });
      throw err;
    }
  };
  try {
    // What the helper needs before it reads a file: the directories the owner lets it read from.
    if (parts.length === 1 && req.method === 'GET') return send(res, 200, { source_roots: assets.policy.sourceRoots });
    if (parts.length === 1 && req.method === 'POST') {
      let declared: unknown;
      try { declared = JSON.parse((await ctx.readBody(req, METADATA_BYTES)).toString('utf8')); } catch (err) {
        if (/^body /.test((err as Error).message)) throw err;
        throw new GatewayError('INVALID_ARGUMENT', 'The upload declaration must be a JSON object.');
      }
      const d = declared as { account?: unknown; filename?: unknown; bytes?: unknown; sha256?: unknown } | null;
      if (!d || typeof d !== 'object' || Array.isArray(d)) throw new GatewayError('INVALID_ARGUMENT', 'The upload declaration must be a JSON object.');
      const view = await journaled('declare', {}, () => assets.begin(principal.userId, ctx.account(typeof d.account === 'string' ? d.account : undefined),
        { filename: d.filename as string, bytes: d.bytes as number, sha256: d.sha256 as string }));
      return send(res, view.reused ? 200 : 201, { ...describeAsset(view), chunk_bytes: assets.policy.chunkBytes });
    }
    const id = parts[1] ?? '';
    if (parts.length === 2 && req.method === 'PUT') {
      const offset = url.searchParams.get('offset') ?? '';
      if (!/^\d{1,15}$/.test(offset)) throw new GatewayError('INVALID_ARGUMENT', 'offset is the byte position of this chunk.');
      const length = Number(req.headers['content-length']);
      // Refuse an oversized chunk from its header, before reading it.
      if (!Number.isSafeInteger(length) || length <= 0 || length > assets.policy.chunkBytes) {
        throw new GatewayError('INVALID_ARGUMENT', `A chunk needs Content-Length between 1 and ${assets.policy.chunkBytes}.`);
      }
      // The grant is checked before the body is read and again when it is written.
      assets.status(principal.userId, id);
      const chunk = await ctx.readBody(req, assets.policy.chunkBytes);
      return send(res, 200, describeAsset(await assets.append(principal.userId, id, Number(offset), chunk)));
    }
    if (parts.length === 3 && parts[2] === 'finalize' && req.method === 'POST') {
      return send(res, 200, describeAsset(await journaled('finalize', { asset_id: id }, () => assets.finalize(principal.userId, id))));
    }
    if (parts.length === 2 && req.method === 'GET') return send(res, 200, describeAsset(assets.status(principal.userId, id)));
    if (parts.length === 2 && req.method === 'DELETE') {
      return send(res, 200, { ...describeAsset(await journaled('abort', { asset_id: id }, () => assets.abort(principal.userId, id))), state: 'removed' });
    }
    send(res, parts.length >= 1 && parts.length <= 3 ? 405 : 404, { error: { code: 'INVALID_ARGUMENT', message: 'Unknown upload route or method.' } });
  } catch (err) {
    fail(res, err, ctx.log);
  }
}
