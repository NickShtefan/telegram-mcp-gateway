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
export const sendOps = ['prepare', 'preview', 'status', 'capabilities'] as const;
export type SendOp = typeof sendOps[number];
export const sendKinds = ['text'] as const;
export type SendKind = typeof sendKinds[number];

function invalid(message: string): never { throw new GatewayError('INVALID_ARGUMENT', message); }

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

/** One compact line a model can act on: where the problem is and which keys exist. */
function check<T extends z.ZodType>(schema: T, data: unknown, what: string): z.infer<T> {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  const issue = result.error.issues[0]!;
  const path = issue.path.length ? `${what}.${issue.path.join('.')}` : what;
  if (issue.code === 'unrecognized_keys') {
    const shape = schema instanceof z.ZodObject ? Object.keys(schema.shape) : [];
    invalid(`${path}: unknown key ${issue.keys.map(k => `"${k}"`).join(', ')}.${shape.length && !issue.path.length ? ` Keys: ${shape.join(', ')}.` : ''}`);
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
});
export type PrepareRequest = z.infer<typeof prepareSchema>;

export function parsePrepareRequest(json: string | undefined): PrepareRequest {
  const request = check(prepareSchema, parseObject(json), 'request_json');
  if (request.entities && request.format !== 'plain') invalid('request_json.entities needs "format":"plain". Markdown and HTML carry their own formatting.');
  if (request.link_preview === undefined || request.link_preview === 'off') {
    if (request.preview_size || request.preview_position) invalid('preview_size and preview_position need link_preview set to "auto" or a URL.');
  }
  if (request.schedule && (request.schedule.at === undefined) === (request.schedule.in === undefined)) {
    invalid('request_json.schedule takes exactly one of "at" (a date-time) or "in" (a delay such as "2h").');
  }
  return request;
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
export type SendPlan = TextPlan;

/** Stable serialization: object keys sorted, arrays in order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function planDigest(plan: SendPlan): string {
  return sha256Hex(canonicalJson(plan));
}

/** Longest `content` accepted for one text message before it is compiled: the text limit with room for markup. */
export const MAX_TEXT_CONTENT = 32_768;

/**
 * Identity of a request as the client wrote it, computed before any Telegram call. Two calls with
 * the same fingerprint ask for the same thing even when their resolved plans differ, for example
 * because "in 2h" was read at different moments or Telegram now picks another link card.
 */
export function requestFingerprint(input: { account: string; telegramUserId: string; chat: string; text: string; entities: Span[]; request: PrepareRequest }): string {
  const r = input.request;
  return sha256Hex(canonicalJson({
    contract: SEND_CONTRACT, kind: r.kind ?? 'text', account: input.account, telegram_user_id: input.telegramUserId, chat: input.chat,
    text: input.text, entities: input.entities, link_preview: r.link_preview ?? 'off', preview_size: r.preview_size ?? null,
    preview_position: r.preview_position ?? null, reply_to: r.reply_to ?? null, topic: r.topic ?? null, silent: r.silent === true,
    clear_draft: r.clear_draft === true, verify: r.verify ?? 'required',
    schedule: !r.schedule ? null : r.schedule.in !== undefined ? { in: delaySeconds(r.schedule.in) } : { at: resolveSchedule(r.schedule, 0) },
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
