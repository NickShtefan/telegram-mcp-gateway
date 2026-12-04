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
import { renderRich } from './richMarkdown.js';
import { plainText, stableJson } from './richMessage.js';
import { locateRichQuote, readQuotePieces, richQuoteDigest, richQuoteLength, richQuoteText } from './richQuote.js';
import type { QuoteSpec } from './sendPayload.js';

function invalid(message: string): never { throw new GatewayError('INVALID_ARGUMENT', message); }

/** Formatting Telegram keeps inside a quote. Other ranges of the source, such as links and code, are not part of one. */
const QUOTE_STYLES = new Set(['bold', 'italic', 'underline', 'strike', 'spoiler', 'custom_emoji']);

/** The text of a message and its ranges, as Telegram returns them. A caption is the text of a message with a file. */
export interface QuoteSource { message?: string | null; entities?: Api.TypeMessageEntity[] | null; richMessage?: unknown }

/** Whether the source is a native rich message, whose texts are quoted in a form of their own (richQuote.ts). */
const isRich = (source: QuoteSource): boolean => source.richMessage !== undefined && source.richMessage !== null;

/** What the source says and how, as one digest: any edit of the message gives another one. The order of its ranges does not count. */
export function sourceDigest(source: QuoteSource): string {
  if (isRich(source)) return richQuoteDigest(source.richMessage);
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
 * `occurrence` which of several equal places is meant (from 1); `at` instead takes the words at that offset, as approved, for its notes
 * alone: words that stand there no longer are refused, though not told why. `from` and `total` say where the quote stands, in characters as a reader counts them.
 */
export function locateQuote(source: QuoteSource, id: number, wanted: string, occurrence: number | undefined, at?: number): { quote: QuoteSpec; notes: string[]; from: number; total: number } {
  if (isRich(source)) {
    const located = locateRichQuote(source.richMessage, id, wanted, occurrence, at);
    const { text, offset, pieces, source_sha256 } = located.quote;
    return { ...located, quote: { text, offset, entities: [], source_sha256, rich: pieces } };
  }
  const text = source.message ?? '';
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
  const found = candidates.filter(place => whole.has(place.offset) && whole.has(place.end) && (at === undefined || place.offset === at));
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
  const length = quote.rich ? richQuoteLength(quote.rich) : [...quote.text].length;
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
  if (quote.rich) {
    // A quote of a rich message is compared by its pieces: their words, then the formatting of each.
    const read = readQuotePieces(reply?.quoteRich);
    if (reply?.quote !== true || read.map(plainText).join('\n') !== quote.rich.map(plainText).join('\n')) return ['quote'];
    return [...((reply.quoteOffset ?? 0) !== quote.offset ? ['quote_offset'] : []), ...(stableJson(read) !== stableJson(quote.rich) ? ['quote_formatting'] : [])];
  }
  if (reply?.quote !== true || reply.quoteText !== quote.text) return ['quote'];
  const diff: string[] = [];
  if ((reply.quoteOffset ?? 0) !== quote.offset) diff.push('quote_offset');
  const shape = (entities: Api.TypeMessageEntity[]): string => JSON.stringify([...entityFingerprints(coverageEntities(entities))].sort());
  if (shape(reply.quoteEntities ?? []) !== shape(approved)) diff.push('quote_formatting');
  return diff;
}

/** Where an approved quote stands in the answered message, in characters as a reader counts them: from which one, of how many. */
export function quotePlace(source: QuoteSource, id: number, quote: QuoteSpec): { from: number; total: number } {
  const text = quote.rich ? richQuoteText(source.richMessage, id) : source.message ?? '';
  return { from: [...text.slice(0, quote.offset)].length + 1, total: [...text].length };
}

/**
 * How a preview shows a quote: what it says of the formatting, and the words. `html` draws a text with its ranges as HTML tags.
 * The pieces of a quote of a rich message are shown in its Markdown, an empty line between them.
 */
export function quoteShown(quote: QuoteSpec, html: (text: { text: string; entities: Span[] }) => string): { described: string; body: string } {
  if (quote.rich) {
    const many = quote.rich.length > 1;
    return { described: `${many ? `${quote.rich.length} texts` : 'one text'} of the rich message in its Markdown${many ? ', an empty line between texts' : ''}`,
      body: renderRich({ blocks: quote.rich.map(text => ({ t: 'paragraph' as const, text })) }, true) };
  }
  // Ranges another client wrote may cross: tags would then show other words than the quoted ones.
  const tagged = nested(quote.entities);
  return {
    described: quote.entities.length === 0 ? 'no formatting' : tagged ? `${quote.entities.length} formatted ranges shown as HTML tags`
      : `${quote.entities.length} formatted ranges that cross each other, so the words are shown as written, without tags`,
    body: tagged ? html({ text: quote.text, entities: quote.entities }) : quote.text,
  };
}
