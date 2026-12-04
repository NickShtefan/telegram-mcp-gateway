/**
 * A quote of a native rich message. Telegram quotes the texts of its blocks, each a text a reader selects on its own: the text of a
 * heading, paragraph, list item, table cell, caption or credit, and a formula. Joined by line breaks in the order a reader sees them,
 * they are the text in which the place of a quote is counted. A quote holds one piece for each text it covers: the first and the last
 * in part, the others whole, each with the formatting a quote keeps (bold, italic, underline, strikethrough, spoilers, subscript,
 * superscript, dates, custom emoji and formulas); links, code, marks, mentions and the like are kept as their words. This follows
 * TDLib (MessageQuote, RichText::get_quote_fragment) at the pinned layer.
 */
import { createHash } from 'node:crypto';
import { GatewayError } from '../core/errors.js';
import { sanitizeText } from '../policy/envelope.js';
import { boundaries } from './postEntities.js';
import { parseRichMarkdown } from './richMarkdown.js';
import { canonicalText, DATE_FLAGS, MAX_BLOCK_NESTING, plainText, readText, stableJson, type Block, type Inline, type Wrap } from './richMessage.js';
import { MAX_INLINE_NESTING } from './sendMarkup.js';

function invalid(message: string): never { throw new GatewayError('INVALID_ARGUMENT', message); }

/** The most texts one quote covers: a limit of Telegram's servers. */
export const QUOTE_TEXTS_MAX = 32;

type Raw = { className?: string } & Record<string, unknown>;

/** Styles a quote keeps around its words. */
const KEPT: Record<string, Wrap | 'date'> = {
  TextBold: 'b', TextItalic: 'i', TextUnderline: 'u', TextStrike: 's', TextSpoiler: 'spoiler', TextSubscript: 'sub', TextSuperscript: 'sup', TextDate: 'date',
};
/** Forms a quote keeps only the words of. Of a correction it keeps the new words. */
const WORDS_ONLY = new Set(['TextFixed', 'TextUrl', 'TextEmail', 'TextMarked', 'TextPhone', 'TextAnchor', 'TextMention', 'TextHashtag', 'TextCashtag', 'TextBotCommand',
  'TextAutoUrl', 'TextAutoEmail', 'TextAutoPhone', 'TextBankCard', 'TextMentionName', 'TextButton', 'TextTonAddress', 'TextDiff']);
/** Of those, the ones the author wrote: Telegram marks mentions, hashtags, web addresses and the like by itself. */
const AUTHORED = new Set(['TextFixed', 'TextUrl', 'TextEmail', 'TextMarked', 'TextPhone', 'TextAnchor', 'TextMentionName', 'TextButton', 'TextDiff']);
const HEADINGS = new Set(['PageBlockHeading1', 'PageBlockHeading2', 'PageBlockHeading3', 'PageBlockHeading4', 'PageBlockHeading5', 'PageBlockHeading6']);
const TEXT_BLOCKS = new Set(['PageBlockTitle', 'PageBlockSubtitle', 'PageBlockHeader', 'PageBlockSubheader', 'PageBlockKicker', 'PageBlockParagraph',
  'PageBlockPreformatted', 'PageBlockFooter', 'PageBlockThinking', ...HEADINGS]);
const WORDLESS_BLOCKS = new Set(['PageBlockDivider', 'PageBlockAnchor', 'PageBlockChannel', 'PageBlockButtonRow', 'PageBlockUnsupported']);
const CAPTIONED = new Set(['PageBlockPhoto', 'PageBlockVideo', 'PageBlockAudio', 'PageBlockDocument', 'PageBlockMap', 'PageBlockEmbed']);
const EMPTY: Raw = { className: 'TextEmpty' };

/** Why a message cannot be quoted from: it nests deeper than the gateway reads. */
function tooDeep(id: number): never {
  return invalid(`Message ${id} nests its blocks or styles deeper than the gateway reads, so it cannot be quoted. Omit "quote".`);
}

/** The texts a reader can quote, in the order a reader sees them; the texts without words included. */
function quotables(rich: Raw, id: number): Raw[] {
  const out: Raw[] = [];
  const text = (value: unknown): void => { out.push(value && typeof value === 'object' ? value as Raw : EMPTY); };
  const caption = (value: unknown): void => { const of = value as Raw | null | undefined; text(of?.text); text(of?.credit); };
  const walk = (blocks: unknown, depth: number): void => {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks as Raw[]) one(block, depth);
  };
  const one = (block: Raw | null | undefined, depth: number): void => {
    if (depth > MAX_BLOCK_NESTING) tooDeep(id);
    const cls = String(block?.className ?? '');
    if (TEXT_BLOCKS.has(cls)) { text(block!.text); return; }
    if (WORDLESS_BLOCKS.has(cls)) return;
    if (CAPTIONED.has(cls)) { caption(block!.caption); return; }
    const node = block!;
    switch (cls) {
      case 'PageBlockAuthorDate': text(node.author); return;
      // A formula block is quoted as a formula, whole or not at all.
      case 'PageBlockMath': out.push({ className: 'TextMath', source: node.source }); return;
      case 'PageBlockList': case 'PageBlockOrderedList':
        // An item of a single text is a paragraph.
        for (const item of Array.isArray(node.items) ? node.items as Raw[] : []) {
          if (item?.className === 'PageListItemText' || item?.className === 'PageListOrderedItemText') text(item.text);
          else walk(item?.blocks, depth + 1);
        }
        return;
      case 'PageBlockBlockquote': case 'PageBlockPullquote': text(node.text); text(node.caption); return;
      case 'PageBlockBlockquoteBlocks': walk(node.blocks, depth + 1); text(node.caption); return;
      case 'PageBlockCover': one(node.cover as Raw, depth + 1); return;
      case 'PageBlockEmbedPost': walk(node.blocks, depth + 1); caption(node.caption); return;
      case 'PageBlockCollage': case 'PageBlockSlideshow': walk(node.items, depth + 1); caption(node.caption); return;
      case 'PageBlockTable':
        text(node.title);
        for (const row of Array.isArray(node.rows) ? node.rows as Raw[] : []) for (const cell of Array.isArray(row?.cells) ? row.cells as Raw[] : []) text(cell?.text);
        return;
      case 'PageBlockDetails': text(node.title); walk(node.blocks, depth + 1); return;
      case 'PageBlockRelatedArticles': text(node.title); return;
      default: invalid(`Message ${id} holds a block this build cannot quote around (${cls.replace(/^PageBlock/, '') || 'unknown'}). Omit "quote".`);
    }
  };
  walk(rich.blocks, 1);
  return out;
}

/** The texts a joined text holds, without recursion: texts joined inside joined texts are one level. */
function joined(node: Raw): Raw[] {
  const out: Raw[] = [];
  const stack: unknown[] = [node];
  while (stack.length > 0) {
    const item = stack.pop() as Raw | null | undefined;
    if (item?.className !== 'TextConcat') { out.push(item && typeof item === 'object' ? item : EMPTY); continue; }
    const texts = Array.isArray(item.texts) ? item.texts as unknown[] : [];
    for (let index = texts.length - 1; index >= 0; index--) stack.push(texts[index]);
  }
  return out;
}

/** The words of a text as a quote counts them: an image counts for nothing, a correction for its new words. */
function quoteWords(node: Raw, level: number, id: number): string {
  const cls = String(node.className ?? '');
  switch (cls) {
    case 'TextEmpty': case 'TextImage': return '';
    case 'TextPlain': return String(node.text ?? '');
    case 'TextMath': return String(node.source ?? '');
    case 'TextCustomEmoji': return String(node.alt ?? '');
    case 'TextConcat': return joined(node).map(item => quoteWords(item, level, id)).join('');
    default:
      if (!Object.hasOwn(KEPT, cls) && !WORDS_ONLY.has(cls)) invalid(`Message ${id} holds a text this build cannot quote around (${cls.replace(/^Text/, '') || 'unknown'}). Omit "quote".`);
      if (level >= MAX_INLINE_NESTING) tooDeep(id);
      return quoteWords((node.text ?? EMPTY) as Raw, level + 1, id);
  }
}

interface Cutting {
  /** The characters to take, counted in code points from the start of the text. */
  begin: number; end: number;
  /** How many characters were passed. */
  pos: number;
  /** The covered words carried formatting of the author that a quote does not keep, or an image. */
  left: boolean;
  /** A formula or custom emoji the quote would cut. */
  cut: string | null;
}

/** The part of a text a quote takes, with the formatting a quote keeps, as TDLib cuts it. */
function piece(node: Raw, level: number, at: Cutting, id: number): Inline[] {
  const cls = String(node.className ?? '');
  switch (cls) {
    case 'TextEmpty': return [];
    case 'TextImage':
      if (at.pos > at.begin && at.pos < at.end) at.left = true;
      return [];
    case 'TextPlain': {
      const characters = [...String(node.text ?? '')];
      const start = at.pos;
      const from = Math.max(at.begin, start);
      const to = Math.min(at.end, start + characters.length);
      at.pos += characters.length;
      return from < to ? [{ t: 'text', v: characters.slice(from - start, to - start).join('') }] : [];
    }
    case 'TextMath': case 'TextCustomEmoji': {
      const words = cls === 'TextMath' ? String(node.source ?? '') : String(node.alt ?? '');
      const size = [...words].length;
      const start = at.pos;
      at.pos += size;
      // A formula and a custom emoji are quoted whole or not at all.
      if (!(at.begin <= start && start + size <= at.end)) {
        if (start < at.end && start + size > at.begin) at.cut ??= cls === 'TextMath' ? `the formula "${words}"` : `the custom emoji ${words}`;
        return [];
      }
      return [cls === 'TextMath' ? { t: 'math', src: words } : { t: 'emoji', id: String(node.documentId ?? ''), alt: words }];
    }
    case 'TextConcat': return joined(node).flatMap(item => piece(item, level, at, id));
    default: {
      if (level >= MAX_INLINE_NESTING) tooDeep(id);
      const inner = piece((node.text ?? EMPTY) as Raw, level + 1, at, id);
      if (inner.length === 0) return [];
      const kept = KEPT[cls];
      if (kept === 'date') return [{ t: 'date', date: Number(node.date ?? 0), flags: DATE_FLAGS.filter(flag => node[flag] === true), c: inner }];
      if (kept) return [{ t: kept, c: inner }];
      if (!WORDS_ONLY.has(cls)) invalid(`Message ${id} holds a text this build cannot quote around (${cls.replace(/^Text/, '') || 'unknown'}). Omit "quote".`);
      if (AUTHORED.has(cls)) at.left = true;
      return inner;
    }
  }
}

/** The texts of a rich message a quote is found in, each with its words; texts without words are no place of a quote. */
function quoteTexts(rich: unknown, id: number): Array<{ node: Raw; words: string }> {
  const root = rich as Raw | null | undefined;
  if (root?.className !== 'RichMessage') invalid(`Message ${id} holds a rich message this build cannot read, so it cannot be quoted. Omit "quote".`);
  return quotables(root, id).map(node => ({ node, words: quoteWords(node, 0, id) })).filter(item => item.words !== '');
}

/** The text a quote of a rich message is counted in: its texts joined by line breaks. */
export function richQuoteText(rich: unknown, id: number): string {
  return quoteTexts(rich, id).map(item => item.words).join('\n');
}

/** What the texts of a rich message say and how, as one digest: an edit of any of them gives another one. */
export function richQuoteDigest(rich: unknown): string {
  let texts: unknown;
  try {
    texts = quoteTexts(rich, 0).map(item => readText(item.node));
  } catch {
    // A message the gateway cannot read is never the one whose words were approved.
    texts = { unreadable: true };
  }
  return createHash('sha256').update(stableJson({ rich: texts })).digest('hex');
}

/**
 * A text as the read tools show it, with the place of each of its characters, and its whitespace as one space each run: the Markdown
 * of a rich message shows blocks apart by empty lines, and the words of a quote may run across them.
 */
function flattened(text: string): { clean: string; start: number[]; end: number[] } {
  let clean = '';
  const start: number[] = [];
  const end: number[] = [];
  let unit = 0;
  let space = false;
  for (const character of text) {
    const kept = sanitizeText(character);
    for (let index = 0; index < kept.length; index++) {
      const at = unit + Math.min(index, character.length - 1);
      if (/\s/.test(kept[index]!)) {
        if (space) continue;
        space = true;
        clean += ' ';
      } else {
        space = false;
        clean += kept[index];
      }
      start.push(at);
      end.push(unit + character.length);
    }
    unit += character.length;
  }
  return { clean, start, end };
}

/**
 * The words of a quote written in the Markdown of a reading, as the texts of a quote hold them: each text on a line of its own, in the
 * order a quote counts them (the credit of a quote block after its words). null when it is no Markdown the gateway reads.
 */
function markdownWords(markdown: string): string | null {
  let blocks: Block[];
  try { blocks = parseRichMarkdown(markdown); } catch { return null; }
  const out: string[] = [];
  const text = (inline: Inline[]): void => { out.push(plainText(inline)); };
  const walk = (list: Block[]): void => { for (const block of list) one(block); };
  const one = (block: Block): void => {
    switch (block.t) {
      case 'heading': case 'paragraph': case 'footer': text(block.text); return;
      case 'code': out.push(block.text); return;
      case 'math': out.push(block.src); return;
      case 'list': for (const item of block.items) walk(item.blocks); return;
      case 'quote': walk(block.blocks); text(block.credit); return;
      case 'pullquote': text(block.text); text(block.credit); return;
      case 'details': text(block.title); walk(block.blocks); return;
      case 'table': text(block.caption); for (const row of block.rows) for (const cell of row) text(cell.text ?? []); return;
      case 'file': case 'map': case 'media': text(block.caption); text(block.credit); return;
      case 'gallery': walk(block.items); text(block.caption); text(block.credit); return;
      case 'other': text(block.text); walk(block.blocks); return;
      default: return;
    }
  };
  walk(blocks);
  return out.join('\n');
}

/** Every place a text stands in another, also where two places overlap. */
function places(text: string, part: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1)) found.push(at);
  return found;
}

/** A quote of a rich message: the words, the place, the pieces of the texts it covers and a digest of those texts. */
export interface RichQuote {
  /** The quoted words, a line break between the texts. */
  text: string;
  /** Where the words stand in the joined texts, in UTF-16 units. */
  offset: number;
  pieces: Inline[][];
  source_sha256: string;
}

/**
 * The quote a request asks for, located in the texts of a rich message. `wanted` is the words as the request wrote them and
 * `occurrence` which of several equal places is meant (from 1). `from` and `total` say where the quote stands, in characters as a
 * reader counts them.
 */
export function locateRichQuote(rich: unknown, id: number, wanted: string, occurrence: number | undefined): { quote: RichQuote; notes: string[]; from: number; total: number } {
  const texts = quoteTexts(rich, id);
  if (texts.length === 0) invalid(`Message ${id} has no text to quote. Omit "quote".`);
  const text = texts.map(item => item.words).join('\n');
  const trimmed = wanted.trim();
  const notes = trimmed === wanted ? [] : ['Whitespace at the start or end of the quote was dropped.'];
  const view = flattened(text);
  const words = (value: string): string => sanitizeText(value).replace(/\s+/g, ' ').trim();
  let part = words(trimmed);
  if (part === '') invalid('request_json.quote is the words to quote, not blank space.');
  let found = places(view.clean, part);
  // Words copied from the Markdown a reading shows may keep its escapes: a backslash before a marker is no part of the message.
  if (found.length === 0 && /\\[!-/:-@[-`{-~]/.test(part)) {
    const plain = part.replace(/\\([!-/:-@[-`{-~])/g, '$1');
    if (places(view.clean, plain).length > 0) { part = plain; found = places(view.clean, plain); }
  }
  // Words copied with the markup of the reading: the words that Markdown says are looked for.
  if (found.length === 0) {
    const written = markdownWords(trimmed);
    const plain = written === null ? '' : words(written);
    if (plain !== '' && plain !== part && places(view.clean, plain).length > 0) {
      part = plain;
      found = places(view.clean, plain);
      notes.push('The quote was read as the Markdown of the message: its markers are no part of the quoted words.');
    }
  }
  if (found.length === 0) {
    // The reading shows a rich message in Markdown, whose markers are no part of its texts.
    invalid(`The quote is not a part of the texts of message ${id}. ${view.clean.toLowerCase().includes(part.toLowerCase()) ? 'It differs from the text in upper and lower case.'
      : 'Quote its words without the Markdown tg_get_message shows them in: no style markers (such as ** _ ~ ^ == ||), link targets, list markers, heading marks, table bars or labels in brackets, and a formula as its source.'}`);
  }
  const whole = boundaries(text);
  const candidates = found.map(place => {
    let end = view.end[place + part.length - 1]!;
    // A character the reader does not see, such as a joiner after the last letter, belongs to the letter before it.
    while (end < text.length && !whole.has(end) && sanitizeText(String.fromCodePoint(text.codePointAt(end)!)) === '') end += String.fromCodePoint(text.codePointAt(end)!).length;
    return { offset: view.start[place]!, end };
  })
    // An emoji or a letter with its marks is one character to a reader: a place inside one is no place for a quote.
    .filter(place => whole.has(place.offset) && whole.has(place.end));
  if (candidates.length === 0) invalid(`The quote splits a character of message ${id}, such as an emoji made of several parts. Quote whole characters.`);
  if (occurrence === undefined && candidates.length > 1) {
    invalid(`The quote stands ${candidates.length} times in message ${id}. Add "quote_occurrence" (1 to ${candidates.length}) to pick one, or quote more words.`);
  }
  if (occurrence !== undefined && occurrence > candidates.length) {
    invalid(`The quote stands ${candidates.length === 1 ? 'once' : `${candidates.length} times`} in message ${id}; "quote_occurrence":${occurrence} names none of them.`);
  }
  const { offset, end } = candidates[(occurrence ?? 1) - 1]!;
  const pieces: Inline[][] = [];
  let left = false;
  let cut: string | null = null;
  let start = 0;
  for (const item of texts) {
    const from = Math.max(offset, start);
    const to = Math.min(end, start + item.words.length);
    if (from < to) {
      const at: Cutting = { begin: [...item.words.slice(0, from - start)].length, end: [...item.words.slice(0, to - start)].length, pos: 0, left: false, cut: null };
      const taken = canonicalText(piece(item.node, 0, at, id));
      left ||= at.left;
      cut ??= at.cut;
      if (taken.length > 0) pieces.push(taken);
    }
    start += item.words.length + 1;
  }
  if (cut !== null) invalid(`The quote cuts ${cut} of message ${id}: quote it whole or leave it out.`);
  if (pieces.length > QUOTE_TEXTS_MAX) invalid(`The quote runs over ${pieces.length} texts of message ${id}, such as paragraphs, list items and table cells; Telegram quotes up to ${QUOTE_TEXTS_MAX}. Quote fewer words.`);
  if (left) {
    notes.push('The quoted words carry formatting a quote does not keep, such as a link, code, a mark, a mention or an image: a quote of a rich message keeps bold, italic, underline, strikethrough, spoilers, subscript, superscript, dates, custom emoji and formulas.');
  }
  return {
    quote: { text: pieces.map(plainText).join('\n'), offset, pieces, source_sha256: richQuoteDigest(rich) },
    notes, from: [...text.slice(0, offset)].length + 1, total: [...text].length,
  };
}

/** The characters of a quote of a rich message as Telegram counts them against quote_length_max: the words of its pieces. */
export function richQuoteLength(pieces: Inline[][]): number {
  return pieces.reduce((sum, text) => sum + [...plainText(text)].length, 0);
}

/** The pieces of a quote Telegram returned, as the gateway compares them. */
export function readQuotePieces(raw: unknown): Inline[][] {
  return (Array.isArray(raw) ? raw : []).map(item => canonicalText(readText(item)));
}
