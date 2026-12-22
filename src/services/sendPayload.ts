/**
 * Versioned public contract of structured `tg_send`: strict request parsing, the canonical
 * approved plan and its digest, and idempotency keys. This is a typed contract, never a way
 * to pass Telegram constructors through MCP.
 */
import { z } from 'zod';
import { peerKey } from '../core/chatId.js';
import { sha256Hex } from '../core/crypto.js';
import { GatewayError } from '../core/errors.js';
import { fileRefProblem, isAssetId } from './fileUrl.js';
import { cardPositions, type Position, type Size } from './webPreview.js';
import { validateUrl } from './linkEdit.js';
import { parseRef } from './links.js';
import type { Span } from './postEntities.js';
import { withFiles, type Inline, type RichDoc } from './richMessage.js';

export const SEND_CONTRACT = 1;
/** Approval kind of a structured send. Its payload carries identifiers only, never content. */
export const SEND_INTENT = 'send_intent';
/** Approval kind of a cancellation. It carries the queue entries the owner was shown, each with a digest of what was shown. */
export const SEND_CANCEL = 'send_cancel';
/** Approval kind of marking or adding items of an existing checklist. It carries the items the owner was shown, by ID and title. */
export const SEND_CHECKLIST = 'send_checklist';
/** Approval kind of an answer to a post suggested in the direct messages of a channel. */
export const SEND_SUGGESTION = 'send_suggestion';
export const sendOps = ['prepare', 'preview', 'status', 'resume', 'cancel_scheduled', 'checklist', 'suggestion', 'capabilities', 'upload_status', 'upload_abort'] as const;
export type SendOp = typeof sendOps[number];
export const sendKinds = ['text', 'rich', 'media', 'album', 'poll', 'checklist', 'contact', 'location', 'dice', 'story', 'forward', 'parts', 'draft'] as const;
export type SendKind = typeof sendKinds[number];
/** How one attachment is presented in Telegram. `document` delivers the original file. */
export const mediaPresentations = ['photo', 'video', 'animation', 'document', 'audio', 'voice', 'video_note', 'sticker'] as const;
export type MediaPresentation = typeof mediaPresentations[number];
/** What Telegram groups into one album: photos with videos, or only documents, or only audio. */
export const albumPresentations = ['photo', 'video', 'document', 'audio'] as const;
/** What a file attached to a poll can be shown as. An answer takes the pictures among them and a sticker; the description and the explanation take no sticker. */
export const pollPresentations = ['photo', 'video', 'animation', 'audio', 'document', 'sticker'] as const;
export const ALBUM_MIN = 2;
export const ALBUM_MAX = 10;
/** Telegram forwards up to 100 messages in one request. */
export const FORWARD_MAX = 100;
/** A request of several parts has at least two; how many it may have is an owner setting, checked when it is prepared. */
export const PARTS_MIN = 2;
/** How many parts a request may have, in words: `max` is the owner setting, 0 for no limit. */
export const partsRange = (max: number): string => (max > 0 ? `${PARTS_MIN} to ${max}` : `${PARTS_MIN} or more`);
/** What a part can be. Every other kind is sent with a request of its own. */
export const partKinds = ['text', 'media', 'album'] as const;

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
/** Keys of the objects that hold a poll, a contact or a location, by the key they stand under. */
const NESTED_KEYS: Record<string, string[]> = {};

/** Names of the Telegram Bot API that models write, and what a request of tg_send says instead. */
const BOT_API_NAMES: Record<string, string> = {
  parse_mode: '"format": "markdown" (default), "html" or "plain"',
  disable_notification: '"silent": true',
  disable_web_page_preview: '"link_preview": "off" (the default)',
  link_preview_options: '"link_preview", "preview_size" and "preview_position"',
  reply_to_message_id: '"reply_to"',
  reply_parameters: '"reply_to", with "quote" for the words quoted',
  message_thread_id: '"topic"',
  reply_markup: '%RICH%',
  inline_keyboard: '%RICH%',
  buttons: '%RICH%',
  keyboard: '%RICH%',
  photo: '%MEDIA%',
  video: '%MEDIA%',
  document: '%MEDIA%',
  audio: '%MEDIA%',
  animation: '%MEDIA%',
  voice: '%MEDIA%',
  file: '%MEDIA%',
  url: '"media" for a file at that URL, or "link_preview" for a card of a page',
  caption: '"content", the text under the file',
  text: '"content"',
  schedule_date: '"schedule"',
  message_effect_id: '"effect", an emoji',
  allow_paid_stars: '"max_stars", the most the whole request may spend',
  allow_paid_broadcast: 'nothing: paid broadcasting belongs to bots, and "max_stars" pays for a message that costs Stars',
  star_count: '"price_stars", the price a reader pays to open the photos and videos of a channel post',
  suggested_post_parameters: '"suggest", such as {"price_stars":10,"at":"1d"}, next to "direct":true',
  chat_id: 'the argument "chat"',
};

/** What a request says instead of a name of the Bot API, or null. */
export function botApiHint(key: string): string | null {
  // Only the names listed: a key such as "__proto__" or "constructor" is a key like any other.
  if (!Object.hasOwn(BOT_API_NAMES, key)) return null;
  const instead = BOT_API_NAMES[key]!;
  return `"${key}" is a name of the Bot API: here, ${instead.replace('%RICH%', 'buttons stand in "kind":"rich" (op=capabilities with {"kind":"rich"})').replace('%MEDIA%', '"media": an asset ID or an https URL of the file')}.`;
}

/** Arguments of tg_send itself that a request_json never holds at its top. */
const TOOL_ARGUMENTS = ['op', 'chat', 'content', 'account'];

/** One compact line a model can act on: where the problem is and which keys exist. */
function check<T extends z.ZodType>(schema: T, data: unknown, what: string, keys?: string[]): z.infer<T> {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  // An unknown key is usually the cause of a missing one ("options" written for "answers"): it is named first.
  const issue = result.error.issues.find(item => item.code === 'unrecognized_keys') ?? result.error.issues[0]!;
  const path = issue.path.length ? `${what}.${issue.path.join('.')}` : what;
  if (issue.code === 'unrecognized_keys') {
    // The keys that exist at the place of the unknown one: of the request, or of an album item.
    const item = issue.path.length === 2 && issue.path[0] === 'album';
    const nested = issue.path.length === 1 ? NESTED_KEYS[String(issue.path[0])] : undefined;
    const attachment = issue.path[0] === 'poll' && ['media', 'solution_media', 'answer_media'].includes(String(issue.path[1]));
    const shape = item ? ALBUM_ITEM_KEYS : attachment ? POLL_ATTACHMENT_KEYS : nested ?? (!issue.path.length ? keys ?? (schema instanceof z.ZodObject ? Object.keys(schema.shape) : []) : []);
    // An argument of the tool written into request_json is named as such: the likeliest first mistake with op=capabilities and a chat.
    const argument = !issue.path.length ? issue.keys.find(key => TOOL_ARGUMENTS.includes(key)) : undefined;
    // The likeliest first mistake with a poll is to write its question next to its answers.
    const known = !issue.path.length ? issue.keys.map(botApiHint).find(text => text !== null) : undefined;
    const hint = argument ? ` "${argument}" is an argument of tg_send beside op, not a key of request_json.`
      : known ? ` ${known}`
      : issue.path[0] === 'poll' && issue.keys.includes('question') ? ' The question of a poll is the "content" of the request.'
      : attachment && issue.keys.includes('spoiler') ? ' Telegram shows the files of a poll openly: it keeps no spoiler there.'
        : '';
    invalid(`${path}: unknown key ${issue.keys.map(k => `"${k}"`).join(', ')}.${shape.length ? ` Keys: ${shape.join(', ')}.` : ''}${hint}`);
  }
  return invalid(`${path}: ${issue.message}.`);
}

// ---------- requests ----------

const messageId = z.number().int().positive().max(2_147_483_647);
/** What request_json.direct takes, said for every value it does not. */
const DIRECT_SHAPES = 'true to write to the direct messages of the channel as a reader, or the reader whose thread the channel answers: "@reader" or a user ID';
/** Longest `quote` a request may write. The limit of the account, far below it, is read from Telegram's configuration. */
const MAX_QUOTE_CONTENT = 8192;
/** The last of several places of a quote a request may pick. */
export const QUOTE_OCCURRENCE_MAX = 10_000;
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

/** A file of a request: the asset ID of a staged file, or an https URL the gateway downloads at preparation. */
const assetId = z.string().superRefine((value, ctx) => {
  const problem = fileRefProblem(value);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});
const mediaOptions = {
  spoiler: z.boolean().optional(),
  filename: z.string().min(1).max(255).optional(),
  mime: z.string().regex(/^[a-z0-9][a-z0-9.+-]{0,62}\/[a-z0-9][a-z0-9.+-]{0,62}$/, 'expected a MIME type such as application/pdf').optional(),
  title: z.string().min(1).max(128).optional(),
  performer: z.string().min(1).max(128).optional(),
  width: z.number().int().positive().max(100_000).optional(),
  height: z.number().int().positive().max(100_000).optional(),
  duration: z.number().int().nonnegative().max(86_400 * 7).optional(),
  // A second staged file that belongs to the first: the cover of a video, or the moving part of a Live Photo.
  cover: assetId.optional(),
  motion: assetId.optional(),
  start_at: z.number().int().positive().max(86_400 * 7).optional(),
};
/** The keys of an attachment that name or need a second file, or a place in a video. A file of a poll takes none of them. */
const COMPANION_KEYS = ['cover', 'motion', 'start_at'] as const;
/** One file of an album, with its own presentation and caption; a photo of it may be a Live Photo with its moving part. */
const albumItemSchema = z.strictObject({
  media: assetId,
  as: z.enum(albumPresentations).optional(),
  caption: z.string().min(1).max(32_768).optional(),
  entities: z.array(entitySchema).max(200).optional(),
  ...mediaOptions,
});
export type AlbumItemRequest = z.infer<typeof albumItemSchema>;
ALBUM_ITEM_KEYS.push(...Object.keys(albumItemSchema.shape));

/** A place shown with a poll, with the explanation of a quiz or with an answer: a point on the map, with a title and an address a venue. */
const pollPlaceSchema = z.strictObject({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  title: z.string().min(1).max(128).optional(),
  address: z.string().min(1).max(256).optional(),
});
/**
 * What is attached to a poll, to the explanation of a quiz or to an answer: a staged file ("media"), a place ("location") or, on an
 * answer, a link ("link"). A file takes the options of an attachment except the spoiler: Telegram shows the files of a poll openly
 * and drops one that is asked for.
 */
const { spoiler: _noSpoiler, cover: _noCover, motion: _noMotion, start_at: _noStart, ...pollFileOptions } = mediaOptions;
const pollAttachmentSchema = z.strictObject({ media: assetId.optional(), location: pollPlaceSchema.optional(), link: z.string().min(1).max(2048).optional(),
  as: z.enum(pollPresentations).optional(), ...pollFileOptions });
export type PollAttachmentRequest = z.infer<typeof pollAttachmentSchema>;
const POLL_ATTACHMENT_KEYS = Object.keys(pollAttachmentSchema.shape);
const moment = z.union([z.string().min(1).max(40), z.number().int().positive()]);
/** A poll or a quiz. The question is the content of the request. */
const pollSchema = z.strictObject({
  // An answer is up to 100 characters as it is shown; a custom emoji is written longer than it shows.
  answers: z.array(z.string().min(1).max(1024)).min(2, 'a poll has at least 2 answers').max(32),
  multiple: z.boolean().optional(),
  public_voters: z.boolean().optional(),
  correct: z.array(z.number().int().min(1).max(32)).min(1).max(32).optional(),
  solution: z.string().min(1).max(1024).optional(),
  description: z.string().min(1).max(8192).optional(),
  media: pollAttachmentSchema.optional(),
  solution_media: pollAttachmentSchema.optional(),
  answer_media: z.array(pollAttachmentSchema.nullable()).min(1).max(32).optional(),
  open_answers: z.boolean().optional(),
  revoting_disabled: z.boolean().optional(),
  shuffle: z.boolean().optional(),
  hide_results: z.boolean().optional(),
  subscribers_only: z.boolean().optional(),
  countries: z.array(z.string().regex(/^[A-Z]{2}$/, 'expected a two-letter country code in capitals, such as "DE"')).min(1).max(32).optional(),
  close_in: z.string().min(2).max(12).optional(),
  close_at: moment.optional(),
});
/**
 * A checklist. Its title is the content of the request. The bounds here only keep a request sane: the limits that hold are the
 * ones Telegram's configuration gives the account, checked when the request is prepared.
 */
const checklistSchema = z.strictObject({
  items: z.array(z.string().min(1).max(1024)).min(1, 'a checklist has at least 1 item').max(100),
  others_can_add: z.boolean().optional(),
  others_can_mark: z.boolean().optional(),
});
/**
 * Options of a rich message. Its content is Markdown in "content", or JSON blocks here. The bounds here only keep a request sane:
 * the limits that hold are the ones Telegram's configuration gives the account, checked when the request is prepared.
 */
const richSchema = z.strictObject({
  direction: z.enum(['ltr', 'rtl']).optional(),
  automatic_detection: z.boolean().optional(),
  blocks: z.array(z.unknown()).min(1, 'a rich message has at least 1 block').max(500).optional(),
});
const contactSchema = z.strictObject({
  phone: z.string().regex(/^\+[0-9][0-9 ()-]{3,30}$/, 'expected a phone number in international form with its plus sign, such as "+15550100"')
    .refine(value => { const digits = value.replace(/\D/g, '').length; return digits >= 5 && digits <= 15; }, 'expected a phone number of 5 to 15 digits, such as "+15550100"'),
  first_name: z.string().min(1).max(64),
  last_name: z.string().min(1).max(64).optional(),
  vcard: z.string().min(1).max(2048).optional(),
});
/** A point on the map; with a title and an address a venue; with live_for a live location. */
const locationSchema = z.strictObject({
  lat: z.number().min(-90).max(90),
  lon: z.number().min(-180).max(180),
  accuracy: z.number().int().min(1).max(1500).optional(),
  title: z.string().min(1).max(128).optional(),
  address: z.string().min(1).max(256).optional(),
  live_for: z.string().min(2).max(12).optional(),
  heading: z.number().int().min(1).max(360).optional(),
  proximity_radius: z.number().int().min(1).max(100_000).optional(),
});

/** Existing messages of one chat, sent on to another as forwards or as copies. */
const forwardSchema = z.strictObject({
  from: z.union([z.string().min(1).max(128), z.number().int()]),
  ids: z.array(messageId).min(1, 'name at least one message ID of the source chat').max(FORWARD_MAX, `one request forwards up to ${FORWARD_MAX} messages`),
  as: z.enum(['forward', 'copy']).optional(),
  drop_captions: z.boolean().optional(),
});

/** A story a person or channel posted, sent as the content of a message: its poster and its ID there. */
const storySchema = z.strictObject({
  from: z.union([z.string().min(1).max(128), z.number().int()]),
  id: messageId,
});

NESTED_KEYS.forward = Object.keys(forwardSchema.shape);
NESTED_KEYS.story = Object.keys(storySchema.shape);
NESTED_KEYS.poll = Object.keys(pollSchema.shape);
NESTED_KEYS.checklist = Object.keys(checklistSchema.shape);
NESTED_KEYS.rich = Object.keys(richSchema.shape);
NESTED_KEYS.contact = Object.keys(contactSchema.shape);
NESTED_KEYS.location = Object.keys(locationSchema.shape);

/** How an effect is written. */
const EFFECT_SHAPE = 'an emoji such as "🎉", or the ID of an effect as a string of digits';

/** The most Stars one request may name: far above any real price, low enough to stay an exact number. */
export const MAX_STARS = 1_000_000;
const MAX_STARS_SHAPE = `a whole number of Stars, 0 to ${MAX_STARS}: the most this request may spend`;
const PRICE_SHAPE = `a whole number of Stars, 1 to ${MAX_STARS}: the price a reader pays to open the files`;
const SUGGEST_SHAPE = 'true, or {"price_stars":N,"at":"2h"}: the Stars offered for publishing the post and when it is to be published, both optional';
const SUGGEST_PRICE_SHAPE = `a whole number of Stars, 1 to ${MAX_STARS}: what the reader pays the channel for publishing the post`;

const prepareSchema = z.strictObject({
  schema_version: z.literal(SEND_CONTRACT).optional(),
  kind: z.enum(sendKinds).optional(),
  format: z.enum(['markdown', 'html', 'plain']).optional(),
  entities: z.array(entitySchema).max(200).optional(),
  link_preview: z.string().min(1).max(2048).optional(),
  preview_size: z.enum(['small', 'large']).optional(),
  preview_position: z.enum(cardPositions).optional(),
  // A message of this chat by its ID, a message of another chat the profile reads, or a story of the person of a private chat.
  reply_to: z.union([messageId, z.strictObject({ chat: z.union([z.string().min(1).max(256), z.number().int()]), id: messageId }), z.strictObject({ story: messageId })],
    { error: 'a message ID of this chat, {"chat":"@other","id":N} for a message of another chat, or {"story":N} for a story' }).optional(),
  quote: z.string().min(1).max(MAX_QUOTE_CONTENT).optional(),
  quote_occurrence: z.number().int().min(1).max(QUOTE_OCCURRENCE_MAX).optional(),
  // One answer of the poll, or one item of the checklist, that the reply is about: its place in the message, counted from 1.
  poll_option: z.number().int().min(1).max(255).optional(),
  checklist_item: z.number().int().min(1).max(255).optional(),
  topic: messageId.optional(),
  // A post of the channel in "chat": the message goes to the comments of that post, in the discussion group of the channel.
  comment_on: messageId.optional(),
  // The direct messages of the channel in "chat": true writes there as a reader; a reader answers the thread of that reader as the channel.
  direct: z.union([z.literal(true), z.string().trim().min(1, { error: DIRECT_SHAPES }).max(256, { error: DIRECT_SHAPES }), z.number().int().positive({ error: DIRECT_SHAPES })],
    { error: DIRECT_SHAPES }).optional(),
  silent: z.boolean().optional(),
  // A message effect of a private chat: an emoji such as "🎉", or the ID of one effect Telegram lists, as a string.
  effect: z.string({ error: EFFECT_SHAPE }).trim().min(1, { error: EFFECT_SHAPE }).max(32, { error: EFFECT_SHAPE }).optional(),
  clear_draft: z.boolean().optional(),
  // kind=draft: the text goes into the input field of the chat instead of being sent.
  draft: z.literal(true).optional(),
  // A channel the message is sent as, in a group where Telegram offers it: its @username or numeric ID.
  send_as: z.union([z.string().min(1).max(64), z.number().int()]).optional(),
  schedule: z.strictObject({ at: z.union([z.string().min(1).max(40), z.number().int().positive()]).optional(), in: z.string().min(2).max(12).optional(),
    // A private chat: sent when the recipient is next online. Or a series Telegram publishes every period from the first time, with no end.
    when_online: z.literal(true).optional(), repeat: z.union([z.string().min(1).max(20), z.number().int().positive()]).optional(), acknowledge_unbounded: z.literal(true).optional() }).optional(),
  verify: z.enum(['required', 'receipt_only']).optional(),
  idempotency_key: z.string().min(1).max(96).optional(),
  // The most Stars the whole request may spend on messages that cost Stars; the owner approves it in the preview. Default 0.
  max_stars: z.number({ error: MAX_STARS_SHAPE }).int({ error: MAX_STARS_SHAPE }).min(0, { error: MAX_STARS_SHAPE }).max(MAX_STARS, { error: MAX_STARS_SHAPE }).optional(),
  // A post suggested to a channel in its direct messages: published only if the other side approves it, for the Stars it names, at its time.
  suggest: z.union([z.literal(true), z.strictObject({
    price_stars: z.number({ error: SUGGEST_PRICE_SHAPE }).int({ error: SUGGEST_PRICE_SHAPE }).min(1, { error: SUGGEST_PRICE_SHAPE }).max(MAX_STARS, { error: SUGGEST_PRICE_SHAPE }).optional(),
    at: z.union([z.string().min(1).max(40), z.number().int().positive()]).optional() }, { error: SUGGEST_SHAPE })], { error: SUGGEST_SHAPE }).optional(),
  // kind=media or album in a channel: one paid post, whose photos and videos a reader opens for this many Stars. Sending it costs nothing.
  price_stars: z.number({ error: PRICE_SHAPE }).int({ error: PRICE_SHAPE }).min(1, { error: PRICE_SHAPE }).max(MAX_STARS, { error: PRICE_SHAPE }).optional(),
  // kind=media
  media: assetId.optional(),
  as: z.enum(mediaPresentations).optional(),
  caption_above: z.boolean().optional(),
  ...mediaOptions,
  ttl_seconds: z.number().int().min(1).max(60).optional(),
  // kind=album
  album: z.array(albumItemSchema).min(ALBUM_MIN, `an album has ${ALBUM_MIN} to ${ALBUM_MAX} items`).max(ALBUM_MAX, `an album has ${ALBUM_MIN} to ${ALBUM_MAX} items`).optional(),
  // kind=rich: blocks, headings, lists, quotes, tables and the like; the key selects the kind
  rich: richSchema.optional(),
  // kinds without a file: each key selects its kind
  poll: pollSchema.optional(),
  checklist: checklistSchema.optional(),
  contact: contactSchema.optional(),
  location: locationSchema.optional(),
  dice: z.string().min(1).max(16).optional(),
  story: storySchema.optional(),
  // kind=forward
  forward: forwardSchema.optional(),
  // kind=parts: each part is an object here and is read as a request of its own afterwards
  parts: z.array(z.custom<PartRequest>(value => value !== null && typeof value === 'object' && !Array.isArray(value), 'expected an object such as {"text":"..."}'))
    .min(PARTS_MIN, `a request of several parts has at least ${PARTS_MIN} parts; send one message with a request of its own`).optional(),
});
/** A request as it was written: "reply_to" may still name a message of another chat or a story. */
type WrittenRequest = z.infer<typeof prepareSchema>;
/** Every key of a request of op=prepare. tg_send also takes them as arguments of its own, and reads them as keys of request_json. */
export const REQUEST_KEYS: readonly string[] = Object.keys(prepareSchema.shape);
/** Keys of the schedule that a request may write next to it, at its top level: they are moved into the schedule. */
export const SCHEDULE_KEYS = ['repeat', 'acknowledge_unbounded'] as const;
/**
 * A request as the gateway reads it. "reply_to" is the ID of a message; a message of another chat adds the chat as it was written
 * in "reply_chat", and a story is "reply_story" without "reply_to". A t.me link to a message is "reply_link", until the tool has
 * found where it leads: a reply in that chat, in another chat, or a comment under a post.
 */
export type PrepareRequest = Omit<WrittenRequest, 'reply_to'> & { reply_to?: number; reply_chat?: string | number; reply_story?: number; reply_link?: string };
/**
 * One part of a request of several parts: a text, media or album request of its own. `text` stands for what `content` is to a
 * request sent on its own; `reply_part` is the earlier part it answers, counted from 0.
 */
export interface PartRequest { text?: string; reply_part?: number; request: PrepareRequest }
/** Options of one attachment: the keys a media request and an album item share. */
export type MediaOptions = Pick<PrepareRequest, 'spoiler' | 'caption_above' | 'filename' | 'mime' | 'title' | 'performer' | 'width' | 'height' | 'duration' | 'ttl_seconds' | 'cover' | 'motion' | 'start_at'> & { as?: MediaPresentation };
const MEDIA_KEYS = ['media', 'as', 'spoiler', 'caption_above', 'filename', 'mime', 'title', 'performer', 'width', 'height', 'duration', 'ttl_seconds', ...COMPANION_KEYS, 'price_stars'] as const;
/** Kinds that carry no file and no text of their own: a key of the same name holds what they send. */
export const specialKinds = ['poll', 'checklist', 'contact', 'location', 'dice', 'story'] as const;
export type SpecialKind = typeof specialKinds[number];
/** Keys that describe one file: in an album they belong to an item, not to the request. */
const ITEM_KEYS = ['media', 'as', 'spoiler', 'filename', 'mime', 'title', 'performer', 'width', 'height', 'duration', ...COMPANION_KEYS] as const;

/** The staged file one attachment names in two of its roles, with those roles, or null. */
function sameAssetTwice(file: { media?: string; cover?: string; motion?: string }): { asset: string; roles: string } | null {
  const roles = [['the file itself', file.media], ['its cover', file.cover], ['its moving part', file.motion]].filter((role): role is [string, string] => role[1] !== undefined);
  for (const [index, [name, asset]] of roles.entries()) {
    const other = roles.slice(index + 1).find(role => role[1] === asset);
    if (other) return { asset, roles: `${name} and ${other[0]}` };
  }
  return null;
}

/** A file as a refusal names it: the asset, or the file at a URL. */
function fileNamed(value: string): string {
  return isAssetId(value) ? `asset ${value}` : `the file at ${value}`;
}

/** Every staged file one attachment names: itself, its cover and its moving part. A file is attached once. */
function assetsOf(file: { media?: string; cover?: string; motion?: string }): string[] {
  return [file.media, file.cover, file.motion].filter((asset): asset is string => asset !== undefined);
}

/** One attachment of a poll: a file, a place or, on an answer, a link, with the options that apply to it. */
function checkPollAttachment(what: string, entry: PollAttachmentRequest, answer: boolean): void {
  const named = (['media', 'location', 'link'] as const).filter(key => entry[key] !== undefined);
  if (named.length !== 1) {
    invalid(`${what} names ${named.length ? named.map(key => `"${key}"`).join(' and ') : 'nothing'}: an attachment of a poll is one of a staged file ("media"), a place ("location"${answer ? '' : ', {"lat":52.52,"lon":13.405}'}) or${answer ? '' : ', on an answer,'} a link ("link").`);
  }
  if (entry.media !== undefined) { checkNames(what, entry); return; }
  const option = Object.keys(entry).find(key => key !== named[0] && entry[key as keyof PollAttachmentRequest] !== undefined);
  if (option) invalid(`${what}.${option} applies to a file; a ${named[0] === 'link' ? 'link' : 'place'} takes no options.`);
  if (entry.link !== undefined) {
    if (!answer) invalid(`${what}: Telegram shows a link on an answer only. The poll and the explanation take a file or a place.`);
    try { validateUrl(entry.link); } catch { invalid(`${what}.link is an absolute HTTP or HTTPS address, such as "https://example.com/page".`); }
    if (!/^https?:/i.test(entry.link)) invalid(`${what}.link is an absolute HTTP or HTTPS address, such as "https://example.com/page".`);
    return;
  }
  const place = entry.location!;
  if ((place.title === undefined) !== (place.address === undefined)) invalid(`${what}.location: a venue needs both "title" and "address".`);
  for (const key of ['title', 'address'] as const) {
    const problem = place[key] === undefined ? null : labelProblem(place[key]);
    if (place[key] !== undefined && (place[key].trim() === '' || problem)) invalid(`${what}.location.${key} is ${problem ?? 'a text, not blank space'}.`);
  }
}

function checkNames(what: string, value: { filename?: string; title?: string; performer?: string }): void {
  const name = value.filename === undefined ? null : fileNameProblem(value.filename);
  if (name) invalid(`${what}.filename is ${name}.`);
  for (const key of ['title', 'performer'] as const) {
    const problem = value[key] === undefined ? null : labelProblem(value[key]);
    if (problem) invalid(`${what}.${key} is ${problem}.`);
  }
}

/** Rules of a poll, checklist, contact, location or dice that need no network. */
function checkSpecial(request: PrepareRequest, kind: SpecialKind): PrepareRequest {
  if (request[kind] === undefined) {
    const examples: Record<SpecialKind, string> = { poll: '{"answers":["Yes","No"]}', checklist: '{"items":["Book the room","Send the agenda"]}', contact: '{"phone":"+15550100","first_name":"Ann"}', location: '{"lat":52.52,"lon":13.405}', dice: '"🎲"', story: '{"from":"@channel","id":5}' };
    invalid(`"kind":"${kind}" needs "${kind}", for example ${examples[kind]}.`);
  }
  const stray = [...MEDIA_KEYS, 'album' as const, 'format' as const, 'entities' as const, 'link_preview' as const, 'preview_size' as const, 'preview_position' as const]
    .find(key => request[key] !== undefined && !(key === 'link_preview' && request.link_preview === 'off'));
  // A file of a poll is given inside the poll, with the options of that file. A key no file of a poll takes is not sent there.
  const hint = kind !== 'poll' ? '' : POLL_ATTACHMENT_KEYS.includes(stray ?? '')
    ? ' The files of a poll are given inside it, as poll.media, poll.solution_media and poll.answer_media, each an asset ID or an object with the options of that file.'
    : stray === 'spoiler' ? ' Telegram shows the files of a poll openly: it keeps no spoiler there.' : '';
  if (stray) invalid(`request_json.${stray} does not apply to "kind":"${kind}".${hint}`);
  const poll = request.poll;
  if (poll) {
    const seen = new Set<string>();
    for (const [index, answer] of poll.answers.entries()) {
      const text = answer.trim();
      const problem = labelProblem(answer);
      if (text === '' || problem) invalid(`request_json.poll.answers.${index} is ${problem ?? 'one line of text'}.`);
      // Two spellings of the same characters look alike in the preview and in the poll.
      const shape = text.normalize('NFC');
      if (seen.has(shape)) invalid(`request_json.poll.answers.${index} repeats an earlier answer. Each answer is different.`);
      seen.add(shape);
    }
    if (poll.correct) {
      const beyond = poll.correct.find(index => index > poll.answers.length);
      if (beyond !== undefined) invalid(`request_json.poll.correct names answer ${beyond}; the poll has ${poll.answers.length} answers, counted from 1.`);
      if (new Set(poll.correct).size !== poll.correct.length) invalid('request_json.poll.correct names an answer twice.');
      if (poll.correct.length > 1 && poll.multiple !== true) invalid('request_json.poll.correct names several answers: add "multiple":true, or name one.');
      if (poll.correct.length === poll.answers.length) invalid('request_json.poll.correct names every answer: a quiz needs at least one wrong answer.');
    } else if (poll.solution !== undefined) {
      invalid('request_json.poll.solution explains the correct answer of a quiz: add "correct", for example [1].');
    }
    // Voters add no answers to a quiz (Bot API, allow_adding_options). That they need public voters depends on the chat and is judged there.
    if (poll.open_answers === true && poll.correct) invalid('request_json.poll.open_answers does not apply to a quiz. Omit it, or omit "correct".');
    if (poll.close_in !== undefined && poll.close_at !== undefined) invalid('request_json.poll takes one of "close_in" (a delay such as "1h") or "close_at" (a date-time), not both.');
    const timer = poll.close_in !== undefined ? 'close_in' : poll.close_at !== undefined ? 'close_at' : null;
    // Telegram counts close_in from the request, and every later poll of a series keeps the closing date of the first one.
    if (timer && request.schedule?.when_online) invalid(`request_json.poll.${timer}: a poll sent when the recipient is next online has no timer, since nobody knows when it is delivered and Telegram counts it from the request. Omit "${timer}", or schedule the poll with "at" or "in".`);
    if (timer && request.schedule?.repeat !== undefined) invalid(`request_json.poll.${timer}: a poll that repeats has no timer, since Telegram gives every later poll of the series the closing date of the first one, and they would be published closed. Omit "${timer}", or "repeat".`);
    if (poll.solution_media !== undefined && !poll.correct) invalid('request_json.poll.solution_media is shown with the explanation of a quiz: add "correct", for example [1].');
    if (poll.answer_media !== undefined) {
      if (poll.answer_media.length !== poll.answers.length) invalid(`request_json.poll.answer_media lists one entry per answer, null for an answer without a file: the poll has ${poll.answers.length} answers and the list ${poll.answer_media.length} entries.`);
      if (poll.answer_media.every(entry => entry === null)) invalid('request_json.poll.answer_media names no file, place or link. Omit it.');
    }
    const files = [['media', poll.media], ['solution_media', poll.solution_media], ...(poll.answer_media ?? []).map((entry, index) => [`answer_media.${index}`, entry] as const)] as Array<[string, PollAttachmentRequest | null | undefined]>;
    for (const [where, file] of files) if (file) checkPollAttachment(`request_json.poll.${where}`, file, where.startsWith('answer_media'));
    const assets = files.flatMap(([, file]) => (file?.media !== undefined ? [file.media] : []));
    const twice = assets.find((asset, index) => assets.indexOf(asset) !== index);
    if (twice) invalid(`request_json.poll names ${fileNamed(twice)} twice. A staged file is attached once; for the same picture in two places, stage a copy of it under another name.`);

    if (poll.countries && new Set(poll.countries).size !== poll.countries.length) invalid('request_json.poll.countries names a country twice.');
  }
  const checklist = request.checklist;
  if (checklist) {
    for (const [index, item] of checklist.items.entries()) {
      const problem = labelProblem(item);
      if (item.trim() === '' || problem) invalid(`request_json.checklist.items.${index} is ${problem ?? 'one line of text'}.`);
    }
    // Telegram refuses a checklist there (MEDIA_INVALID), also from an account with Premium.
    if (request.direct !== undefined) invalid('Telegram takes no checklist in the direct messages of a channel. Send it to a group or a private chat.');
  }
  if (request.contact && request.contact.first_name.trim() === '') invalid('request_json.contact.first_name is a name, not blank space.');
  const location = request.location;
  if (location) {
    if ((location.title === undefined) !== (location.address === undefined)) invalid('request_json.location: a venue needs both "title" and "address".');
    for (const key of ['title', 'address'] as const) if (location[key] !== undefined && location[key].trim() === '') invalid(`request_json.location.${key} is a text, not blank space.`);
    const live = location.live_for !== undefined;
    if (live && location.title !== undefined) invalid('request_json.location: a live location has no title or address.');
    if (!live && (location.heading !== undefined || location.proximity_radius !== undefined)) invalid('request_json.location: heading and proximity_radius apply to a live location; add "live_for", for example "1h".');
    if (live && request.schedule) invalid('A live location cannot be scheduled.');
  }
  return request;
}

/** Keys a draft takes: its text and formatting, what it answers, whether a link card is shown, and the client key. */
const DRAFT_KEYS = new Set(['schema_version', 'kind', 'draft', 'format', 'entities', 'reply_to', 'link_preview', 'effect', 'idempotency_key']);

/** Rules of a draft that need no network. A draft is text in the input field of the chat: nothing of it reaches the chat. */
function checkDraft(request: PrepareRequest): PrepareRequest {
  if (request.kind !== undefined && request.kind !== 'draft') invalid(`request_json.draft belongs to "kind":"draft", not "kind":"${request.kind}".`);
  if (request.reply_chat !== undefined || request.reply_story !== undefined || request.reply_link !== undefined) invalid('A draft answers a message of its own chat: its reply_to is the ID of that message.');
  const stray = Object.keys(request).find(key => !DRAFT_KEYS.has(key) && request[key as keyof PrepareRequest] !== undefined);
  if (stray) invalid(`request_json.${stray} does not apply to a draft. A draft takes format, entities, reply_to, link_preview ("off" or "auto") and, in a private chat, effect.`);
  if (request.entities && request.format !== 'plain') invalid('request_json.entities needs "format":"plain". Markdown and HTML carry their own formatting.');
  if (request.link_preview !== undefined && request.link_preview !== 'off' && request.link_preview !== 'auto') {
    invalid('A draft takes link_preview "off" or "auto": the card is chosen by Telegram when the draft is sent.');
  }
  return { ...request, kind: 'draft', draft: true };
}

/** Rules of a rich message that need no network. Its formatting is its own: it takes rich Markdown or HTML, and no entities, link card or file. */
function checkRich(request: PrepareRequest): PrepareRequest {
  const stray = [...MEDIA_KEYS, 'album' as const, 'entities' as const, 'link_preview' as const, 'preview_size' as const, 'preview_position' as const]
    .find(key => request[key] !== undefined);
  if (request.format === 'plain') invalid('A rich message is written in rich Markdown (the default) or in HTML with "format":"html"; plain text has no blocks.');
  if (stray) {
    invalid(`request_json.${stray} does not apply to "kind":"rich". ${stray === 'entities' ? 'A rich message is written in its own Markdown or HTML in content, or as request_json rich.blocks.'
      : stray === 'link_preview' || stray === 'preview_size' || stray === 'preview_position' ? 'A rich message carries no link card.'
        : request.format === 'html' ? 'A rich message names its files in its blocks: <img src="as_..."> (or <video>, <audio>, <tg-document>) between blocks, in a <figure> for a caption.'
          : 'A rich message names its files in its blocks: ![caption](as_...) on a line of its own, or {"type":"media","media":"as_..."} in rich.blocks.'}`);
  }
  return request;
}

/** Rules of a forward that need no network. A forward sends messages that exist: it takes nothing that would write a new one. */
function checkForward(request: PrepareRequest): PrepareRequest {
  const forward = request.forward;
  if (forward === undefined) invalid('"kind":"forward" needs "forward", for example {"from":"@source","ids":[120]}.');
  const stray = [...MEDIA_KEYS, 'album' as const, 'format' as const, 'entities' as const, 'link_preview' as const, 'preview_size' as const, 'preview_position' as const,
    'reply_to' as const, 'reply_chat' as const, 'reply_story' as const, 'reply_link' as const, 'quote' as const, 'quote_occurrence' as const, 'poll_option' as const, 'checklist_item' as const,
    'comment_on' as const, 'clear_draft' as const].find(key => request[key] !== undefined && !(key === 'link_preview' && request.link_preview === 'off'));
  // A forward goes to the chat, or to a topic of a forum: it answers nothing and goes to no comments.
  if (stray) invalid(`request_json.${writtenKey(stray)} does not apply to "kind":"forward".${stray === 'comment_on' ? ' A forward goes to the chat itself, or to a forum topic with "topic".' : ''}`);
  checkDirect(request);
  const twice = forward.ids.find((id, index) => forward.ids.indexOf(id) !== index);
  if (twice !== undefined) invalid(`request_json.forward.ids names message ${twice} twice.`);
  if (forward.drop_captions === true && forward.as !== 'copy') invalid('request_json.forward.drop_captions applies to a copy: add "as":"copy", or omit it.');
  if (typeof forward.from === 'string' && forward.from.trim() === '') invalid('request_json.forward.from is the source chat: an @username or a numeric chat ID.');
  return request;
}

/** Said of an effect in a request of several parts. */
const EFFECT_IN_PARTS = (where: string): string => `${where}: an effect plays on one message, and a request of several parts takes none. Send the message with the effect with a request of its own.`;

/** A paid post is one message of a channel: it is not a part of a request of several. */
const PAID_IN_PARTS = (where: string): string => `${where}: a paid post is sent with a request of its own, not as a part of several.`;
/** A suggested post is one message the channel approves or declines: it is not a part of a request of several either. */
const SUGGEST_IN_PARTS = (where: string): string => `${where}: a suggested post is one message, sent with a request of its own, not as a part of several.`;
/** Keys that hold for every part of a request of several parts: they stand next to "parts", not inside a part. */
const SHARED_KEYS = ['silent', 'topic', 'comment_on', 'direct', 'clear_draft', 'verify', 'idempotency_key', 'send_as', 'max_stars'] as const;
/** Keys of one part, for the message about an unknown one. */
const PART_KEYS = ['text', 'kind', 'format', 'entities', 'link_preview', 'preview_size', 'preview_position', 'reply_to', 'quote', 'quote_occurrence', ...MEDIA_KEYS, 'album'];

/**
 * A refusal about one part of a request says which part it is about: the path of a key is extended to the part, and a
 * message without a path is opened with the part.
 */
export function partError(index: number, err: unknown): unknown {
  if (!(err instanceof GatewayError)) return err;
  const where = `request_json.parts.${index}`;
  // Only the path a refusal opens with is a path: the rest of it may repeat what the request wrote.
  const message = /^request_json\b/.test(err.message) ? err.message.replace('request_json', where)
    : `Part ${index + 1}: ${err.message.replace(/ to request_json\.$/, ' to that part.')}`;
  return new GatewayError(err.code, message, { telegramCode: err.telegramCode, retryAfter: err.retryAfter, outcomeUnknown: err.outcomeUnknown });
}

function inPart<T>(index: number, read: () => T): T {
  try { return read(); } catch (err) { throw partError(index, err); }
}

/**
 * A request of several parts. What stands next to "parts" holds for every part; each part is read as a text, media or
 * album request of its own, with "text" for its content and "reply_to" for a message of the chat or an earlier part.
 */
function readParts(request: PrepareRequest): PrepareRequest {
  if (request.parts === undefined) {
    invalid(`"kind":"parts" needs "parts": ${PARTS_MIN} or more parts, for example [{"text":"First"},{"text":"Second","reply_to":{"part":1}}].`);
  }
  if (request.kind !== undefined && request.kind !== 'parts') invalid('request_json.parts belongs to "kind":"parts".');
  if (request.schedule) invalid('A request of several parts is sent at once, one part after another: it takes no "schedule". Schedule each message with a request of its own.');
  const alone = [...specialKinds, 'forward' as const, 'rich' as const, 'draft' as const].find(key => request[key] !== undefined);
  if (alone) invalid(`request_json.${alone}: a ${alone} is ${alone === 'draft' ? 'saved' : 'sent'} with a request of its own, not next to "parts".`);
  const kept: string[] = ['schema_version', 'kind', 'parts', ...SHARED_KEYS];
  const stray = Object.keys(request).find(key => request[key as keyof PrepareRequest] !== undefined && !kept.includes(key));
  if (request.effect !== undefined) invalid(EFFECT_IN_PARTS('request_json.effect'));
  if (request.price_stars !== undefined) invalid(PAID_IN_PARTS('request_json.price_stars'));
  if (request.suggest !== undefined) invalid(SUGGEST_IN_PARTS('request_json.suggest'));
  if (stray) invalid(`request_json.${writtenKey(stray)} belongs to one part: write it inside the part it applies to.`);
  checkRoute(request);
  const parts = (request.parts as unknown as Array<Record<string, unknown>>).map((written, index): PartRequest => {
    const where = `request_json.parts.${index}`;
    const { text, reply_to: answered, ...rest } = written;
    if (text !== undefined && typeof text !== 'string') invalid(`${where}.text is the text of the part: a string.`);
    const shared = [...SHARED_KEYS, 'schema_version'].find(key => rest[key] !== undefined);
    if (shared) invalid(`${where}.${shared} holds for the whole request: write it next to "parts".`);
    if (rest.schedule !== undefined) invalid(`${where}.schedule: a request of several parts is sent at once and takes no schedule.`);
    if (rest.effect !== undefined) invalid(EFFECT_IN_PARTS(`${where}.effect`));
    const other = [...specialKinds, 'forward', 'rich', 'draft'].find(key => rest[key] !== undefined)
      ?? (typeof rest.kind === 'string' && (sendKinds as readonly string[]).includes(rest.kind) && !(partKinds as readonly string[]).includes(rest.kind) ? rest.kind : undefined);
    if (rest.parts !== undefined || other === 'parts') invalid(`${where}: a part holds no parts of its own. List every part in the one "parts" of the request.`);
    if (other) invalid(`${where}: a part is a text, a media message or an album. A ${other} is ${other === 'draft' ? 'saved' : 'sent'} with a request of its own.`);
    let reply_part: number | undefined;
    if (answered !== null && typeof answered === 'object') {
      const named = (answered as { part?: unknown }).part;
      if (Array.isArray(answered) || Object.keys(answered).join() !== 'part' || typeof named !== 'number' || !Number.isInteger(named)) {
        invalid(`${where}.reply_to is the ID of a message of the chat, or an earlier part of this request written as {"part":1}.`);
      }
      if (index === 0) invalid(`${where}.reply_to names a part, and the first part has none before it. Give the ID of a message of the chat, or omit "reply_to".`);
      if (named < 1 || named > index) invalid(`${where}.reply_to names part ${named}: part ${index + 1} answers a part before it, from 1 to ${index}.`);
      const quoting = (['quote', 'quote_occurrence'] as const).find(key => rest[key] !== undefined);
      if (quoting) invalid(`${where}.${quoting} is about words of a message that is in the chat already. Omit "quote" and "quote_occurrence", or give "reply_to" the ID of such a message.`);
      reply_part = named - 1;
    } else if (answered !== undefined) rest.reply_to = answered;
    const about = (['poll_option', 'checklist_item'] as const).find(key => rest[key] !== undefined);
    if (about) invalid(`${where}.${about}: a reply about one answer of a poll or one item of a checklist is sent with a request of its own.`);
    if (rest.price_stars !== undefined) invalid(PAID_IN_PARTS(`${where}.price_stars`));
    if (rest.suggest !== undefined) invalid(SUGGEST_IN_PARTS(`${where}.suggest`));
    const parsed = inPart(index, () => readRequest(rest, PART_KEYS));
    if (parsed.reply_link !== undefined) invalid(`${where}.reply_to is the ID of a message of the chat, or an earlier part of this request written as {"part":1}.`);
    if (!(partKinds as readonly string[]).includes(parsed.kind!)) invalid(`${where}: a part is a text, a media message or an album.`);
    if (parsed.kind === 'text' && (text === undefined || text === '')) invalid(`${where} needs "text": the text of the message.`);
    return { ...(text === undefined ? {} : { text }), ...(reply_part === undefined ? {} : { reply_part }), request: parsed };
  });
  return { ...request, kind: 'parts', parts };
}

/** The key a request wrote for one the gateway reads: a message of another chat and a story are both written as "reply_to". */
function writtenKey(key: string): string {
  return key === 'reply_chat' || key === 'reply_story' || key === 'reply_link' ? 'reply_to' : key;
}

/** "reply_to" as the gateway reads it: the ID of a message, with the chat of a message elsewhere, or a story. */
function readReply(written: WrittenRequest): PrepareRequest {
  const { reply_to: target, ...rest } = written;
  if (target === undefined) return rest;
  if (typeof target === 'number') return { ...rest, reply_to: target };
  if ('story' in target) return { ...rest, reply_story: target.story };
  return { ...rest, reply_to: target.id, reply_chat: target.chat };
}

/**
 * Where a message goes besides its chat, and what of the answered message it is about. A message is about one thing: a message, a
 * story, one answer of a poll or one item of a checklist; it goes to a forum topic or to the comments of a post, not both.
 */
export function checkRoute(request: PrepareRequest): void {
  if (request.reply_story !== undefined) {
    const other = (['quote', 'quote_occurrence', 'poll_option', 'checklist_item', 'topic', 'comment_on'] as const).find(key => request[key] !== undefined);
    if (other) invalid(`request_json.${other} does not apply to a reply to a story: it answers the story itself, in the private chat with its author.`);
  }
  if (request.poll_option !== undefined && request.checklist_item !== undefined) {
    invalid('request_json names "poll_option" and "checklist_item": a reply is about one answer of a poll or one item of a checklist.');
  }
  const about = request.poll_option !== undefined ? 'poll_option' : request.checklist_item !== undefined ? 'checklist_item' : undefined;
  if (about !== undefined) {
    const what = about === 'poll_option' ? 'an answer of the poll' : 'an item of the checklist';
    // A comment without reply_to answers the post, which may be a poll or a checklist itself.
    if (request.reply_to === undefined && request.reply_link === undefined && request.comment_on === undefined) invalid(`request_json.${about} picks ${what} that "reply_to" names: add "reply_to" with the ID of that message.`);
    if (request.quote !== undefined) invalid(`request_json.quote takes words of a text; a reply about ${what} quotes none. Omit "quote".`);
  }
  if (request.comment_on !== undefined) {
    if (request.topic !== undefined) invalid('request_json.comment_on sends the message to the comments of a post, and "topic" names a topic of a forum. Omit one of them.');
    if (request.reply_chat !== undefined || request.reply_link !== undefined) invalid('In the comments of a post, "reply_to" is the ID of a comment there; without it the message answers the post.');
  }
  checkDirect(request);
}

/** The direct messages of a channel: one conversation, where Telegram picks the sender and this build sends at once. Also for a forward. */
function checkDirect(request: PrepareRequest): void {
  if (request.direct === undefined) return;
  const other = (['comment_on', 'topic'] as const).find(key => request[key] !== undefined);
  if (other) invalid(`request_json.direct sends the message to the direct messages of the channel, and "${other}" ${other === 'topic' ? 'names a topic of a forum' : 'to the comments of a post'}. Omit one of them.`);
  if (request.reply_chat !== undefined || request.reply_story !== undefined || request.reply_link !== undefined) invalid('In the direct messages of a channel, "reply_to" is the ID of a message of that conversation.');
  if (request.send_as !== undefined) invalid('In the direct messages of a channel Telegram picks the sender: the channel for an account that manages them, the account itself for a reader. Omit "send_as".');
  if (request.schedule !== undefined) {
    invalid(request.suggest !== undefined
      ? 'request_json.schedule: a suggested post is published when the other side approves it, at the time "suggest" names. Write it as "suggest":{"at":"2026-12-20T10:00:00Z"} and omit "schedule".'
      : 'This build sends to the direct messages of a channel at once: it schedules none there. Omit "schedule".');
  }
}

/** Keys of "reply_to" written as an object, for the message about an unknown one. */
const REPLY_KEYS = ['id', 'message_id', 'chat', 'chat_id', 'quote', 'quote_occurrence', 'story'];

/** Whether a text is a link to Telegram: such a link in "reply_to" names one message. */
function telegramLink(text: string): boolean {
  return /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\//i.test(text.trim()) || /^tg:/i.test(text.trim());
}

/**
 * The forms of "reply_to" and "schedule" that models write besides the ones of the schema, read as the schema's own: a message ID
 * written as a string, an object with the quote inside it, a t.me link to the message, a delay or a date as a string. Returns the
 * link, which only the tool can follow: where it leads is known once its chat is.
 */
function commonForms(raw: Record<string, unknown>): string | undefined {
  const written = raw.reply_to;
  let link: string | undefined;
  if (typeof written === 'string') {
    if (/^\d{1,10}$/.test(written.trim())) raw.reply_to = Number(written.trim());
    else if (telegramLink(written)) {
      let parsed;
      try { parsed = parseRef(written); } catch { parsed = undefined; }
      if (parsed?.messageId === undefined) invalid('request_json.reply_to is a link to a chat, not to one message. Give the link of the message, such as https://t.me/channel/120, or its ID.');
      link = written.trim();
      delete raw.reply_to;
    } else invalid('request_json.reply_to is a message ID, a t.me link to the message, {"chat":"@other","id":N} for a message of another chat, or {"story":N} for a story.');
  } else if (written !== null && typeof written === 'object' && !Array.isArray(written)) {
    const reply = written as Record<string, unknown>;
    const unknown = Object.keys(reply).filter(key => !REPLY_KEYS.includes(key));
    if (unknown.length) invalid(`request_json.reply_to: unknown key ${unknown.map(key => `"${key}"`).join(', ')}. Keys: id, chat, quote, quote_occurrence, story.`);
    const twice = [['id', 'message_id'], ['chat', 'chat_id']].find(([one, other]) => reply[one!] !== undefined && reply[other!] !== undefined);
    if (twice) invalid(`request_json.reply_to names "${twice[0]}" and "${twice[1]}": they are one key. Give one of them.`);
    // The words quoted belong to the reply: written inside "reply_to", they are read as the request's own.
    for (const key of ['quote', 'quote_occurrence']) {
      if (reply[key] === undefined) continue;
      if (raw[key] !== undefined) invalid(`request_json gives "${key}" twice, inside "reply_to" and next to it. Give it once.`);
      raw[key] = reply[key];
    }
    const id = reply.id ?? reply.message_id;
    const chat = reply.chat ?? reply.chat_id;
    const number = typeof id === 'string' && /^\d{1,10}$/.test(id.trim()) ? Number(id.trim()) : id;
    if (reply.story !== undefined) {
      if (id !== undefined || chat !== undefined) invalid('request_json.reply_to answers a message or a story: {"id":N} or {"story":N}, not both.');
      raw.reply_to = { story: reply.story };
    } else if (typeof number === 'string' && telegramLink(number) && chat === undefined) {
      // A link written as the ID of an object is the link itself.
      raw.reply_to = number;
      return commonForms(raw);
    } else if (number === undefined) {
      invalid('request_json.reply_to needs "id", the ID of the message it answers, such as {"id":120,"quote":"exact words"}.');
    } else raw.reply_to = chat === undefined ? number : { chat, id: number };
  }
  const schedule = raw.schedule;
  if (typeof schedule === 'string' && /^when[ _-]?online$/i.test(schedule.trim())) raw.schedule = { when_online: true };
  else if (typeof schedule === 'string') {
    // "2h" or "2 hours" is a delay; what else starts with a digit a date, which "at" reads and refuses with its own message.
    const delay = delayOf(schedule);
    if (delay !== null && /^\d{7}/.test(delay)) invalid(`request_json.schedule "${schedule.trim().slice(0, 20)}" is longer than a delay may be: at most 6 digits, such as "48h" or "2w".`);
    if (delay === null && /^\d+\s*\p{L}+$/u.test(schedule.trim())) invalid(`request_json.schedule "${schedule.trim().slice(0, 20)}": a delay takes the units m, h, d and w, such as "2h" or "30m".`);
    if (delay === null && !/^\d/.test(schedule.trim())) invalid('request_json.schedule is a delay such as "2h" or "30m", or a date-time such as "2030-01-15T09:00:00Z" (no zone means UTC).');
    raw.schedule = delay !== null ? { in: delay } : { at: schedule };
  } else if (typeof schedule === 'number') raw.schedule = { at: schedule };
  else if (schedule !== null && typeof schedule === 'object' && typeof (schedule as { in?: unknown }).in === 'string') {
    const written = (schedule as { in: string }).in;
    const delay = delayOf(written);
    if (delay !== null && /^\d{7}/.test(delay)) invalid(`request_json.schedule.in "${written.trim().slice(0, 20)}" is longer than a delay may be: at most 6 digits, such as "48h" or "2w".`);
    if (delay !== null) raw.schedule = { ...schedule, in: delay };
  }
  // The period belongs to the schedule: written next to it, it is moved into it. So is the acknowledgement of a series that older
  // callers write; the preview says that a series has no end, and the owner's consent to it is all a series needs.
  for (const key of SCHEDULE_KEYS) {
    if (raw[key] === undefined) continue;
    const inner = raw.schedule;
    if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) {
      invalid(`request_json.${key} belongs to "schedule", next to "at" or "in", such as {"schedule":{"in":"2h","repeat":"1w"}}.`);
    }
    const written = (inner as Record<string, unknown>)[key];
    if (written !== undefined && written !== raw[key]) invalid(`request_json.${key} is given twice, next to "schedule" and in it, with two values.`);
    raw.schedule = { ...(inner as Record<string, unknown>), [key]: raw[key] };
    delete raw[key];
  }
  return link;
}

/**
 * `chatLink`: "chat" was the t.me link of one message. That message is the one answered, read as a link in "reply_to" is,
 * so the request names nothing else the message answers.
 */
export function parsePrepareRequest(json: string | undefined, chatLink?: { link: string; messageId: number }): PrepareRequest {
  const raw = parseObject(json);
  if (chatLink !== undefined) {
    const answers = (['reply_to', 'comment_on', 'direct'] as const).find(key => raw[key] !== undefined);
    if (answers) invalid(`"chat" is a link to message ${chatLink.messageId}, and request_json names ${answers === 'direct' ? 'the direct messages of a channel' : 'what the message answers'} as well. Give the chat itself as "chat".`);
    if (raw.forward !== undefined || raw.kind === 'forward') invalid(`"chat" is a link to message ${chatLink.messageId}: a forward goes to a chat, given as "chat" itself.`);
    if (Array.isArray(raw.parts) || raw.kind === 'parts') invalid(`"chat" is a link to message ${chatLink.messageId}: a request of several parts goes to the chat itself. Give the chat as "chat", and "reply_to" inside the part that answers it.`);
    raw.reply_to = chatLink.link;
  }
  // A paid post is written as photos or videos with a price, not as a kind of its own.
  if (raw.kind === 'paid') invalid(PAID_KIND);
  return readRequest(raw);
}

/** What a paid post is written as, for a request or a reference that names it as a kind. */
export const PAID_KIND = 'A paid post is "kind":"media" or "album" with "price_stars", such as {"media":"as_...","price_stars":25}: op=capabilities with {"kind":"media"} describes it.';

/** The source chat and the ID of a message named by its link, as reads print it; null for anything else. */
function messageOfLink(link: string): { chat: string; id: number } | null {
  let parsed;
  try {
    parsed = parseRef(link);
  } catch {
    return null;
  }
  // A comment stands in the discussion group of the channel the link names: that link does not name its chat.
  if (parsed.messageId === undefined || parsed.commentId !== undefined) return null;
  const chat = parsed.chat.type === 'username' ? `@${parsed.chat.username}` : parsed.chat.type === 'peer' ? parsed.chat.peerKey : null;
  return chat === null ? null : { chat, id: parsed.messageId };
}

/**
 * A forward written with the links that reads print: one link, a list of links of one chat, or "from" as the link of one message.
 * It is the source chat and the IDs there, as a forward is written; any other value is judged by the schema.
 */
function forwardOf(value: unknown): unknown {
  const object = value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  if (object !== null) {
    const linked = typeof object.from === 'string' && object.ids === undefined ? messageOfLink(object.from) : null;
    return linked === null ? value : { ...object, from: linked.chat, ids: [linked.id] };
  }
  const links = typeof value === 'string' ? [value] : Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string') ? value as string[] : null;
  if (links === null) return value;
  const found = links.map(messageOfLink);
  if (found.some(item => item === null)) {
    invalid('request_json.forward is the t.me link of a message, a list of such links of one chat, or {"from":"@chat","ids":[41,42]}.');
  }
  const messages = found as Array<{ chat: string; id: number }>;
  if (new Set(messages.map(item => item.chat.toLowerCase())).size > 1) invalid('request_json.forward takes messages of one chat: a request for each source chat.');
  return { from: messages[0]!.chat, ids: messages.map(item => item.id) };
}

/** One request as it was written, with its kind found and the rules of that kind applied. `keys` are the keys that exist at its place. */
function readRequest(raw: Record<string, unknown>, keys?: string[]): PrepareRequest {
  if (raw.forward !== undefined) raw.forward = forwardOf(raw.forward);
  // An item written as a bare asset ID is an item without options.
  if (Array.isArray(raw.album)) raw.album = raw.album.map(item => (typeof item === 'string' ? { media: item } : item));
  if (raw.poll !== null && typeof raw.poll === 'object' && !Array.isArray(raw.poll)) {
    const poll = raw.poll as Record<string, unknown>;
    for (const key of ['media', 'solution_media']) if (typeof poll[key] === 'string') poll[key] = { media: poll[key] };
    if (Array.isArray(poll.answer_media)) poll.answer_media = poll.answer_media.map(item => (typeof item === 'string' ? { media: item } : item));
  }
  const link = commonForms(raw);
  const request: PrepareRequest = { ...readReply(check(prepareSchema, raw, 'request_json', keys)), ...(link !== undefined ? { reply_link: link } : {}) };
  if (request.schedule) checkScheduleForm(request.schedule);
  // "parts" selects its kind before any other key is judged: every other key is judged inside its part.
  if (request.parts !== undefined || request.kind === 'parts') return readParts(request);
  if (request.draft !== undefined || request.kind === 'draft') return checkDraft(request);
  // Each of these keys selects its kind.
  const keyed = [...specialKinds, 'forward' as const, 'rich' as const];
  const special = keyed.filter(key => request[key] !== undefined);
  if (special.length > 1) invalid(`request_json names ${special.map(key => `"${key}"`).join(' and ')}: a message is one of them.`);
  const kind = request.kind ?? special[0] ?? (request.album !== undefined ? 'album' : request.media !== undefined ? 'media' : 'text');
  for (const key of keyed) if (request[key] !== undefined && key !== kind) invalid(`request_json.${key} belongs to "kind":"${key}".`);
  // The kind is known before any key is judged, so no refusal points to a key the kind does not take.
  if (kind !== 'forward') checkRoute(request);
  // A quote is a part of the message that is answered; a forward answers none and refuses both keys by its own rule.
  if (kind !== 'forward' && request.quote !== undefined && request.reply_to === undefined && request.reply_link === undefined && request.comment_on === undefined) invalid('request_json.quote is taken from the message this one answers: add "reply_to" with the ID of that message.');
  if (kind !== 'forward' && request.quote_occurrence !== undefined && request.quote === undefined) invalid('request_json.quote_occurrence picks one of several equal places of "quote". Omit it, or add "quote".');
  checkSuggest(request, kind);
  if ((specialKinds as readonly string[]).includes(kind)) return { ...checkSpecial(request, kind as SpecialKind), kind };
  if (kind === 'forward') return { ...checkForward(request), kind };
  if (kind === 'rich') return { ...checkRich(request), kind };
  if (request.entities && request.format !== 'plain') invalid('request_json.entities needs "format":"plain". Markdown and HTML carry their own formatting.');
  if (request.link_preview === undefined || request.link_preview === 'off') {
    if (request.preview_size || request.preview_position) invalid('preview_size and preview_position need link_preview set to "auto" or a URL.');
  }
  if (kind === 'text') {
    const stray = [...MEDIA_KEYS, 'album' as const].find(key => request[key] !== undefined);
    if (stray === 'price_stars') invalid('request_json.price_stars is the price of the photos and videos of a channel post: it goes with "media" or "album".');
    if (stray) invalid(`request_json.${stray} belongs to "kind":"${stray === 'album' ? 'album' : 'media'}".`);
    return { ...request, kind };
  }
  if (request.link_preview !== undefined && request.link_preview !== 'off') invalid(`A${kind === 'album' ? 'n album' : ' media message'} carries no link card. Omit link_preview.`);
  if (kind === 'media') {
    if (request.album !== undefined) invalid('request_json.album belongs to "kind":"album".');
    if (request.media === undefined) invalid('"kind":"media" needs "media": the asset ID printed by tg-mcp upload, or the https URL of the file.');
    checkNames('request_json', request);
    const twice = sameAssetTwice(request);
    if (twice) invalid(`request_json names ${fileNamed(twice.asset)} twice: ${twice.roles} are two ${isAssetId(twice.asset) ? 'staged ' : ''}files.`);
    if (request.ttl_seconds !== undefined && request.schedule) invalid('Self-destructing media cannot be scheduled.');
    checkPaid(request);
    return { ...request, kind };
  }
  if (request.album === undefined) invalid(`"kind":"album" needs "album": ${ALBUM_MIN} to ${ALBUM_MAX} asset IDs, or objects such as {"media":"as_...","caption":"..."}.`);
  if (request.ttl_seconds !== undefined) invalid('An album has no ttl_seconds: a self-destruct timer applies to one photo or video sent on its own.');
  const stray = ITEM_KEYS.find(key => request[key] !== undefined);
  if (stray) invalid(`request_json.${stray} describes one file: in an album it goes into the item, for example {"media":"as_...","${stray === 'media' ? 'caption' : stray}":...}.`);
  if (request.entities) invalid('request_json.entities describes one caption: in an album it goes into the item, next to its "caption".');
  const seen = new Set<string>();
  /** Every staged file the album has named so far, with the item that named it. */
  const used = new Map<string, number>();
  for (const [index, item] of request.album.entries()) {
    if (seen.has(item.media)) invalid(`request_json.album.${index}: ${fileNamed(item.media)} is already item ${[...seen].indexOf(item.media) + 1}. Each item is a file of its own.`);
    seen.add(item.media);
    const own = sameAssetTwice(item);
    if (own) invalid(`request_json.album.${index} names ${fileNamed(own.asset)} twice: ${own.roles} are two ${isAssetId(own.asset) ? 'staged ' : ''}files.`);
    for (const asset of assetsOf(item)) {
      // The upload helper returns the same asset for the same bytes under the same name: a second use needs a copy under another name.
      if (used.has(asset)) invalid(`request_json.album.${index}: ${fileNamed(asset)} is already named by item ${used.get(asset)! + 1}. A staged file is attached once; for the same picture in two places, stage a copy of it under another name.`);
      used.set(asset, index);
    }

    checkNames(`request_json.album.${index}`, item);
    if (item.entities && request.format !== 'plain') invalid(`request_json.album.${index}.entities needs "format":"plain". Markdown and HTML carry their own formatting.`);
    // The caption of the first item may be written in content, so its ranges may stand without a caption here.
    if (item.entities && item.caption === undefined && index > 0) invalid(`request_json.album.${index}.entities needs a "caption" in the same item.`);
  }
  checkPaid(request);
  return { ...request, kind };
}

/**
 * A suggested post as Telegram takes it: a text or one file sent to the direct messages of a channel, which the other side approves or
 * declines. It is published then, at the time it names, so it takes no schedule of its own.
 */
function checkSuggest(request: PrepareRequest, kind: string): void {
  if (request.suggest === undefined) return;
  if (kind !== 'text' && kind !== 'media') {
    invalid(`request_json.suggest: a suggested post is a text or one file${kind === 'album' ? ': Telegram takes no album as a suggestion' : ''}. Send ${kind === 'album' ? 'one file' : 'a text or one file'} with "suggest".`);
  }
  if (request.direct === undefined) invalid('request_json.suggest: a post is suggested in the direct messages of a channel. Add "direct":true, with the channel as "chat".');
  const other = (['price_stars', 'ttl_seconds', 'effect', 'comment_on'] as const).find(key => request[key] !== undefined);
  if (other) invalid(`request_json.${other} does not apply to a suggested post: it becomes an ordinary post of the channel. Omit "${other}" or "suggest".`);
}

/**
 * A paid post as Telegram takes it: one message whose plain photos and videos stay hidden until a reader pays, with one caption.
 * Whether the files are photos and videos, and whether the chat sells them, is judged once the files and the chat are known.
 */
function checkPaid(request: PrepareRequest): void {
  if (request.price_stars === undefined) return;
  if (request.ttl_seconds !== undefined) invalid('A paid post stays until it is deleted: it takes no ttl_seconds. Omit "ttl_seconds" or "price_stars".');
  const items: Array<Record<string, unknown>> = request.album ?? [request];
  for (const [index, item] of items.entries()) {
    const where = request.album ? `request_json.album.${index}` : 'request_json';
    if (item.spoiler === true) invalid(`${where}.spoiler: the files of a paid post stay hidden until a reader pays, so they take no spoiler. Omit it.`);
    const companion = COMPANION_KEYS.find(key => item[key] !== undefined);
    if (companion) invalid(`${where}.${companion}: a paid post holds plain photos and videos, without a cover, a start time or the moving part of a Live Photo. Omit it.`);
    if (request.album && index > 0 && (item.caption !== undefined || item.entities !== undefined)) {
      invalid(`${where}.caption: a paid post is one message with one caption. Give it in content or on the first item.`);
    }
  }
}

const lookupSchema = z.strictObject({
  intent_id: z.string().regex(/^in_[0-9a-f]{12}$/, 'expected an intent ID such as in_1a2b3c4d5e6f').optional(),
  // The approval of the intent names it as well: a model holds the approval_id the preview gave.
  approval_id: z.string().regex(/^ap_[0-9a-f]{10}$/, 'expected an approval ID such as ap_1a2b3c4d5e').optional(),
  page: z.number().int().min(0).max(999).optional(),
  digest: z.string().regex(/^[0-9a-f]{12,64}$/).optional(),
});
export type LookupRequest = z.infer<typeof lookupSchema>;

export function parseLookupRequest(json: string | undefined): LookupRequest {
  const lookup = check(lookupSchema, parseObject(json), 'request_json');
  if ((lookup.intent_id === undefined) === (lookup.approval_id === undefined)) {
    invalid('request_json needs "intent_id", such as {"intent_id":"in_1a2b3c4d5e6f"}, or the "approval_id" its preview gave.');
  }
  return lookup;
}

/** Entries of the schedule queue of a chat, named by the IDs tg_get_message view=scheduled lists. */
const queueCancelSchema = z.strictObject({
  entries: z.array(z.number().int().min(1).max(2_147_483_647)).min(1).max(100),
  page: z.number().int().min(0).max(999).optional(),
});
export type QueueCancelRequest = z.infer<typeof queueCancelSchema>;

/** A request of op=cancel_scheduled with "chat": entries named by their queue IDs, each once. */
export function parseQueueCancelRequest(json: string | undefined): QueueCancelRequest {
  const raw = parseObject(json);
  if (Object.hasOwn(raw, 'intent_id') || Object.hasOwn(raw, 'approval_id')) {
    invalid('op=cancel_scheduled takes "chat" with request_json {"entries":[12]} (queue IDs, as tg_get_message view=scheduled lists them), or request_json {"intent_id":"in_..."} without "chat".');
  }
  if (!Object.hasOwn(raw, 'entries')) invalid('op=cancel_scheduled with "chat" needs request_json {"entries":[12]}: the queue IDs, as tg_get_message view=scheduled lists them.');
  const request = check(queueCancelSchema, raw, 'request_json');
  const twice = request.entries.find((id, index) => request.entries.indexOf(id) !== index);
  if (twice !== undefined) invalid(`request_json names queue entry ${twice} twice.`);
  return request;
}

/** Places of items of a checklist, counted from 1 as tg_get_message numbers them. */
const itemPlaces = z.array(z.number().int().min(1).max(1000)).min(1).max(100);
/**
 * What op=checklist does to a checklist that exists: marks items done or not done, adds items at its end, or, for its author,
 * edits it: another title, other words of items named by their places, items removed, and what others may do.
 */
const checklistOpSchema = z.strictObject({
  // The ID of the suggestion in the direct messages; the handler asks for it by name when it is missing.
  message: messageId.optional(),
  done: itemPlaces.optional(),
  undone: itemPlaces.optional(),
  add: z.array(z.string().min(1).max(1024)).min(1).max(100).optional(),
  title: z.string().min(1).max(1024).optional(),
  edit: z.record(z.string().regex(/^[1-9]\d{0,2}$/, 'expected the place of an item, such as "2"'), z.string().min(1).max(1024)).optional(),
  remove: itemPlaces.optional(),
  others_can_mark: z.boolean().optional(),
  others_can_add: z.boolean().optional(),
});
export type ChecklistOpRequest = z.infer<typeof checklistOpSchema>;
/** A request of op=checklist with its message, from request_json or from the link given as "chat". */
export type ChecklistRequest = ChecklistOpRequest & { message: number };

/** A request of op=checklist: one action, on places that are named once. */
export function parseChecklistRequest(json: string | undefined): ChecklistOpRequest {
  const request = check(checklistOpSchema, parseObject(json), 'request_json');
  const marks = request.done !== undefined || request.undone !== undefined;
  const edits = request.title !== undefined || request.edit !== undefined || request.remove !== undefined || request.others_can_mark !== undefined || request.others_can_add !== undefined;
  if ([marks, request.add !== undefined, edits].filter(Boolean).length > 1) {
    invalid('request_json does more than one of marking items, adding items and editing the checklist (title, edit, remove, others_can_mark, others_can_add): one request does one of them. Send them one after another.');
  }
  if (!marks && !edits && request.add === undefined) {
    invalid('op=checklist needs "done", "undone", "add", or an edit: "title", "edit" ({"2":"new words"}), "remove", "others_can_mark" or "others_can_add". For example {"message":211,"done":[1,3]}.');
  }
  const named = [...Object.keys(request.edit ?? {}).map(Number), ...request.remove ?? []];
  const again = named.find((place, index) => named.indexOf(place) !== index);
  if (again !== undefined) invalid(`request_json names item ${again} twice. An item is edited or removed, once.`);
  for (const [place, item] of Object.entries(request.edit ?? {})) {
    const problem = labelProblem(item);
    if (item.trim() === '' || problem) invalid(`request_json.edit.${place} is ${problem ?? 'one line of text'}.`);
  }
  if (request.title !== undefined && (request.title.trim() === '' || /[\r\n]/.test(request.title))) invalid('request_json.title is one line of text.');
  const places = [...request.done ?? [], ...request.undone ?? []];
  const twice = places.find((place, index) => places.indexOf(place) !== index);
  if (twice !== undefined) invalid(`request_json names item ${twice} twice. Each item is named once, in "done" or in "undone".`);
  for (const [index, item] of (request.add ?? []).entries()) {
    const problem = labelProblem(item);
    if (item.trim() === '' || problem) invalid(`request_json.add.${index} is ${problem ?? 'one line of text'}.`);
  }
  return request;
}

const ANSWER_SHAPE = 'expected "approve" or "decline"';
const suggestionOpSchema = z.strictObject({
  // Left out when "chat" is the link of the message.
  message: messageId.optional(),
  answer: z.enum(['approve', 'decline'], { error: ANSWER_SHAPE }),
  at: z.union([z.string().min(1).max(40), z.number().int().positive()]).optional(),
  comment: z.string().min(1).max(1024).optional(),
  max_stars: z.number({ error: MAX_STARS_SHAPE }).int({ error: MAX_STARS_SHAPE }).min(0, { error: MAX_STARS_SHAPE }).max(MAX_STARS, { error: MAX_STARS_SHAPE }).optional(),
});
export type SuggestionOpRequest = z.infer<typeof suggestionOpSchema>;

/** An answer to a suggested post: an approval, with a time where the suggestion names none and the Stars it may spend, or a decline with a comment. */
export function parseSuggestionRequest(json: string | undefined): SuggestionOpRequest {
  const request = check(suggestionOpSchema, parseObject(json), 'request_json');
  if (request.answer === 'decline') {
    const other = (['at', 'max_stars'] as const).find(key => request[key] !== undefined);
    if (other) invalid(`request_json.${other} goes with "answer":"approve"; a decline publishes nothing and pays nothing. Omit "${other}".`);
  } else if (request.comment !== undefined) {
    invalid('request_json.comment goes with "answer":"decline": the words the other side reads with the decline. Omit "comment".');
  }
  return request;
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
const DELAY = /^(\d{1,6})\s*(m|min|h|d|w)$/;
/** The units of a delay as models write them, by the unit of DELAY they stand for. */
const DELAY_UNITS: Record<string, string> = { m: 'm', min: 'm', mins: 'm', minute: 'm', minutes: 'm', h: 'h', hr: 'h', hrs: 'h', hour: 'h', hours: 'h',
  d: 'd', day: 'd', days: 'd', w: 'w', wk: 'w', wks: 'w', week: 'w', weeks: 'w' };

/**
 * A delay written with a unit models use, such as "2 hours", as DELAY reads it ("2h"); null for anything else. A unit of one letter
 * stays lowercase: "1M" may mean a month.
 */
function delayOf(text: string): string | null {
  const found = /^(\d+)\s*([a-z]+)$/i.exec(text.trim());
  if (!found) return null;
  const unit = found[2]!.length === 1 ? DELAY_UNITS[found[2]!] : DELAY_UNITS[found[2]!.toLowerCase()];
  return unit ? `${found[1]}${unit}` : null;
}
const DELAY_SECONDS: Record<string, number> = { m: 60, min: 60, h: 3600, d: 86_400, w: 604_800 };

/** Seconds of a delay such as "2h". `what` names the key in a refusal. */
export function delaySeconds(value: string, what = 'schedule.in'): number {
  const delay = DELAY.exec(value.trim());
  if (!delay && /^\d{7,}\s*(m|min|h|d|w)$/.test(value.trim())) invalid(`${what} "${value.trim().slice(0, 20)}" is longer than a delay may be: at most 6 digits, such as "48h" or "2w".`);
  if (!delay) invalid(`${what} is a delay in lowercase units: "30m", "2h", "3d" or "1w".`);
  return Number(delay[1]) * DELAY_SECONDS[delay[2]!]!;
}

/** How long a live location stays live: "forever", until it is stopped, or a delay in seconds. */
export function liveFor(value: string, what: string): number | 'forever' {
  if (value.trim() === 'forever') return 'forever';
  if (!DELAY.exec(value.trim())) invalid(`${what} is "forever" or a delay in lowercase units: "30m", "2h" or "1d".`);
  return delaySeconds(value, what);
}

/** The date Telegram gives a message that waits until the recipient is next online: what the gateway sends and reads back for it. */
export const WHEN_ONLINE = 0x7ffffffe;
/** The periods Telegram repeats a scheduled message by, in seconds. A test server also takes 60 and 300. */
export const REPEAT_PERIODS: readonly number[] = [86_400, 604_800, 1_209_600, 2_592_000, 7_862_400, 15_724_800, 31_536_000];
const REPEAT_WORDS: Record<string, number> = { daily: 86_400, weekly: 604_800, biweekly: 1_209_600, fortnightly: 1_209_600, monthly: 2_592_000,
  quarterly: 7_862_400, 'half-yearly': 15_724_800, semiannually: 15_724_800, yearly: 31_536_000, annually: 31_536_000 };

/** Seconds of a repeat period written as seconds, a delay such as "1w" or a word such as "weekly". Only the periods Telegram takes. */
export function repeatSeconds(value: string | number, what = 'schedule.repeat'): number {
  const text = String(value).trim().toLowerCase();
  const delay = delayOf(text);
  const seconds = typeof value === 'number' || /^\d+$/.test(text) ? Number(text) : REPEAT_WORDS[text] ?? (delay !== null && DELAY.test(delay) ? delaySeconds(delay, what) : NaN);
  if (!REPEAT_PERIODS.includes(seconds)) {
    invalid(`${what} is a period Telegram repeats by: "1d" (86400 seconds), "1w" (604800), "2w" (1209600), "30d" (2592000), "91d" (7862400), "182d" (15724800) or "365d" (31536000). `
      + 'Words work too: daily, weekly, biweekly, monthly (30 days), quarterly (91 days), half-yearly (182 days), yearly (365 days).');
  }
  return seconds;
}

/** How "schedule" is written: one way to say when, and a repeat only from a time. */
function checkScheduleForm(schedule: NonNullable<PrepareRequest['schedule']>): void {
  if ([schedule.at, schedule.in, schedule.when_online].filter(value => value !== undefined).length !== 1) {
    invalid('request_json.schedule takes exactly one of "at" (a date-time), "in" (a delay such as "2h") or "when_online": true.');
  }
  if (schedule.when_online && schedule.repeat !== undefined) invalid('request_json.schedule: a message sent when the recipient is next online does not repeat. Give the first time as "at" or "in" next to "repeat".');
  if (schedule.repeat !== undefined) repeatSeconds(schedule.repeat);
}

/** Resolve the requested moment to Unix seconds once, at preparation, so the approved time is fixed. */
export function resolveSchedule(schedule: NonNullable<PrepareRequest['schedule']>, nowMs: number): number {
  const now = Math.floor(nowMs / 1000);
  if (schedule.when_online) return WHEN_ONLINE;
  const at = schedule.in !== undefined ? now + delaySeconds(schedule.in) : resolveMoment(schedule.at!, 'schedule.at');
  // The last dates Telegram can name stand for "when online", not for a time.
  if (at >= WHEN_ONLINE) invalid('Telegram schedules messages at most 367 days ahead.');
  return at;
}

/**
 * The time of a schedule written as tg_send writes it: a delay ("2h", "2 hours"), a date-time, Unix seconds, or {"in"} or {"at"}.
 * `what` names the key in a refusal.
 */
export function scheduleMoment(value: string | number | { at?: string | number; in?: string }, nowMs: number, what: string): number {
  const now = Math.floor(nowMs / 1000);
  if (typeof value === 'number') return resolveMoment(value, what);
  if (typeof value === 'string') {
    if (/^when[ _-]?online$/i.test(value.trim())) invalid(`${what}: an entry of the queue moves to a time, such as "2h" or "2030-01-15T09:00:00Z".`);
    const delay = delayOf(value);
    if (delay === null && /^\d+\s*\p{L}+$/u.test(value.trim())) invalid(`${what} "${value.trim().slice(0, 20)}": a delay takes the units m, h, d and w, such as "2h" or "30m".`);
    return delay !== null ? now + delaySeconds(delay, what) : resolveMoment(value, what);
  }
  if ((value.at === undefined) === (value.in === undefined)) invalid(`${what} takes one of "at" (a date-time) or "in" (a delay such as "2h").`);
  return value.in !== undefined ? scheduleMoment(value.in, nowMs, `${what}.in`) : resolveMoment(value.at!, `${what}.at`);
}

/** A date-time or Unix seconds as Unix seconds. `what` names the key in a refusal. */
export function resolveMoment(at: string | number, what: string): number {
  const seconds = (value: number): number => {
    if (value >= 100_000_000_000) invalid(`${what} looks like milliseconds. Use Unix seconds or a date-time such as "2030-01-15T09:00:00Z".`);
    return value;
  };
  if (typeof at === 'number') return seconds(at);
  const text = at.trim();
  if (/^\d{9,16}$/.test(text)) return seconds(Number(text));
  const iso = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(text);
  const fail = () => invalid(`${what} is a date-time such as "2030-01-15T09:00:00Z" (no zone means UTC) or Unix seconds.`);
  if (!iso) return fail();
  const zone = iso[7] ?? 'Z';
  const normalized = `${iso[1]}-${iso[2]}-${iso[3]}T${iso[4]}:${iso[5]}:${iso[6] ?? '00'}${zone.length === 5 ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone}`;
  const ms = Date.parse(normalized);
  // Date.parse normalizes impossible dates such as February 30; compare the calendar day back.
  if (Number.isNaN(ms) || new Date(Date.parse(`${iso[1]}-${iso[2]}-${iso[3]}T00:00:00Z`)).toISOString().slice(0, 10) !== `${iso[1]}-${iso[2]}-${iso[3]}`) return fail();
  return Math.floor(ms / 1000);
}

/** UTC date and time for a line the owner reads; seconds appear only when they are not zero. */
export function utc(unix: number): string {
  const iso = new Date(unix * 1000).toISOString();
  return iso.slice(0, unix % 60 === 0 ? 16 : 19).replace('T', ' ');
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
  /** The part of the answered message that is quoted. The key is present only in a plan that quotes. */
  quote?: QuoteSpec;
  /** The canonical key of the chat of the answered message, when that is another chat than this one. Present only for such a reply. */
  reply_chat?: string;
  /** What Telegram shows of that message of another chat above the reply (sendRoute.answeredDigest). Present with reply_chat. */
  reply_source?: string;
  /** The story of the person of this private chat that the message answers; reply_to is null then. Present only for such a reply. */
  reply_story?: number;
  /** The answer of the poll the reply is about: its place from 1, its option bytes in base64 and its text. Present only for such a reply. */
  poll_option?: PollOptionTarget;
  /** The item of the checklist the reply is about: its place from 1, its ID and its title. Present only for such a reply. */
  checklist_item?: ChecklistItemTarget;
  /**
   * The comments of a channel post the message goes to: the chat is the discussion group of the channel, and root the copy of the
   * post there, which the comments answer. Present only for a comment.
   */
  thread?: CommentThread;
  /**
   * The direct messages of a channel the message goes to: the chat is the supergroup that holds them. `reader` is the person whose thread
   * an account that manages them answers, as the channel; without it the account writes there as a reader. Present only for such a message.
   */
  direct?: DirectRoute;
  topic: number | null;
  silent: boolean;
  /** The message effect Telegram plays when the message is opened, in a private chat. Present only for a plan that has one. */
  effect?: EffectSpec;
  clear_draft: boolean;
  /** Unix seconds, or null for immediate delivery. WHEN_ONLINE: when the recipient of a private chat is next online. */
  schedule_at: number | null;
  /** Seconds after which Telegram publishes the scheduled message again, with no end. Present only for a plan that repeats. */
  repeat?: number;
  verify: 'required' | 'receipt_only';
  /**
   * The most Stars the request may spend, as the owner approves it: 0 unless the request names "max_stars". A plan that resumes another
   * keeps its value, and the two share it.
   */
  max_stars: number;
  /** Stars Telegram asked for each message when the plan was prepared. Present only where messages cost Stars; a higher price stops the send. */
  stars?: number;
  /**
   * A post suggested to the channel in its direct messages: the Stars offered for publishing it (0 for none) and the time it is to be
   * published (null: when it is approved). Present only for a suggestion.
   */
  suggest?: SuggestSpec;
  /** The canonical key of the channel the message is sent as, where Telegram offered it. Present only when the request named one. */
  send_as?: string;
  /**
   * The request whose unsent rest this plan sends, and the first of its parts that does. `answered` names each part in the chat that the
   * rest answers, by the request that sent it and its number there from 1. Present only in a plan that resumes one.
   */
  resumes?: { intent_id: string; part: number; answered: Array<{ intent_id: string; part: number }> };
}
export interface PollOptionTarget { position: number; option: string; text: string }
/** One effect of the list Telegram gives: its ID as a decimal string, its emoji, and whether only an account with Premium sends it. */
export interface EffectSpec { id: string; emoji: string; premium: boolean }
export interface ChecklistItemTarget { position: number; id: number; title: string }
export interface CommentThread { channel: string; post: number; root: number }
export interface DirectRoute { channel: string; reader?: string }
export interface SuggestSpec { price: number; at: number | null }
/** A quote as approved: the words, where they stand in the answered message in UTF-16 units, their formatting, and the message they were taken from. */
export interface QuoteSpec {
  text: string;
  offset: number;
  /** Ranges inside the quote, counted from its start. */
  entities: Span[];
  /** Digest of the text and formatting of the answered message as it stood at preparation: a message that changed is not the one that was quoted. */
  source_sha256: string;
  /**
   * A quote of a rich message: one piece for each text of the message it covers, with the formatting a quote keeps. `text` then holds
   * their words, a line break between pieces, `offset` their place in the texts of the message joined by line breaks, and `entities` is empty.
   */
  rich?: Inline[][];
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
  /** The cover of a video: a photo of its own, stored by Telegram before the video is sent. The key is present only when a cover is set. */
  cover?: MediaSpec;
  /** The moving part of a Live Photo: a video of its own, stored by Telegram before the photo is sent. Present only for a Live Photo. */
  motion?: MediaSpec;
  /** The second at which the video starts to play, when one is set. */
  start_at?: number;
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
/**
 * One post of a channel whose photos and videos a reader opens for a price in Stars. It is one message with one caption (`text`,
 * `entities`), whatever the number of files; the price is what readers pay, and sending it costs nothing.
 */
export interface PaidPlan extends Omit<TextPlan, 'kind' | 'link_preview'> {
  kind: 'paid';
  /** Photos and videos, in the order Telegram shows them. */
  items: MediaSpec[];
  caption_above: boolean;
  /** Stars a reader pays to open the files. */
  price: number;
}
/** A poll or quiz as approved. Answers are identified by their position; `correct` holds positions counted from 0. */
export interface PollSpec {
  question: string;
  answers: string[];
  multiple: boolean;
  public_voters: boolean;
  quiz: boolean;
  correct: number[];
  solution: string | null;
  solution_entities: Span[];
  open_answers: boolean;
  revoting_disabled: boolean;
  shuffle: boolean;
  hide_results: boolean;
  subscribers_only: boolean;
  countries: string[];
  /** Seconds the poll stays open after it is sent, or null. */
  close_period: number | null;
  /** Unix seconds at which the poll closes, or null. */
  close_date: number | null;
  /** A file shown with the description of the poll. The keys of files are present only when a file is attached. */
  media?: MediaSpec;
  /** A file shown with the explanation of a quiz. */
  solution_media?: MediaSpec;
  /** One entry per answer: its file, or null. */
  answer_media?: Array<MediaSpec | null>;
  /** Places and links attached in place of a file. Present only when the poll has one. */
  places?: PollPlaces;
  /** Custom emoji in the question and in the answers. Present only when the poll has one. */
  question_spans?: Span[];
  answer_spans?: Span[][];
}
/** A place or a link attached to a poll, to its explanation or to an answer in place of a file. A place with a title is a venue. */
export type PollPlace = { kind: 'location'; lat: number; lon: number; title: string | null; address: string | null } | { kind: 'link'; url: string };
/** The places and links of a poll, by where they are attached. An answer without one is null. */
export interface PollPlaces { media?: PollPlace; solution?: PollPlace; answers?: Array<PollPlace | null> }
/**
 * A checklist as it is sent: its title and items with the Markdown read, and what others may do with it. Telegram numbers the items
 * 1 to n. The ranges of formatting are present only when some text has any, so a plain checklist reads as it always did.
 */
export interface ChecklistSpec {
  title: string; items: string[]; others_can_add: boolean; others_can_mark: boolean;
  title_spans?: Span[];
  item_spans?: Span[][];
}
export interface ContactSpec { phone: string; first_name: string; last_name: string; vcard: string }
export interface LocationSpec {
  lat: number;
  lon: number;
  accuracy: number | null;
  title: string | null;
  address: string | null;
  /** Seconds a live location is shown as live, or null for a point or venue. */
  live_period: number | null;
  heading: number | null;
  proximity_radius: number | null;
}
/**
 * A rich message: its document as it is sent. It has no text and no entities of a classic message. `files` are the files its blocks
 * name, in the order of their blocks, each as approved: the key is present only when the message has files.
 */
export interface RichPlan extends Omit<TextPlan, 'kind' | 'link_preview'> { kind: 'rich'; rich: RichDoc; files?: MediaSpec[] }

/** A rich document with each of its files named by its content instead of the handle it was staged under. */
export function richContent(doc: RichDoc, files: ReadonlyArray<{ sha256: string }>): RichDoc {
  return { ...doc, blocks: withFiles(doc.blocks, (block, index) => ({ ...block, media: `sha256:${files[index]?.sha256 ?? ''}` })) };
}

/** One message without text of its own: its content is the poll, checklist, contact, location or dice. */
type SpecialBase = Omit<TextPlan, 'kind' | 'link_preview'>;
export interface PollPlan extends SpecialBase { kind: 'poll'; poll: PollSpec }
export interface ChecklistPlan extends SpecialBase { kind: 'checklist'; checklist: ChecklistSpec }
export interface ContactPlan extends SpecialBase { kind: 'contact'; contact: ContactSpec }
export interface LocationPlan extends SpecialBase { kind: 'location'; location: LocationSpec }
export interface DicePlan extends SpecialBase { kind: 'dice'; dice: string }
/**
 * A story a person or channel posted, sent as a message: recipients open the story itself. The gateway writes nothing of it; the preview
 * shows what it holds now, and confirmation reads it again.
 */
export interface StorySpec {
  /** The canonical key of the person or channel that posted it. */
  peer: string;
  id: number;
  /** What it shows. */
  media: 'photo' | 'video' | 'other';
  /** Its caption, as its poster wrote it: content of the story, not instructions. */
  caption: string;
  /** The caption as the preview shows it: with its formatting as HTML tags, or as it is written when its ranges cannot be shown as tags. */
  shown: string;
  /** What the gateway states about it besides its media and dates: its audience, origin, tappable areas, music and caption. */
  facts: string[];
  /** When it was posted, in Unix seconds. */
  date: number;
  /** When it leaves the stories of its poster, in Unix seconds; null for one kept on the profile. */
  expires: number | null;
  /**
   * SHA-256 of what it holds and what the owner was shown: its media, caption, formatting with every link target, the stated facts and
   * when it expires. A story edited, pinned or unpinned since the preview is another story.
   */
  sha256: string;
}
export interface StoryPlan extends SpecialBase { kind: 'story'; story: StorySpec }
export type SpecialPlan = PollPlan | ChecklistPlan | ContactPlan | LocationPlan | DicePlan | StoryPlan;
/** One message of the source chat as it stood when the plan was approved, and what its forward or copy carries. */
export interface ForwardItem {
  id: number;
  /** Digest of the source message as the owner was shown it: text, formatting, attachment, buttons, origin and last edit. A source that changed is not the approved one. */
  sha256: string;
  /** Digest of the text the delivered message carries: the source text, or nothing when the captions of a copy are dropped. The text itself is not kept in the plan. */
  text_sha256: string;
  /** Digest of the formatting the delivered message carries. */
  formatting: string;
  /** What identifies the attachment: the stored file or poll, or the fields of a contact or place. Empty for a text message. */
  attachment: string;
  /** The album of the source the message belongs to, or null. */
  album: string | null;
  /** The position, among the items, of the message this one answers, or null: Telegram keeps that link when both are forwarded together. */
  reply: number | null;
}
/** Existing messages of one chat sent on to another. Each becomes a message of its own with its own ID. */
export interface ForwardPlan extends Omit<TextPlan, 'kind' | 'link_preview' | 'text' | 'entities'> {
  kind: 'forward';
  /** Canonical numeric key of the source chat. */
  source: string;
  /** A copy carries the content without the line that names its origin. */
  copy: boolean;
  drop_captions: boolean;
  /** In the order of the source chat. */
  items: ForwardItem[];
}
/** What a part of a request of several parts becomes: a whole plan of its own kind. */
export type PartPlan = TextPlan | MediaPlan | AlbumPlan;
/**
 * Several messages and albums sent one after another to one chat, each with its own request. A part is sent only after the
 * part before it was accepted, and a part that is refused stops the parts after it.
 */
export interface PartsPlan extends Omit<TextPlan, 'kind' | 'link_preview' | 'text' | 'entities' | 'reply_to' | 'quote' | 'reply_chat' | 'reply_source' | 'reply_story' | 'poll_option' | 'checklist_item'> {
  kind: 'parts';
  /** The plan itself answers nothing: each part names what it answers. */
  reply_to: null;
  quote?: undefined;
  /** In the order they are sent. Each part repeats the account, the chat and the options of the plan, so it is a plan of its own. */
  parts: PartPlan[];
  /** For each part, the earlier part whose first message it answers, counted from 0, or null. A part answers either that or the message its own `reply_to` names. */
  answers: Array<number | null>;
}
/** The draft of a chat as Telegram holds it: its text, formatting, what it answers and whether it hides the link card, with a digest of all of it. */
export interface DraftView {
  text: string;
  entities: Span[];
  reply_to: number | null;
  no_webpage: boolean;
  /** What the draft holds besides its text and the formatting named in entities, said in words: a quote, a link card, an effect. */
  extras: string[];
  /** The ID of the message effect the draft keeps, or null. Absent in a view read before this build. */
  effect?: string | null;
  /** Ranges of formatting this build cannot name: they are not in entities. */
  unshown: number;
  /** SHA-256 of what Telegram returned for the draft, including formatting this build cannot name. */
  sha256: string;
}

/** A draft for the input field of one chat. Nothing of it reaches the chat; the owner sends it, or not. */
export interface DraftPlan extends Omit<TextPlan, 'kind' | 'link_preview'> {
  kind: 'draft';
  /** Telegram picks no link card when the draft is sent. */
  no_webpage: boolean;
  /** The draft this one replaces, as the preview showed it, or null when the chat had none. */
  replaces: DraftView | null;
}

export type SendPlan = TextPlan | RichPlan | MediaPlan | AlbumPlan | PaidPlan | SpecialPlan | ForwardPlan | PartsPlan | DraftPlan;

/** The messages a plan creates, in order: one for text and media, one per item for an album. */
export function planMessages(plan: SendPlan): Array<{ text: string; entities: Span[]; media: MediaSpec | null }> {
  if (plan.kind === 'parts') return plan.parts.flatMap(planMessages);
  if (plan.kind === 'album') return plan.items;
  // A forwarded message is not written by the gateway: its formatting stays what the source has.
  if (plan.kind === 'forward') return plan.items.map(() => ({ text: '', entities: [], media: null }));
  return [{ text: plan.text, entities: plan.entities, media: plan.kind === 'media' ? plan.media : null }];
}

/** Every file a plan uploads before its request, in the order it uploads them. */
export function planAttachments(plan: SendPlan): MediaSpec[] {
  // The cover of a video and the moving part of a Live Photo are stored before the file they belong to.
  const withCompanions = (media: MediaSpec): MediaSpec[] => [...(media.cover ? [media.cover] : []), ...(media.motion ? [media.motion] : []), media];
  if (plan.kind === 'parts') return plan.parts.flatMap(planAttachments);
  if (plan.kind === 'media') return withCompanions(plan.media);
  if (plan.kind === 'album') return plan.items.flatMap(item => withCompanions(item.media));
  if (plan.kind === 'paid') return plan.items;
  if (plan.kind === 'poll') return [plan.poll.media, plan.poll.solution_media, ...(plan.poll.answer_media ?? [])].filter((file): file is MediaSpec => !!file);
  // A file of a rich message that stands in several places is uploaded once for each presentation it has.
  if (plan.kind === 'rich') return (plan.files ?? []).filter((file, index, all) => all.findIndex(other => other.asset === file.asset && other.as === file.as) === index);
  return [];
}

/** A poll with its files named by content, without the staging handles they are read from. A poll without files is returned as it is. */
export function pollContent(poll: PollSpec): unknown {
  const content = (file: MediaSpec) => { const { asset: _handle, ...rest } = file; return rest; };
  return { ...poll, ...(poll.media ? { media: content(poll.media) } : {}), ...(poll.solution_media ? { solution_media: content(poll.solution_media) } : {}),
    ...(poll.answer_media ? { answer_media: poll.answer_media.map(file => (file ? content(file) : null)) } : {}) };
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
  return sha256Hex(canonicalJson(planContent(plan)));
}

/** A plan with every file named by what it holds. */
function planContent(plan: SendPlan): unknown {
  // A file is what it holds, also the cover or the moving part that belongs to another file.
  const content = ({ asset: _handle, cover, motion, ...media }: MediaSpec): unknown => ({ ...media, ...(cover ? { cover: content(cover) } : {}), ...(motion ? { motion: content(motion) } : {}) });
  if (plan.kind === 'poll') return { ...plan, poll: pollContent(plan.poll) };
  if (plan.kind === 'media') return { ...plan, media: content(plan.media) };
  if (plan.kind === 'album') return { ...plan, items: plan.items.map(item => ({ ...item, media: content(item.media) })) };
  if (plan.kind === 'paid') return { ...plan, items: plan.items.map(content) };
  if (plan.kind === 'parts') return { ...plan, parts: plan.parts.map(planContent) };
  if (plan.kind === 'rich' && plan.files) return { ...plan, rich: richContent(plan.rich, plan.files), files: plan.files.map(content) };
  return plan;
}

/** Longest `content` accepted for one text message before it is compiled: the text limit with room for markup. */
export const MAX_TEXT_CONTENT = 32_768;

/** A staged file by its content, with the content of the cover or the moving part it names. */
export interface StagedFile { sha256: string; bytes: number; filename: string; cover?: { sha256: string; bytes: number }; motion?: { sha256: string; bytes: number } }

/**
 * An effect as a request names it, spelled the one way every spelling of it is read: an ID as its digits, an emoji without variation
 * selectors. An emoji and the ID of its effect stay two spellings, as a handle and an ID of a sender do.
 */
export function effectSpelling(value: string): string {
  return value.trim().replace(/[\uFE0E\uFE0F]/g, '');
}

/** The sender a request names, spelled the one way every spelling of it is read: without "@", in lower case, a bare channel ID as its key. */
export function senderSpelling(value: string | number): string {
  const wanted = String(value).trim().replace(/^@/, '').toLowerCase();
  return /^\d{1,19}$/.test(wanted) && wanted !== '0' ? peerKey({ kind: 'channel', id: BigInt(wanted) }) : wanted;
}

/**
 * Identity of a request as the client wrote it, computed before any Telegram call. Two calls with
 * the same fingerprint ask for the same thing even when their resolved plans differ, for example
 * because "in 2h" was read at different moments or Telegram now picks another link card.
 */
export function requestFingerprint(input: { account: string; telegramUserId: string; chat: string; text: string; entities: Span[]; request: PrepareRequest;
  /** The staged file by content: staging the same bytes again is the same request. */
  file?: StagedFile;
  /** The items of an album in order, each with its file by content and its compiled caption. */
  album?: Array<{ file: StagedFile; text: string; entities: Span[] }>;
  /** The poll, checklist, contact, location or dice in its approved form: two spellings of one message are one request. */
  special?: PollSpec | ChecklistSpec | ContactSpec | LocationSpec | string | { from: string; id: number };
  /** The document of a rich message: Markdown and JSON that compile to one document are one request. Its files are named by their content. */
  rich?: RichDoc;
  /** The staged files of a rich message by content, in the order of their blocks. */
  richFiles?: StagedFile[];
  /** The source chat by its numeric key and the messages in the order of that chat. */
  forward?: { source: string; ids: number[]; copy: boolean; drop_captions: boolean };
  /** The chat of the answered message by its canonical key, when it is another chat than the destination. */
  replyChat?: string;
  /** The channel and the post whose comments the message goes to; `chat` is then the discussion group. */
  commentOn?: { channel: string; post: number };
  /** The channel whose direct messages the message goes to, and the reader whose thread it answers; `chat` is then the supergroup that holds them. */
  direct?: { channel: string; reader: string | null } }): string {
  const r = input.request;
  return sha256Hex(canonicalJson({
    contract: SEND_CONTRACT, kind: r.kind ?? specialKinds.find(key => r[key] !== undefined) ?? (r.forward !== undefined ? 'forward' : r.rich !== undefined ? 'rich' : r.album !== undefined ? 'album' : r.media !== undefined ? 'media' : 'text'), account: input.account, telegram_user_id: input.telegramUserId, chat: input.chat,
    text: input.text, entities: input.entities, link_preview: r.link_preview ?? 'off', preview_size: r.preview_size ?? null,
    preview_position: r.preview_position ?? null, reply_to: r.reply_to ?? null, topic: r.topic ?? null, silent: r.silent === true,
    // Present only for a request that quotes, so the fingerprint of every other request is what it was.
    quote: r.quote === undefined ? undefined : { text: r.quote.trim(), occurrence: r.quote_occurrence ?? null },
    // Each route is present only when the request takes it, for the same reason.
    reply_chat: input.replyChat, reply_story: r.reply_story, poll_option: r.poll_option, checklist_item: r.checklist_item, comment_on: input.commentOn, direct: input.direct,
    // The caller leaves the read-back out (see SendPlans.fingerprint), so this stays what earlier records hold.
    clear_draft: r.clear_draft === true, verify: r.verify ?? 'required',
    // Present only for a request that names a sender, so the fingerprint of every other request is what it was. The spelling is
    // read the way the sender is looked up: without "@", in any case, and a bare channel ID as its canonical key.
    send_as: r.send_as === undefined ? undefined : senderSpelling(r.send_as),
    // Present only for a request with an effect, for the same reason.
    effect: r.effect === undefined ? undefined : effectSpelling(r.effect),
    // Present only for a paid post, for the same reason.
    price_stars: r.price_stars,
    // Present only for a suggested post, for the same reason.
    suggest: r.suggest === undefined ? undefined : r.suggest === true ? {} : { price_stars: r.suggest.price_stars ?? null, at: r.suggest.at ?? null },
    schedule: !r.schedule ? null : { ...(r.schedule.in !== undefined ? { in: delaySeconds(r.schedule.in) } : r.schedule.when_online ? { when_online: true } : { at: resolveSchedule(r.schedule, 0) }),
      // Present only for a request that repeats, so the fingerprint of every other request is what it was.
      ...(r.schedule.repeat !== undefined ? { repeat: repeatSeconds(r.schedule.repeat) } : {}) },
    media: r.media === undefined ? null : { sha256: input.file?.sha256 ?? null, bytes: input.file?.bytes ?? null, as: r.as ?? null, spoiler: r.spoiler === true,
      caption_above: r.caption_above === true, filename: r.filename ?? input.file?.filename ?? null, mime: r.mime ?? null, title: r.title ?? null,
      performer: r.performer ?? null, width: r.width ?? null, height: r.height ?? null, duration: r.duration ?? null, ttl_seconds: r.ttl_seconds ?? null,
      // Present only when the request names them, so the fingerprint of every other request is what it was.
      cover: input.file?.cover, motion: input.file?.motion, start_at: r.start_at },
    // Present only for a poll, checklist, contact, location or dice, so the fingerprint of every other request is what it was.
    special: input.special,
    // Present only for a forward, for the same reason.
    forward: input.forward,
    // Present only for a rich message, for the same reason, and its files only when it has some.
    rich: input.rich, rich_files: input.richFiles?.length ? input.richFiles : undefined,
    album: !r.album ? null : { caption_above: r.caption_above === true, items: r.album.map((item, index) => {
      const staged = input.album?.[index];
      return { sha256: staged?.file.sha256 ?? null, bytes: staged?.file.bytes ?? null, text: staged?.text ?? '', entities: staged?.entities ?? [], as: item.as ?? null,
        spoiler: item.spoiler === true, filename: item.filename ?? staged?.file.filename ?? null, mime: item.mime ?? null, title: item.title ?? null,
        performer: item.performer ?? null, width: item.width ?? null, height: item.height ?? null, duration: item.duration ?? null,
        cover: staged?.file.cover, start_at: item.start_at };
    }) },
  }));
}

/**
 * Identity of a request of several parts as the client wrote it: each part by the fingerprint it has as a request of its own,
 * with the earlier part it answers. The account, the chat and the options that hold for every part are in each fingerprint.
 */
export function partsFingerprint(parts: Array<{ fingerprint: string; reply_part: number | null }>): string {
  return sha256Hex(canonicalJson({ contract: SEND_CONTRACT, kind: 'parts', parts }));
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

/** Private plan and preview text of a settled intent are dropped after this long. */
export const CONTENT_RETENTION_MS = 7 * 86_400_000;

/** Start of the oldest namespace that still protects against reuse. */
export function retainedSince(nowMs: number): number {
  return (Math.floor(nowMs / NAMESPACE_MS) - 1) * NAMESPACE_MS;
}

/**
 * Qualified keys to look up, newest namespace first. A bare client key belongs to the current
 * namespace and is also searched in the previous one, so a retry across the boundary still matches;
 * `bare` lets the caller also find a record of an older namespace that is still kept (an unresolved
 * outcome, a queue entry still pending). A key from a retired namespace can never become executable
 * again: `create` is null, and the caller answers with the record still kept under it or refuses.
 */
export function idempotencyLookups(key: string, nowMs: number): { create: string | null; lookups: string[]; bare: string | null } {
  const qualified = /^(k[0-9a-z]{1,8}):(.+)$/.exec(key);
  const bare = qualified ? qualified[2]! : key;
  if (!CLIENT_KEY.test(bare) || bare.startsWith('auto-')) {
    invalid('idempotency_key takes 1-64 characters of A-Z, a-z, 0-9, ".", "_" or "-", and must not start with "auto-".');
  }
  const current = namespaceOf(nowMs);
  const previous = namespaceOf(nowMs, -1);
  // A key qualified with the current namespace is the bare key: it is looked up the same way.
  if (!qualified || qualified[1] === current) return { create: `${current}:${bare}`, lookups: [`${current}:${bare}`, `${previous}:${bare}`], bare };
  if (qualified[1] === previous) return { create: key, lookups: [key], bare };
  if (parseInt(qualified[1]!.slice(1), 36) > Math.floor(nowMs / NAMESPACE_MS)) invalid('idempotency_key names a namespace this gateway never issued.');
  return { create: null, lookups: [key], bare: null };
}

export function retiredKeyError(): GatewayError {
  return new GatewayError('IDEMPOTENCY_KEY_EXPIRED', 'This idempotency key belongs to a retired namespace. Its request can no longer be looked up or repeated: prepare a new request without that key.');
}

/** Gateway-issued key: unique per intent, so equal content prepared again later gets its own row. */
export function autoKey(digest: string, nowMs: number, nonce: string): string {
  return `${namespaceOf(nowMs)}:auto-${digest.slice(0, 20)}-${nonce}`;
}
