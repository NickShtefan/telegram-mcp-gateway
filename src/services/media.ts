/**
 * Images and media: photos, albums, video previews, and the files of rich messages. Files go into a
 * shared directory readable by agents; responses contain file paths.
 *
 * Includes data-center migration retries, on-disk caching, size selection,
 * individual file limits, and directory quotas.
 */
import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { Api } from 'teleproto';
import { createLogger, type Logger } from '../core/log.js';
import type { SharedFiles } from '../core/safeFs.js';
import { sleep } from '../core/time.js';
import type { Tg, TgCallOptions } from '../core/tg.js';
import { normalizeMedia, type MediaDto, type MediaKind } from './messages.js';
import { richFileSources } from './richMessage.js';

export type MediaSize = 'thumb' | 'full';
/** What a call asks for: one size for every file, or `auto`, a preview of a picture and the whole of a file that is not one. */
export type MediaRequest = MediaSize | 'auto';

/** Kinds that are useless as a preview: under `auto` they are downloaded whole, up to AUTO_WHOLE_BYTES. */
const WHOLE_KINDS: ReadonlySet<MediaKind> = new Set(['document', 'audio', 'voice']);

/**
 * The largest file `auto` downloads whole. One download holds the queue of its account, which other calls wait behind for at most
 * 15 seconds, and a download that runs past its deadline stops the gateway: a larger file comes as its preview, or waits for size=full.
 */
export const AUTO_WHOLE_BYTES = 5 * 1024 * 1024;
/** What one `auto` call downloads whole in all: an album or a rich message of many files takes the rest as previews. */
export const AUTO_CALL_BYTES = 20 * 1024 * 1024;

/** A picture or a video sent as a file: `auto` takes its preview, as for a photo, when it has one. */
function pictureFile(media: MediaDto): boolean {
  return media.kind === 'document' && /^(image|video)\//i.test(media.mime ?? '');
}

export interface MediaFile {
  messageId: number;
  /** The number of a file of a rich message, in the order a reading shows them. */
  file?: number;
  kind: MediaKind;
  size: MediaSize;
  path: string;
  bytes: number;
  mime: string;
  /** File already existed on disk; no Telegram call was made. */
  cached: boolean;
  /** Why this file is a preview though the call asked for it whole. */
  note?: string;
}

export interface MediaSkip {
  messageId: number;
  file?: number;
  reason: string;
}

/** Rich messages are downloaded as their files: every file, or only the one numbered `file`. */
export interface RichPick {
  file?: number;
}

export interface MediaResult {
  files: MediaFile[];
  skipped: MediaSkip[];
  /** Why the chat directory was refused; nothing could be fetched into it during this call. */
  refused?: string;
}

export interface MediaServiceOptions {
  tg: Tg;
  /** Shared gateway directory; media are stored in `<root>/media`. */
  files: SharedFiles;
  /** Maximum full-size file saved or returned from cache; not a download memory cap. */
  maxFullBytes?: number;
  /** Maximum total media directory size. */
  quotaBytes?: number;
  log?: Logger;
  now?: () => number;
}

const DEFAULT_MAX_FULL_BYTES = 20 * 1024 * 1024;
const DEFAULT_QUOTA_BYTES = 2 * 1024 * 1024 * 1024;
const QUOTA_CHECK_EVERY = 50;

/** teleproto may throw a file data-center migration error instead of switching automatically. */
export function isDcRedirectError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  // Actual FileMigrateError text: 'The file currently being accessed is stored in DC N'.
  return /stored in DC/i.test(msg) || /file.*(another|different)\s*dc/i.test(msg) || /dc.*redirect/i.test(msg) || /FILE_MIGRATE/i.test(msg) || /NETWORK_MIGRATE/i.test(msg);
}

interface RawSize {
  className?: string;
  type?: string;
  w?: number;
  h?: number;
}

/** The sizes that are pictures of their own, without the tiny placeholders sent inside the message. */
function realSizes(sizes: unknown): RawSize[] {
  if (!Array.isArray(sizes)) return [];
  return (sizes as RawSize[]).filter(
    s => s && typeof s.type === 'string' && typeof s.w === 'number' && typeof s.h === 'number' && s.className !== 'PhotoStrippedSize' && s.className !== 'PhotoPathSize',
  );
}

/**
 * Preview size type around 320 px on the longer side. Returns the size
 * type letter (`m`, `x`, ...) accepted by teleproto's `thumb`, or null.
 */
export function pickThumbType(sizes: unknown): string | null {
  const usable = realSizes(sizes);
  if (usable.length === 0) return null;
  const side = (s: RawSize): number => Math.max(s.w ?? 0, s.h ?? 0);
  const sorted = [...usable].sort((a, b) => side(a) - side(b));
  const medium = sorted.find(s => s.type === 'm') ?? sorted.find(s => side(s) >= 320) ?? sorted[sorted.length - 1]!;
  return medium.type ?? null;
}

/**
 * The type of the largest size by its pixels, or null. teleproto left to choose takes the size of the most bytes, and
 * messages.getRichMessage states 0 bytes for every size of a long message's photos: the placeholder of some 60 bytes would win.
 */
export function pickFullType(sizes: unknown): string | null {
  const area = (s: RawSize): number => (s.w ?? 0) * (s.h ?? 0);
  return realSizes(sizes).reduce<RawSize | null>((best, s) => (best === null || area(s) >= area(best) ? s : best), null)?.type ?? null;
}

const MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'application/pdf': '.pdf',
};

interface RawMessage {
  id?: number;
  media?: {
    className?: string;
    photo?: { sizes?: unknown };
    document?: { thumbs?: unknown; mimeType?: string };
  } | null;
  richMessage?: unknown;
}

/** One thing a call downloads: the media of a message, or one file of its rich message. */
interface Target {
  messageId: number;
  file?: number;
  media: MediaDto | null;
  /** The sizes a preview is chosen from. */
  sizes: unknown;
  /** What teleproto downloads: the message, or the photo or document of a rich message. */
  source: unknown;
}

/** The media of a message, or with `rich`, the files of its rich message. */
function targetsOf(raw: RawMessage, messageId: number, rich: RichPick | undefined): Target[] {
  const files = rich ? richFileSources(raw.richMessage) : null;
  if (!files) {
    const media = normalizeMedia(raw.media);
    return [{ messageId, media, sizes: media?.kind === 'photo' ? raw.media?.photo?.sizes : raw.media?.document?.thumbs, source: raw }];
  }
  return files.flatMap((found, index): Target[] => {
    const file = index + 1;
    if (rich?.file !== undefined && rich.file !== file) return [];
    const held = found as { className?: string; sizes?: unknown; thumbs?: unknown } | null;
    const media = held === null ? null : normalizeMedia(held.className === 'Photo' ? { className: 'MessageMediaPhoto', photo: held } : { className: 'MessageMediaDocument', document: held });
    return [{ messageId, file, media, sizes: held?.className === 'Photo' ? held.sizes : held?.thumbs, source: held }];
  });
}

/** A size for a note: megabytes rounded up to a tenth, so a file just over a limit never reads as the limit; bytes below one megabyte. */
function megabytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${bytes} bytes`;
  const tenths = Math.ceil((bytes * 10) / 1024 / 1024) / 10;
  return `${Number.isInteger(tenths) ? tenths : tenths.toFixed(1)} MB`;
}

/** On-disk chat name: negative keys use n plus digits, positive keys use u plus digits. */
export function chatDirName(chatKey: string): string {
  return chatKey.startsWith('-') ? `n${chatKey.slice(1)}` : `u${chatKey}`;
}

export class MediaService {
  private readonly tg: Tg;
  private readonly files: SharedFiles;
  private readonly root: string;
  private readonly maxFullBytes: number;
  private readonly quotaBytes: number;
  private readonly log: Logger;
  private readonly now: () => number;
  private writesSinceQuotaCheck = 0;

  constructor(options: MediaServiceOptions) {
    this.tg = options.tg;
    this.files = options.files;
    this.root = join(options.files.root, 'media');
    this.maxFullBytes = options.maxFullBytes ?? DEFAULT_MAX_FULL_BYTES;
    this.quotaBytes = options.quotaBytes ?? DEFAULT_QUOTA_BYTES;
    this.log = options.log ?? createLogger('media');
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Downloads media from raw teleproto messages. Under `auto` pictures come as previews, since a full image costs model context,
   * and other files whole up to AUTO_WHOLE_BYTES.
   * With `rich`, a rich message is downloaded as the files it shows, numbered in their order.
   */
  async download(accountId: string, chatKey: string, rawMessages: unknown[], size: MediaRequest, options?: TgCallOptions, rich?: RichPick): Promise<MediaResult> {
    const result: MediaResult = { files: [], skipped: [] };
    // Private message IDs are account-specific, so their caches must be separate; one call writes one chat directory.
    const chatDir = join(this.root, accountId, chatDirName(chatKey));
    // Checked once, before the first Telegram download: a refused directory skips every later fetch of this call.
    // SharedFiles does not remember the refusal, so the next call checks again; each write still re-checks the chain.
    let dirChecked: Promise<void> | undefined;
    const targets = (rawMessages as RawMessage[]).flatMap(raw => (typeof raw?.id === 'number' ? targetsOf(raw, raw.id, rich) : []));
    // What this call has taken whole under auto, by the sizes Telegram states.
    let spent = 0;

    for (const { messageId, file, media, sizes, source } of targets) {
      const skip = (reason: string): void => { result.skipped.push({ messageId, ...(file === undefined ? {} : { file }), reason }); };
      if (!media || !media.downloadable) {
        skip(media ? `${media.kind} cannot be downloaded` : file === undefined ? 'no media' : 'Telegram did not return this file with the message');
        continue;
      }

      const isPhoto = media.kind === 'photo';
      let thumb: string | undefined;
      // The size a whole photo is downloaded in.
      let full: string | undefined;
      let ext = '.jpg';
      let mime = 'image/jpeg';
      const preview = pickThumbType(sizes);
      let whole = size === 'full';
      let note: string | undefined;
      if (size === 'auto' && WHOLE_KINDS.has(media.kind) && !(preview && pictureFile(media))) {
        // A document, a song or a voice message comes whole up to AUTO_WHOLE_BYTES, and up to AUTO_CALL_BYTES in one call; a larger one,
        // or one past that, as its preview. Telegram states the size of every document; one without it is downloaded whole and still held
        // to the size limit once its bytes have arrived. A picture sent as a file without a preview is taken as a file.
        const bytes = media.sizeBytes;
        const cap = Math.min(AUTO_WHOLE_BYTES, this.maxFullBytes);
        const over = bytes !== undefined && bytes > this.maxFullBytes;
        const big = bytes !== undefined && bytes > cap;
        whole = !big && spent + (bytes ?? 0) <= AUTO_CALL_BYTES;
        if (whole) spent += bytes ?? 0;
        else {
          const why = over ? this.overLimit(bytes!) : big ? `file is ${megabytes(bytes!)}, more than the ${megabytes(cap)} downloaded whole by default`
            : `the files before it took the ${megabytes(AUTO_CALL_BYTES)} one call downloads whole by default`;
          const hint = over ? '' : '; size=full downloads it whole';
          if (!preview) {
            skip(`${why}${hint ? '' : ' and has no preview'}${hint}`);
            continue;
          }
          note = `${why}: this is its preview${hint}`;
        }
      }

      if (!whole) {
        if (!preview) {
          skip('no preview available; size=full downloads the file');
          continue;
        }
        thumb = preview;
      } else if (isPhoto) {
        full = pickFullType(sizes) ?? undefined;
        if (full === undefined && Array.isArray(sizes) && sizes.length > 0) {
          skip('Telegram returned only a tiny placeholder of this photo');
          continue;
        }
      } else {
        if (media.sizeBytes !== undefined && media.sizeBytes > this.maxFullBytes) {
          skip(this.sizeLimitReason(media.sizeBytes, preview !== null));
          continue;
        }
        mime = media.mime ?? 'application/octet-stream';
        // Accept only simple Telegram-supplied extensions; otherwise infer from media type.
        const named = media.fileName ? extname(media.fileName).toLowerCase() : '';
        ext = /^\.[a-z0-9]{1,8}$/.test(named) ? named : (MIME_EXT[mime] ?? '.bin');
      }

      // A file of a rich message is named with the ID of its photo or document too: after an edit, another file can stand at its place.
      const held = file === undefined ? '' : `${String((source as { id?: unknown } | null)?.id ?? '').replace(/[^0-9]/g, '')}-`;
      // A whole photo of one is named with its size type as well: a placeholder saved under the plain name is not taken for it.
      const kept = file === undefined || full === undefined ? '' : `-${full.replace(/[^a-z0-9]/gi, '')}`;
      const path = join(chatDir, `${messageId}-${file === undefined ? '' : `${held}${file}-`}${thumb ? 'thumb' : 'full'}${kept}${ext}`);
      const found = (bytes: number, cached: boolean): MediaFile => ({ messageId, ...(file === undefined ? {} : { file }), kind: media.kind, size: thumb ? 'thumb' : 'full', path, bytes, mime, cached, ...(note ? { note } : {}) });
      // Only owned regular files count as cache hits; never follow planted symlinks.
      if ((await this.files.isOwnRegularFile(path)) && lstatSync(path).size > 0) {
        const bytes = lstatSync(path).size;
        if (whole && bytes > this.maxFullBytes) {
          skip(this.sizeLimitReason(bytes, preview !== null));
          continue;
        }
        result.files.push(found(bytes, true));
        continue;
      }

      try {
        await (dirChecked ??= this.files.ensureDir(chatDir).catch((err: Error) => { result.refused = err.message; throw err; }));
        const buffer = await this.fetch(accountId, messageId, source, thumb ?? full, options);
        if (!buffer || buffer.length === 0) {
          skip('Telegram returned an empty file');
          continue;
        }
        if (whole && buffer.length > this.maxFullBytes) {
          skip(this.sizeLimitReason(buffer.length, preview !== null));
          continue;
        }
        await this.write(path, buffer);
        result.files.push(found(buffer.length, false));
      } catch (err) {
        skip((err as Error).message);
      }
    }

    return result;
  }

  private overLimit(bytes: number): string {
    return `file is ${megabytes(bytes)}, over the ${this.maxFullBytes >= 1024 * 1024 ? megabytes(this.maxFullBytes) : `${this.maxFullBytes} byte`} limit`;
  }

  private sizeLimitReason(bytes: number, preview = true): string {
    return `${this.overLimit(bytes)}${preview ? '; use size=thumb for a preview' : ' and has no preview'}`;
  }

  private async fetch(accountId: string, messageId: number, source: unknown, sizeType: string | undefined, options?: TgCallOptions): Promise<Buffer | null> {
    const attempt = (): Promise<Buffer | null> =>
      this.tg.withClient(
        accountId,
        'downloadMedia',
        async client => {
          const data = await client.downloadMedia(source as Api.Message, sizeType ? { thumb: sizeType as never } : {});
          if (!data) return null;
          return Buffer.isBuffer(data) ? data : Buffer.from(data as string, 'binary');
        },
        // Downloads get a longer deadline; a hang still requires supervisor restart.
        { deadlineMs: 60_000, ...options },
      );

    try {
      return await attempt();
    } catch (err) {
      if (!isDcRedirectError(err)) throw err;
      this.log.warn('file lives in another DC, retrying', { account: accountId, message: messageId });
      await sleep(2_000);
      return attempt();
    }
  }

  /** Writes files readable by agents running as another OS user. */
  private async write(path: string, buffer: Buffer): Promise<void> {
    await this.files.writeNewFile(path, buffer, 0o644);

    if (++this.writesSinceQuotaCheck >= QUOTA_CHECK_EVERY) {
      this.writesSinceQuotaCheck = 0;
      this.enforceQuota();
    }
  }

  /** Removes oldest files until the directory is below 80% of its quota. */
  enforceQuota(): { removed: number; bytes: number } {
    const files: Array<{ path: string; size: number; mtime: number }> = [];
    const walk = (dir: string): void => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        // Ignore and never follow symlinks; do not delete unrelated files.
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          const st = lstatSync(full);
          files.push({ path: full, size: st.size, mtime: st.mtimeMs });
        }
      }
    };
    walk(this.root);

    let total = files.reduce((sum, f) => sum + f.size, 0);
    if (total <= this.quotaBytes) return { removed: 0, bytes: total };

    const target = this.quotaBytes * 0.8;
    let removed = 0;
    for (const file of files.sort((a, b) => a.mtime - b.mtime)) {
      if (total <= target) break;
      try {
        rmSync(file.path);
        total -= file.size;
        removed++;
      } catch {
        // The file may already have disappeared.
      }
    }
    this.log.info('media quota enforced', { removed, bytes: total, at: this.now() });
    return { removed, bytes: total };
  }
}
