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
import { parseRichMarkdown, readingParts } from './richMarkdown.js';
import { canonicalText, comparable, DATE_FLAGS, MAX_BLOCK_NESTING, plainText, readRich, readText, stableJson, type Block, type Inline, type Wrap, WRAPS } from './richMessage.js';
import { linkNode, MAX_INLINE_NESTING, WORD } from './sendMarkup.js';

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
 * A run of words with the formatting a reading shows around them, and the text they belong to: -1 between texts. `around` names each
 * piece of formatting that does not join its neighbour of the same kind, such as a link beside another to the same address.
 */
interface Run { v: string; style: string; around?: string; text: number }

/**
 * Texts as the read tools show them, with the place of each of their characters, and their whitespace as one space each run: the
 * Markdown of a rich message shows blocks apart by empty lines, and the words of a quote may run across them. Each character keeps
 * the formatting it is shown with (none for whitespace, which Markdown shows either way), the formatting it stands in (whitespace
 * too), the text it belongs to, and whether it is the first that text or a line of it shows.
 */
interface View { clean: string; start: number[]; end: number[]; style: string[]; around: string[]; text: number[]; first: boolean[]; line: boolean[] }

function flattened(runs: Run[]): View {
  const view: View = { clean: '', start: [], end: [], style: [], around: [], text: [], first: [], line: [] };
  let unit = 0;
  let space = false;
  let last = -1;
  let broken = false;
  for (const run of runs) {
    for (const character of run.v) {
      const kept = sanitizeText(character);
      for (let index = 0; index < kept.length; index++) {
        const visible = !/\s/.test(kept[index]!);
        if (/[\n\r\u2028\u2029]/.test(kept[index]!)) broken = true;
        if (!visible && space) {
          // A run of whitespace stands in what all of it stands in.
          view.around[view.around.length - 1] = common(view.around.at(-1)!, run.around ?? run.style);
          continue;
        }
        space = !visible;
        view.clean += visible ? kept[index] : ' ';
        view.style.push(visible ? run.style : '');
        view.around.push(run.around ?? run.style);
        view.text.push(visible ? run.text : -1);
        const first = visible && run.text >= 0 && run.text !== last;
        view.first.push(first);
        view.line.push(first || (visible && broken));
        if (visible) { last = run.text; broken = false; }
        view.start.push(unit + Math.min(index, character.length - 1));
        view.end.push(unit + character.length);
      }
      unit += character.length;
    }
  }
  return view;
}

/** The styles two lists of styles share, as a list. */
function common(first: string, second: string): string {
  if (first === second || first === '') return first;
  if (second === '') return '';
  const held = new Set(JSON.parse(second) as string[]);
  const both = (JSON.parse(first) as string[]).filter(style => held.has(style));
  return both.length > 0 ? JSON.stringify(both) : '';
}

/** A view without the whitespace at its ends. */
function trimmedView(view: View): View {
  const from = view.clean.length - view.clean.trimStart().length;
  const to = view.clean.trimEnd().length;
  return Object.fromEntries(Object.entries(view).map(([key, value]) => [key, (value as string | unknown[]).slice(from, to)])) as unknown as View;
}

/**
 * A text of blocks: where it stands, such as an item of a numbered list or a cell of a table, its words, and for a text of a message
 * the block at the top it stands in.
 */
interface Placed { shape: string; text: Inline[]; block?: number }

/**
 * The texts of blocks in the order a quote counts them, each with where it stands: the same walk for a message as a reading shows it
 * and for the Markdown a request copied from that reading.
 */
function placedTexts(blocks: Block[]): Placed[] {
  const out: Placed[] = [];
  const text = (shape: string, inline: Inline[]): void => { out.push({ shape, text: inline }); };
  const walk = (list: Block[], at: string): void => { for (const block of list) one(block, at); };
  const one = (block: Block, at: string): void => {
    switch (block.t) {
      case 'heading': text(`${at}h${block.level}`, block.text); return;
      case 'paragraph': case 'footer': text(at + block.t, block.text); return;
      // A code block shows its characters as they are: where it stands tells it from other words.
      case 'code': text(`${at}code`, [{ t: 'text', v: block.text }]); return;
      case 'math': text(`${at}math`, [{ t: 'math', src: block.src }]); return;
      case 'list':
        block.items.forEach((item, index) => {
          const marker = block.ordered ? `${block.ordered} ${item.label ?? block.start + index}` : '-';
          walk(item.blocks, `${at}item ${marker}${item.checked === undefined ? '' : item.checked ? ' [x]' : ' [ ]'}/`);
        });
        return;
      case 'quote': walk(block.blocks, `${at}quote/`); text(`${at}quote credit`, block.credit); return;
      case 'pullquote': text(`${at}pullquote`, block.text); text(`${at}pullquote credit`, block.credit); return;
      case 'details': text(`${at}details title`, block.title); walk(block.blocks, `${at}details/`); return;
      case 'table': text(`${at}table caption`, block.caption); for (const row of block.rows) for (const cell of row) text(`${at}cell`, cell.text ?? []); return;
      case 'file': case 'map': text(`${at}caption`, block.caption); text(`${at}credit`, block.credit); return;
      case 'media': walk(block.items ?? [], `${at}${block.what}/`); text(`${at}caption`, block.caption); text(`${at}credit`, block.credit); return;
      case 'gallery': walk(block.items, `${at}${block.layout}/`); text(`${at}caption`, block.caption); text(`${at}credit`, block.credit); return;
      case 'other': text(`${at}${block.what}`, block.text); walk(block.blocks, `${at}${block.what}/`); return;
      default: return;
    }
  };
  walk(blocks, '');
  return out;
}

/** A link as the Markdown of a reading reads back: a link to an address, a phone or a user is a link of that kind. */
function linkStyle(url: string): string {
  let node: ReturnType<typeof linkNode>;
  try { node = linkNode(url, false, [], url, 0, true); } catch { return `link ${url}`; }
  const attrs = ('attrs' in node ? node.attrs : {}) as Record<string, unknown>;
  switch (node.type) {
    case 'email': return `email ${String(attrs.email)}`;
    case 'phone': return `phone ${String(attrs.phone)}`;
    case 'mention_name': return `user ${String(attrs.user_id)}`;
    default: return `link ${url}`;
  }
}

/** The formatting a piece of a text gives its words, as a reading shows it. */
function styleOf(piece: Exclude<Inline, { t: 'text' } | { t: 'auto' }>): string {
  switch (piece.t) {
    case 'link': return linkStyle(piece.url);
    case 'email': return `email ${piece.email}`;
    case 'phone': return `phone ${piece.phone}`;
    case 'user': return `user ${piece.id}`;
    case 'emoji': return `emoji ${piece.id}`;
    case 'date': return `date ${piece.date} ${[...piece.flags].sort().join(' ')}`;
    case 'anchor': return `anchor ${piece.name}`;
    case 'other': return piece.what;
    default: return piece.t;
  }
}

/** A count that tells pieces of formatting apart. */
let pieceCount = 0;

/** The words of a text in runs, each with the formatting around it, and that formatting with each piece that joins no other named. */
function styledRuns(text: Inline[], styles: string[], index: number, out: Run[], around: string[] = styles): Run[] {
  // A list of styles, written so that no address it holds is taken for two styles; no style at all is written as nothing.
  const style = (more: string[]): string => (more.length ? JSON.stringify([...new Set(more)].sort()) : '');
  const push = (v: string, more: string[]): void => { out.push({ v, style: style([...styles, ...more]), around: style([...around, ...more]), text: index }); };
  for (const piece of text) {
    switch (piece.t) {
      case 'text': push(piece.v, []); break;
      // What Telegram found in the words by itself is shown as the words.
      case 'auto': styledRuns(piece.c, styles, index, out, around); break;
      // Code is shown as its characters, without the formatting inside it.
      case 'code': push(plainText(piece.c), ['code']); break;
      case 'math': push(piece.src, ['math']); break;
      case 'emoji': push(piece.alt, [styleOf(piece)]); break;
      default: {
        const own = styleOf(piece);
        styledRuns(piece.c, [...styles, own], index, out, [...around, (WRAPS as readonly string[]).includes(piece.t) ? own : `${own}\u0000${++pieceCount}`]);
      }
    }
  }
  return out;
}

/** Texts as runs of words, a line break between them. */
function textRuns(texts: Placed[]): Run[] {
  return texts.flatMap((item, index) => [...(index > 0 ? [{ v: '\n', style: '', text: -1 }] : []), ...styledRuns(item.text, [], index, [])]);
}

/** A text without words is no place of a quote. */
function worded(texts: Placed[]): Placed[] {
  return texts.filter(item => plainText(item.text) !== '');
}

/**
 * The texts of a message as a reading shows them, in the texts a quote counts: null when the two do not walk the same texts, as for a
 * block a reading shows another way.
 */
function shownTexts(read: ReturnType<typeof readRich>, texts: Array<{ words: string }>): Placed[] | null {
  // The blocks a reading renders: web addresses in their standard form, and what Telegram detected by itself as the words.
  const shown = read ? comparable(read.doc.blocks).flatMap((block, index) => worded(placedTexts([block])).map(item => ({ ...item, block: index }))) : [];
  if (shown.length !== texts.length) return null;
  return shown.every((item, index) => textRuns([item]).map(run => run.v).join('') === texts[index]!.words) ? shown : null;
}

/** The quote a request wrote, read as the Markdown of a reading: null when it is none the gateway reads. */
function markdownView(markdown: string): { view: View; shapes: string[] } | null {
  const parsed = (value: string): Block[] | null => { try { return parseRichMarkdown(value); } catch { return null; } };
  // A copy of the start of blocks a reading shows between ::: lines, also in a quote block, may leave out their closing lines.
  const open: string[] = [];
  for (const line of markdown.split('\n')) {
    const directive = /^((?:> ?)*):::(.*)$/.exec(line);
    if (directive && directive[2]!.trim() === '') open.pop();
    else if (directive) open.push(directive[1]!);
  }
  const blocks = parsed(markdown) ?? (open.length > 0 ? parsed(markdown + open.reverse().map(prefix => `\n${prefix}:::`).join('')) : null);
  if (!blocks) return null;
  // Web addresses are compared in their standard form, as a reading shows them.
  const texts = worded(placedTexts(comparable(blocks)));
  return { view: trimmedView(flattened(textRuns(texts))), shapes: texts.map(item => item.shape) };
}

/** Words copied from a reading without its escapes: a backslash before a marker is no part of the message. Null without one. */
function unescaped(part: string): { view: View; shapes: string[] } | null {
  const plain = part.replace(/\\([!-/:-@[-`{-~])/g, '$1');
  return plain === part ? null : { view: flattened([{ v: plain, style: '', text: 0 }]), shapes: ['paragraph'] };
}

/**
 * Every place a sequence stands in another, also where two places overlap, in time linear in both: the matcher of Knuth, Morris and
 * Pratt. A text of the same characters over and over holds a long quote in thousands of places. An empty sequence stands everywhere.
 */
function matches(text: ArrayLike<number>, part: ArrayLike<number>): number[] {
  if (part.length === 0) return Array.from({ length: text.length + 1 }, (_, index) => index);
  const found: number[] = [];
  const back = new Int32Array(part.length);
  for (let index = 1, size = 0; index < part.length; index++) {
    while (size > 0 && part[index] !== part[size]) size = back[size - 1]!;
    if (part[index] === part[size]) size++;
    back[index] = size;
  }
  for (let index = 0, size = 0; index < text.length; index++) {
    while (size > 0 && text[index] !== part[size]) size = back[size - 1]!;
    if (text[index] === part[size]) size++;
    if (size === part.length) { found.push(index + 1 - size); size = back[size - 1]!; }
  }
  return found;
}

/**
 * How many times a reading shows a copy of its Markdown in each of its parts, each run of whitespace in both as one line break or one
 * space. A copy that starts or ends amid a run of one marker, or starts amid the digits of a number, is no copy of that run, as
 * "*sync*" in "**sync**", "# Title" in "## Title" and "1. Install" in "11. Install"; a copy that starts with the marker of a block
 * starts a line of the reading, after the marks of the quote blocks it stands in.
 */
function shownParts(parts: string[], copied: string): number[] {
  const lined = (value: string): string => sanitizeText(value).replace(/\s+/g, gap => (/[\n\u2028\u2029]/.test(gap) ? '\n' : ' ')).trim();
  const copy = lined(copied);
  const counts = parts.map(() => 0);
  const starts: number[] = [];
  let reading = '';
  for (const part of parts) {
    if (starts.length > 0) reading += '\n';
    starts.push(reading.length);
    reading += lined(part);
  }
  const MARK = /[*_~=|^`#]/;
  const first = copy[0]!;
  const last = copy.at(-1)!;
  const block = /^(?:[-*+] |\d+[.)] |#{1,6} |> |::: )/.test(copy);
  let part = 0;
  for (const at of places(reading, copy)) {
    const before = reading[at - 1];
    if (before !== undefined && (MARK.test(first) ? before === first : /\p{N}/u.test(first) && /\p{N}/u.test(before))) continue;
    if (MARK.test(last) && reading[at + copy.length] === last) continue;
    if (block) {
      let back = at - 1;
      while (back >= 0 && (reading[back] === ' ' || reading[back] === '>')) back--;
      if (back >= 0 && reading[back] !== '\n') continue;
    }
    while (part + 1 < starts.length && starts[part + 1]! <= at) part++;
    counts[part]!++;
  }
  return counts;
}

/** Every place a text stands in another, also where two places overlap. */
function places(text: string, part: string): number[] {
  const units = (value: string): Uint16Array => Uint16Array.from({ length: value.length }, (_, index) => value.charCodeAt(index));
  return matches(units(text), units(part));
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
 * `occurrence` which of several equal places is meant (from 1); `at` instead takes the words as written at that offset, as approved,
 * for its notes alone: words that stand there no longer are refused, though not told why.
 * `from` and `total` say where the quote stands, in characters as a reader counts them.
 */
export function locateRichQuote(rich: unknown, id: number, wanted: string, occurrence: number | undefined, at?: number): { quote: RichQuote; notes: string[]; from: number; total: number } {
  const texts = quoteTexts(rich, id);
  if (texts.length === 0) invalid(`Message ${id} has no text to quote. Omit "quote".`);
  const text = texts.map(item => item.words).join('\n');
  const trimmed = wanted.trim();
  const notes = trimmed === wanted ? [] : ['Whitespace at the start or end of the quote was dropped.'];
  const reading = readRich(rich);
  const shown = shownTexts(reading, texts);
  const view = flattened(shown ? textRuns(shown) : [{ v: text, style: '', text: -1 }]);
  let part = sanitizeText(trimmed).replace(/\s+/g, ' ').trim();
  if (part === '') invalid('request_json.quote is the words to quote, not blank space.');
  const whole = boundaries(text);
  const placesOf = (found: number[], length: number): Array<{ offset: number; end: number }> => found.map(place => {
    let end = view.end[place + length - 1]!;
    // A character the reader does not see, such as a joiner after the last letter, belongs to the letter before it.
    while (end < text.length && !whole.has(end) && sanitizeText(String.fromCodePoint(text.codePointAt(end)!)) === '') end += String.fromCodePoint(text.codePointAt(end)!).length;
    return { offset: view.start[place]!, end };
  })
    // An emoji or a letter with its marks is one character to a reader: a place inside one is no place for a quote.
    .filter(place => whole.has(place.offset) && whole.has(place.end));
  const literal = places(view.clean, part);
  const written = placesOf(literal, part.length).filter(place => at === undefined || place.offset === at);
  // Words copied with the Markdown of a reading stand where the reading shows them so: the same words, with at least the formatting
  // the Markdown states (a style it leaves out may stand there), and a text the Markdown places (as a heading, an item of a list or a
  // cell of a table) starting a text of the message placed the same way. Where a reading shows the texts another way, a copy is read
  // only without its escapes.
  const markdown = at !== undefined ? null : shown ? markdownView(trimmed) : unescaped(part);
  const read = markdown && markdown.view.clean !== part && markdown.view.clean !== '' ? markdown.view : null;
  const near = read ? places(view.clean, read.clean) : [];
  // The formatting of each character as one number, so that the places formatted the same are found at once.
  const styles: string[] = [];
  const codes = new Map<string, number>();
  const coded = (list: string[]): Int32Array => Int32Array.from(list, style => {
    if (!codes.has(style)) { codes.set(style, styles.length); styles.push(style); }
    return codes.get(style)!;
  });
  const viewStyles = read ? coded(view.style) : new Int32Array(0);
  const readStyles = read ? coded(read.style) : new Int32Array(0);
  // The styles of each formatting, read once.
  const sets: Array<Set<string>> = [];
  const setOf = (code: number): Set<string> => (sets[code] ??= new Set(styles[code] ? JSON.parse(styles[code]) as string[] : []));
  const shapeOf = (index: number): string => markdown!.shapes[read!.text[index]!]!;
  // A text the copy places, and a line of a text the reading marks as its block: a line of a quote block shown with "> ", and a
  // line of a code block. A line that goes on an item of a list or a heading is no item or heading of its own.
  const LINED = /(?:^|\/)(?:quote\/paragraph|code)$/;
  const starts = read ? read.first.flatMap((first, index) => (first || (read.line[index] && LINED.test(shapeOf(index))) ? [index] : [])) : [];
  /** The kind of block of the text that starts at a character of the message, if a text or such a line starts there. */
  const ownAt = (index: number): string | null => {
    const shape = shown?.[view.text[index]!]?.shape;
    return shape !== undefined && (view.first[index] || (view.line[index] && LINED.test(shape))) ? shape : null;
  };
  // The formatting the copy states, in runs of one formatting each: whitespace between words does not end a run.
  const runs: Array<{ code: number; from: number; to: number }> = [];
  for (let index = 0; read && index < read.clean.length; index++) {
    const last = runs.at(-1);
    if (read.clean[index] === ' ') { if (last?.to === index) last.to++; continue; }
    const code = readStyles[index]!;
    if (read.style[index] === '') continue;
    if (last?.code === code && last.to === index) last.to++;
    else runs.push({ code, from: index, to: index + 1 });
  }
  // Whether the formatting a character of the message carries holds every style of a formatting the copy states.
  const known = new Map<number, boolean>();
  const covers = (held: number, code: number): boolean => {
    const key = held * 0x100000 + code;
    if (!known.has(key)) known.set(key, [...setOf(code)].every(style => setOf(held).has(style)));
    return known.get(key)!;
  };
  // For each formatting stated, how many characters of the message before each place do not carry it: counted once over the
  // message where the copy states it over more characters, at all places, than the message holds, and else at each place.
  const sizes = new Map<number, number>();
  for (const run of runs) sizes.set(run.code, (sizes.get(run.code) ?? 0) + run.to - run.from);
  const missing = new Map<number, Int32Array>();
  const lacking = (code: number): Int32Array => {
    let counts = missing.get(code);
    if (!counts) {
      counts = new Int32Array(view.clean.length + 1);
      for (let index = 0; index < view.clean.length; index++) counts[index + 1] = counts[index]! + (view.clean[index] !== ' ' && !covers(viewStyles[index]!, code) ? 1 : 0);
      missing.set(code, counts);
    }
    return counts;
  };
  const holds = (place: number, run: { code: number; from: number; to: number }): boolean => {
    if (near.length * sizes.get(run.code)! > view.clean.length) {
      const counts = lacking(run.code);
      return counts[place + run.to] === counts[place + run.from];
    }
    for (let index = place + run.from; index < place + run.to; index++) if (view.clean[index] !== ' ' && !covers(viewStyles[index]!, run.code)) return false;
    return true;
  };
  // The places formatted the same as the copy, and those where the texts and their lines start where the copy starts them, after its
  // first character: that one starts a text of the copy, though it may stand amid one. Each found once, when first asked for.
  let same: Set<number> | null = null;
  let aligned: Set<number> | null = null;
  const sameAt = (place: number): boolean => (same ??= new Set(matches(viewStyles, readStyles))).has(place);
  const startsOf = (of: View, from: number): Int32Array => Int32Array.from({ length: of.clean.length - from }, (_, index) => (of.first[from + index] || of.line[from + index] ? 1 : 0));
  const alignedAt = (place: number): boolean => (aligned ??= new Set(matches(startsOf(view, 0), startsOf(read!, 1)))).has(place + 1);
  /**
   * Whether a text of the copy stands where a text or a line of the message starts. A text copied with "> " is a line the reading
   * shows in a quote block, at any depth of the blocks in it: a paragraph so copied is a line of a text of words or code there, and
   * another text so copied is one placed the same way in the quote block.
   */
  const placed = (shape: string, at: number): boolean => {
    if (shape === 'paragraph') return true;
    if (!shape.startsWith('quote/')) {
      const own = ownAt(at);
      return own === shape || own?.endsWith(`/${shape}`) === true;
    }
    const inner = view.first[at] || view.line[at] ? shown?.[view.text[at]!]?.shape.match(/(?:^|\/)quote\/(.*)$/)?.[1] : undefined;
    if (inner === undefined) return false;
    const wanted = shape.slice('quote/'.length);
    if (wanted === 'paragraph') return /(?:^|\/)(?:paragraph|code|pullquote|footer)$/.test(inner);
    return (view.first[at] || LINED.test(shape)) && (inner === wanted || inner.endsWith(`/${wanted}`));
  };
  /** A place where the reading shows at least what the copy states. */
  const fits = (place: number): boolean => starts.every(index => placed(shapeOf(index), place + index)) && (sameAt(place) || runs.every(run => holds(place, run)));
  // A style the copy opens at its first character or closes at its last that goes on in the message past it, in the same text, over
  // whitespace that carries it as well: the reading shows its markers elsewhere, also over a line break. A formula and a custom emoji
  // go on in nothing.
  const aroundStyles = read ? coded(view.around) : new Int32Array(0);
  const goesOn = (inside: number, edge: number, step: -1 | 1, code: number): boolean => {
    const next = view.clean[edge] === ' ' ? edge + step : edge;
    // Another text shows its formatting again.
    if (next < 0 || next >= view.clean.length || view.first[step === 1 ? next : edge + 1]) return false;
    const at = setOf(aroundStyles[edge]!);
    const beyond = setOf(aroundStyles[next]!);
    return [...setOf(aroundStyles[inside]!)].some(style => style !== 'math' && !style.startsWith('emoji ') && setOf(code).has(style.split('\u0000')[0]!)
      && at.has(style) && beyond.has(style));
  };
  /** A place that fits where the reading may show the copy: texts and lines start where the copy starts them, and no style it opens or closes goes on past it. */
  const shownAt = (place: number): boolean => alignedAt(place) && !goesOn(place, place - 1, -1, readStyles[0]!)
    && !goesOn(place + read!.clean.length - 1, place + read!.clean.length, 1, readStyles[read!.clean.length - 1]!);
  // The reading tells which of the places that fit it shows as copied, block by block at the top: where it shows the copy in a block
  // as many times as places fit there and may show it, those places, and where it does not show it, none of them. A block where the
  // numbers differ,
  // or where places stand in a credit or caption, which a reading may show before other texts of its block, and in another kind of
  // text, does not tell which places it shows, and the copy is refused. Where the reading shows the copy in no block, as when its
  // Markdown is written another way, every place that fits counts; so does the one place where the words stand.
  const fitting = near.filter(fits);
  let chosen = fitting;
  if (shown && reading && written.length === 0 && fitting.length > 0 && near.length > 1) {
    const counts = shownParts(readingParts(reading.doc), trimmed);
    if (counts.some(count => count > 0)) {
      const blockOf = (place: number): number => shown[view.text[place]!]!.block!;
      const shapeAt = (place: number): string => shown[view.text[place]!]!.shape;
      const inBlock = new Map<number, number[]>();
      const lined = fitting.filter(shownAt);
      for (const place of lined) {
        const found = inBlock.get(blockOf(place));
        if (found) found.push(place);
        else inBlock.set(blockOf(place), [place]);
      }
      const unclear = counts.some((count, block) => {
        const found = inBlock.get(block) ?? [];
        return count > 0 && (count !== found.length
          || (found.some(place => / credit$|(?:^|\/)(?:caption|credit)$/.test(shapeAt(place))) && new Set(found.map(shapeAt)).size > 1));
      });
      if (unclear) {
        invalid(`The places where tg_get_message shows the quote in message ${id} cannot be told from the other places of its words. Quote the words alone, without Markdown, and pick the place with "quote_occurrence".`);
      }
      chosen = lined.filter(place => counts[blockOf(place)]! > 0);
    }
  }
  const shownSo = placesOf(chosen, read?.clean.length ?? 0);
  if (written.length > 0 && shownSo.length > 0) {
    invalid(`The quote reads two ways in message ${id}: its characters stand in one place and the Markdown tg_get_message shows in another. To quote the formatted words, write them without Markdown and pick the place with "quote_occurrence"; to quote the characters, copy them with the code marks or escapes tg_get_message shows around them.`);
  }
  if (written.length === 0 && shownSo.length > 0) {
    part = read!.clean;
    notes.push('The quote was read as the Markdown tg_get_message shows: its markers are no part of the quoted words.');
  }
  const candidates = written.length > 0 ? written : shownSo;
  if (candidates.length === 0) {
    if (literal.length > 0 || chosen.length > 0) invalid(`The quote splits a character of message ${id}, such as an emoji made of several parts. Quote whole characters.`);
    // Lower case of each character that keeps its length, so that a place in lower case is the same place.
    const caseless = (value: string): string => value.replace(/[^]/gu, character => (character.toLowerCase().length === character.length ? character.toLowerCase() : character));
    const lower = caseless(view.clean);
    // The same words in other upper and lower case, placed and formatted as the copy states.
    const caseFits = read !== null && places(lower, caseless(read.clean)).some(fits);
    const otherCase = caseFits || lower.includes(caseless(part));
    // A reading shows the credit of a quote on the ::: line before its words; a quote counts it after them. Said when the copy holds
    // the words of a credit.
    const words = (value: string): string => sanitizeText(value).replace(/\s+/g, ' ').trim();
    const credits = (shown ?? []).filter(item => item.shape.endsWith(' credit')).map(item => words(plainText(item.text))).filter(credit => credit !== '');
    const credited = credits.some(credit => places(part, credit).some(at => !WORD.test(part[at - 1] ?? '') && !WORD.test(part[at + credit.length] ?? ''))) ? ' A credit that a ::: line shows before the words of a quote stands after them in the message.' : '';
    // The reading shows a rich message in Markdown, whose markers are no part of its texts.
    invalid(`The quote is not a part of the texts of message ${id}. ${otherCase ? 'It differs from the text in upper and lower case.'
      : near.length > 0 ? 'Its words stand there, but tg_get_message shows them with other formatting or in another block: quote the words alone, without Markdown.'
        : 'Quote its words without the Markdown tg_get_message shows them in: no style markers (such as ** _ ~ ^ == ||), backslashes before characters, link targets, list markers, heading marks, table bars or labels in brackets, and a formula as its source.'}${otherCase ? '' : credited}`);
  }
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
