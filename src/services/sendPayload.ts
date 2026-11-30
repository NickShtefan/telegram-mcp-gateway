/**
 * Versioned public contract of structured `tg_send`: strict request parsing, the canonical
 * approved plan and its digest, and idempotency keys. This is a typed contract, never a way
 * to pass Telegram constructors through MCP.
 */
import { z } from 'zod';
import { sha256Hex } from '../core/crypto.js';
import { GatewayError } from '../core/errors.js';
import { cardPositions, type Position, type Size } from './webPreview.js';
import type { Span } from './postEntities.js';

export const SEND_CONTRACT = 1;
/** Approval kind of a structured send. Its payload carries identifiers only, never content. */
export const SEND_INTENT = 'send_intent';
export const sendOps = ['prepare', 'preview', 'status', 'capabilities', 'upload_status', 'upload_abort'] as const;
export type SendOp = typeof sendOps[number];
export const sendKinds = ['text', 'media', 'album'] as const;
export type SendKind = typeof sendKinds[number];
/** How one attachment is presented in Telegram. `document` delivers the original file. */
export const mediaPresentations = ['photo', 'video', 'animation', 'document', 'audio', 'voice', 'video_note', 'sticker'] as const;
export type MediaPresentation = typeof mediaPresentations[number];
/** What Telegram groups into one album: photos with videos, or only documents, or only audio. */
export const albumPresentations = ['photo', 'video', 'document', 'audio'] as const;
export const ALBUM_MIN = 2;
export const ALBUM_MAX = 10;

function invalid(message: string): never { throw new GatewayError('INVALID_ARGUMENT', message); }

/**
 * Characters that could forge or disguise a line of the owner's preview when they sit in a name:
 * controls and line breaks, line and paragraph separators, and directional marks and overrides.
 */
const DISGUISING = /[\p{Cc}\p{Cs}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

/** Why a string cannot be the display name of a file, or null. The name is a label and never a path. */
export function fileNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..' || Buffer.byteLength(name) > 255) return 'a single file name of up to 255 bytes';
  if (/[/\\]/.test(name)) return 'a file name without path separators';
  if (DISGUISING.test(name)) return 'a file name without control characters, line breaks or directional marks';
  return null;
}

/** Why a string cannot be a one-line tag such as an audio title, or null. */
export function labelProblem(value: string): string | null {
  return DISGUISING.test(value) ? 'one line without control characters, line breaks or directional marks' : null;
}

// ---------- strict JSON ----------

const MAX_JSON_CHARS = 512 * 1024;
const MAX_JSON_DEPTH = 24;

/**
 * JSON.parse keeps the last of two equal keys and silently rounds large integers. Both would let
 * the approved request differ from what the client believes it sent, so this parser refuses them.
 */
export function parseStrictJson(text: string, what = 'request_json'): unknown {
  if (text.length > MAX_JSON_CHARS) invalid(`${what} is larger than ${MAX_JSON_CHARS} characters. Pass long text in "content".`);
  let i = 0;
  const fail = (reason: string): never => invalid(`${what} is not valid: ${reason} at position ${i}.`);
  const space = () => { while (i < text.length && ' \t\n\r'.includes(text[i]!)) i++; };
  const string = (): string => {
    const start = i++;
    while (i < text.length && text[i] !== '"') {
      if (text[i] === '\\') i++;
      else if (text.charCodeAt(i) < 0x20) fail('control character inside a string');
      i++;
    }
    if (i >= text.length) fail('unterminated string');
    i++;
    let value: unknown;
    try { value = JSON.parse(text.slice(start, i)); } catch { i = start; return fail('invalid string escape'); }
    // A lone surrogate cannot be encoded as UTF-8, so the wire text would differ from the preview.
    if (/\p{Cs}/u.test(value as string)) { i = start; fail('unpaired UTF-16 surrogate in a string'); }
    return value as string;
  };
  const value = (depth: number): unknown => {
    if (depth > MAX_JSON_DEPTH) fail(`nesting deeper than ${MAX_JSON_DEPTH} levels`);
    space();
    const ch = text[i];
    if (ch === '"') return string();
    if (ch === '{') {
      i++;
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      space();
      if (text[i] === '}') { i++; return { ...out }; }
      for (;;) {
        space();
        if (text[i] !== '"') fail('expected a quoted key');
        const key = string();
        if (Object.hasOwn(out, key)) fail(`duplicate key "${key}"`);
        space();
        if (text[i] !== ':') fail('expected ":"');
        i++;
        out[key] = value(depth + 1);
        space();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return { ...out }; }
        fail('expected "," or "}"');
      }
    }
    if (ch === '[') {
      i++;
      const out: unknown[] = [];
      space();
      if (text[i] === ']') { i++; return out; }
      for (;;) {
        out.push(value(depth + 1));
        space();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return out; }
        fail('expected "," or "]"');
      }
    }
    const literal = /^(?:true|false|null)/.exec(text.slice(i, i + 5));
    if (literal) { i += literal[0].length; return literal[0] === 'null' ? null : literal[0] === 'true'; }
    const number = /^-?(?:0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i, i + 400));
    if (!number) return fail('unexpected token');
    const parsed = Number(number[0]);
    if (!Number.isFinite(parsed)) fail('number out of range');
    if (!number[1] && !number[2] && !Number.isSafeInteger(parsed)) fail('integer too large for a JSON number; pass large IDs as decimal strings');
    i += number[0].length;
    return parsed;
  };
  const result = value(0);
  space();
  if (i < text.length) fail('unexpected text after the JSON value');
  return result;
}

function parseObject(json: string | undefined, what = 'request_json'): Record<string, unknown> {
  if (json === undefined || json.trim() === '') return {};
  const parsed = parseStrictJson(json, what);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) invalid(`${what} must be a JSON object.`);
  return parsed as Record<string, unknown>;
}

/** Keys of one album item, for the message about an unknown one. Filled where the item schema is declared. */
const ALBUM_ITEM_KEYS: string[] = [];

/** One compact line a model can act on: where the problem is and which keys exist. */
function check<T extends z.ZodType>(schema: T, data: unknown, what: string): z.infer<T> {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  const path = issue.path.length ? `${what}.${issue.path.join('.')}` : what;
  if (issue.code === 'unrecognized_keys') {
    // The keys that exist at the place of the unknown one: of the request, or of an album item.
    const item = issue.path.length === 2 && issue.path[0] === 'album';
    const shape = item ? ALBUM_ITEM_KEYS : schema instanceof z.ZodObject && !issue.path.length ? Object.keys(schema.shape) : [];
    invalid(`${path}: unknown key ${issue.keys.map(k => `"${k}"`).join(', ')}.${shape.length ? ` Keys: ${shape.join(', ')}.` : ''}`);
  }
  return invalid(`${path}: ${issue.message}.`);
}

// ---------- requests ----------

const messageId = z.number().int().positive().max(2_147_483_647);
const dateFlag = z.enum(['relative', 'shortTime', 'longTime', 'shortDate', 'longDate', 'dayOfWeek']);
/** Manual entity types only: Telegram detects plain URLs, @mentions and hashtags itself. */
export const manualEntityTypes = ['bold', 'italic', 'underline', 'strike', 'spoiler', 'code', 'pre', 'blockquote', 'text_url',
  'mention_name', 'custom_emoji', 'formatted_date'] as const;
const entitySchema = z.strictObject({
  type: z.enum(manualEntityTypes), offset: z.number().int().nonnegative(), length: z.number().int().positive(),
  url: z.string().optional(), language: z.string().max(32).optional(), collapsed: z.boolean().optional(),
  user_id: z.string().optional(), document_id: z.string().optional(),
  date: z.number().int().min(-2147483648).max(2147483647).optional(), flags: z.array(dateFlag).optional(),
});

const assetId = z.string().regex(/^as_[0-9a-f]{12}$/, 'expected an asset ID such as as_1a2b3c4d5e6f, printed by tg-mcp upload');
const mediaOptions = {
  spoiler: z.boolean().optional(),
  filename: z.string().min(1).max(255).optional(),
  mime: z.string().regex(/^[a-z0-9][a-z0-9.+-]{0,62}\/[a-z0-9][a-z0-9.+-]{0,62}$/, 'expected a MIME type such as application/pdf').optional(),
  title: z.string().min(1).max(128).optional(),
  performer: z.string().min(1).max(128).optional(),
  width: z.number().int().positive().max(100_000).optional(),
  height: z.number().int().positive().max(100_000).optional(),
  duration: z.number().int().nonnegative().max(86_400 * 7).optional(),
};
/** One file of an album, with its own presentation and caption. */
const albumItemSchema = z.strictObject({
  media: assetId,
  as: z.enum(albumPresentations).optional(),
  caption: z.string().min(1).max(32_768).optional(),
  entities: z.array(entitySchema).max(200).optional(),
  ...mediaOptions,
});
export type AlbumItemRequest = z.infer<typeof albumItemSchema>;
ALBUM_ITEM_KEYS.push(...Object.keys(albumItemSchema.shape));

const prepareSchema = z.strictObject({
  schema_version: z.literal(SEND_CONTRACT).optional(),
  kind: z.enum(sendKinds).optional(),
  format: z.enum(['markdown', 'html', 'plain']).optional(),
  entities: z.array(entitySchema).max(200).optional(),
  link_preview: z.string().min(1).max(2048).optional(),
  preview_size: z.enum(['small', 'large']).optional(),
  preview_position: z.enum(cardPositions).optional(),
  reply_to: messageId.optional(),
  topic: messageId.optional(),
  silent: z.boolean().optional(),
  clear_draft: z.boolean().optional(),
  schedule: z.strictObject({ at: z.union([z.string().min(1).max(40), z.number().int().positive()]).optional(), in: z.string().min(2).max(12).optional() }).optional(),
  verify: z.enum(['required', 'receipt_only']).optional(),
  idempotency_key: z.string().min(1).max(96).optional(),
  // kind=media
  media: assetId.optional(),
  as: z.enum(mediaPresentations).optional(),
  caption_above: z.boolean().optional(),
  ...mediaOptions,
  ttl_seconds: z.number().int().min(1).max(60).optional(),
  // kind=album
  album: z.array(albumItemSchema).min(ALBUM_MIN, `an album has ${ALBUM_MIN} to ${ALBUM_MAX} items`).max(ALBUM_MAX, `an album has ${ALBUM_MIN} to ${ALBUM_MAX} items`).optional(),
});
export type PrepareRequest = z.infer<typeof prepareSchema>;
/** Options of one attachment: the keys a media request and an album item share. */
export type MediaOptions = Pick<PrepareRequest, 'spoiler' | 'caption_above' | 'filename' | 'mime' | 'title' | 'performer' | 'width' | 'height' | 'duration' | 'ttl_seconds'> & { as?: MediaPresentation };
const MEDIA_KEYS = ['media', 'as', 'spoiler', 'caption_above', 'filename', 'mime', 'title', 'performer', 'width', 'height', 'duration', 'ttl_seconds'] as const;
/** Keys that describe one file: in an album they belong to an item, not to the request. */
const ITEM_KEYS = ['media', 'as', 'spoiler', 'filename', 'mime', 'title', 'performer', 'width', 'height', 'duration'] as const;

function checkNames(what: string, value: { filename?: string; title?: string; performer?: string }): void {
  const name = value.filename === undefined ? null : fileNameProblem(value.filename);
  if (name) invalid(`${what}.filename is ${name}.`);
  for (const key of ['title', 'performer'] as const) {
    const problem = value[key] === undefined ? null : labelProblem(value[key]);
    if (problem) invalid(`${what}.${key} is ${problem}.`);
  }
}

export function parsePrepareRequest(json: string | undefined): PrepareRequest {
  const raw = parseObject(json);
  // An item written as a bare asset ID is an item without options.
  if (Array.isArray(raw.album)) raw.album = raw.album.map(item => (typeof item === 'string' ? { media: item } : item));
  const request = check(prepareSchema, raw, 'request_json');
  if (request.entities && request.format !== 'plain') invalid('request_json.entities needs "format":"plain". Markdown and HTML carry their own formatting.');
  if (request.link_preview === undefined || request.link_preview === 'off') {
    if (request.preview_size || request.preview_position) invalid('preview_size and preview_position need link_preview set to "auto" or a URL.');
  }
  if (request.schedule && (request.schedule.at === undefined) === (request.schedule.in === undefined)) {
    invalid('request_json.schedule takes exactly one of "at" (a date-time) or "in" (a delay such as "2h").');
  }
  const kind = request.kind ?? (request.album !== undefined ? 'album' : request.media !== undefined ? 'media' : 'text');
  if (kind === 'text') {
    const stray = [...MEDIA_KEYS, 'album' as const].find(key => request[key] !== undefined);
    if (stray) invalid(`request_json.${stray} belongs to "kind":"${stray === 'album' ? 'album' : 'media'}".`);
    return { ...request, kind };
  }
  if (request.link_preview !== undefined && request.link_preview !== 'off') invalid(`A${kind === 'album' ? 'n album' : ' media message'} carries no link card. Omit link_preview.`);
  if (kind === 'media') {
    if (request.album !== undefined) invalid('request_json.album belongs to "kind":"album".');
    if (request.media === undefined) invalid('"kind":"media" needs "media": the asset ID printed by tg-mcp upload.');
    checkNames('request_json', request);
    if (request.ttl_seconds !== undefined && request.schedule) invalid('Self-destructing media cannot be scheduled.');
    return { ...request, kind };
  }
  if (request.album === undefined) invalid(`"kind":"album" needs "album": ${ALBUM_MIN} to ${ALBUM_MAX} asset IDs, or objects such as {"media":"as_...","caption":"..."}.`);
  if (request.ttl_seconds !== undefined) invalid('An album has no ttl_seconds: a self-destruct timer applies to one photo or video sent on its own.');
  const stray = ITEM_KEYS.find(key => request[key] !== undefined);
  if (stray) invalid(`request_json.${stray} describes one file: in an album it goes into the item, for example {"media":"as_...","${stray === 'media' ? 'caption' : stray}":...}.`);
  if (request.entities) invalid('request_json.entities describes one caption: in an album it goes into the item, next to its "caption".');
  const seen = new Set<string>();
  for (const [index, item] of request.album.entries()) {
    if (seen.has(item.media)) invalid(`request_json.album.${index}: asset ${item.media} is already item ${[...seen].indexOf(item.media) + 1}. Each item is a file of its own.`);
    seen.add(item.media);
    checkNames(`request_json.album.${index}`, item);
    if (item.entities && request.format !== 'plain') invalid(`request_json.album.${index}.entities needs "format":"plain". Markdown and HTML carry their own formatting.`);
    // The caption of the first item may be written in content, so its ranges may stand without a caption here.
    if (item.entities && item.caption === undefined && index > 0) invalid(`request_json.album.${index}.entities needs a "caption" in the same item.`);
  }
  return { ...request, kind };
}

const lookupSchema = z.strictObject({
  intent_id: z.string().regex(/^in_[0-9a-f]{12}$/, 'expected an intent ID such as in_1a2b3c4d5e6f'),
  page: z.number().int().min(0).max(999).optional(),
  digest: z.string().regex(/^[0-9a-f]{12,64}$/).optional(),
});
export type LookupRequest = z.infer<typeof lookupSchema>;

export function parseLookupRequest(json: string | undefined): LookupRequest {
  return check(lookupSchema, parseObject(json), 'request_json');
}

const assetSchema = z.strictObject({ asset_id: z.string().regex(/^as_[0-9a-f]{12}$/, 'expected an asset ID such as as_1a2b3c4d5e6f').optional() });
/** `asset_id` of one staged file. Without it, upload_status lists every staged file of the profile. */
export function parseAssetRequest(json: string | undefined): { asset_id?: string } {
  return check(assetSchema, parseObject(json), 'request_json');
}

const capabilitiesSchema = z.strictObject({ kind: z.string().max(32).optional() });

export function parseCapabilitiesRequest(json: string | undefined): { kind?: string } {
  return check(capabilitiesSchema, parseObject(json), 'request_json');
}

// ---------- schedule ----------

/** Telegram accepts schedule dates up to this far ahead. */
export const SCHEDULE_HORIZON_SECONDS = 367 * 86_400;
/** Lowercase units only: an uppercase M could as well mean months. */
const DELAY = /^(\d{1,4})\s*(m|min|h|d|w)$/;
const DELAY_SECONDS: Record<string, number> = { m: 60, min: 60, h: 3600, d: 86_400, w: 604_800 };

/** Seconds of a relative schedule such as "2h". */
export function delaySeconds(value: string): number {
  const delay = DELAY.exec(value.trim());
  if (!delay) invalid('schedule.in is a delay in lowercase units: "30m", "2h", "3d" or "1w".');
  return Number(delay[1]) * DELAY_SECONDS[delay[2]!]!;
}

/** Resolve the requested moment to Unix seconds once, at preparation, so the approved time is fixed. */
export function resolveSchedule(schedule: NonNullable<PrepareRequest['schedule']>, nowMs: number): number {
  const now = Math.floor(nowMs / 1000);
  if (schedule.in !== undefined) return now + delaySeconds(schedule.in);
  const at = schedule.at!;
  const seconds = (value: number): number => {
    if (value >= 100_000_000_000) invalid('schedule.at looks like milliseconds. Use Unix seconds or a date-time such as "2030-01-15T09:00:00Z".');
    return value;
  };
  if (typeof at === 'number') return seconds(at);
  const text = at.trim();
  if (/^\d{9,16}$/.test(text)) return seconds(Number(text));
  const iso = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(text);
  const fail = () => invalid('schedule.at is a date-time such as "2030-01-15T09:00:00Z" (no zone means UTC) or Unix seconds.');
  if (!iso) return fail();
  const zone = iso[7] ?? 'Z';
  const normalized = `${iso[1]}-${iso[2]}-${iso[3]}T${iso[4]}:${iso[5]}:${iso[6] ?? '00'}${zone.length === 5 ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone}`;
  const ms = Date.parse(normalized);
  // Date.parse normalizes impossible dates such as February 30; compare the calendar day back.
  if (Number.isNaN(ms) || new Date(Date.parse(`${iso[1]}-${iso[2]}-${iso[3]}T00:00:00Z`)).toISOString().slice(0, 10) !== `${iso[1]}-${iso[2]}-${iso[3]}`) return fail();
  return Math.floor(ms / 1000);
}

// ---------- canonical plan ----------

export interface TextPlan {
  contract: typeof SEND_CONTRACT;
  kind: 'text';
  account: string;
  /** Telegram user the preview was issued for. */
  telegram_user_id: string;
  /** Canonical numeric chat key; never re-resolved from a username. */
  chat: string;
  text: string;
  entities: Span[];
  link_preview: { url: string; size: Size; position: Position } | null;
  reply_to: number | null;
  topic: number | null;
  silent: boolean;
  clear_draft: boolean;
  /** Unix seconds, or null for immediate delivery. */
  schedule_at: number | null;
  verify: 'required' | 'receipt_only';
  /** Stars this plan may spend. Structured sends never spend unless a plan says so. */
  max_stars: 0;
}
/** One attachment as approved: the staged bytes by digest and size, and how Telegram is to present them. */
export interface MediaSpec {
  /** Staging handle the bytes are read from at execution. A binding, not content: the digest does not cover it. */
  asset: string;
  sha256: string;
  bytes: number;
  filename: string;
  as: MediaPresentation;
  mime: string;
  width: number | null;
  height: number | null;
  /** Whole seconds. */
  duration: number | null;
  spoiler: boolean;
  title: string | null;
  performer: string | null;
  ttl_seconds: number | null;
}

/** One message with one attachment; `text` and `entities` are its caption. */
export interface MediaPlan extends Omit<TextPlan, 'kind' | 'link_preview'> {
  kind: 'media';
  media: MediaSpec;
  caption_above: boolean;
}
/** One file of an album with the caption that belongs to it. */
export interface AlbumItem {
  media: MediaSpec;
  text: string;
  entities: Span[];
}

/** Several messages that Telegram shows as one grouped post. Each item is a message of its own with its own ID. */
export interface AlbumPlan extends Omit<TextPlan, 'kind' | 'link_preview' | 'text' | 'entities'> {
  kind: 'album';
  items: AlbumItem[];
  caption_above: boolean;
}
export type SendPlan = TextPlan | MediaPlan | AlbumPlan;

/** The messages a plan creates, in order: one for text and media, one per item for an album. */
export function planMessages(plan: SendPlan): Array<{ text: string; entities: Span[]; media: MediaSpec | null }> {
  if (plan.kind === 'album') return plan.items;
  return [{ text: plan.text, entities: plan.entities, media: plan.kind === 'media' ? plan.media : null }];
}

/** Stable serialization: object keys sorted, arrays in order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Digest of the approved content. A file is identified by its SHA-256 and size; the staging handle
 * it is read from is left out, so staging the same bytes again does not make a different plan.
 */
export function planDigest(plan: SendPlan): string {
  const content = ({ asset: _handle, ...media }: MediaSpec) => media;
  if (plan.kind === 'media') return sha256Hex(canonicalJson({ ...plan, media: content(plan.media) }));
  if (plan.kind === 'album') return sha256Hex(canonicalJson({ ...plan, items: plan.items.map(item => ({ ...item, media: content(item.media) })) }));
  return sha256Hex(canonicalJson(plan));
}

/** Longest `content` accepted for one text message before it is compiled: the text limit with room for markup. */
export const MAX_TEXT_CONTENT = 32_768;

/**
 * Identity of a request as the client wrote it, computed before any Telegram call. Two calls with
 * the same fingerprint ask for the same thing even when their resolved plans differ, for example
 * because "in 2h" was read at different moments or Telegram now picks another link card.
 */
export function requestFingerprint(input: { account: string; telegramUserId: string; chat: string; text: string; entities: Span[]; request: PrepareRequest;
  /** The staged file by content: staging the same bytes again is the same request. */
  file?: { sha256: string; bytes: number; filename: string };
  /** The items of an album in order, each with its file by content and its compiled caption. */
  album?: Array<{ file: { sha256: string; bytes: number; filename: string }; text: string; entities: Span[] }> }): string {
  const r = input.request;
  return sha256Hex(canonicalJson({
    contract: SEND_CONTRACT, kind: r.kind ?? (r.album !== undefined ? 'album' : r.media !== undefined ? 'media' : 'text'), account: input.account, telegram_user_id: input.telegramUserId, chat: input.chat,
    text: input.text, entities: input.entities, link_preview: r.link_preview ?? 'off', preview_size: r.preview_size ?? null,
    preview_position: r.preview_position ?? null, reply_to: r.reply_to ?? null, topic: r.topic ?? null, silent: r.silent === true,
    clear_draft: r.clear_draft === true, verify: r.verify ?? 'required',
    schedule: !r.schedule ? null : r.schedule.in !== undefined ? { in: delaySeconds(r.schedule.in) } : { at: resolveSchedule(r.schedule, 0) },
    media: r.media === undefined ? null : { sha256: input.file?.sha256 ?? null, bytes: input.file?.bytes ?? null, as: r.as ?? null, spoiler: r.spoiler === true,
      caption_above: r.caption_above === true, filename: r.filename ?? input.file?.filename ?? null, mime: r.mime ?? null, title: r.title ?? null,
      performer: r.performer ?? null, width: r.width ?? null, height: r.height ?? null, duration: r.duration ?? null, ttl_seconds: r.ttl_seconds ?? null },
    album: !r.album ? null : { caption_above: r.caption_above === true, items: r.album.map((item, index) => {
      const staged = input.album?.[index];
      return { sha256: staged?.file.sha256 ?? null, bytes: staged?.file.bytes ?? null, text: staged?.text ?? '', entities: staged?.entities ?? [], as: item.as ?? null,
        spoiler: item.spoiler === true, filename: item.filename ?? staged?.file.filename ?? null, mime: item.mime ?? null, title: item.title ?? null,
        performer: item.performer ?? null, width: item.width ?? null, height: item.height ?? null, duration: item.duration ?? null };
    }) },
  }));
}

// ---------- idempotency ----------

/** Keys are grouped into 30-day namespaces. The current and the previous one are kept. */
export const NAMESPACE_MS = 30 * 86_400_000;
/** Identical content to the same chat within this window returns the earlier intent. */
export const AUTO_DEDUPE_MS = 24 * 3_600_000;
const CLIENT_KEY = /^[A-Za-z0-9._-]{1,64}$/;

export function namespaceOf(nowMs: number, shift = 0): string {
  return 'k' + (Math.floor(nowMs / NAMESPACE_MS) + shift).toString(36);
}

/** Start of the oldest namespace that still protects against reuse. */
export function retainedSince(nowMs: number): number {
  return (Math.floor(nowMs / NAMESPACE_MS) - 1) * NAMESPACE_MS;
}

/**
 * Qualified keys to look up, newest namespace first. A bare client key belongs to the current
 * namespace and is also searched in the previous one, so a retry across the boundary still matches.
 * A key from a retired namespace can never become executable again.
 */
export function idempotencyLookups(key: string, nowMs: number): { create: string; lookups: string[] } {
  const qualified = /^(k[0-9a-z]{1,8}):(.+)$/.exec(key);
  const bare = qualified ? qualified[2]! : key;
  if (!CLIENT_KEY.test(bare) || bare.startsWith('auto-')) {
    invalid('idempotency_key takes 1-64 characters of A-Z, a-z, 0-9, ".", "_" or "-", and must not start with "auto-".');
  }
  const current = namespaceOf(nowMs);
  const previous = namespaceOf(nowMs, -1);
  if (!qualified) return { create: `${current}:${bare}`, lookups: [`${current}:${bare}`, `${previous}:${bare}`] };
  if (qualified[1] === current) return { create: key, lookups: [key] };
  if (qualified[1] === previous) return { create: key, lookups: [key] };
  if (parseInt(qualified[1]!.slice(1), 36) > Math.floor(nowMs / NAMESPACE_MS)) invalid('idempotency_key names a namespace this gateway never issued.');
  throw new GatewayError('IDEMPOTENCY_KEY_EXPIRED', 'This idempotency key belongs to a retired namespace. Its request can no longer be looked up or repeated: prepare a new request without that key.');
}

/** Gateway-issued key: unique per intent, so equal content prepared again later gets its own row. */
export function autoKey(digest: string, nowMs: number, nonce: string): string {
  return `${namespaceOf(nowMs)}:auto-${digest.slice(0, 20)}-${nonce}`;
}
