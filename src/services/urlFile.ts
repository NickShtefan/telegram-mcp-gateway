/**
 * Files a request names by an https URL. The gateway downloads such a file once, at preparation, and stages it as if a client had
 * uploaded it, so the plan, the preview and the confirmation see fixed bytes with their size and SHA-256. Only public addresses
 * are reached: every address a name resolves to is checked, the connection goes to the checked address, and every redirect is
 * checked again. No cookie, token or other credential is ever sent.
 */
import { createHash } from 'node:crypto';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage, RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import type { Readable } from 'node:stream';
import { GatewayError } from '../core/errors.js';
import type { AssetService } from './assets.js';
import { checkFileUrl, publicAddress } from './fileUrl.js';
import { fileNameProblem } from './sendPayload.js';

/** Largest file the gateway downloads for a request. */
export const URL_FILE_MAX_BYTES = 50 * 1024 * 1024;
/** Redirects followed for one file. */
export const URL_FILE_REDIRECTS = 5;
/** No answer, or no new bytes, for this long stops a download. */
export const URL_FILE_IDLE_MS = 15_000;
/** One download takes no longer than this in all. */
export const URL_FILE_TOTAL_MS = 45_000;
/** Files one request may name by URL. */
export const URL_FILES_PER_REQUEST = 20;
/**
 * All downloads of one request take no longer than this together, waiting for a free place included: a client that gives a tool
 * call about a minute still hears the answer.
 */
export const URL_FILES_TOTAL_MS = 50_000;
/** Downloads that run at the same time in the gateway, for all requests together: at most this many files are held in memory. */
export const URL_FILES_AT_ONCE = 3;
/** Of these, the downloads of one profile: a profile that keeps its places busy leaves one to the others. */
export const URL_FILES_PER_PROFILE = 2;
/** Longest URL a message of the gateway repeats in full; a longer one is cut. */
const URL_SHOWN = 200;
/** Longest host and path the preview shows of a URL. */
const HOST_SHOWN = 64;
const PATH_SHOWN = 40;

/** A URL as a refusal repeats it: cut after 200 characters. */
export function clipUrl(url: string): string {
  return url.length > URL_SHOWN ? `${url.slice(0, URL_SHOWN)}...` : url;
}

/** A host as the preview names it: whole, or its end, which names its domain. */
export function shownHost(href: string): string {
  const { host } = new URL(href);
  return host.length > HOST_SHOWN ? `...${host.slice(-(HOST_SHOWN - 3))}` : host;
}

/** A URL as the preview names the origin of a file: its host as shownHost gives it, then the start of its path and query. */
export function shownUrl(href: string): string {
  const url = new URL(href);
  const rest = `${url.pathname}${url.search}`;
  return `${url.protocol}//${shownHost(href)}${rest.length > PATH_SHOWN ? `${rest.slice(0, PATH_SHOWN - 3)}...` : rest}`;
}

/** Where a redirect leads, as a refusal names it: the scheme and the host, never the rest of what the server wrote. */
function shownTarget(url: URL): string {
  return url.host ? `${serverText(url.protocol)}//${shownHost(url.href)}` : serverText(url.protocol);
}

/** Text a server chose, as a refusal repeats it: printable characters, and short. */
function serverText(text: string): string {
  const plain = text.replace(/[^\x20-\x7e]/g, '?');
  return plain.length > 40 ? `${plain.slice(0, 40)}...` : plain;
}

function refuse(message: string): never { throw new GatewayError('INVALID_ARGUMENT', message); }

type Resolve = (hostname: string, options: { all: true; verbatim: true }, callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

/**
 * A lookup for the connection: the name is resolved once, every address it has must be public, and the connection goes to one of
 * these addresses, so a second answer of the name server cannot send it elsewhere.
 */
export function publicLookup(resolve: Resolve = dnsLookup as unknown as Resolve): LookupFunction {
  return ((hostname: string, options: { all?: boolean; family?: number | string }, callback: (...args: unknown[]) => void) => {
    resolve(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) return callback(err);
      const blocked = addresses.find(a => !publicAddress(a.address));
      if (blocked || addresses.length === 0) {
        return callback(Object.assign(new Error(`${hostname} resolves to an address that is not public`), { code: 'ENOTPUBLIC' }));
      }
      if (options.all) return callback(null, addresses);
      const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family;
      const pick = addresses.find(a => !family || a.family === family) ?? addresses[0]!;
      callback(null, pick.address, pick.family);
    });
  }) as LookupFunction;
}

export interface UrlResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Readable;
}

/** Opens one GET request to a URL that was checked, with the lookup that checks its addresses. Tests replace it. */
export type OpenUrl = (url: URL, lookup: LookupFunction, signal: AbortSignal) => Promise<UrlResponse>;

/** The request function of node:https, or of node:http in a test against a server of this machine. */
export type Requester = (url: URL, options: RequestOptions, callback: (res: IncomingMessage) => void) => ClientRequest;

/**
 * An opener of downloads. A connection that is silent for `idleMs`, before the answer or while its bytes come, ends with an
 * error of code ETIMEDOUT, which the body reports as well: the download names the silence rather than a broken connection.
 */
export function opener(request: Requester = httpsRequest, idleMs = URL_FILE_IDLE_MS): OpenUrl {
  return (url, lookup, signal) => new Promise((resolve, reject) => {
    let answer: IncomingMessage | undefined;
    const req = request(url, {
      method: 'GET', lookup, agent: false, signal, timeout: idleMs,
      headers: { 'user-agent': 'tg-mcp-gateway', accept: '*/*', 'accept-encoding': 'identity' },
    }, res => { answer = res; resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res }); });
    req.on('timeout', () => {
      const idle = Object.assign(new Error('idle'), { code: 'ETIMEDOUT' });
      answer?.destroy(idle);
      req.destroy(idle);
    });
    req.on('error', reject);
    req.end();
  });
}

export const openUrl: OpenUrl = opener();

/**
 * Places for downloads that run at the same time, with a share for each owner. A download waits for a place its owner may take;
 * one that waits gives up when its signal stops it. A place that is returned goes to the first download that waits and may take
 * it, so an owner at its share does not hold up the others.
 */
export class DownloadSlots {
  private free: number;
  private readonly held = new Map<string, number>();
  private readonly waiting: Array<{ owner: string; go(release: () => void): void }> = [];

  constructor(size: number, private readonly share = size) { this.free = size; }

  /** Take a place for an owner; the function it gives back returns it. */
  take(signal: AbortSignal, owner: string): Promise<() => void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.room(owner)) return Promise.resolve(this.hold(owner));
    return new Promise((resolve, reject) => {
      const entry = { owner, go: (release: () => void) => { signal.removeEventListener('abort', quit); resolve(release); } };
      const quit = (): void => {
        const at = this.waiting.indexOf(entry);
        if (at >= 0) this.waiting.splice(at, 1);
        reject(signal.reason);
      };
      this.waiting.push(entry);
      signal.addEventListener('abort', quit, { once: true });
    });
  }

  private room(owner: string): boolean {
    return this.free > 0 && (this.held.get(owner) ?? 0) < this.share;
  }

  private hold(owner: string): () => void {
    this.free--;
    this.held.set(owner, (this.held.get(owner) ?? 0) + 1);
    let returned = false;
    return () => {
      if (returned) return;
      returned = true;
      this.free++;
      const left = this.held.get(owner)! - 1;
      if (left > 0) this.held.set(owner, left); else this.held.delete(owner);
      for (let at = 0; at < this.waiting.length && this.free > 0;) {
        const next = this.waiting[at]!;
        if (!this.room(next.owner)) { at++; continue; }
        this.waiting.splice(at, 1);
        next.go(this.hold(next.owner));
      }
    };
  }
}

export interface DownloadedFile {
  /** The URL as it was asked for, without a fragment. */
  url: string;
  /** Where the bytes came from after redirects. */
  finalUrl: string;
  filename: string;
  /** The bytes in blocks of at most 1 MiB: they are not copied into one buffer. */
  parts: Buffer[];
  size: number;
  sha256: string;
}

/** Extensions for a name the server gives without one, by the type it declares. The gateway reads the type from the bytes itself. */
const EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp', 'video/mp4': '.mp4', 'video/quicktime': '.mov',
  'video/webm': '.webm', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/ogg': '.ogg', 'application/pdf': '.pdf',
};

/** The name a server gives the file, or the last part of its path, as a file name the gateway accepts. */
export function fileNameOf(url: URL, disposition: string | undefined, type = ''): string {
  const candidates: string[] = [];
  const star = disposition && /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(disposition);
  if (star) { try { candidates.push(decodeURIComponent(star[1]!.trim())); } catch { /* not a name */ } }
  const plain = disposition && /filename\s*=\s*("([^"]*)"|[^;]+)/.exec(disposition);
  if (plain) candidates.push((plain[2] ?? plain[1]!).trim());
  const last = url.pathname.split('/').filter(Boolean).pop();
  if (last) { try { candidates.push(decodeURIComponent(last)); } catch { candidates.push(last); } }
  const name = candidates.find(candidate => fileNameProblem(candidate) === null) ?? 'file';
  const extension = EXTENSIONS[type];
  return extension && !/\.[A-Za-z0-9]{1,8}$/.test(name) && fileNameProblem(name + extension) === null ? name + extension : name;
}

/** The size of a block the bytes of a download are gathered in. */
const BLOCK_BYTES = 1024 * 1024;

/**
 * The bytes of a download gathered into blocks as they come: a server that sends them a few at a time costs no more memory than
 * the bytes. With a declared size the last block is as long as the rest; without one the unfilled end is dropped at the close.
 */
class Gathered {
  readonly parts: Buffer[] = [];
  size = 0;
  private block: Buffer | null = null;
  private filled = 0;

  constructor(private readonly declared: number | null) {}

  add(piece: Buffer): void {
    for (let rest = piece; rest.length > 0;) {
      if (this.block === null) {
        this.block = Buffer.allocUnsafe(Math.max(1, this.declared === null ? BLOCK_BYTES : Math.min(BLOCK_BYTES, this.declared - this.size)));
        this.filled = 0;
      }
      const take = Math.min(rest.length, this.block.length - this.filled);
      rest.copy(this.block, this.filled, 0, take);
      this.filled += take;
      this.size += take;
      rest = rest.subarray(take);
      if (this.filled === this.block.length) { this.parts.push(this.block); this.block = null; }
    }
  }

  close(): Buffer[] {
    if (this.block !== null && this.filled > 0) this.parts.push(Buffer.from(this.block.subarray(0, this.filled)));
    this.block = null;
    return this.parts;
  }
}

function failed(what: string, url: string, why: string): never {
  throw new GatewayError('UNAVAILABLE', `${what}: the file at ${url} could not be downloaded: ${why}. It was not staged.`);
}

export interface DownloadOptions {
  open?: OpenUrl;
  lookup?: LookupFunction;
  maxBytes?: number;
  totalMs?: number;
  /** Stops the download from outside, as when the downloads of the whole request run out of time. */
  signal?: AbortSignal;
}

/** Download one file within the limits, following checked redirects. `what` names the place of the request that holds the URL. */
export async function downloadFile(raw: string, what: string, options: DownloadOptions = {}): Promise<DownloadedFile> {
  const { open = openUrl, lookup = publicLookup(), maxBytes = URL_FILE_MAX_BYTES, totalMs = URL_FILE_TOTAL_MS } = options;
  let url = checkFileUrl(raw, what);
  const start = url.href;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), totalMs);
  const outside = options.signal;
  const stop = () => controller.abort();
  outside?.addEventListener('abort', stop);
  if (outside?.aborted) controller.abort();
  // The downloads of the request ran out of time, or the call was given up: a signal of AbortSignal.timeout stops with a TimeoutError.
  const late = () => (!outside?.aborted ? `it took longer than ${totalMs / 1000} seconds`
    : (outside.reason as Error | undefined)?.name === 'TimeoutError' ? `the downloads of this request took longer than ${URL_FILES_TOTAL_MS / 1000} seconds together`
      : 'the request was stopped');
  try {
    for (let hop = 0; ; hop++) {
      let res: UrlResponse;
      try { res = await open(url, lookup, controller.signal); } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOTPUBLIC') refuse(`${what}: ${shownHost(url.href)} is not on the public internet${hop ? ` (after ${hop} redirect${hop > 1 ? 's' : ''})` : ''}.`);
        failed(what, raw, controller.signal.aborted ? late() : code === 'ETIMEDOUT' ? `the server did not answer for ${URL_FILE_IDLE_MS / 1000} seconds`
          : `the connection failed (${serverText(code ?? (err as Error).message)})`);
      }
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        res.body.destroy();
        const location = res.headers.location;
        if (!location) failed(what, raw, `a redirect (${res.status}) without a new address`);
        if (hop >= URL_FILE_REDIRECTS) failed(what, raw, `more than ${URL_FILE_REDIRECTS} redirects`);
        let next: URL;
        try { next = new URL(location, url); } catch { failed(what, raw, 'a redirect to an address that is not a URL'); }
        // The address is the server's: a refusal names its scheme and host only.
        url = checkFileUrl(next.href, `${what} (redirected to ${shownTarget(next)})`);
        continue;
      }
      if (res.status !== 200) { res.body.destroy(); failed(what, raw, `the server answered ${res.status}`); }
      const type = String(res.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      if (type === 'text/html' || type === 'application/xhtml+xml') {
        res.body.destroy();
        refuse(`${what}: ${raw} is a web page, not a file. A link to a page goes into the text, where Telegram shows its card.`);
      }
      const encoding = String(res.headers['content-encoding'] ?? 'identity').toLowerCase();
      if (encoding !== 'identity') { res.body.destroy(); failed(what, raw, `the server sent it encoded (${serverText(encoding)})`); }
      const header = res.headers['content-length'];
      const declared = header === undefined || !/^\d+$/.test(header) ? null : Number(header);
      const tooLarge = maxBytes < URL_FILE_MAX_BYTES
        ? `${what}: the file at ${raw} is larger than ${maxBytes} bytes, the most this gateway stages (owner setting).`
        : `${what}: the file at ${raw} is larger than ${maxBytes} bytes, the most the gateway downloads. Stage a larger file with tg-mcp upload.`;
      if (declared !== null && declared > maxBytes) { res.body.destroy(); refuse(tooLarge); }
      // The pieces are gathered into blocks and hashed on the way: the file is never copied into a second buffer.
      const gathered = new Gathered(declared);
      const hash = createHash('sha256');
      try {
        for await (const chunk of res.body) {
          const piece = chunk as Buffer;
          if (gathered.size + piece.length > maxBytes) { res.body.destroy(); refuse(tooLarge); }
          if (declared !== null && gathered.size + piece.length > declared) { res.body.destroy(); failed(what, raw, `the server sent more than the ${declared} bytes it declared`); }
          gathered.add(piece);
          hash.update(piece);
        }
      } catch (err) {
        if (err instanceof GatewayError) throw err;
        failed(what, raw, controller.signal.aborted ? late() : (err as NodeJS.ErrnoException).code === 'ETIMEDOUT'
          ? `the server sent nothing for ${URL_FILE_IDLE_MS / 1000} seconds` : 'the transfer broke off');
      }
      if (controller.signal.aborted) failed(what, raw, late());
      const size = gathered.size;
      if (size === 0) failed(what, raw, 'the server sent no bytes');
      if (declared !== null && declared !== size) failed(what, raw, `the server sent ${size} of ${declared} bytes`);
      return { url: start, finalUrl: url.href, filename: fileNameOf(url, res.headers['content-disposition'], type), parts: gathered.close(), size, sha256: hash.digest('hex') };
    }
  } finally {
    clearTimeout(timer);
    outside?.removeEventListener('abort', stop);
  }
}

/** The pieces of a file as chunks of at most `size` bytes: a piece that holds a whole chunk is not copied, others are joined one chunk at a time. */
function* chunked(parts: Buffer[], size: number): Generator<Buffer> {
  let pending: Buffer[] = [];
  let length = 0;
  for (const part of parts) {
    for (let rest = part; rest.length > 0;) {
      if (length === 0 && rest.length >= size) { yield rest.subarray(0, size); rest = rest.subarray(size); continue; }
      const take = Math.min(rest.length, size - length);
      pending.push(rest.subarray(0, take));
      length += take;
      rest = rest.subarray(take);
      if (length === size) { yield Buffer.concat(pending, length); pending = []; length = 0; }
    }
  }
  if (length > 0) yield Buffer.concat(pending, length);
}

/**
 * Stage downloaded bytes for this profile and account as tg-mcp upload would: the same bytes under the same name already staged
 * are reused. An upload that fails on the way is removed again.
 */
export async function stageDownloaded(assets: Pick<AssetService, 'begin' | 'append' | 'finalize' | 'abort' | 'policy'>, userId: string, accountId: string,
  file: Pick<DownloadedFile, 'filename' | 'parts' | 'size' | 'sha256'>): Promise<{ id: string; reused: boolean }> {
  const view = await assets.begin(userId, accountId, { filename: file.filename, bytes: file.size, sha256: file.sha256 });
  const id = view.record.id;
  if (view.reused) return { id, reused: true };
  try {
    let offset = 0;
    for (const chunk of chunked(file.parts, assets.policy.chunkBytes)) {
      await assets.append(userId, id, offset, chunk);
      offset += chunk.length;
    }
    await assets.finalize(userId, id);
  } catch (err) {
    await assets.abort(userId, id).catch(() => undefined);
    throw err;
  }
  return { id, reused: false };
}
