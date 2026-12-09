/**
 * Local compilation of message markup. The gateway parses the author's Markdown or HTML itself and
 * sends literal text with explicit entity ranges: Telegram's server-side parsers are bot-only, and a
 * locally compiled result can be previewed exactly before consent.
 *
 * Classic messages keep every line break of the source. Only inline markers, fenced code and quote
 * lines are markup; anything else is literal text.
 */
import { GatewayError } from '../core/errors.js';
import { validateUrl } from './linkEdit.js';
import { checkSpans, type Span } from './postEntities.js';

export type MarkupFormat = 'markdown' | 'html' | 'plain';

export interface Compiled {
  text: string;
  spans: Span[];
  /** Adjustments the compiler made that the preview has to disclose. */
  notes?: string[];
}

export type Attrs = {
  url?: string; user_id?: string; document_id?: string; language?: string; collapsed?: boolean; date?: number; flags?: Span['flags'];
  /** Rich messages only: the name of an anchor or of the anchor a link leads to, an e-mail address, a phone number, a formula. */
  name?: string; email?: string; phone?: string; source?: string;
  /** Rich messages only: what a button does and how it looks. */
  button?: ButtonTarget & { style: ButtonStyle | null };
};

/** The styles a button of a user account may have. Telegram keeps one of them; "link" is for the callback buttons of bots. */
export const BUTTON_STYLES = ['primary', 'danger', 'success'] as const;
export type ButtonStyle = typeof BUTTON_STYLES[number];
/** What a button of a user account does: open a web or tg:// address, open the profile of a user, or copy a text. */
export type ButtonTarget = { kind: 'url' | 'user' | 'copy'; value: string };
/** The most characters a button copies, as Telegram counts them (a character is a code point: an emoji counts once). */
export const COPY_TEXT_MAX = 256;
/** A character that shows: not a space, a control or an invisible format character such as U+200B. */
const VISIBLE = /[^\p{White_Space}\p{Cc}\p{Cf}]/u;
/** How a button is written after its label and target: {button} or {button primary}. */
const BUTTON_AT = /\{button(?:[ \t]+([^\s}]*))?[ \t]*\}/iy;
/** The start of what is meant as a button, made or not. */
const BUTTON_WORD = /\{[ \t]*button(?![\p{L}\p{N}_-])/iuy;
const NOT_A_BUTTON = 'A button is [label](target){button}, or {button primary}, {button danger} or {button success}, right after the parentheses of its target, '
  + 'which stands on one line. To write the words, escape the brace: \\{button}.';
const BUTTON_TARGETS = 'a button opens an http, https or tg:// address, the profile of a user (tg://user?id=...), or copies a text (copy:words)';

/**
 * What a button written with `target` does, or a refusal naming the place `index` in `source`. In Markdown the target says it:
 * copy:words copies, anything else is an address. JSON and HTML name the kind of the target apart, `copy` or `address`.
 */
export function buttonTarget(target: string, source: string, index: number, kind: 'copy' | 'address' | 'written' = 'written'): ButtonTarget {
  if (kind === 'copy' || (kind === 'written' && target.startsWith('copy:'))) {
    const text = kind === 'copy' ? target : target.slice('copy:'.length);
    const length = [...text].length;
    if (length === 0 || length > COPY_TEXT_MAX) fail(`A button copies 1 to ${COPY_TEXT_MAX} characters, not ${length}.`, source, index);
    if (/\p{Cs}/u.test(text)) fail('The text a button copies holds an unpaired UTF-16 surrogate.', source, index);
    if (!VISIBLE.test(text)) fail('A button copies words: these characters are all spaces or invisible.', source, index);
    if (/[\n\r]/.test(text)) fail('The words a button copies stand on one line.', source, index);
    return { kind: 'copy', value: text };
  }
  if (/^tg:\/\/user(?![\p{L}\p{N}._-])/iu.test(target)) {
    // The profile of a user, however its address is written: tg://user?id=123, also in capitals.
    const user = /^tg:\/\/user\/?\?([^#]*)$/i.exec(target);
    const id = user ? [...new URLSearchParams(user[1])].find(([key]) => key.toLowerCase() === 'id')?.[1] : undefined;
    if (!id || !/^[1-9]\d{0,18}$/.test(id)) fail('A button to the profile of a user needs the decimal ID of the user: tg://user?id=123.', source, index);
    return { kind: 'user', value: id };
  }
  try { validateUrl(target); } catch { fail(`Here ${BUTTON_TARGETS}, not "${target.slice(0, 80)}".`, source, index); }
  return { kind: 'url', value: target };
}

/** A style of a button by its name, or a refusal. */
export function buttonStyle(name: string | undefined, source: string, index: number): ButtonStyle | null {
  if (name === undefined || name === '') return null;
  const lower = name.toLowerCase();
  if (lower === 'link') fail('The style "link" is for the callback buttons of bots; the style of a button of a user account is primary, danger or success, or none.', source, index);
  if (!(BUTTON_STYLES as readonly string[]).includes(lower)) fail(`The style of a button is primary, danger or success, or none, not "${name}".`, source, index);
  return lower as ButtonStyle;
}

/**
 * A button of a rich message with its label: words and custom emoji only, which is what Telegram keeps on a button (it drops other
 * styles from a label, and the gateway does not let a preview show what would not be sent).
 */
export function buttonNode(target: ButtonTarget, style: ButtonStyle | null, label: Node[], source: string, index: number): Node {
  const stray = label.find(node => node.type !== 'text' && node.type !== 'custom_emoji');
  if (stray) fail('A button label holds words and custom emoji only: Telegram shows it without styles, links, mentions, dates or formulas.', source, index);
  if (!label.some(node => node.type === 'custom_emoji' || ('value' in node && VISIBLE.test(node.value)))) fail('A button needs a label: the words or custom emoji people tap, not only spaces or invisible characters.', source, index);
  return { type: 'button', attrs: { button: { ...target, style } }, children: label };
}
export type Node = { type: 'text'; value: string } | { type: string; attrs?: Attrs; children: Node[] };

/** A markup error, with the problem and its place in the text that was parsed: a caller that parsed a piece of a larger text names the place there. */
export class MarkupError extends GatewayError {
  constructor(readonly problem: string, readonly source: string, readonly index: number) {
    const before = source.slice(0, index);
    const line = before.split('\n').length;
    const column = index - (before.lastIndexOf('\n') + 1) + 1;
    super('INVALID_ARGUMENT', `Markup error at line ${line}, column ${column}: ${problem}`);
  }
}

function fail(message: string, source: string, index: number): never {
  throw new MarkupError(message, source, index);
}

const DATE_FLAGS: Record<string, NonNullable<Span['flags']>[number]> = {
  r: 'relative', t: 'shortTime', T: 'longTime', d: 'shortDate', D: 'longDate', w: 'dayOfWeek',
};
const DATE_LETTERS = Object.fromEntries(Object.entries(DATE_FLAGS).map(([letter, flag]) => [flag, letter]));

export function dateFlags(format: string | null, source: string, index: number): NonNullable<Span['flags']> {
  const flags: NonNullable<Span['flags']> = [];
  for (const letter of format ?? '') {
    const flag = DATE_FLAGS[letter];
    if (!flag || flags.includes(flag)) fail('date format accepts each of r, w, d, D, t, T once.', source, index);
    flags.push(flag);
  }
  return flags;
}

function decimalId(value: string | null, what: string, source: string, index: number): string {
  if (!value || !/^-?[1-9]\d{0,18}$/.test(value)) fail(`${what} needs a decimal ID.`, source, index);
  return value;
}

/** tg://user?id=, tg://emoji?id= and tg://time?unix=&format= carry entity attributes instead of a web address. */
function specialLink(url: string, image: boolean, source: string, index: number): { type: string; attrs: Attrs } | null {
  const match = /^tg:\/\/(user|emoji|time)\?(.*)$/i.exec(url);
  if (!match) return null;
  const params = new URLSearchParams(match[2]);
  const kind = match[1]!.toLowerCase();
  if (kind === 'user' && !image) return { type: 'mention_name', attrs: { user_id: decimalId(params.get('id'), 'A user mention', source, index) } };
  if (kind === 'emoji' && image) return { type: 'custom_emoji', attrs: { document_id: decimalId(params.get('id'), 'A custom emoji', source, index) } };
  if (kind === 'time' && image) {
    const unix = params.get('unix') ?? '';
    if (!/^-?\d{1,10}$/.test(unix)) fail('A date needs unix seconds.', source, index);
    return { type: 'formatted_date', attrs: { date: Number(unix), flags: dateFlags(params.get('format'), source, index) } };
  }
  return fail(image ? 'The image form accepts tg://emoji?id=... and tg://time?unix=... only.'
    : 'Write a custom emoji as ![glyph](tg://emoji?id=...) and a date as ![label](tg://time?unix=...).', source, index);
}

/** The name of an anchor in a rich message: letters, digits, "_" and "-". */
export const ANCHOR_NAME = /^[\p{L}\p{N}_-]{1,64}$/u;

/** Links that only a rich message has: to an anchor of the message, to an e-mail address and to a phone number. */
function richLink(url: string, source: string, index: number): { type: string; attrs: Attrs } | null {
  if (url.startsWith('#')) {
    const name = url.slice(1);
    if (!ANCHOR_NAME.test(name)) fail('A link to an anchor is [label](#name), with a name of 1 to 64 letters, digits, "_" or "-".', source, index);
    return { type: 'anchor_link', attrs: { name } };
  }
  const mail = /^mailto:(.*)$/i.exec(url);
  if (mail) {
    if (!/^[^\s@<>()]{1,64}@[^\s@<>()]{1,253}$/.test(mail[1]!)) fail('An e-mail link is [label](mailto:name@example.org).', source, index);
    return { type: 'email', attrs: { email: mail[1]! } };
  }
  const tel = /^tel:(.*)$/i.exec(url);
  if (tel) {
    if (!/^\+?[0-9][0-9 ()-]{2,30}$/.test(tel[1]!)) fail('A phone link is [label](tel:+15550100).', source, index);
    return { type: 'phone', attrs: { phone: tel[1]! } };
  }
  return null;
}

export function linkNode(url: string, image: boolean, children: Node[], source: string, index: number, rich = false): Node {
  const special = specialLink(url, image, source, index);
  if (special) return { ...special, children };
  if (image) {
    fail(!rich ? 'Images are not part of a text message. Remove the image or write a plain link.'
      : /^(?:as_[0-9a-f]{12}|https?:\/\/[^\s"]+)(?:\s+"[^]*")?$/i.test(url) ? 'A file of a rich message stands on a line of its own: ![caption](as_...) or ![caption](https://...), not inside other words.'
        : /^(?:as_[0-9a-f]{12}|https?:\/\/[^\s"]+)\s/i.test(url) ? 'After the ID or URL of a file comes only its credit, in quotes: ![caption](as_... "credit").'
        : 'An image of a rich message is a file on a line of its own: ![caption](as_...) with the ID tg-mcp upload printed, or ![caption](https://...) of a file the gateway downloads. For a web page, write a link.', source, index);
  }
  const own = rich ? richLink(url, source, index) : null;
  if (own) return { ...own, children };
  try { validateUrl(url); } catch { fail('A link needs an absolute http, https or tg URL without spaces.', source, index); }
  return { type: 'text_url', attrs: { url }, children };
}

// ---------- Markdown ----------

export const PUNCTUATION = /[!-/:-@[-`{-~]/;
export const WORD = /[\p{L}\p{N}]/u;
/** Characters that end a web address. */
const ADDRESS_STOP = /[\s<>]/;
const SCHEME_CHAR = /[a-z0-9+.-]/i;
const PATH_FIRST = /[a-z0-9._~-]/i;
export const PATH_CHAR = /[a-z0-9._~%@+-]/i;
/** Punctuation that ends a sentence or closes markup around an address rather than belonging to it. */
const ADDRESS_TAIL = new Set([...'*_~|.,;:!?)]}\'"']);

/** A run of an address found once: every later position inside it shares its end, its last "/" and its end without closing punctuation. */
interface AddressRun { from: number; stop: number; end: number; token: number; slash: number }
/**
 * What the scan of one text learned about its address runs. Inside the "/" segments of a path run, `word` is the last stretch of
 * path-start characters looked at, from `word[0]` to the first other character `word[1]`.
 */
export interface AddressMemo { web?: AddressRun; path?: AddressRun; word?: [number, number] }

/** End of "scheme://" or "www." at i, or -1. */
function schemeEnd(s: string, i: number): number {
  if (/^www\./i.test(s.slice(i, i + 4))) return i + 4;
  if (!/[a-z]/i.test(s[i] ?? '')) return -1;
  let j = i + 1;
  while (j < s.length && j - i - 1 < 32 && SCHEME_CHAR.test(s[j]!)) j++;
  const length = j - i - 1;
  return length >= 1 && length <= 31 && s.startsWith('://', j) ? j + 3 : -1;
}

/** End of an address from `from` to `end` without the punctuation that closes a sentence or markup after it. */
function tokenEnd(s: string, from: number, end: number): number {
  let at = end;
  while (at > from && ADDRESS_TAIL.has(s[at - 1]!)) at--;
  return at;
}

/**
 * A web address, a bare domain with a path, or a file path starting at i. Markers inside such a token are part of it:
 * https://example.org/__init__.py and src/__tests__/a.ts must arrive unchanged. `end` is where the match ends and `token` where the
 * address ends without closing punctuation; `web` tells a web address, which runs to a space, from a path, which runs over path
 * characters only; null when no address with a "/" starts at i. In a rich message a backslash ends an address, so an escaped marker
 * after one reads as escaped. Calls at increasing positions of one text with one memo take linear time in all.
 */
export function addressAt(s: string, i: number, memo: AddressMemo, rich = false): { end: number; token: number; web: boolean } | null {
  const scheme = schemeEnd(s, i);
  if (scheme > 0) {
    let web = memo.web;
    if (!web || i < web.from || i >= web.end) {
      let end = i;
      let slash = -1;
      while (end < s.length && !ADDRESS_STOP.test(s[end]!) && !(rich && s[end] === '\\')) { if (s[end] === '/') slash = end; end++; }
      web = memo.web = { from: i, stop: end, end, token: tokenEnd(s, i, end), slash };
    }
    // A scheme with nothing after it is no address; one with words after it is, though only one with a "/" is taken as written.
    if (web.end > scheme) return web.slash >= i ? { end: web.end, token: web.token, web: true } : null;
  }
  let path = memo.path;
  if (path && i >= path.stop && i < path.end) {
    // A start inside the "/" segments of a run reaches the same end when its first segment ends at one more "/" of the run.
    if (!PATH_FIRST.test(s[i]!)) return null;
    let word = memo.word;
    if (!word || i < word[0] || i > word[1]) {
      let stop = i;
      while (stop < path.end && PATH_FIRST.test(s[stop]!)) stop++;
      word = memo.word = [i, stop];
    }
    return word[1] < path.end && s[word[1]] === '/' ? { end: path.end, token: path.token, web: false } : null;
  }
  if (!path || i < path.from || i >= path.stop) {
    let stop = i;
    while (stop < s.length && PATH_FIRST.test(s[stop]!)) stop++;
    let end = stop;
    let slash = -1;
    while (stop > i && end < s.length && s[end] === '/') {
      slash = end++;
      while (end < s.length && PATH_CHAR.test(s[end]!)) end++;
    }
    path = memo.path = { from: i, stop, end, token: tokenEnd(s, i, end), slash };
    memo.word = undefined;
  }
  return path.slash >= 0 && path.stop > i ? { end: path.end, token: path.token, web: false } : null;
}

export function charBefore(s: string, i: number): string {
  if (i <= 0) return '';
  const low = s.charCodeAt(i - 1);
  return low >= 0xdc00 && low <= 0xdfff && i >= 2 ? s.slice(i - 2, i) : s[i - 1]!;
}
function charAfter(s: string, i: number): string {
  if (i >= s.length) return '';
  return String.fromCodePoint(s.codePointAt(i)!);
}

/** Marker characters and the styles of a single and a doubled marker. */
type Markers = Record<string, { one?: string; two: string; wordBound: boolean }>;
const MARKERS: Markers = {
  '*': { one: 'italic', two: 'bold', wordBound: false },
  '_': { one: 'italic', two: 'underline', wordBound: true },
  '~': { two: 'strike', wordBound: false },
  '|': { two: 'spoiler', wordBound: false },
};
/** A rich message also marks text: ==marked==. Like __, it never pairs inside a word, so a==b stays as written. */
const RICH_MARKERS: Markers = { ...MARKERS, '=': { two: 'marked', wordBound: true } };

interface Run { ch: string; at: number; length: number; open: boolean; close: boolean; boundBefore: boolean; boundAfter: boolean }
type Item = { node: Node } | { run: Run };
/** Facts about one scanned range that keep repeated failed lookups from rescanning it. */
interface Scan {
  start: number; unclosedTicks: Set<number>; lastLinkClose: number; lastParenClose: number; address: AddressMemo;
  /** The "]" that closes each "[" of the range, and the ")" that closes each "(", found in one pass each over the whole range. */
  closes?: Map<number, number>; parens?: Map<number, number>;
}

/**
 * The "]" that closes the "[" at `open`, skipping escaped characters, or -1. One pass from the start of the range serves every bracket:
 * whether a character is escaped depends only on the backslashes right before it, so this is the bracket a scan from `open` finds.
 */
function closeOf(s: string, open: number, end: number, scan: Scan): number {
  if (!scan.closes) {
    scan.closes = new Map();
    const stack: number[] = [];
    for (let j = scan.start; j < end; j++) {
      if (s[j] === '\\' && j + 1 < end) { j++; continue; }
      if (s[j] === '[') stack.push(j);
      else if (s[j] === ']' && stack.length) scan.closes.set(stack.pop()!, j);
    }
  }
  return scan.closes.get(open) ?? -1;
}

/** The ")" on the same line that closes the "(" at `open`, skipping escaped characters, or -1. */
function parenOf(s: string, open: number, end: number, scan: Scan): number {
  if (!scan.parens) {
    scan.parens = new Map();
    const stack: number[] = [];
    for (let j = scan.start; j < end; j++) {
      if (s[j] === '\\' && j + 1 < end) { j++; continue; }
      if (s[j] === '\n') stack.length = 0;
      else if (s[j] === '(') stack.push(j);
      else if (s[j] === ')' && stack.length) scan.parens.set(stack.pop()!, j);
    }
  }
  return scan.parens.get(open) ?? -1;
}

/** End of a backtick code span starting at `i`. */
function codeSpanEnd(s: string, i: number, end: number, scan: Scan): { content: [number, number]; next: number } | null {
  let ticks = 0;
  while (i + ticks < end && s[i + ticks] === '`') ticks++;
  // A failed search saw every later run, so no later span of the same width can close either.
  if (scan.unclosedTicks.has(ticks)) return null;
  for (let j = i + ticks; j < end; j++) {
    if (s[j] !== '`') continue;
    let run = 0;
    while (j + run < end && s[j + run] === '`') run++;
    if (run === ticks) return { content: [i + ticks, j], next: j + run };
    j += run - 1;
  }
  scan.unclosedTicks.add(ticks);
  return null;
}

/** `[label](target)` starting at the opening bracket. */
function bracketLink(s: string, open: number, end: number, scan: Scan): { label: [number, number]; url: string; target: string; next: number } | null {
  if (open >= scan.lastLinkClose) return null;
  const close = closeOf(s, open, end, scan);
  if (close < 0 || close + 1 >= end || s[close + 1] !== '(' || close >= scan.lastParenClose) return null;
  const paren = parenOf(s, close + 1, end, scan);
  if (paren < 0) return null;
  // The words a button copies keep the spaces at their end: only a web address is trimmed.
  const target = s.slice(close + 2, paren).trimStart().replace(/\\([!-/:-@[-`{-~])/g, '$1');
  return { label: [open + 1, close], url: target.trimEnd(), target, next: paren + 1 };
}

/**
 * What a rich message writes in the parentheses of a file: its asset ID or its URL, then perhaps its credit in quotes. An http URL
 * is taken here too, so that the reader can say a file is downloaded only over https.
 */
const FILE_TARGET = /^[ \t]*(as_[0-9a-f]{12}|[Hh][Tt][Tt][Pp][Ss]?:\/\/[^\s"]+)(?:[ \t]+"(.*)")?[ \t]*$/;

/**
 * A line of a rich message that is one file and nothing else, ![caption](as_... "credit") or ![caption](https://... "credit"): the
 * asset ID or URL, and where the caption and the credit are written in the line. Null for any other line. The credit runs to the
 * last quote, so quotes inside it need no escape.
 */
export function fileLine(s: string): { asset: string; caption: [number, number]; credit: [number, number] | null } | null {
  const start = s.length - s.trimStart().length;
  const end = s.trimEnd().length;
  if (!s.startsWith('![', start)) return null;
  const scan: Scan = { start, unclosedTicks: new Set(), lastLinkClose: lastAt(s, '](', start, end), lastParenClose: lastAt(s, ')', start, end), address: {} };
  const link = bracketLink(s, start + 1, end, scan);
  if (!link || link.next !== end) return null;
  const from = link.label[1] + 2;
  const target = s.slice(from, end - 1);
  const found = FILE_TARGET.exec(target);
  if (!found) return null;
  return { asset: found[1]!.replace(/\\([!-/:-@[-`{-~])/g, '$1'), caption: link.label, credit: found[2] === undefined ? null : [from + target.indexOf('"') + 1, from + target.lastIndexOf('"')] };
}

/** `[label]{#name}` starting at the opening bracket (rich messages only). */
function bracketAnchor(s: string, open: number, end: number, scan: Scan): { label: [number, number]; name: string; next: number } | null {
  const close = closeOf(s, open, end, scan);
  if (close < 0 || s[close + 1] !== '{' || s[close + 2] !== '#') return null;
  ANCHOR_AT.lastIndex = close + 1;
  const anchor = ANCHOR_AT.exec(s);
  return anchor && close + 1 + anchor[0].length <= end ? { label: [open + 1, close], name: anchor[1]!, next: close + 1 + anchor[0].length } : null;
}

/** How many marker characters one pairing consumes: 2 for the doubled style, 1 for italic, 0 for no pairing. */
function pairing(opener: Run, closer: Run, markers: Markers): number {
  const marker = markers[opener.ch]!;
  // A word-bound marker never pairs inside a word: snake_case stays literal.
  const bounded = opener.boundBefore && closer.boundAfter;
  if (opener.length >= 2 && closer.length >= 2 && (!marker.wordBound || bounded)) return 2;
  // A single star pairs only at word edges, so 5*6 and 7*8 keeps its stars.
  return marker.one && opener.length >= 1 && closer.length >= 1 && bounded ? 1 : 0;
}

function literal(items: Item[]): Node[] {
  const out: Node[] = [];
  for (const item of items) {
    const node: Node = 'node' in item ? item.node : { type: 'text', value: item.run.ch.repeat(Math.max(0, item.run.length)) };
    const last = out[out.length - 1];
    if (node.type === 'text' && last?.type === 'text') (last as { value: string }).value += (node as { value: string }).value;
    else if (node.type !== 'text' || (node as { value: string }).value) out.push(node);
  }
  return out;
}

function hasText(nodes: Node[]): boolean {
  return nodes.some(node => (node.type === 'text' ? (node as { value: string }).value.trim() !== '' : hasText((node as { children: Node[] }).children)));
}

/**
 * A run of text written between `open` at `i` and the same single character later on the line, with no whitespace inside:
 * H~2~O and x^2^ (rich messages only). A doubled character is not such a marker.
 */
function tightSpan(s: string, i: number, end: number, ch: string): number {
  if (s[i + 1] === ch || (i > 0 && s[i - 1] === ch)) return -1;
  for (let j = i + 1; j < end; j++) {
    if (s[j] === '\\' && j + 1 < end && s[j + 1] !== '\n') { j++; continue; }
    if (/\s/.test(s[j]!)) return -1;
    if (s[j] === ch) return j > i + 1 && s[j + 1] !== ch ? j : -1;
  }
  return -1;
}

/**
 * Inline math $...$ (rich messages only), as Pandoc reads it: the opening $ is followed by a non-space, the closing one follows
 * a non-space and is not followed by a digit, so "$5 and $10" stays as written. The formula is taken as written; \$ is a dollar sign in it.
 */
function mathSpan(s: string, i: number, end: number): number {
  if (s[i + 1] === '$' || i + 1 >= end || /\s/.test(s[i + 1]!)) return -1;
  for (let j = i + 1; j < end; j++) {
    if (s[j] === '\n') return -1;
    if (s[j] === '\\') { j++; continue; }
    if (s[j] === '$') return !/\s/.test(s[j - 1]!) && !/[0-9]/.test(s[j + 1] ?? '') ? j : -1;
  }
  return -1;
}

const ANCHOR_AT = /\{#([\p{L}\p{N}_-]{1,64})\}/uy;

/** Where `what` last starts and ends inside [start, end), or -1. Unlike lastIndexOf it never looks before `start`. */
function lastAt(s: string, what: string, start: number, end: number): number {
  for (let at = end - what.length; at >= start; at--) if (s.startsWith(what, at)) return at;
  return -1;
}

/**
 * How deep links, marks and anchors may nest inside each other: far beyond any real text, short of the stack. A classic message
 * caps links only, as it always did; a rich message caps all of them, since reading and showing it goes down each level.
 */
export const MAX_INLINE_NESTING = 64;
const tooDeep = `Links and marks are nested more than ${MAX_INLINE_NESTING} levels deep here.`;
/** Telegram moves a style around a button onto its label, and drops it there: a button stands in the text itself. */
export const BUTTON_INSIDE = 'A button stands in the text itself, not inside bold, italic, a link or other formatting: write it outside them.';

/** How many inline nodes of a rich message enclose its deepest text, the node itself included; text and nodes not listed have none. */
const LEVELS = new WeakMap<Node, number>();
/** `node` with `children` inside, refused at `at` when that nests deeper than a rich message may. */
function nested(node: Node, children: Node[], rich: boolean, s: string, at: number): Node {
  if (!rich) return node;
  if (node.type !== 'button' && children.some(child => child.type === 'button')) fail(BUTTON_INSIDE, s, at);
  let deepest = 0;
  for (const child of children) deepest = Math.max(deepest, LEVELS.get(child) ?? 0);
  if (deepest >= MAX_INLINE_NESTING) fail(tooDeep, s, at);
  LEVELS.set(node, deepest + 1);
  return node;
}

/**
 * Inline Markdown of a classic message, or with `rich` the larger inline set of a rich message. Inside ~sub~ and ^sup^, which hold no
 * bare whitespace, `tight` reads a backslash before a space as that space, as Pandoc does: ~in\ water~.
 */
export function markdownInline(s: string, start: number, end: number, rich = false, depth = 0, tight = false): Node[] {
  if (depth > MAX_INLINE_NESTING) fail(tooDeep, s, start);
  const markers = rich ? RICH_MARKERS : MARKERS;
  const items: Item[] = [];
  const scan: Scan = { start, unclosedTicks: new Set(), lastLinkClose: lastAt(s, '](', start, end), lastParenClose: lastAt(s, ')', start, end), address: {} };
  let text = '';
  const flush = () => { if (text) { items.push({ node: { type: 'text', value: text } }); text = ''; } };
  let i = start;
  while (i < end) {
    const ch = s[i]!;
    if (ch === '\\' && i + 1 < end && (PUNCTUATION.test(s[i + 1]!) || (tight && s[i + 1] !== '\n' && /\s/.test(s[i + 1]!)))) { text += s[i + 1]; i += 2; continue; }
    if (rich && (ch === '~' || ch === '^')) {
      const close = tightSpan(s, i, end, ch);
      if (close > 0) {
        flush();
        const children = markdownInline(s, i + 1, close, rich, depth + 1, true);
        items.push({ node: nested({ type: ch === '~' ? 'sub' : 'sup', children }, children, rich, s, i) });
        i = close + 1;
        continue;
      }
      if (ch === '^') { text += ch; i++; continue; }
    }
    if (rich && ch === '$') {
      const close = mathSpan(s, i, end);
      if (close > 0) {
        flush();
        items.push({ node: nested({ type: 'math', attrs: { source: s.slice(i + 1, close) }, children: [] }, [], rich, s, i) });
        i = close + 1;
        continue;
      }
    }
    // Words that look like a button where none is made are a mistake of its syntax, never words to send as they are.
    if (rich && ch === '{') {
      BUTTON_WORD.lastIndex = i;
      if (BUTTON_WORD.test(s)) fail(NOT_A_BUTTON, s, i);
    }
    if (rich && ch === '{' && s[i + 1] === '#') {
      ANCHOR_AT.lastIndex = i;
      const anchor = ANCHOR_AT.exec(s);
      if (anchor && i + anchor[0].length <= end) {
        flush();
        items.push({ node: nested({ type: 'anchor', attrs: { name: anchor[1]! }, children: [] }, [], rich, s, i) });
        i += anchor[0].length;
        continue;
      }
      fail('An anchor is {#name}, with a name of 1 to 64 letters, digits, "_" or "-". Write \\{ for a literal brace.', s, i);
    }
    if (ch === '`') {
      const code = codeSpanEnd(s, i, end, scan);
      if (code && code.content[1] > code.content[0]) {
        flush();
        items.push({ node: nested({ type: 'code', children: [{ type: 'text', value: s.slice(...code.content) }] }, [], rich, s, i) });
        i = code.next;
        continue;
      }
      // An unclosed run is literal as a whole: its tail must not be tried again as a shorter opener.
      while (i < end && s[i] === '`') { text += '`'; i++; }
      continue;
    }
    const image = ch === '!' && s[i + 1] === '[';
    if (ch === '[' || image) {
      const link = bracketLink(s, image ? i + 1 : i, end, scan);
      if (link) {
        const label = markdownInline(s, link.label[0], link.label[1], rich, depth + 1, tight);
        BUTTON_AT.lastIndex = link.next;
        const button = !image ? BUTTON_AT.exec(s) : null;
        if (button && link.next + button[0].length <= end) {
          if (!rich) fail('A button stands only in a rich message ("kind":"rich"), not here: Telegram drops the buttons a user account puts under any other message. To write the words, escape the brace: \\{button}.', s, i);
          flush();
          items.push({ node: nested(buttonNode(buttonTarget(link.url.startsWith('copy:') ? link.target : link.url, s, i), buttonStyle(button[1], s, link.next), label, s, i), label, rich, s, i) });
          i = link.next + button[0].length;
          continue;
        }
        if (!hasText(label)) fail('A link needs a visible label between the brackets.', s, i);
        flush();
        items.push({ node: nested(linkNode(link.url, image, label, s, i, rich), label, rich, s, i) });
        i = link.next;
        continue;
      }
      // [words]{#name} names a place of a rich message by the words written there.
      const named = rich && !image ? bracketAnchor(s, i, end, scan) : null;
      if (named) {
        flush();
        const children = markdownInline(s, named.label[0], named.label[1], rich, depth + 1, tight);
        items.push({ node: nested({ type: 'anchor', attrs: { name: named.name }, children }, children, rich, s, i) });
        i = named.next;
        continue;
      }
    }
    if (WORD.test(ch) && !WORD.test(i > start ? charBefore(s, i) : '')) {
      const address = addressAt(s, i, scan.address, rich);
      if (address && address.end <= end) { text += s.slice(i, address.token); i = address.token; continue; }
    }
    if (Object.hasOwn(markers, ch)) {
      let length = 1;
      while (i + length < end && s[i + length] === ch) length++;
      const before = i > start ? charBefore(s, i) : '';
      const after = i + length < end ? charAfter(s, i + length) : '';
      // A lone ~ or | is ordinary punctuation, and four or more markers in a row are a separator.
      const usable = length <= 3 && (length >= 2 || markers[ch]!.one !== undefined);
      if (usable) {
        flush();
        items.push({ run: { ch, at: i, length, open: after !== '' && !/\s/.test(after), close: before !== '' && !/\s/.test(before),
          boundBefore: !WORD.test(before), boundAfter: !WORD.test(after) } });
        i += length;
        continue;
      }
      text += ch.repeat(length);
      i += length;
      continue;
    }
    text += ch;
    i++;
  }
  flush();

  // Items are resolved on a stack, so a pairing only touches what lies above its opener.
  // For each kind of closer, `floors` holds the stack index below which no opener can match: failed searches are not repeated.
  const out: Item[] = [];
  const floors = new Map<string, number>();
  for (const item of items) {
    if (!('run' in item) || !item.run.close) { out.push(item); continue; }
    const closer = item.run;
    while (closer.length > 0) {
      const kind = closer.ch + (closer.length >= 2 ? '2' : '1') + (closer.boundAfter ? 'b' : 'u');
      const floor = floors.get(kind) ?? 0;
      let found = -1;
      let use = 0;
      for (let o = out.length - 1; o >= floor && found < 0; o--) {
        const candidate = out[o]!;
        if (!('run' in candidate) || !candidate.run.open || candidate.run.length <= 0 || candidate.run.ch !== closer.ch) continue;
        use = pairing(candidate.run, closer, markers);
        if (use) found = o;
      }
      if (found < 0) { floors.set(kind, out.length); break; }
      const opener = (out[found] as { run: Run }).run;
      const marker = markers[closer.ch]!;
      const inner = out.splice(found + 1);
      opener.length -= use;
      closer.length -= use;
      if (opener.length === 0) out.pop();
      const children = literal(inner);
      out.push({ node: nested({ type: use === 2 ? marker.two : marker.one!, children }, children, rich, s, opener.at) });
      // Everything above the opener collapsed into one node: floors that pointed there move onto it.
      for (const [key, index] of floors) if (index > found) floors.set(key, out.length - 1);
    }
    // A closer with markers left may still open or stay literal; a used-up one is gone.
    if (closer.length > 0) out.push(item);
  }
  return literal(out);
}

/** An opening fence: optional language, then anything without a backtick. */
const FENCE = /^```[ \t]*([A-Za-z0-9_+#.-]{0,32})(?:[ \t][^`]*)?$/;

function parseMarkdown(source: string): Node[] {
  const lines = source.split('\n');
  const out: Node[] = [];
  const offsets: number[] = [];
  let at = 0;
  for (const line of lines) { offsets.push(at); at += line.length + 1; }
  let plain: string[] = [];
  let first = true;
  const separate = () => { if (!first) out.push({ type: 'text', value: '\n' }); first = false; };
  const flushPlain = () => {
    if (!plain.length) return;
    separate();
    const run = plain.join('\n');
    out.push(...markdownInline(run, 0, run.length));
    plain = [];
  };
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]!;
    const fence = FENCE.exec(line);
    if (fence) {
      let close = n + 1;
      while (close < lines.length && lines[close]!.trimEnd() !== '```') close++;
      if (close >= lines.length) fail('This code fence is never closed. End it with a line containing only ```.', source, offsets[n]!);
      flushPlain();
      separate();
      out.push({ type: 'pre', attrs: { language: fence[1] ?? '' }, children: [{ type: 'text', value: lines.slice(n + 1, close).join('\n') }] });
      n = close;
      continue;
    }
    if (line.startsWith('>')) {
      const body: string[] = [];
      while (n < lines.length && lines[n]!.startsWith('>')) { body.push(lines[n]!.slice(1).replace(/^ /, '')); n++; }
      n--;
      const collapsed = /^\[!collapsed\]\s*$/i.test(body[0] ?? '');
      if (collapsed) body.shift();
      flushPlain();
      separate();
      const run = body.join('\n');
      out.push({ type: 'blockquote', attrs: { collapsed }, children: markdownInline(run, 0, run.length) });
      continue;
    }
    plain.push(line);
  }
  flushPlain();
  return out;
}

// ---------- HTML ----------

const HTML_ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: String.fromCharCode(0xa0) };

function decodeEntities(value: string, source: string, index: number): string {
  return value.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] !== '#') {
      const known = HTML_ENTITIES[name.toLowerCase()];
      return known ?? fail(`Unknown entity ${whole}. Use &lt; &gt; &amp; &quot; or a numeric reference.`, source, index);
    }
    const code = name[1]!.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    if (!(code > 0 && code <= 0x10ffff) || (code >= 0xd800 && code <= 0xdfff)) fail(`Invalid character reference ${whole}.`, source, index);
    return String.fromCodePoint(code);
  });
}

const HTML_TAGS: Record<string, { type: string; attrs: string[] }> = {
  b: { type: 'bold', attrs: [] }, strong: { type: 'bold', attrs: [] },
  i: { type: 'italic', attrs: [] }, em: { type: 'italic', attrs: [] },
  u: { type: 'underline', attrs: [] }, ins: { type: 'underline', attrs: [] },
  s: { type: 'strike', attrs: [] }, strike: { type: 'strike', attrs: [] }, del: { type: 'strike', attrs: [] },
  'tg-spoiler': { type: 'spoiler', attrs: [] }, span: { type: 'spoiler', attrs: ['class'] },
  a: { type: 'text_url', attrs: ['href'] }, code: { type: 'code', attrs: ['class'] }, pre: { type: 'pre', attrs: ['language'] },
  blockquote: { type: 'blockquote', attrs: ['expandable'] },
  'tg-emoji': { type: 'custom_emoji', attrs: ['emoji-id'] }, 'tg-time': { type: 'formatted_date', attrs: ['unix', 'format'] },
};

function parseAttributes(raw: string, allowed: string[], source: string, index: number): Map<string, string> {
  const found = new Map<string, string>();
  const pattern = /\s+([a-zA-Z][a-zA-Z0-9-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gy;
  let consumed = 0;
  for (let m = pattern.exec(raw); m; m = pattern.exec(raw)) {
    const name = m[1]!.toLowerCase();
    if (!allowed.includes(name) || found.has(name)) fail(`Unexpected attribute "${name}".`, source, index);
    found.set(name, decodeEntities(m[2] ?? m[3] ?? m[4] ?? '', source, index));
    consumed = pattern.lastIndex;
  }
  if (raw.slice(consumed).trim() !== '') fail('Malformed tag attributes.', source, index);
  return found;
}

function parseHtml(source: string): Node[] {
  const root: Node[] = [];
  const stack: Array<{ tag: string; node: Extract<Node, { children: Node[] }>; index: number }> = [];
  const sink = () => (stack.length ? stack[stack.length - 1]!.node.children : root);
  const tagPattern = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^<>"']|"[^"]*"|'[^']*')*?)(\/?)>/y;
  let i = 0;
  let text = '';
  const flush = (index: number) => { if (text) { sink().push({ type: 'text', value: decodeEntities(text, source, index) }); text = ''; } };
  while (i < source.length) {
    if (source[i] !== '<') { text += source[i]; i++; continue; }
    tagPattern.lastIndex = i;
    const m = tagPattern.exec(source);
    if (!m) fail('A literal "<" must be written as &lt;.', source, i);
    const [whole, closing, rawName, rawAttrs] = m;
    const name = rawName!.toLowerCase();
    flush(i);
    if (name === 'br' && !closing) { sink().push({ type: 'text', value: '\n' }); i += whole.length; continue; }
    const spec = HTML_TAGS[name];
    if (!spec) fail(`Unsupported tag <${name}>. Allowed: b, i, u, s, tg-spoiler, a, code, pre, blockquote, tg-emoji, tg-time, br.`, source, i);
    if (closing) {
      const top = stack.pop();
      if (!top || top.tag !== name || rawAttrs!.trim() !== '') fail(`Unexpected </${name}>${top ? `: <${top.tag}> is still open` : ''}.`, source, i);
      i += whole.length;
      continue;
    }
    const attrs = parseAttributes(rawAttrs!, spec.attrs, source, i);
    let node: Extract<Node, { children: Node[] }>;
    if (name === 'a') {
      const linked = linkNode(attrs.get('href') ?? fail('<a> needs href.', source, i), false, [], source, i);
      node = linked as typeof node;
    } else if (name === 'span') {
      if (attrs.get('class') !== 'tg-spoiler') fail('<span> is accepted only as <span class="tg-spoiler">.', source, i);
      node = { type: 'spoiler', children: [] };
    } else if (name === 'code') {
      const language = /^language-([A-Za-z0-9_+#.-]{1,32})$/.exec(attrs.get('class') ?? '');
      const parent = stack[stack.length - 1];
      const opensPre = parent?.tag === 'pre' && parent.node.children.length === 0;
      if (attrs.has('class') && (!language || !opensPre)) fail('class="language-..." belongs to a <code> directly inside <pre>.', source, i);
      if (opensPre) {
        // <pre><code> is one preformatted block, with an optional language.
        if (language) parent.node.attrs = { language: language[1] };
        stack.push({ tag: name, node: parent.node, index: i });
        i += whole.length;
        continue;
      }
      node = { type: 'code', children: [] };
    } else if (name === 'pre') {
      const language = attrs.get('language') ?? '';
      if (!/^[A-Za-z0-9_+#.-]{0,32}$/.test(language)) fail('Invalid pre language.', source, i);
      node = { type: 'pre', attrs: { language }, children: [] };
    } else if (name === 'blockquote') {
      node = { type: 'blockquote', attrs: { collapsed: attrs.has('expandable') }, children: [] };
    } else if (name === 'tg-emoji') {
      node = { type: 'custom_emoji', attrs: { document_id: decimalId(attrs.get('emoji-id') ?? null, 'A custom emoji', source, i) }, children: [] };
    } else if (name === 'tg-time') {
      const unix = attrs.get('unix') ?? '';
      if (!/^-?\d{1,10}$/.test(unix)) fail('<tg-time> needs unix seconds.', source, i);
      node = { type: 'formatted_date', attrs: { date: Number(unix), flags: dateFlags(attrs.get('format') ?? null, source, i) }, children: [] };
    } else {
      node = { type: spec.type, children: [] };
    }
    sink().push(node);
    stack.push({ tag: name, node, index: i });
    i += whole.length;
  }
  flush(i);
  if (stack.length) fail(`<${stack[stack.length - 1]!.tag}> is never closed.`, source, stack[stack.length - 1]!.index);
  return root;
}

// ---------- flattening and rendering ----------

const NEEDS_LABEL: Record<string, string> = {
  text_url: 'A link needs a visible label', mention_name: 'A mention needs a visible label',
  custom_emoji: 'A custom emoji needs its fallback glyph as the label', formatted_date: 'A date needs a visible label',
};

function flatten(nodes: Node[]): Compiled {
  let text = '';
  const spans: Span[] = [];
  const walk = (list: Node[]) => {
    for (const node of list) {
      if (node.type === 'text') { text += (node as { value: string }).value; continue; }
      const start = text.length;
      walk((node as { children: Node[] }).children);
      const attrs = (node as { attrs?: Attrs }).attrs ?? {};
      if (Object.hasOwn(NEEDS_LABEL, node.type) && text.slice(start).trim() === '') {
        throw new GatewayError('INVALID_ARGUMENT', `Markup error: ${NEEDS_LABEL[node.type]}${attrs.url ? ` (${attrs.url})` : ''}.`);
      }
      spans.push({ type: node.type, offset: start, length: text.length - start,
        ...(node.type === 'text_url' ? { url: attrs.url } : {}), ...(node.type === 'pre' ? { language: attrs.language ?? '' } : {}),
        ...(node.type === 'blockquote' ? { collapsed: !!attrs.collapsed } : {}), ...(node.type === 'mention_name' ? { user_id: attrs.user_id } : {}),
        ...(node.type === 'custom_emoji' ? { document_id: attrs.document_id } : {}),
        ...(node.type === 'formatted_date' ? { date: attrs.date, flags: attrs.flags ?? [] } : {}) });
    }
  };
  walk(nodes);
  return { text, spans };
}

const STYLES = new Set(['bold', 'italic', 'underline', 'strike', 'spoiler']);
const LITERAL = new Set(['code', 'pre']);
/** Telegram keeps the leading whitespace of code and quotes: it is indentation, not padding. */
const KEEPS_INDENT = new Set(['code', 'pre', 'blockquote']);
/** Outermost first for equal ranges: a quote contains styles, and code is always innermost. */
const rank = (type: string): number => (type === 'blockquote' ? 0 : LITERAL.has(type) ? 2 : 1);
const byNesting = (a: Span, b: Span): number => a.offset - b.offset || b.length - a.length || rank(a.type) - rank(b.type)
  // Equal ranges of equal rank get one canonical order, so the same formatting always has the same form.
  || (a.type < b.type ? -1 : a.type > b.type ? 1 : 0);

/**
 * Telegram does not combine code with another style. A style written around or inside code is
 * cut to the text outside it, as Telegram's own apps do; a link around code cannot be expressed at all.
 */
function separateCode(spans: Span[], notes: string[]): Span[] {
  // Code ranges never overlap each other, so sorted by offset they can be searched by position.
  const code = spans.filter(s => LITERAL.has(s.type)).sort((x, y) => x.offset - y.offset);
  if (!code.length) return spans;
  const firstEndingAfter = (position: number): number => {
    let low = 0;
    let high = code.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (code[middle]!.offset + code[middle]!.length > position) high = middle; else low = middle + 1;
    }
    return low;
  };
  const out: Span[] = [];
  let cut = false;
  for (const span of spans) {
    if (span.type === 'blockquote' || LITERAL.has(span.type)) { out.push(span); continue; }
    const end = span.offset + span.length;
    const inside: Span[] = [];
    for (let i = firstEndingAfter(span.offset); i < code.length && code[i]!.offset < end; i++) inside.push(code[i]!);
    if (!inside.length) { out.push(span); continue; }
    if (!STYLES.has(span.type)) {
      throw new GatewayError('INVALID_ARGUMENT', 'Markup error: a link, mention, emoji or date cannot contain code. Put the code outside its label.');
    }
    cut = true;
    let at = span.offset;
    for (const c of inside) {
      if (c.offset > at) out.push({ ...span, offset: at, length: c.offset - at });
      at = Math.max(at, c.offset + c.length);
    }
    if (at < end) out.push({ ...span, offset: at, length: end - at });
  }
  if (cut) notes.push('Bold, italic and similar styles do not apply inside code, so they were limited to the text around it.');
  return out;
}

/**
 * Telegram drops whitespace at the edges of a message and of styled ranges. Apply the same rule
 * locally so the preview equals the delivered message. Code and quotes keep their indentation, and a
 * custom emoji always covers its exact glyph.
 */
export function normalizeCompiled(input: Compiled): Compiled {
  const notes = [...(input.notes ?? [])];
  const lead = input.text.length - input.text.trimStart().length;
  const text = input.text.trim();
  const spans: Span[] = [];
  for (const span of separateCode(input.spans, notes)) {
    let start = Math.max(0, span.offset - lead);
    let end = Math.min(text.length, span.offset + span.length - lead);
    if (span.type !== 'custom_emoji') {
      while (!KEEPS_INDENT.has(span.type) && start < end && /\s/.test(text[start]!)) start++;
      while (end > start && /\s/.test(text[end - 1]!)) end--;
    }
    if (end > start) spans.push({ ...span, offset: start, length: end - start });
  }
  // Parents before their children, as Telegram orders nested entities.
  spans.sort(byNesting);
  // A style repeated inside itself adds nothing: **a **b** c** is one bold range.
  // Ranges are nested and in order, so only the ranges still open at a position can contain the next one.
  const kept: Span[] = [];
  const open: Span[] = [];
  for (const span of spans) {
    while (open.length && open[open.length - 1]!.offset + open[open.length - 1]!.length <= span.offset) open.pop();
    const repeated = STYLES.has(span.type) && open.some(outer => outer.type === span.type && outer.offset + outer.length >= span.offset + span.length);
    if (repeated) continue;
    kept.push(span);
    open.push(span);
  }
  return notes.length ? { text, spans: kept, notes } : { text, spans: kept };
}

/** Compile markup into literal text and ranges that Telegram accepts: properly nested and on character boundaries. */
export function compileMarkup(source: string, format: Exclude<MarkupFormat, 'plain'>): Compiled {
  const compiled = normalizeCompiled(flatten(format === 'html' ? parseHtml(source) : parseMarkdown(source)));
  checkSpans(compiled.text, compiled.spans);
  return compiled;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>]/g, ch => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;'));
}
function attribute(value: string): string {
  return escapeHtml(value).replace(/"/g, '&quot;');
}

function tagsOf(span: Span): [string, string] {
  switch (span.type) {
    case 'bold': return ['<b>', '</b>'];
    case 'italic': return ['<i>', '</i>'];
    case 'underline': return ['<u>', '</u>'];
    case 'strike': return ['<s>', '</s>'];
    case 'spoiler': return ['<tg-spoiler>', '</tg-spoiler>'];
    case 'code': return ['<code>', '</code>'];
    case 'pre': return span.language ? [`<pre><code class="language-${attribute(span.language)}">`, '</code></pre>'] : ['<pre>', '</pre>'];
    case 'blockquote': return [span.collapsed ? '<blockquote expandable>' : '<blockquote>', '</blockquote>'];
    case 'text_url': return [`<a href="${attribute(span.url ?? '')}">`, '</a>'];
    case 'mention_name': return [`<a href="tg://user?id=${span.user_id}">`, '</a>'];
    case 'custom_emoji': return [`<tg-emoji emoji-id="${span.document_id}">`, '</tg-emoji>'];
    case 'formatted_date': {
      const format = (span.flags ?? []).map(flag => DATE_LETTERS[flag]).join('');
      return [`<tg-time unix="${span.date}"${format ? ` format="${format}"` : ''}>`, '</tg-time>'];
    }
    default: return ['', ''];
  }
}

/**
 * Canonical HTML of literal text and properly nested ranges. Its output is valid `format="html"`
 * input that compiles back to the same text and ranges.
 */
export function renderHtml(text: string, spans: Span[]): string {
  const ordered = [...spans].sort(byNesting);
  let out = '';
  let at = 0;
  const open: Array<{ end: number; close: string }> = [];
  const emit = (to: number) => { out += escapeHtml(text.slice(at, to)); at = to; };
  const closeUntil = (position: number) => {
    while (open.length && open[open.length - 1]!.end <= position) {
      const top = open.pop()!;
      emit(top.end);
      out += top.close;
    }
  };
  for (const span of ordered) {
    closeUntil(span.offset);
    emit(span.offset);
    const [start, close] = tagsOf(span);
    out += start;
    open.push({ end: span.offset + span.length, close });
  }
  closeUntil(text.length);
  emit(text.length);
  return out;
}
