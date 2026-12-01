/**
 * A quote in a reply: a part of the text of the message being answered, shown above the reply. The request
 * names the words; the gateway finds them in the source message and keeps where they stand and how they
 * are formatted there. Nothing is quoted that the source does not say, and a source that changed after the
 * preview is no longer the one that was approved.
 */
import { createHash } from 'node:crypto';
import type { Api } from 'teleproto';
import { GatewayError } from '../core/errors.js';
import { sanitizeText } from '../policy/envelope.js';
import { entityFingerprints } from './linkEdit.js';
import { boundaries, coverageEntities, describeEntity, entityOf, isAutomatic, type Span } from './postEntities.js';
import type { QuoteSpec } from './sendPayload.js';

function invalid(message: string): never { throw new GatewayError('INVALID_ARGUMENT', message); }

/** Formatting Telegram keeps inside a quote. Other ranges of the source, such as links and code, are not part of one. */
const QUOTE_STYLES = new Set(['bold', 'italic', 'underline', 'strike', 'spoiler', 'custom_emoji']);

/** The text of a message and its ranges, as Telegram returns them. A caption is the text of a message with a file. */
export interface QuoteSource { message?: string | null; entities?: Api.TypeMessageEntity[] | null; richMessage?: unknown }

/** What the source says and how, as one digest: any edit of the message gives another one. The order of its ranges does not count. */
export function sourceDigest(source: QuoteSource): string {
  return createHash('sha256').update(JSON.stringify({ text: source.message ?? '', entities: [...entityFingerprints(source.entities ?? [])].sort() })).digest('hex');
}

/**
 * A text as the read tools show it, with the place each of its units has in the original. The read tools leave out characters
 * a reader cannot see (zero-width joiners, soft hyphens, directional marks): a quote copied from them lacks these too.
 */
function shown(text: string): { clean: string; at: number[] } {
  const at: number[] = [];
  let clean = '';
  let unit = 0;
  for (const character of text) {
    const kept = sanitizeText(character);
    for (let index = 0; index < kept.length; index++) at.push(unit + Math.min(index, character.length - 1));
    clean += kept;
    unit += character.length;
  }
  at.push(text.length);
  return { clean, at };
}

/** Every place a text stands in another, in UTF-16 units, also where two places overlap. */
function places(text: string, part: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1)) found.push(at);
  return found;
}

/** Whether ranges sit properly inside each other, so that they can be drawn as tags. Ranges of a message another client wrote may cross. */
export function nested(spans: Span[]): boolean {
  const ends: number[] = [];
  for (const span of [...spans].sort((a, b) => a.offset - b.offset || b.length - a.length)) {
    const end = span.offset + span.length;
    while (ends.length && ends[ends.length - 1]! <= span.offset) ends.pop();
    if (ends.length && end > ends[ends.length - 1]!) return false;
    ends.push(end);
  }
  return true;
}

/**
 * The quote a request asks for, located in the source. `id` is the message, `wanted` the words as the request wrote them and
 * `occurrence` which of several equal places is meant (from 1). `from` and `total` say where the quote stands, in characters
 * as a reader counts them.
 */
export function locateQuote(source: QuoteSource, id: number, wanted: string, occurrence: number | undefined): { quote: QuoteSpec; notes: string[]; from: number; total: number } {
  const text = source.message ?? '';
  // The words of a rich message are quoted in a form of their own, which this build does not send.
  if (source.richMessage !== undefined && source.richMessage !== null) invalid(`Message ${id} is a native rich message: this build cannot quote from one. Omit "quote".`);
  if (text === '') invalid(`Message ${id} has no text to quote. Omit "quote".`);
  const trimmed = wanted.trim();
  const view = shown(text);
  // The words are looked for as the read tools show the message: what a reader cannot see is no part of what was copied.
  const part = sanitizeText(trimmed).trim();
  if (part === '') invalid('request_json.quote is the words to quote, not blank space.');
  const notes = trimmed === wanted ? [] : ['Whitespace at the start or end of the quote was dropped.'];
  const whole = boundaries(text);
  const candidates = places(view.clean, part).map(place => {
    const offset = view.at[place]!;
    let end = view.at[place + part.length - 1]! + 1;
    // A character the reader does not see, such as a joiner after the last letter, belongs to the letter before it.
    while (end < text.length && !whole.has(end) && sanitizeText(String.fromCodePoint(text.codePointAt(end)!)) === '') end += String.fromCodePoint(text.codePointAt(end)!).length;
    return { offset, end };
  });
  if (candidates.length === 0) {
    const loose = (value: string): string => value.replace(/\s+/g, ' ').toLowerCase();
    const near = view.clean.toLowerCase().includes(part.toLowerCase()) ? ' It differs from the text in upper and lower case.'
      : loose(view.clean).includes(loose(part)) ? ' It differs from the text in spaces or line breaks.' : '';
    invalid(`The quote is not a part of the text of message ${id}.${near} Quote the words exactly as tg_get_message shows them.`);
  }
  // An emoji or a letter with its marks is one character to a reader: a place inside one is no place for a quote.
  const found = candidates.filter(place => whole.has(place.offset) && whole.has(place.end));
  if (found.length === 0) invalid(`The quote splits a character of message ${id}, such as an emoji made of several parts. Quote whole characters.`);
  if (occurrence === undefined && found.length > 1) {
    invalid(`The quote stands ${found.length} times in message ${id}. Add "quote_occurrence" (1 to ${found.length}) to pick one, or quote more words.`);
  }
  if (occurrence !== undefined && occurrence > found.length) {
    invalid(`The quote stands ${found.length === 1 ? 'once' : `${found.length} times`} in message ${id}; "quote_occurrence":${occurrence} names none of them.`);
  }
  const { offset, end } = found[(occurrence ?? 1) - 1]!;
  // A range of a kind this build does not know is no formatting a quote keeps: it is left out like a link.
  const known = (entity: Api.TypeMessageEntity): Span | null => { try { return describeEntity(entity); } catch { return null; } };
  let left = false;
  const kept: Span[] = [];
  for (const span of (source.entities ?? []).filter(entity => entity.offset < end && entity.offset + entity.length > offset).map(known)) {
    // Ranges Telegram marks by itself, such as a web address, are no formatting of the author.
    if (span === null || !QUOTE_STYLES.has(span.type)) { left ||= span === null || !isAutomatic(span.type); continue; }
    const start = Math.max(span.offset, offset);
    const stop = Math.min(span.offset + span.length, end);
    // A custom emoji is one character and is kept whole or not at all; a range that would split a character is left out as well.
    if ((span.type === 'custom_emoji' && (start !== span.offset || stop !== span.offset + span.length)) || !whole.has(start) || !whole.has(stop)) { left = true; continue; }
    kept.push({ ...span, offset: start - offset, length: stop - start });
  }
  // The same style written twice over the same words, or in pieces, is one range of that style.
  const entities = coverageEntities(kept.map(entityOf)).map(describeEntity).sort((a, b) => a.offset - b.offset || b.length - a.length || a.type.localeCompare(b.type));
  if (left) {
    notes.push('The quoted words carry formatting a quote does not keep, such as a link, a mention, a date, code or a quote block: Telegram keeps bold, italic, underline, strikethrough, spoilers and custom emoji there.');
  }
  return { quote: { text: text.slice(offset, end), offset, entities, source_sha256: sourceDigest(source) }, notes, from: [...text.slice(0, offset)].length + 1, total: [...text].length };
}

/** Why a quote is too long for the account, or null. `limit` is the longest quote in characters, from Telegram's configuration. */
export function quoteTooLong(quote: QuoteSpec, limit: number): string | null {
  const length = [...quote.text].length;
  return length > limit ? `The quote is ${length} characters; this account quotes up to ${limit} (Telegram configuration, quote_length_max).` : null;
}

/** What a refusal of Telegram means for a reply that quotes, or undefined. */
export function quoteHint(telegramCode: string | undefined): string | undefined {
  return telegramCode === 'QUOTE_TEXT_INVALID' ? 'Telegram does not find the quoted words in the answered message: it changed after the preview. Nothing was sent. Prepare the request again.' : undefined;
}

/**
 * Names of the fields in which the reply header of a delivered message differs from the approved quote, or from having none.
 * `approved` are the ranges of the quote as they were sent. Styles are compared by the words they cover, however Telegram cuts them into ranges.
 */
export function quoteDifferences(quote: QuoteSpec | undefined, reply: Api.MessageReplyHeader | undefined, approved: Api.TypeMessageEntity[]): string[] {
  if (!quote) return reply?.quote === true ? ['quote'] : [];
  if (reply?.quote !== true || reply.quoteText !== quote.text) return ['quote'];
  const diff: string[] = [];
  if ((reply.quoteOffset ?? 0) !== quote.offset) diff.push('quote_offset');
  const shape = (entities: Api.TypeMessageEntity[]): string => JSON.stringify([...entityFingerprints(coverageEntities(entities))].sort());
  if (shape(reply.quoteEntities ?? []) !== shape(approved)) diff.push('quote_formatting');
  return diff;
}
