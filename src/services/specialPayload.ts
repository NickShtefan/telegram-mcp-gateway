import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { z } from 'zod';
import { sha256Hex } from '../core/crypto.js';
import { GatewayError } from '../core/errors.js';
import type { PublishedPost, semanticFields } from './linkEdit.js';
import { LIVE_FOREVER } from './messages.js';
import { httpUrl } from './webPreview.js';

export const specialOps = ['edit_scheduled', 'edit_keyboard', 'close_poll', 'live_location'] as const;
export type SpecialOp = typeof specialOps[number];
export const SPECIAL_EDIT = 'edit_special_post';
const periods = [86400, 604800, 1209600, 2592000, 7862400, 15724800, 31536000];
const button = z.object({
  text: z.string().min(1).max(64).refine(s => s.trim() && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(s)),
  url: z.string().max(2048).refine(httpUrl),
}).strict();
const rows = z.array(z.array(button).min(1).max(8)).max(12);
const schema = z.object({
  rows: rows.optional(),
  schedule_date: z.number().int().positive().max(2147483646).optional(),
  schedule_repeat_period: z.number().int().refine(n => periods.includes(n)).nullable().optional(),
  // The time and repeat of an entry of the queue as tg_send writes them: "2h", a date-time, {"in"} or {"at"} with "repeat", "1w".
  schedule: z.union([z.string().min(1).max(40), z.number().int().positive(), z.strictObject({
    at: z.union([z.string().min(1).max(40), z.number().int().positive()]).optional(), in: z.string().min(2).max(20).optional(),
    repeat: z.union([z.string().min(1).max(20), z.number().int().positive(), z.null()]).optional() })]).optional(),
  repeat: z.union([z.string().min(1).max(20), z.number().int().positive(), z.null()]).optional(),
  // A live location: stopped, or moved, turned, given another alert radius or another end.
  stop: z.literal(true).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lon: z.number().min(-180).max(180).optional(),
  accuracy: z.number().int().min(1).max(1500).optional(),
  heading: z.number().int().min(1).max(360).optional(),
  proximity_radius: z.number().int().min(0).max(100_000).optional(),
  live_for: z.string().min(2).max(12).optional(),
}).strict();

export type Options = z.infer<typeof schema>;
export type ButtonRows = z.infer<typeof rows>;

export function invalid(message: string): never { throw new GatewayError('INVALID_ARGUMENT',message); }
export function stale(message: string): never { throw new GatewayError('EDIT_CONFLICT',message); }

export function parseOptions(raw?: string): Options {
  let parsed: unknown;
  try { parsed = JSON.parse(raw ?? '{}'); } catch { return invalid('special_options_json is not valid JSON.'); }
  const checked = schema.safeParse(parsed);
  if (checked.success) return checked.data;
  // The key and the rule it breaks, so that the call can be mended without another round.
  return invalid(`request_json: ${checked.error.issues.slice(0, 3).map(issue => issue.code === 'unrecognized_keys'
    ? `no key ${issue.keys.map(key => JSON.stringify(key.slice(0, 40))).join(', ')}` : `"${issue.path.join('.')}" ${issue.message}`).join('; ')}. op=capabilities shows the options of each op.`);
}

export function keyboardRows(markup: Api.TypeReplyMarkup | undefined): ButtonRows | undefined {
  if (!markup) return [];
  if (markup.className !== 'ReplyInlineMarkup') return;
  const result: ButtonRows = [];
  for (const row of markup.rows) {
    const current = [];
    for (const b of row.buttons) {
      if (b.type?.className !== 'InlineButtonTypeUrl' || b.style) return;
      current.push({ text:b.text,url:b.type.url });
    }
    result.push(current);
  }
  return rows.safeParse(result).success ? result : undefined;
}

export function markupFor(rows: ButtonRows) {
  return new Api.ReplyInlineMarkup({rows:rows.map(row => new Api.KeyboardInlineButtonRow({
    buttons:row.map(b => new Api.KeyboardInlineButton({text:b.text,type:new Api.InlineButtonTypeUrl({url:b.url})})),
  }))});
}

export function pollOn(post: PublishedPost) {
  const media = post.media;
  if (media?.className !== 'MessageMediaPoll' || media.poll?.className !== 'Poll') invalid('Choose a published poll or quiz.');
  if (media.attachedMedia || media.results?.solutionMedia || media.poll.answers.some(a => a.className !== 'PollAnswer' || a.media)) {
    invalid('Closing a poll with attachments is outside the supported edit matrix.');
  }
  return media.poll;
}

/** A live location shared without an end: Telegram's period for "until stopped". */
export { LIVE_FOREVER };

/** The live location of a message, or a refusal for a message that holds none. */
export function liveOn(post: PublishedPost): Api.MessageMediaGeoLive {
  const media = post.media;
  if (media?.className !== 'MessageMediaGeoLive' || media.geo?.className !== 'GeoPoint') invalid('Choose a message with a live location.');
  return media;
}

/** Whether a live location still updates at `now` (Unix seconds): Telegram lets its sender change it only until then. */
export function liveUntil(post: PublishedPost, media: Api.MessageMediaGeoLive): number | null {
  return media.period >= LIVE_FOREVER ? null : post.date + media.period;
}

/** A live location as it is to stand after the change. `period` counts from the sending of the message, as Telegram's does. */
export interface LiveTarget {
  stop: boolean;
  lat: number;
  lon: number;
  accuracy: number | null;
  heading: number | null;
  proximity: number | null;
  /** The new period, or null to keep the one the message has. */
  period: number | null;
}

/** What Telegram is asked for. Telegram keeps the heading and the alert radius it is not sent; the accuracy it is not sent is cleared. */
export function liveMedia(target: LiveTarget): Api.InputMediaGeoLive {
  return new Api.InputMediaGeoLive({
    geoPoint: new Api.InputGeoPoint({ lat: target.lat, long: target.lon, ...(target.accuracy !== null ? { accuracyRadius: target.accuracy } : {}) }),
    ...(target.stop ? { stopped: true } : {
      ...(target.heading !== null ? { heading: target.heading } : {}),
      ...(target.proximity !== null ? { proximityNotificationRadius: target.proximity } : {}),
      ...(target.period !== null ? { period: target.period } : {}),
    }),
  });
}

export function closeMedia(poll: Api.Poll) {
  // Telegram's close-only request uses the original poll ID and an empty definition.
  return new Api.InputMediaPoll({poll:new Api.Poll({ id:poll.id, closed:true,
    question:new Api.TextWithEntities({text:'',entities:[]}),answers:[],hash:bigInt.zero })});
}

export function specialFields(post: PublishedPost, fields: ReturnType<typeof semanticFields>) {
  const media = post.media?.className === 'MessageMediaPoll' ? post.media : undefined;
  const poll = media?.poll;
  const results = media?.results;
  const ordinary = { ...fields, markup:post.replyMarkup?.className ?? null };
  return {
    ...ordinary,
    markup_bytes: post.replyMarkup && !(post.replyMarkup.className === 'ReplyInlineMarkup' && !post.replyMarkup.rows.length)
      ? sha256Hex(post.replyMarkup.getBytes().toString('hex')) : null,
    markup: post.replyMarkup?.className === 'ReplyInlineMarkup' && !post.replyMarkup.rows.length ? null : ordinary.markup,
    poll_definition: poll?.className === 'Poll' ? sha256Hex(new Api.Poll({...poll,hash:bigInt.zero,closed:false,creator:false})
      .getBytes().toString('hex')) : null,
    poll_closed: !!poll?.closed,
    poll_media: !!(media?.attachedMedia || results?.solutionMedia),
    // A live location is bound exactly: one moved or stopped since the preview is another one. Only a message with one has the key.
    ...(post.media?.className === 'MessageMediaGeoLive' ? { live: JSON.stringify(liveState(post.media)) } : {}),
    ...(typeof results?.solution === 'string' ? { poll_solution:sha256Hex(JSON.stringify([results.solution,
      results.solutionEntities?.map(e=>e.getBytes().toString('hex'))??[]])) } : {}),
  };
}
export type SpecialFields = ReturnType<typeof specialFields>;

/** The parts of a live location a change sets, as Telegram returns them. */
export function liveState(media: Api.MessageMediaGeoLive) {
  const geo = media.geo?.className === 'GeoPoint' ? media.geo : undefined;
  return { lat: geo?.lat ?? null, lon: geo?.long ?? null, accuracy: geo?.accuracyRadius ?? null, heading: media.heading ?? null,
    proximity: media.proximityNotificationRadius ?? null, period: media.period };
}

/** Every editor refuses a rich message with these words: what it is, why it stays, and what to do instead. */
export const RICH_EDIT_REFUSAL = 'A rich message is not edited by the gateway: resending it could lose what Telegram keeps in it. A corrected one is sent with tg_send; tg_manage op=delete removes this one.';
/** The same for an entry of the schedule queue, whose ID is no post ID: it is removed from the queue, not deleted as a post. */
export const RICH_QUEUE_REFUSAL = 'A rich message is not edited by the gateway: resending it could lose what Telegram keeps in it. A corrected one is scheduled with tg_send; '
  + 'tg_send op=cancel_scheduled with chat and {"entries":[id]} removes this queue entry.';

export function richEditRefusal(scheduled: boolean): string {
  return scheduled ? RICH_QUEUE_REFUSAL : RICH_EDIT_REFUSAL;
}

/** Every editor refuses a paid post: a published one is deleted as a post, an entry of the schedule queue is removed from the queue. */
export function paidEditRefusal(scheduled: boolean): string {
  return scheduled
    ? 'A paid post is not edited by the gateway. A corrected one is scheduled with tg_send and "price_stars"; tg_send op=cancel_scheduled with chat and {"entries":[id]} removes this queue entry.'
    : 'A paid post is not edited by the gateway: a change could alter what readers already paid for. A corrected post is sent with tg_send and "price_stars"; tg_manage op=delete removes this one.';
}

export function specialRefusal(post: PublishedPost, scheduled = false) {
  if (post.replyMarkup) return 'This edit cannot preserve the existing keyboard. Keyboard changes require edit_keyboard and its own preview.';
  const type = post.media?.className;
  if (type === 'MessageMediaPaidMedia') return paidEditRefusal(scheduled);
  if (type === 'MessageMediaToDo') return 'A checklist is changed by tg_send op=checklist: "chat" as the link of the message, and request_json such as {"edit":{"2":"new words"}}, {"remove":[3]}, {"done":[1]} or {"add":["item"]}.';
  if (type === 'MessageMediaPoll') return 'Use close_poll to close a poll or quiz. Changes to its question, answers and votes are unsupported.';
  if (post.richMessage) return richEditRefusal(scheduled);
  return undefined;
}
