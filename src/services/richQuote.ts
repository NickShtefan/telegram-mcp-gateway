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
import { canonicalText, comparable, DATE_FLAGS, listValues, MAX_BLOCK_NESTING, plainText, readRich, readText, stableJson, type Block, type Inline, type Wrap } from './richMessage.js';
import { linkNode, MAX_INLINE_NESTING, WORD } from './sendMarkup.js';
import { QUOTE_OCCURRENCE_MAX } from './sendPayload.js';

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

/** A run of words with the formatting a reading shows around them, and the text they belong to: -1 between texts. */
interface Run { v: string; style: string; text: number }

/**
 * Texts as the read tools show them, with the place of each of their characters, and their whitespace as one space each run: the
 * Markdown of a rich message shows blocks apart by empty lines, and the words of a quote may run across them. Each character keeps
 * the formatting it is shown with (none for whitespace, which Markdown shows either way), the text it belongs to, and whether it is
 * the first that text or a line of it shows.
 */
interface View { clean: string; start: number[]; end: number[]; style: string[]; text: number[]; first: boolean[]; line: boolean[] }

function flattened(runs: Run[]): View {
  const view: View = { clean: '', start: [], end: [], style: [], text: [], first: [], line: [] };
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
        if (!visible && space) continue;
        space = !visible;
        view.clean += visible ? kept[index] : ' ';
        view.style.push(visible ? run.style : '');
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

/** A view without the whitespace at its ends. */
function trimmedView(view: View): View {
  const from = view.clean.length - view.clean.trimStart().length;
  const to = view.clean.trimEnd().length;
  return Object.fromEntries(Object.entries(view).map(([key, value]) => [key, (value as string | unknown[]).slice(from, to)])) as unknown as View;
}

/** A text of blocks: where it stands, such as an item of a numbered list or a cell of a table, and its words. */
interface Placed {
  shape: string; text: Inline[];
  /** A caption or a credit a reading shows before the other texts of its block, though a quote counts it after them. */
  late?: true;
}

/**
 * The texts of blocks in the order a quote counts them, each with where it stands: the same walk for a message as a reading shows it
 * and for the Markdown a request `copied` from that reading.
 */
function placedTexts(blocks: Block[], copied = false): Placed[] {
  const out: Placed[] = [];
  const text = (shape: string, inline: Inline[], late = false): void => { out.push({ shape, text: inline, ...(late ? { late: true as const } : {}) }); };
  const walk = (list: Block[], at: string): void => { for (const block of list) one(block, at); };
  const one = (block: Block, at: string): void => {
    switch (block.t) {
      case 'heading': text(`${at}h${block.level}`, block.text); return;
      case 'paragraph': case 'footer': text(at + block.t, block.text); return;
      // A code block shows its characters as they are: where it stands tells it from other words.
      case 'code': text(`${at}code`, [{ t: 'text', v: block.text }]); return;
      case 'math': text(`${at}math`, [{ t: 'math', src: block.src }]); return;
      case 'list': {
        const values = listValues(block);
        block.items.forEach((item, index) => {
          // A copy states the number of the first item of each list it holds: Markdown numbers the next ones on from it, though a copy
          // may run from a list into another, so they stand for any number.
          const marker = block.ordered ? `${item.type ?? block.ordered} ${item.label ?? (copied && index > 0 ? '*' : values[index])}` : '-';
          walk(item.blocks, `${at}item ${marker}${item.checked === undefined ? '' : item.checked ? ' [x]' : ' [ ]'}/`);
        });
        return;
      }
      case 'quote': walk(block.blocks, `${at}quote/`); text(`${at}quote credit`, block.credit, true); return;
      case 'pullquote': text(`${at}pullquote`, block.text); text(`${at}pullquote credit`, block.credit, true); return;
      case 'details': text(`${at}details title`, block.title); walk(block.blocks, `${at}details/`); return;
      case 'table': text(`${at}table caption`, block.caption); for (const row of block.rows) for (const cell of row) text(`${at}cell`, cell.text ?? []); return;
      case 'file': case 'map': text(`${at}caption`, block.caption); text(`${at}credit`, block.credit); return;
      case 'media': {
        const items = block.items ?? [];
        walk(items, `${at}${block.what}/`); text(`${at}caption`, block.caption, items.length > 0); text(`${at}credit`, block.credit, items.length > 0);
        return;
      }
      case 'gallery': walk(block.items, `${at}${block.layout}/`); text(`${at}caption`, block.caption, true); text(`${at}credit`, block.credit, true); return;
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
    // A button is the same where it does the same: its kind, its target (a web address in its standard form) and its style.
    case 'button': return `button ${piece.kind} ${piece.kind === 'url' && /^https?:\/\//i.test(piece.value) && URL.canParse(piece.value) ? new URL(piece.value).href : piece.value} ${piece.style ?? ''}`;
    case 'other': return piece.what;
    default: return piece.t;
  }
}

/** The words of a text in runs, each with the formatting around it. */
function styledRuns(text: Inline[], styles: string[], index: number, out: Run[]): Run[] {
  // A list of styles, written so that no address it holds is taken for two styles; no style at all is written as nothing.
  const style = (more: string[]): string => (more.length ? JSON.stringify([...new Set(more)].sort()) : '');
  for (const piece of text) {
    switch (piece.t) {
      case 'text': out.push({ v: piece.v, style: style(styles), text: index }); break;
      // What Telegram found in the words by itself is shown as the words.
      case 'auto': styledRuns(piece.c, styles, index, out); break;
      // Code is shown as its characters, without the formatting inside it.
      case 'code': out.push({ v: plainText(piece.c), style: style([...styles, 'code']), text: index }); break;
      case 'math': out.push({ v: piece.src, style: style([...styles, 'math']), text: index }); break;
      case 'emoji': out.push({ v: piece.alt, style: style([...styles, styleOf(piece)]), text: index }); break;
      default: styledRuns(piece.c, [...styles, styleOf(piece)], index, out);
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
  const shown = read ? worded(placedTexts(comparable(read.doc.blocks))) : [];
  if (shown.length !== texts.length) return null;
  return shown.every((item, index) => textRuns([item]).map(run => run.v).join('') === texts[index]!.words) ? shown : null;
}

/** A copy without the blank lines around it, and its lines without the indentation of its first: a copy keeps how its blocks nest. */
function dedented(copy: string): string {
  const lines = copy.split('\n');
  while (lines.length > 1 && lines[0]!.trim() === '') lines.shift();
  while (lines.length > 1 && lines.at(-1)!.trim() === '') lines.pop();
  const lead = (line: string): number => /^[ \t]*/.exec(line)![0].length;
  const indent = lead(lines[0]!);
  return lines.map(line => line.slice(Math.min(indent, lead(line)))).join('\n').trimEnd();
}

/** The marks of blocks around the words of a line: quote marks, list markers and the spaces between them. */
const CONTAINER = /^(?:[ \t]*>|[ \t]*(?:[-*+]|\d{1,9}[.)])(?=[ \t])|[ \t]+)*/;

/**
 * A copy of a reading closed as the reading closes its blocks: a copy may cut a block a reading shows between lines of its own. A
 * ::: line that closes a block opened before the copy is left out, and a ::: block the copy opens is closed at its end. So is a code
 * block it opens with a language, or on its first line with words right after the fence. A first fence without a language right
 * after words closes a code block opened before the copy: one is opened at its start. Also whether the copy opens a code block on its
 * first line, starts inside one, and closes one on its last line.
 */
function closedCopy(copy: string): { text: string; opens: boolean; cuts: boolean; closes: boolean } {
  const out: string[] = [];
  const open: string[] = [];
  let fence: { closer: RegExp; line: string; sure: boolean; first: boolean; lines: number } | null = null;
  let fences = 0;
  let opener: string | null = null;
  let opens = false;
  let closes = false;
  // The words of the last line, without the marks of its blocks.
  let words = '';
  const blank = (line: string): boolean => /^[\s>]*$/.test(line);
  for (const line of copy.split('\n')) {
    if (!blank(line)) closes = false;
    // A line inside a block keeps its quote marks, and spaces for the rest of the marks of the line that opened it.
    const lead = CONTAINER.exec(line)![0];
    const under = lead.replace(/[^>]/g, ' ');
    const rest = line.slice(lead.length);
    const after = words;
    words = rest;
    if (fence) {
      out.push(line);
      const inner = line.slice(/^(?:[ \t]*>)*[ \t]*/.exec(line)![0].length);
      // A fence a reading closes is followed by an empty line, a ::: line or an item of a list.
      if (fence.lines++ === 0 && fence.first) fence.sure ||= inner !== '' && !/^(?::{3,}|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/.test(inner);
      if (fence.closer.test(inner)) { fence = null; closes = true; }
      continue;
    }
    const code = /^(`{3,}|~{3,})[ \t]*([^\s`]*)(.*)$/.exec(rest);
    if (code && !(code[1]!.startsWith('`') && code[3]!.includes('`'))) {
      // A reading opens a code block after an empty line, a ::: line or a list marker, never right after words.
      if (fences++ === 0 && code[2] === '' && lead === under && after.trim() !== '') {
        opener = under + code[1];
        closes = true;
        out.push(line);
        continue;
      }
      const first = out.every(blank);
      fence = { closer: new RegExp(`^${code[1]![0] === '`' ? '`' : '~'}{${code[1]!.length},}[ \\t]*$`), line: under + code[1], sure: code[2] !== '', first, lines: 0 };
      opens ||= first;
      out.push(line);
      continue;
    }
    if (/^:{3,}[ \t]*[A-Za-z]/.test(rest)) open.push(`${under}:::`);
    else if (/^:{3,}[ \t]*$/.test(rest)) {
      if (open.length === 0) continue;
      open.pop();
    }
    out.push(line);
  }
  // Another fence without a language may close a code block opened before the copy: it is left as it is.
  if (fence?.sure) out.push(fence.line);
  return { text: [...(opener === null ? [] : [opener]), ...out, ...open.reverse()].join('\n'), opens, cuts: opener !== null, closes };
}

/** A copy read as Markdown: its words, where its texts stand, how it cuts code blocks, and the marks of a block it starts with. */
interface Copy { view: View; shapes: string[]; opens: boolean; cuts: boolean; closes: boolean; marks: string }

/** The quote a request wrote, read as the Markdown of a reading: null when it is none the gateway reads. */
function markdownView(markdown: string): Copy | null {
  const lines = dedented(markdown);
  const copy = closedCopy(lines);
  let blocks: Block[];
  try { blocks = parseRichMarkdown(copy.text); } catch { return null; }
  // Web addresses are compared in their standard form, as a reading shows them.
  const texts = worded(placedTexts(comparable(blocks), true));
  const shapes = texts.map(item => item.shape);
  // Quote marks, a list marker with its box, and heading marks before the words of the first line, with its spaces as one each.
  const marks = shapes[0] === 'paragraph' ? '' : (/^(?:>[ \t]?|(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)*(?:#{1,6}[ \t]+)?/.exec(lines)![0]).replace(/[ \t]+/g, ' ');
  return { view: trimmedView(flattened(textRuns(texts))), shapes, opens: copy.opens, cuts: copy.cuts, closes: copy.closes, marks };
}

/** Words copied from a reading without its escapes: a backslash before a marker is no part of the message. Null without one. */
function unescaped(part: string): Copy | null {
  const plain = part.replace(/\\([!-/:-@[-`{-~])/g, '$1');
  return plain === part ? null : { view: flattened([{ v: plain, style: '', text: 0 }]), shapes: ['paragraph'], opens: false, cuts: false, closes: false, marks: '' };
}

/**
 * Every place a sequence stands in another, also where two places overlap, in time linear in both: the matcher of Knuth, Morris and
 * Pratt. A text of the same characters over and over holds a long quote in thousands of places.
 */
function matches(text: ArrayLike<number>, part: ArrayLike<number>): number[] {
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
  const part = sanitizeText(trimmed).replace(/\s+/g, ' ').trim();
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
  const markdown = at !== undefined ? null : shown ? markdownView(wanted) : unescaped(part);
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
  /**
   * Whether a text of the copy may stand where a text or a line of the message starts, as a test made once for each kind of text. A
   * text copied with "> " is a line the reading shows in a quote block, at any depth of the blocks in it: a paragraph so copied is a
   * line of any text there, and another text so copied is one placed the same way in the quote block.
   */
  const placer = (shape: string): ((at: number) => boolean) => {
    if (shape === 'paragraph') return () => true;
    const quoted = shape.startsWith('quote/');
    const wanted = quoted ? shape.slice('quote/'.length) : shape;
    // An item whose number the copy does not state is an item of any number.
    const test = new RegExp(`(?:^|/)${wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/(item \S+) \\\*/g, '$1 .+?')}$`);
    if (!quoted) return at => test.test(ownAt(at) ?? '');
    return at => {
      const inner = view.first[at] || view.line[at] ? shown?.[view.text[at]!]?.shape.match(/(?:^|\/)quote\/(.*)$/)?.[1] : undefined;
      if (inner === undefined) return false;
      return wanted === 'paragraph' || ((view.first[at] || LINED.test(shape)) && test.test(inner));
    };
  };
  // Where each kind of text the copy places may start in the message, found once for each kind: a copy of many lines stands in many
  // places.
  const startable = new Map<string, Uint8Array>();
  const placedAt = (shape: string, at: number): boolean => {
    let found = startable.get(shape);
    if (!found) {
      const test = placer(shape);
      found = Uint8Array.from({ length: view.clean.length }, (_, index) => (test(index) ? 1 : 0));
      startable.set(shape, found);
    }
    return found[at] === 1;
  };
  // A text or a line the copy starts after its first character starts one in the message too: a copy breaks no words apart.
  const breaks = read ? read.first.flatMap((first, index) => (index > 0 && (first || read.line[index]) ? [index] : [])) : [];
  const size = read?.clean.length ?? 0;
  // A copy that opens a code block on its first line starts where a text of the message starts, and one that closes it on its last
  // line ends where a text ends.
  const bounded = (place: number): boolean => (!markdown!.opens || view.first[place] === true)
    && (!markdown!.closes || place + size >= view.clean.length || view.first[place + size + 1] === true);
  /** A place where the reading shows at least what the copy states, with its first text placed anywhere when `loose`. */
  const fits = (place: number, loose = false): boolean => bounded(place) && starts.every(index => (loose && index === 0) || placedAt(shapeOf(index), place + index))
    && breaks.every(index => view.first[place + index] || view.line[place + index]) && runs.every(run => holds(place, run));
  // A copy as faithful as the reading fits where it was copied from. It may leave out a style around its words or the marks of their
  // block, so a place that fits elsewhere may be the one: where more than one place fits, the copy does not tell which, and only its
  // words do, with quote_occurrence.
  // A copy that starts inside a code block does not say where it starts.
  const fitting = near.filter(place => fits(place, markdown!.cuts));
  // The marks of a block a copy starts with may be words in the middle of a line, as in "Step 1. Install": copied from there, they are
  // words of the quote. They stand right before the words, in the same text and without formatting; at the start of a line a reading
  // shows them escaped.
  const marks = markdown?.marks ?? '';
  const marked = marks === '' ? [] : near.filter(place => place >= marks.length && view.clean.startsWith(marks, place - marks.length)
    && !view.line[place - marks.length]
    && Array.from({ length: marks.length }, (_, step) => place - marks.length + step)
      .every(index => view.text[index] === -1 || (view.text[index] === view.text[place] && view.style[index] === ''))
    && fits(place, true));
  const markedPlaces = placesOf(marked.map(place => place - marks.length), marks.length + size);
  const shownSo = [...placesOf(fitting, size), ...markedPlaces].sort((one, other) => one.offset - other.offset);
  if (written.length > 0 && shownSo.length > 0) {
    invalid(`The quote reads two ways in message ${id}: its characters stand in one place and the Markdown tg_get_message shows in another. To quote the formatted words, write them without Markdown and pick the place with "quote_occurrence"; to quote the characters, copy them with the code marks or escapes tg_get_message shows around them.`);
  }
  // Where each text starts in the joined texts, and how many texts before each a reading shows before the texts a quote counts first.
  const begins: number[] = [];
  texts.reduce((unit, item) => { begins.push(unit); return unit + item.words.length + 1; }, 0);
  const late = new Int32Array(texts.length + 1);
  texts.forEach((_, index) => { late[index + 1] = late[index]! + (shown?.[index]?.late ? 1 : 0); });
  /** The text a unit of the joined texts belongs to. */
  const textAt = (unit: number): number => {
    let low = 0;
    for (let high = begins.length - 1; low < high;) {
      const middle = (low + high + 1) >> 1;
      if (begins[middle]! <= unit) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  /** How to count places a reading shows another way: those that run across texts, and those that take a caption or a credit. */
  const counted = (found: Array<{ offset: number; end: number }>): string => {
    const across: number[] = [];
    let captioned = false;
    found.forEach((place, index) => {
      const first = textAt(place.offset);
      const last = textAt(place.end - 1);
      if (first !== last) across.push(index + 1);
      captioned ||= late[last + 1]! > late[first]!;
    });
    const named = across.length > 5 ? `${across.slice(0, 5).join(', ')} and ${across.length - 5} more` : across.length > 1 ? `${across.slice(0, -1).join(', ')} and ${across.at(-1)}` : `${across[0]}`;
    return (across.length > 0 ? ` Of them, number${across.length > 1 ? 's' : ''} ${named} ${across.length > 1 ? 'run' : 'runs'} across texts, as from one item of a list into the next.` : '')
      + (captioned ? ' They are counted in the order of the texts, where a caption or a credit follows the other texts of its block.' : '');
  };
  if (written.length === 0 && shownSo.length > 1) {
    const all = placesOf(near, size);
    invalid(`The quote stands in ${shownSo.length} places of message ${id} with the formatting it shows, and its Markdown does not tell which one it was copied from. Quote more words, or quote the words alone, without Markdown, and add "quote_occurrence" (1 to ${Math.min(all.length, QUOTE_OCCURRENCE_MAX)}): they stand ${all.length} times.${counted(all)}`);
  }
  if (written.length === 0 && shownSo.length > 0) {
    notes.push(markedPlaces.length > 0 ? `The quote was read as the Markdown tg_get_message shows: "${marks.trim()}" before its words stands in the message and is quoted, and its other markers are no part of the quoted words.`
      : 'The quote was read as the Markdown tg_get_message shows: its markers are no part of the quoted words.');
  }
  const candidates = written.length > 0 ? written : shownSo;
  if (candidates.length === 0) {
    if (literal.length > 0 || fitting.length > 0 || marked.length > 0) invalid(`The quote splits a character of message ${id}, such as an emoji made of several parts. Quote whole characters.`);
    // Lower case of each character that keeps its length, so that a place in lower case is the same place.
    const caseless = (value: string): string => value.replace(/[^]/gu, character => (character.toLowerCase().length === character.length ? character.toLowerCase() : character));
    const lower = caseless(view.clean);
    // The same words in other upper and lower case, placed and formatted as the copy states.
    const caseFits = read !== null && places(lower, caseless(read.clean)).some(place => fits(place));
    const otherCase = caseFits || lower.includes(caseless(part));
    // A reading shows the credit of a quote on the ::: line before its words; a quote counts it after them. Said when the copy holds
    // the words of a credit.
    const words = (value: string): string => sanitizeText(value).replace(/\s+/g, ' ').trim();
    const credits = (shown ?? []).filter(item => item.shape.endsWith(' credit')).map(item => words(plainText(item.text))).filter(credit => credit !== '');
    const credited = credits.some(credit => places(part, credit).some(at => !WORD.test(part[at - 1] ?? '') && !WORD.test(part[at + credit.length] ?? ''))) ? ' A credit that a ::: line shows before the words of a quote stands after them in the message.' : '';
    // The reading shows a rich message in Markdown, whose markers are no part of its texts.
    invalid(`The quote is not a part of the texts of message ${id}. ${otherCase ? 'It differs from the text in upper and lower case.'
      : near.length > 0 ? 'Its words stand there, but tg_get_message shows them with other formatting or in another block: quote the words alone, without Markdown.'
        : 'Quote its words without the Markdown tg_get_message shows them in: no style markers (such as ** _ ~ ^ == ||), backslashes before characters, link targets, list markers, heading marks, ::: lines, code fences, table bars or labels in brackets, and a formula as its source.'}${otherCase ? '' : credited}`);
  }
  if (occurrence === undefined && candidates.length > 1) {
    invalid(`The quote stands ${candidates.length} times in message ${id}. Add "quote_occurrence" (1 to ${Math.min(candidates.length, QUOTE_OCCURRENCE_MAX)}) to pick one, or quote more words.${counted(candidates)}`);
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
