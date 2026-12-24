/**
 * An entry of the schedule queue as it is shown before it is cancelled, and a digest of everything it is. Nothing here refuses:
 * an entry can be cancelled whatever it holds, so content this build cannot show in full is named by its kind.
 */
import type { Api } from 'teleproto';
import { sha256Hex } from '../core/crypto.js';
import { normalizeButtons } from './buttons.js';
import { describeEntity, isAutomatic, type Span } from './postEntities.js';
import { attachmentOf, firstSender, peerName, quote, showable, type ForwardedMessage } from './sendForward.js';
import { renderRich } from './richMarkdown.js';
import { readRich } from './richMessage.js';
import { renderHtml } from './sendMarkup.js';
import { canonicalJson, utc, WHEN_ONLINE } from './sendPayload.js';
import { span as duration } from './sendSpecial.js';

export interface QueueMessage extends ForwardedMessage {
  silent?: boolean | null;
  invertMedia?: boolean | null;
  /** Seconds between two publications of an entry that repeats. Cancelling it ends the whole series. */
  scheduleRepeatPeriod?: number | null;
}

export interface QueueEntry { id: number; date: number; repeats: number | null; sha256: string; facts: string; text: string }

/** What Telegram changes or fills in on its own, and what the SDK adds to an object: none of it is content. */
const NOT_CONTENT = new Set(['CONSTRUCTOR_ID', 'SUBCLASS_OF_ID', 'classType', 'originalArgs', 'flags', 'flags2', 'fileReference', 'accessHash',
  'views', 'forwards', 'replies', 'reactions', 'mediaUnread', 'mentioned', 'fromScheduled', 'editHide']);

/** Everything a message holds, as plain data. Absent, false and empty fields are alike: Telegram leaves such fields out. */
function content(value: unknown): unknown {
  if (value === null || value === undefined || value === false || value === '') return undefined;
  // Large numbers come as plain big integers or as objects of the SDK: both are told as the same digits.
  if (typeof value === 'bigint') return String(value);
  if (typeof value !== 'object') return value;
  if (Buffer.isBuffer(value)) return value.length ? value.toString('hex') : undefined;
  if (Array.isArray(value)) return value.length ? value.map(item => content(item) ?? null) : undefined;
  const object = value as Record<string, unknown>;
  const kind = typeof object.className === 'string' ? object.className : undefined;
  if (kind === undefined && typeof object.toJSNumber === 'function') return String(value);
  // A stored file is the same file for as long as it has the same ID; its other fields can be filled in later.
  if (kind === 'Photo' || kind === 'Document') return { kind, id: String(object.id) };
  // The card of a link loads on its own. Only a page the author picked for it is content.
  if (kind === 'MessageMediaWebPage') {
    const page = object.webpage as { url?: string } | undefined;
    return { kind, large: object.forceLargeMedia === true, small: object.forceSmallMedia === true, ...(object.manual === true ? { page: page?.url ?? null } : {}) };
  }
  // The votes of a poll change; what explains its answer is content.
  if (kind === 'PollResults') return content({ solution: object.solution, solutionEntities: object.solutionEntities, solutionMedia: object.solutionMedia });
  const fields = Object.entries(object).flatMap(([key, field]) => {
    if (NOT_CONTENT.has(key) || key.startsWith('_') || typeof field === 'function') return [];
    const kept = content(field);
    return kept === undefined ? [] : [[key, kept] as const];
  });
  return Object.fromEntries(fields);
}

/** What differs between the entries of one series: each time it passes, Telegram queues the message again under a new ID for the next time. */
const OCCURRENCE = new Set(['id', 'date', 'editDate', 'scheduleRepeatPeriod']);

/**
 * A digest of what an entry of a series holds, the same for every entry of it: what is published each time. A poll is created anew for
 * each time and a dice is rolled anew, so their ID and value are left out.
 */
export function seriesDigest(message: QueueMessage): string {
  const all = content(message) as Record<string, unknown>;
  const kept: Record<string, unknown> = Object.fromEntries(Object.entries(all).filter(([key]) => !OCCURRENCE.has(key)));
  // The kind of an object is read from the message itself: it is not one of the fields its content is made of.
  const kind = (message.media as { className?: string } | null | undefined)?.className;
  const media = kept.media as Record<string, unknown> | undefined;
  if (media && kind === 'MessageMediaDice') kept.media = Object.fromEntries(Object.entries(media).filter(([key]) => key !== 'value'));
  if (media && kind === 'MessageMediaPoll' && media.poll && typeof media.poll === 'object') {
    kept.media = { ...media, poll: Object.fromEntries(Object.entries(media.poll as Record<string, unknown>).filter(([key]) => key !== 'id')) };
  }
  return sha256Hex(canonicalJson(kept));
}

/** The files of a paid post and what Telegram tells about each: whole, as the account that posted it sees them, or blurred, as a reader does. */
interface PaidMedia {
  starsAmount?: unknown;
  extendedMedia?: Array<{ className?: string; media?: unknown; w?: number; h?: number; videoDuration?: number | null }> | null;
}

/** A paid post: what a reader pays to open it, and each of its files in order. */
function paidAttached(media: PaidMedia): { word: string; facts: string[] } {
  const items = media.extendedMedia ?? [];
  const stars = Number(String(media.starsAmount ?? 0));
  return { word: 'paid post', facts: [`a reader pays ${stars} Star${stars === 1 ? '' : 's'} to open ${items.length === 1 ? 'its file' : `its ${items.length} files`}`,
    ...items.map((item, index) => {
      if (item.className !== 'MessageExtendedMedia') {
        return `file ${index + 1}: a ${typeof item.videoDuration === 'number' ? 'video' : 'photo'} shown blurred${item.w && item.h ? ` (${item.w}x${item.h})` : ''}`;
      }
      const read = attachmentOf(item.media as Parameters<typeof attachmentOf>[0]);
      return `file ${index + 1}: ${'unshown' in read ? read.unshown : `${read.word ?? 'nothing'}${read.facts.length ? ` (${read.facts.join(', ')})` : ''}`}`;
    })] };
}

/** What is attached and everything there is to say about it. Files of a poll are named besides its question and answers. */
function attached(message: QueueMessage): { word: string | null; facts: string[] } {
  const media = message.media as (NonNullable<QueueMessage['media']> & { attachedMedia?: unknown; results?: Record<string, unknown> | null }) | null | undefined;
  if (message.richMessage !== undefined && message.richMessage !== null) return { word: 'rich message', facts: readRich(message.richMessage) ? [] : ['its content cannot be shown by this build'] };
  if (media?.className === 'MessageMediaPaidMedia') return paidAttached(media as unknown as PaidMedia);
  const read = attachmentOf(media);
  if (!('unshown' in read)) return read;
  if (media?.className !== 'MessageMediaPoll') return { word: read.unshown, facts: ['its content cannot be shown by this build'] };
  const answers = media.poll?.answers ?? [];
  // The same poll without its files: they are named by their place instead.
  const bare = attachmentOf(Object.create(media, {
    attachedMedia: { value: undefined },
    results: { value: media.results ? Object.create(media.results, { solutionMedia: { value: undefined } }) : media.results },
    poll: { value: Object.create(media.poll!, { answers: { value: answers.map(answer => Object.create(answer, { media: { value: undefined } })) } }) },
  }) as QueueMessage['media']);
  const places = [...(media.attachedMedia ? ['the poll'] : []), ...(media.results?.solutionMedia ? ['its explanation'] : []),
    ...answers.flatMap((answer, index) => ((answer as { media?: unknown }).media ? [`answer ${index + 1}`] : []))];
  const files = `with a picture or file on ${places.join(', ')}`;
  return 'unshown' in bare ? { word: read.unshown, facts: [files] } : { word: bare.word, facts: [...bare.facts, files] };
}

/**
 * An entry as it waits in the queue now. `differs` names what is not as it was approved, when that is known. `queued` is false for a message
 * read from a chat: there Telegram marks the start of a long rich message as a part, in the queue it does not.
 */
export function queueEntry(message: QueueMessage, differs: string[] = [], queued = true): QueueEntry {
  const { word, facts } = attached(message);
  // A rich message is shown as its blocks, in the Markdown of tg_send kind=rich.
  const rich = readRich(message.richMessage);
  const markdown = rich ? renderRich(rich.doc, true) : null;
  const raw = message.message ?? '';
  const spans: Span[] = [];
  let unknown = 0;
  for (const entity of message.entities ?? []) {
    try { const span = describeEntity(entity as Api.TypeMessageEntity); if (!isAutomatic(span.type)) spans.push(span); } catch { unknown++; }
  }
  const tags = showable(spans, raw.length);
  // Ranges that cannot be shown as tags are counted, and the targets of their links are listed with the words they hide behind.
  const links = tags ? [] : spans.flatMap(span => (span.url === undefined ? [] : [`${quote(raw.slice(span.offset, span.offset + span.length))} to ${quote(span.url)}`]));
  const buttons = normalizeButtons(message.replyMarkup).flat().map(button => `${quote(button.text)}${button.url ? ` to ${quote(button.url)}` : ''} (${button.kind})`);
  const what = word ? 'caption' : 'text';
  const repeats = typeof message.scheduleRepeatPeriod === 'number' && message.scheduleRepeatPeriod > 0 ? message.scheduleRepeatPeriod : null;
  const from = message.post === true ? null : message.out === true && !message.fromId ? null : peerName(message.fromId);
  const header = message.replyTo as { replyToMsgId?: number | null; quoteText?: string | null; quoteRich?: unknown[] | null } | null | undefined;
  const stated = [
    ...(repeats ? [`repeats every ${duration(repeats)} (${repeats} seconds), so cancelling it ends the whole series`] : []),
    word ?? 'text', ...facts,
    ...(from && !from.startsWith('user') ? [`sent in the name of ${from}`] : []), ...(message.postAuthor ? [`signed ${quote(message.postAuthor)}`] : []),
    ...(message.fwdFrom ? [`a forward, first sent by ${firstSender(message.fwdFrom)}`] : []),
    ...(message.groupedId ? ['part of an album'] : []),
    ...(typeof header?.replyToMsgId === 'number' ? [`answers message ${header.replyToMsgId}${header.quoteText || header.quoteRich?.length ? ' with a quote of it' : ''}`] : []),
    ...(message.silent === true ? ['silent'] : []), ...(message.invertMedia === true ? [word ? 'caption above' : 'link card above the text'] : []),
    ...(buttons.length ? [`buttons ${buttons.join(', ')}`] : []),
    ...(differs.length ? [`not as it was approved: ${differs.join(', ')}`] : []),
    markdown !== null ? `its blocks in the Markdown of tg_send kind=rich, ${[...markdown].length} characters${rich!.doc.rtl ? ', right to left' : ''}${rich!.part ? ', of which Telegram returned only the start' : queued ? ' (of a long message the queue may show only the start)' : ''}`
      : raw === '' ? `no ${what}` : `${what} of ${[...raw].length} characters, ${spans.length === 0 ? 'no formatting' : tags ? `${spans.length} formatted ranges shown as HTML tags`
      : `${spans.length} formatted ranges that cannot be shown as tags${links.length ? `, with hidden links ${links.join(', ')}` : ''}`}${unknown ? `, ${unknown} more of a kind this build cannot show` : ''}`,
  ].join(', ');
  return { id: message.id, date: message.date, repeats, sha256: sha256Hex(canonicalJson(content(message))), facts: `${message.date === WHEN_ONLINE ? 'when the recipient is next online' : `${utc(message.date)} UTC`}, ${stated}`,
    text: markdown ?? (spans.length && tags ? renderHtml(raw, spans) : raw) };
}
