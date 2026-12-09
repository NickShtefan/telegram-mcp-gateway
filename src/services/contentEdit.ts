import { sha256Hex } from '../core/crypto.js';
import { GatewayError } from '../core/errors.js';
import { isCaption, semanticFields, validateUrl, type PostEditState, type PostTarget } from './linkEdit.js';
import { boundaries, checkSpans, coverageEntities, describeEntity, entityOf, invalid, isAutomatic, isStyle, parseSpans, type Span, type Style } from './postEntities.js';

export const CONTENT_EDIT = 'edit_content';
export const contentOps = ['replace_range', 'add_format', 'remove_format', 'replace_content', 'clear_caption', 'replace_visible_url'] as const;
export type ContentOp = typeof contentOps[number];
export interface ContentArgs {
  op: ContentOp;
  find?: string; replacement?: string; selector?: string; occurrence?: number; style?: Style; entities_json?: string;
  old_url?: string; new_url?: string; all?: boolean;
}
export interface ContentPlan extends PostTarget {
  version: 3 | 4; op: ContentOp; telegramUserId: string; revision: string;
  value: string; spans: Span[]; expected: ReturnType<typeof semanticFields>;
}

const allowed: Record<ContentOp, string[]> = {
  replace_range: ['find', 'replacement', 'selector', 'occurrence'], add_format: ['find', 'style', 'selector', 'occurrence'],
  remove_format: ['find', 'style', 'selector', 'occurrence'], replace_content: ['replacement', 'entities_json'], clear_caption: [],
  replace_visible_url: ['old_url', 'new_url', 'selector', 'occurrence', 'all'],
};

function validateArgs(a: ContentArgs) {
  for (const [key, v] of Object.entries(a)) {
    if (key !== 'op' && v !== undefined && !allowed[a.op].includes(key)) invalid(key + ' is not valid for ' + a.op + '.');
  }
  if (a.op === 'replace_range' || a.op === 'replace_content') {
    if (a.replacement === undefined || /\p{Cs}/u.test(a.replacement)) invalid('Supply replacement as well-formed Unicode.');
  }
  if (a.op === 'replace_range' || a.op === 'add_format' || a.op === 'remove_format') {
    if (!a.find) invalid('Supply an exact nonempty find string.');
  }
  if ((a.op === 'add_format' || a.op === 'remove_format') && !a.style) invalid('Supply the formatting style.');
  if (a.op === 'replace_content' && a.entities_json === undefined) invalid('Supply entities_json, including [] to explicitly strip all entities.');
  if (a.occurrence !== undefined && (a.selector !== undefined || a.all)) invalid('Use only one occurrence selection method.');
  if (a.op === 'replace_visible_url') {
    if (!a.old_url || !a.new_url) invalid('Supply old_url and new_url.');
    if (a.all && a.selector !== undefined) invalid('Choose one selector or all matches.');
    validateUrl(a.new_url);
  }
}

interface Range { start: number; end: number }
function occurrences(value: string, spans: Span[], a: ContentArgs): Range[] {
  if (a.op === 'replace_visible_url') {
    return spans.filter(s => s.type === 'url' && value.slice(s.offset, s.offset + s.length) === a.old_url)
      .map(s => ({ start: s.offset, end: s.offset + s.length })).sort((x, y) => x.start - y.start);
  }
  const needle = a.find!;
  const points = boundaries(value);
  const hits: Range[] = [];
  for (let i = value.indexOf(needle); i >= 0; i = value.indexOf(needle, i + 1)) {
    if (points.has(i) && points.has(i + needle.length)) hits.push({ start: i, end: i + needle.length });
  }
  return hits;
}

/** Compare lexical context on each side of a server-generated entity. Punctuation can join URL paths.
 * Phone and bank-card entities can also extend through spaces and number separators.
 */
function tokenEdges(value: string, span: Span) {
  const left = value.slice(0, span.offset);
  const right = value.slice(span.offset + span.length);
  const numeric = span.type === 'phone' || span.type === 'bank_card';
  const edges = {
    left: (numeric ? /[0-9 ()+.\t-]*$/u : /[^ \t\r\n]*$/u).exec(left)![0],
    right: (numeric ? /^[0-9 ()+.\t-]*/u : /^[^ \t\r\n]*/u).exec(right)![0],
  };
  if (numeric && !edges.left.trim()) edges.left = '';
  if (numeric && !edges.right.trim()) edges.right = '';
  return edges;
}

function unsafeBoundary(type: string): never {
  return invalid('The edit could change the detected boundary of a visible ' + type +
    '. Separate the token with whitespace or explicitly replace the full content and its complete entities.');
}

function checkPatchedBoundary(before: string, after: string, prior: Span, next: Span) {
  if (!isAutomatic(prior.type)) return;
  const source = tokenEdges(before, prior);
  const result = tokenEdges(after, next);
  if ((result.left && result.left !== source.left) || (result.right && result.right !== source.right)) unsafeBoundary(prior.type);
}

function checkReplacementBoundaries(before: string, original: Span[], after: string, spans: Span[]) {
  const signature = (value: string, span: Span) => JSON.stringify([
    span.type, value.slice(span.offset, span.offset + span.length), tokenEdges(value, span),
  ]);
  const source = original.filter(s => isAutomatic(s.type));
  const known = new Set(source.map(s => signature(before, s)));
  for (const s of spans.filter(s => isAutomatic(s.type))) {
    const edge = tokenEdges(after, s);
    if ((edge.left || edge.right) && !known.has(signature(after, s))) unsafeBoundary(s.type);
  }
  // Dropping the span from the input does not stop Telegram autolinking surviving text.
  // Require an explicit destination/range (or explicit literal code) for retained tokens.
  const explicit = spans.filter(s => isAutomatic(s.type) || ['text_url', 'pre', 'code', 'mention_name'].includes(s.type));
  for (const token of new Set(source.map(s => before.slice(s.offset, s.offset + s.length)))) {
    if (!token) continue;
    for (let start = after.indexOf(token); start !== -1; start = after.indexOf(token, start + token.length)) {
      if (!explicit.some(s => s.offset <= start && s.offset + s.length >= start + token.length)) {
        invalid('An existing automatic token is still visible. Describe its complete entity in entities_json or remove the token from the replacement.');
      }
    }
  }
}

function patchRange(before: string, after: string, spans: Span[], r: Range, replacement: string, visible: boolean): Span[] {
  const delta = replacement.length - (r.end - r.start);
  return spans.flatMap(s => {
    const end = s.offset + s.length;
    if (end <= r.start || s.offset >= r.end) {
      const next = s.offset >= r.end && delta ? { ...s, offset: s.offset + delta } : s;
      checkPatchedBoundary(before, after, s, next);
      return [next];
    }
    if (s.offset > r.start || end < r.end) invalid('The edit crosses an entity boundary. Narrow find or explicitly replace the complete content.');
    if (!isStyle(s.type) && s.type !== 'text_url' && !(visible && s.type === 'url' && s.offset === r.start && end === r.end)) {
      invalid('Changing text inside ' + s.type + ' requires an explicit entity replacement.');
    }
    return s.length + delta ? [{ ...s, length: s.length + delta }] : [];
  });
}

function formatRange(value: string, spans: Span[], r: Range, style: Style, add: boolean): Span[] {
  const overlaps = (s: Span) => s.type === style && s.offset < r.end && s.offset + s.length > r.start;
  if (add) {
    if (spans.some(s => overlaps(s) && s.offset <= r.start && s.offset + s.length >= r.end)) return spans;
    if (spans.some(overlaps)) invalid('The requested style already partially overlaps this range.');
    return [...spans, { type: style, offset: r.start, length: r.end - r.start }];
  }
  return spans.flatMap(s => {
    if (!overlaps(s)) return [s];
    const parts = [];
    if (s.offset < r.start) {
      const length = value.slice(s.offset, r.start).trimEnd().length;
      if (length) parts.push({ ...s, length });
    }
    if (s.offset + s.length > r.end) parts.push({ ...s, offset: r.end, length: s.offset + s.length - r.end });
    return parts;
  });
}

const graphemeSplitter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const KEEPS_INDENT = new Set(['code', 'pre', 'blockquote', 'custom_emoji']);
/**
 * Limits of the comparison: tokens added or taken away between two texts, pairs of tokens in one changed run, pairs of letters of a
 * word. Past them a part is taken as changed whole, and a span it touches keeps the older plain edit.
 */
const TOKEN_EDITS = 1_500;
const RUN_CELLS = 40_000;
const WORD_CELLS = 10_000;

/**
 * Whether a grapheme is a letter of a word: a letter, digit or underscore with the marks on it, or a mark alone, which combines with
 * the letter before it. An emoji form, such as a keycap or a sign with its emoji selector, is none.
 */
function wordy(grapheme: string): boolean {
  return /^[\p{L}\p{N}_\p{M}]/u.test(grapheme) && !/[\uFE0F\u20E3]/u.test(grapheme);
}
/** Scripts written without spaces: each of their letters is a word of its own here, joining no other. */
const unspaced = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
/** Whether letters added next to this grapheme may continue its word. */
const joinable = (grapheme: string | undefined) => grapheme !== undefined && wordy(grapheme) && !unspaced.test(grapheme);

interface Token { start: number; end: number; text: string; kind: 'word' | 'space' | 'other' }
/**
 * A part [start, end) of the old text and the text that takes its place in the new one; `coarse` when it was too long to compare,
 * `number` when it changes digits of a number that became another one (a price or a date changed).
 */
export interface Hunk { start: number; end: number; inserted: string; coarse?: boolean; number?: boolean }

/** A text as words, runs of whitespace and single other characters, each of whole graphemes. A letter of a script without spaces is a word. */
function tokens(value: string): Token[] {
  const out: Token[] = [];
  for (const { segment, index } of graphemeSplitter.segment(value)) {
    const kind = wordy(segment) ? 'word' : /^\s/u.test(segment) ? 'space' : 'other';
    const last = out[out.length - 1];
    if (last && last.kind === kind && kind !== 'other' && !unspaced.test(segment) && !unspaced.test(last.text)) {
      last.end += segment.length;
      last.text += segment;
    } else out.push({ start: index, end: index + segment.length, text: segment, kind });
  }
  return out;
}

type Step = { a?: number; b?: number };
/**
 * The order-keeping pairing of two lists with the highest total score: a pair where both a and b are given, a part of the old list
 * taken away where only a is, and a part of the new one added where only b is. Null when the lists are too long to compare.
 */
function pairUp(n: number, m: number, score: (i: number, j: number) => number, cells: number): Step[] | null {
  if (n * m > cells) return null;
  const w = m + 1;
  const best = new Float64Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const s = score(i, j);
      best[i * w + j] = Math.max(best[(i + 1) * w + j]!, best[i * w + j + 1]!, s > 0 ? s + best[(i + 1) * w + j + 1]! : 0);
    }
  }
  const steps: Step[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m) {
      const s = score(i, j);
      if (s > 0 && s + best[(i + 1) * w + j + 1]! === best[i * w + j]) {
        steps.push({ a: i++, b: j++ });
        continue;
      }
    }
    if (i < n && best[(i + 1) * w + j] === best[i * w + j]) steps.push({ a: i++ });
    else steps.push({ b: j++ });
  }
  return steps;
}

/**
 * The shortest way from one list to another that keeps equal items (Myers): pairs of equal items, and the items taken away or added
 * between them. Null when more than `limit` items are taken away or added.
 */
function sameItems(n: number, m: number, same: (i: number, j: number) => boolean, limit: number): Step[] | null {
  const max = Math.min(n + m, limit);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? v[off + k + 1]! : v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && same(x, y)) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    trace.push(v.slice(off - d, off + d + 1));
  }
  if (found < 0) return null;
  const steps: Step[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d - 1]!;
    const k = x - y;
    const down = k === -d || (k !== d && prev[k - 1 + d - 1]! < prev[k + 1 + d - 1]!);
    const prevK = down ? k + 1 : k - 1;
    const prevX = prev[prevK + d - 1]!;
    const prevY = prevX - prevK;
    const fromX = down ? prevX : prevX + 1;
    while (x > fromX) steps.push({ a: --x, b: --y });
    steps.push(down ? { b: prevY } : { a: prevX });
    x = prevX;
    y = prevY;
  }
  while (x > 0) steps.push({ a: --x, b: --y });
  return steps.reverse();
}

/** The hunks along the steps, from position `from` of the old text: each pair through `paired`, and each run between pairs as one. */
function runs(steps: Step[], from: number, a: { end: number }[], b: { text: string }[], paired: (i: number, j: number) => Hunk[]): Hunk[] {
  const out: Hunk[] = [];
  let at = from;
  let run: Hunk | null = null;
  for (const step of steps) {
    if (step.a !== undefined && step.b !== undefined) {
      if (run) out.push(run);
      run = null;
      out.push(...paired(step.a, step.b));
      at = a[step.a]!.end;
    } else if (step.a !== undefined) {
      run ??= { start: at, end: at, inserted: '' };
      run.end = at = a[step.a]!.end;
    } else {
      run ??= { start: at, end: at, inserted: '' };
      run.inserted += b[step.b!]!.text;
    }
  }
  if (run) out.push(run);
  return out;
}

const clusters = (value: string) => [...graphemeSplitter.segment(value)].map(s => s.segment);

/** A word of three letters or more that begins another: a word grown or cut, not a short word such as "a" before "and". */
const prefix = (x: string[], y: string[]) => x.length >= 3 && x.length <= y.length && x.every((g, i) => g === y[i]);
const number = (x: string[]) => x.length > 0 && x.every(g => /^\p{N}+$/u.test(g));

/**
 * How many letters two words share in order, when one is like the other: they share at least half of the longer one (a typo fixed),
 * one of three letters or more begins the other (a word grown or cut) or both are numbers (a price or a date changed). Null for another word.
 */
function likeness(left: string[], right: string[]): { steps: Step[]; shared: number } | null {
  const steps = pairUp(left.length, right.length, (i, j) => (left[i] === right[j] ? 1 : 0), WORD_CELLS);
  if (!steps) return null;
  const shared = steps.filter(s => s.a !== undefined && s.b !== undefined).length;
  const like = shared * 2 >= Math.max(left.length, right.length) || prefix(left, right) || prefix(right, left) || (number(left) && number(right));
  return like ? { steps, shared } : null;
}

/** The letters that changed between two like texts, from position `from` of the old one. */
function likeHunks(steps: Step[], from: number, left: string[], right: string[]): Hunk[] {
  let at = from;
  const hunks = runs(steps, from, left.map(g => ({ end: (at += g.length) })), right.map(text => ({ text })), () => []);
  return number(left) && number(right) ? hunks.map(h => ({ ...h, number: true })) : hunks;
}

/** The letters that changed in a word that became a like one; a word unlike the old one replaces it whole. */
function letters(x: Token, y: Token): Hunk[] {
  const left = clusters(x.text);
  const right = clusters(y.text);
  if (left.length * right.length > WORD_CELLS) return [{ start: x.start, end: x.end, inserted: y.text, coarse: true }];
  const like = likeness(left, right);
  return like ? likeHunks(like.steps, x.start, left, right) : [{ start: x.start, end: x.end, inserted: y.text }];
}

/**
 * The changes of a run whose letters stayed the same while spaces or signs between them changed (a word split by an apostrophe, a
 * space or a hyphen, two words joined), character by character; null for any other run.
 */
function respaced(ta: Token[], tb: Token[]): Hunk[] | null {
  if (!ta.length || !tb.length) return null;
  const left = clusters(ta.map(t => t.text).join(''));
  const right = clusters(tb.map(t => t.text).join(''));
  if (left.length * right.length > WORD_CELLS) return null;
  const own = (graphemes: string[]) => graphemes.filter(wordy).join('');
  const kept = own(left);
  if (kept === '' || kept !== own(right)) return null;
  const steps = pairUp(left.length, right.length, (i, j) => (left[i] === right[j] ? 1 : 0), WORD_CELLS);
  return steps && likeHunks(steps, ta[0]!.start, left, right);
}

/**
 * A changed run of tokens: a word of it is paired with the new word most like it, or else with the first one in its place, and the
 * letters that changed inside a like word are a hunk of their own. A run whose letters stayed the same is compared character by
 * character, its signs and spaces included.
 */
function changedRun(ta: Token[], tb: Token[], from: number): Hunk[] {
  const respace = ta.length + tb.length > 2 ? respaced(ta, tb) : null;
  if (respace) return respace;
  const known = new Map<number, number>();
  const score = (i: number, j: number) => {
    const x = ta[i]!;
    const y = tb[j]!;
    if (x.kind !== y.kind) return 0;
    if (x.kind !== 'word') return 1;
    const key = i * tb.length + j;
    if (!known.has(key)) known.set(key, 1 + (likeness(clusters(x.text), clusters(y.text))?.shared ?? 0));
    return known.get(key)!;
  };
  const steps = pairUp(ta.length, tb.length, score, RUN_CELLS);
  if (!steps) return [{ start: from, end: ta.length ? ta[ta.length - 1]!.end : from, inserted: tb.map(t => t.text).join(''), coarse: true }];
  return runs(steps, from, ta, tb, (i, j) => (ta[i]!.kind === 'word' ? letters(ta[i]!, tb[j]!) : [{ start: ta[i]!.start, end: ta[i]!.end, inserted: tb[j]!.text }]));
}

/**
 * How one text becomes another, as the hunks of the old text that change: whole words where words changed, letters inside a word
 * that became another. Words only added or only taken away may stand at several places that give the same text: each is an option.
 */
export function changeOptions(before: string, after: string): Hunk[][] {
  if (before === after) return [[]];
  const a = tokens(before);
  const b = tokens(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head]!.text === b[head]!.text) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail]!.text === b[b.length - 1 - tail]!.text) tail++;
  const ta = a.slice(head, a.length - tail);
  const tb = b.slice(head, b.length - tail);
  const position = (i: number) => (i < a.length ? a[i]!.start : before.length);
  if (!ta.length || !tb.length) {
    const count = ta.length || tb.length;
    const options: Hunk[][] = [];
    for (let p = head; ; p--) {
      options.push([ta.length
        ? { start: a[p]!.start, end: a[p + count - 1]!.end, inserted: '' }
        : { start: position(p), end: position(p), inserted: b.slice(p, p + count).map(t => t.text).join('') }]);
      if (p === 0 || a[p - 1]!.text !== (ta.length ? a : b)[p + count - 1]!.text) break;
    }
    return options;
  }
  const exact = sameItems(ta.length, tb.length, (i, j) => ta[i]!.text === tb[j]!.text, TOKEN_EDITS);
  if (!exact) return [changedRun(ta, tb, position(head))];
  // The tokens left as they are, by index of either text, and the changed runs between them.
  const matchA = new Int32Array(a.length).fill(-1);
  const matchB = new Int32Array(b.length).fill(-1);
  const pair = (i: number, j: number) => {
    matchA[i] = j;
    matchB[j] = i;
  };
  for (let i = 0; i < head; i++) pair(i, i);
  for (let t = 1; t <= tail; t++) pair(a.length - t, b.length - t);
  const gaps: { as: number; ae: number; bs: number; be: number; from: number; hunks: Hunk[] }[] = [];
  let open = { as: head, bs: head, from: position(head) };
  const flush = (ae: number, be: number) => {
    if (ae > open.as || be > open.bs) gaps.push({ ...open, ae, be, hunks: changedRun(a.slice(open.as, ae), b.slice(open.bs, be), open.from) });
  };
  for (const step of exact) {
    if (step.a === undefined || step.b === undefined) continue;
    const i = head + step.a;
    const j = head + step.b;
    flush(i, j);
    pair(i, j);
    open = { as: i + 1, bs: j + 1, from: a[i]!.end };
  }
  flush(a.length - tail, b.length - tail);
  const options: Hunk[][] = [gaps.flatMap(g => g.hunks)];
  // Two runs whose letters, with the equal words between them, stayed the same are one change of spaces or signs: two words joined
  // or one split, where the comparison of words matched a space of the other place.
  for (let k = 0; k + 1 < gaps.length && options.length < MORE_OPTIONS; k++) {
    const g = gaps[k]!;
    const h = gaps[k + 1]!;
    if (h.ae - g.as > MERGED_TOKENS || h.be - g.bs > MERGED_TOKENS) continue;
    const joined = respaced(a.slice(g.as, h.ae), b.slice(g.bs, h.be));
    if (joined) options.push([...gaps.slice(0, k).flatMap(o => o.hunks), ...joined, ...gaps.slice(k + 2).flatMap(o => o.hunks)]);
  }
  // Words only added or only taken away in one run may stand at other places that give the same text, next to equal words.
  for (const [index, g] of gaps.entries()) {
    const bounds = {
      aLo: index > 0 ? gaps[index - 1]!.ae : 0, aHi: index + 1 < gaps.length ? gaps[index + 1]!.as : a.length,
      bLo: index > 0 ? gaps[index - 1]!.be : 0, bHi: index + 1 < gaps.length ? gaps[index + 1]!.bs : b.length,
    };
    for (const moved of slides(a, b, matchA, matchB, g, bounds)) {
      if (options.length >= MORE_OPTIONS) return options;
      options.push(gaps.flatMap((other, k) => (k === index ? [moved] : other.hunks)));
    }
  }
  return options;
}

/** Options of a changed text, where words only added or only taken away may also stand elsewhere, or two runs are one. */
const MORE_OPTIONS = 64;
/** The most tokens two runs and the equal words between them may hold to be compared as one. */
const MERGED_TOKENS = 64;

/**
 * The other places of a run of words only added or only taken away, as hunks of the old text: the run moves over equal words left
 * as they are, which then pair with the words it held, up to the runs next to it (`bounds`, by index of either text).
 */
function slides(a: Token[], b: Token[], matchA: Int32Array, matchB: Int32Array, g: { as: number; ae: number; bs: number; be: number },
  bounds: { aLo: number; aHi: number; bLo: number; bHi: number }): Hunk[] {
  const out: Hunk[] = [];
  if (g.ae > g.as && g.be === g.bs) {
    for (const step of [-1, 1]) {
      let s = g.as;
      let e = g.ae;
      for (;;) {
        const next = step < 0 ? s - 1 : e;
        if (next < bounds.aLo || next >= bounds.aHi || matchA[next]! < 0 || a[next]!.text !== a[step < 0 ? e - 1 : s]!.text) break;
        s += step;
        e += step;
        out.push({ start: a[s]!.start, end: a[e - 1]!.end, inserted: '' });
      }
    }
  } else if (g.be > g.bs && g.ae === g.as) {
    for (const step of [-1, 1]) {
      let s = g.bs;
      let e = g.be;
      for (;;) {
        const next = step < 0 ? s - 1 : e;
        if (next < bounds.bLo || next >= bounds.bHi || matchB[next]! < 0 || b[next]!.text !== b[step < 0 ? e - 1 : s]!.text) break;
        const at = step < 0 ? a[matchB[next]!]!.start : a[matchB[next]!]!.end;
        s += step;
        e += step;
        out.push({ start: at, end: at, inserted: b.slice(s, e).map(t => t.text).join('') });
      }
    }
  }
  return out;
}

/**
 * What a span needs to know of the old text: the grapheme starting and the one ending at each position, and how many of the code
 * units before each position belong to letters of words.
 */
interface Edges { starting: Map<number, string>; ending: Map<number, string>; wordUnits: Int32Array }
function edgesOf(text: string): Edges {
  const starting = new Map<number, string>();
  const ending = new Map<number, string>();
  const wordUnits = new Int32Array(text.length + 1);
  for (const { segment, index } of graphemeSplitter.segment(text)) {
    starting.set(index, segment);
    ending.set(index + segment.length, segment);
    const letter = wordy(segment);
    for (let i = 0; i < segment.length; i++) wordUnits[index + i + 1] = wordUnits[index + i]! + (letter ? 1 : 0);
  }
  return { starting, ending, wordUnits };
}

/** The length of the letters at the end (or start) of added text that continue a word they touch. */
function continuing(inserted: string, atEnd: boolean): number {
  const parts = clusters(inserted);
  if (atEnd) parts.reverse();
  let length = 0;
  for (const [i, part] of parts.entries()) {
    // A mark alone at the start of added text combines with the letter before it, whatever that is.
    if (!atEnd && i === 0 && /^\p{M}/u.test(part)) {
      length += part.length;
      continue;
    }
    if (!joinable(part)) break;
    length += part.length;
  }
  return length;
}

/**
 * Where a span of the old text stands in the new one: on its own words, with what changed inside it, and with the letters added
 * right at its edge that continue a word of it ("site" becoming "sites", not "site. P.S."). Words taken away at an edge of it leave
 * it shorter. No span when none of its letters is left, taken away or replaced by other words (a number changed into another stays);
 * null when a change replaces part of it and part of the text outside, crosses its edge and was too long to compare, or changes a
 * span that only a replacement of the whole can change.
 * `takers`: positions where another span ends that takes letters added there, which then go to it.
 */
function carry(edges: Edges, hunks: Hunk[], s: Span, takers: Set<number>): { span?: Span; changed: boolean } | null {
  const first = s.offset;
  const last = s.offset + s.length;
  const words = (from: number, to: number) => edges.wordUnits[to]! - edges.wordUnits[from]!;
  let shiftStart = 0;
  let shiftEnd = 0;
  let kept = s.length;
  let lostWords = 0;
  // Whether every change inside the span only changed a number into another.
  let renumbered = true;
  let added = 0;
  let left: Hunk | undefined;
  let right: Hunk | undefined;
  for (const h of hunks) {
    const delta = h.inserted.length - (h.end - h.start);
    if (h.end <= first) {
      shiftStart += delta;
      shiftEnd += delta;
      if (h.end === first) left = h;
    } else if (h.start >= last) {
      if (h.start === last) right ??= h;
    } else if (first <= h.start && h.end <= last) {
      shiftEnd += delta;
      kept -= h.end - h.start;
      added += h.inserted.length;
      // A number changed into another stays the span's own: a price or a date that changed.
      if (!h.number) {
        lostWords += words(h.start, h.end);
        renumbered = false;
      }
    } else if (h.coarse) return null;
    else if (h.start <= first && last <= h.end) return { changed: true };
    else if (h.inserted !== '') return null;
    else if (h.start < first) {
      // Words taken away from before the span into its start: the span begins where they were.
      shiftStart += h.start - first;
      shiftEnd += delta;
      kept -= h.end - first;
      lostWords += words(first, h.end);
      renumbered = false;
    } else {
      // Words taken away from inside the span past its end: the span ends where they began.
      shiftEnd += h.start - last;
      kept -= last - h.start;
      lostWords += words(h.start, last);
      renumbered = false;
    }
  }
  // Only letters added, not ones that take the place of others, continue a word; letters added between two spans go to the first,
  // when it takes them all.
  const insertion = (h: Hunk | undefined): h is Hunk => h !== undefined && h.start === h.end;
  const leftTaken = insertion(left) && takers.has(first) && continuing(left.inserted, false) === left.inserted.length;
  const joinLeft = insertion(left) && !leftTaken && joinable(edges.starting.get(first)) ? continuing(left.inserted, true) : 0;
  const joinRight = insertion(right) ? (joinable(edges.ending.get(last)) ? continuing(right.inserted, false) : /^\p{M}*/u.exec(right.inserted)![0].length) : 0;
  // A span none of whose letters are left, taken away or replaced by other words, goes with them, whatever spaces or signs stay.
  const ownWords = words(first, last);
  if ((kept === 0 && !renumbered) || (ownWords > 0 && lostWords >= ownWords)) return { changed: true };
  const changed = kept !== s.length || added > 0 || joinLeft > 0 || joinRight > 0;
  if (changed && !isStyle(s.type) && s.type !== 'text_url') return null;
  const start = first + shiftStart - joinLeft;
  return { span: { ...s, offset: start, length: last + shiftEnd + joinRight - start }, changed };
}

/** A range without the whitespace Telegram drops at the edges of a styled range; code and quotes keep their indentation. */
function trimmed(text: string, s: Span, start: number, end: number): [number, number] {
  if (s.type === 'custom_emoji') return [start, end];
  while (!KEEPS_INDENT.has(s.type) && start < end && /\s/u.test(text[start]!)) start++;
  while (end > start && /\s/u.test(text[end - 1]!)) end--;
  return [start, end];
}

/**
 * The change chosen from its options, the one that keeps the most spans as they are and leaves valid spans; the spans of the new
 * text it gives, and those of the old text that go with their words.
 */
function fit(before: string, after: string, spans: Span[]): { hunks: Hunk[]; spans: Span[] | null; dropped: Span[] } {
  // Formatting the gateway would not write itself, such as ranges that cross each other, keeps the older plain edit.
  try {
    checkSpans(before, spans.flatMap(s => {
      const [start, end] = trimmed(before, s, s.offset, s.offset + s.length);
      return start < end ? [{ ...s, offset: start, length: end - start }] : [];
    }));
  } catch {
    return { hunks: [], spans: null, dropped: [] };
  }
  const points = boundaries(after);
  const edges = edgesOf(before);
  const resizable = (s: Span) => isStyle(s.type) || s.type === 'text_url';
  const takers = new Set(spans.filter(o => resizable(o) && joinable(edges.ending.get(o.offset + o.length))).map(o => o.offset + o.length));
  let best: { hunks: Hunk[]; spans: Span[] | null; dropped: Span[]; changed: number } | undefined;
  for (const hunks of changeOptions(before, after)) {
    let result: Span[] | null = [];
    const dropped: Span[] = [];
    let changed = 0;
    for (const s of spans) {
      const carried = carry(edges, hunks, s, takers);
      if (carried === null) {
        result = null;
        break;
      }
      if (carried.changed) changed++;
      const [start, end] = carried.span ? trimmed(after, s, carried.span.offset, carried.span.offset + carried.span.length) : [0, 0];
      if (start === end) {
        dropped.push(s);
        continue;
      }
      if (!points.has(start) || !points.has(end)) {
        result = null;
        break;
      }
      result.push({ ...carried.span!, offset: start, length: end - start });
    }
    let score = result === null ? Infinity : changed;
    // Spans Telegram would refuse, such as code cut to end in a space, make an option no better than none.
    if (result !== null && score < (best?.changed ?? Infinity)) {
      try {
        checkSpans(after, result, points);
      } catch {
        result = null;
        score = Infinity;
      }
    }
    if (!best || score < best.changed) best = { hunks, spans: result, dropped, changed: score };
  }
  return { hunks: best!.hunks, spans: best!.spans, dropped: best!.spans ? best!.dropped : [] };
}

/**
 * The formatting of the new text when each span keeps its words: a span stays on them, grows or shrinks with what changes inside it,
 * takes the letters added at its edge that continue a word of it, and goes when none of its letters is left. Words added next to a
 * span stay outside it. Null when a change covers part of a span and part of the text outside it, changes a span that only a
 * replacement of the whole span can change, such as a mention, or the old formatting is one the gateway would not write.
 */
export function keptSpans(before: string, after: string, spans: Span[]): Span[] | null {
  return fit(before, after, spans).spans;
}

/** The edits of one place, and the whole text with its kept formatting, that turn the old text into the new one: the most readable first. */
function edits(before: string, after: string, fitted: { hunks: Hunk[]; spans: Span[] | null }): ContentArgs[] {
  if (before === after || before === '' || !fitted.hunks.length) return [];
  const points = boundaries(before);
  const later = boundaries(after);
  const shift = after.length - before.length;
  let start = Math.min(...fitted.hunks.map(h => h.start));
  let end = Math.max(...fitted.hunks.map(h => h.end));
  while (start > 0 && !(points.has(start) && later.has(start))) start--;
  while (end < before.length && !(points.has(end) && later.has(end + shift))) end++;
  const place = (from: number, to: number): ContentArgs | null => {
    if (from >= to || !points.has(from) || !points.has(to)) return null;
    const find = before.slice(from, to);
    let occurrence = 0;
    for (let at = before.indexOf(find); at >= 0 && at <= from; at = before.indexOf(find, at + 1)) {
      if (points.has(at) && points.has(at + find.length)) occurrence++;
      if (at === from) return { op: 'replace_range', find, replacement: after.slice(from, to + shift), occurrence };
    }
    return null;
  };
  const grow = (test: (c: string) => boolean) => {
    let from = start;
    let to = end;
    while (from > 0 && test(before[from - 1]!)) from--;
    while (to < before.length && test(before[to]!)) to++;
    return place(from, to);
  };
  const previous = [...points.keys()].filter(at => at < start).reduce((x, y) => Math.max(x, y), -1);
  const list = [
    grow(c => !/\s/u.test(c)),
    grow(c => /[\p{L}\p{N}_\p{M}]/u.test(c)),
    place(start, end),
    ...(start === end && previous >= 0 ? [place(previous, start)] : []),
    ...(start === end && end < before.length ? [place(end, points.get(end)!)] : []),
    ...(fitted.spans ? [{ op: 'replace_content' as const, replacement: after, entities_json: JSON.stringify(fitted.spans) }] : []),
  ].filter((edit): edit is ContentArgs => edit !== null);
  // The same place may come from several of the ways above.
  return list.filter((edit, index) => list.findIndex(other => JSON.stringify(other) === JSON.stringify(edit)) === index);
}

/**
 * Edits that turn a whole old text into a new one, as op=replace_range of one place or, where no place can, op=replace_content with
 * the formatting kept: the words that changed first, then the letters, then the character next to words only added.
 */
export function wholeTextEdits(before: string, after: string, spans: Span[]): ContentArgs[] {
  return edits(before, after, fit(before, after, spans));
}

/** Whether a prepared edit leaves exactly the new text with the spans expected of it. */
export function editLeaves(plan: { value: string; spans: Span[] }, after: string, spans: Span[]): boolean {
  const key = (list: Span[]) => list.map(s => JSON.stringify(Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b))))).sort();
  return plan.value === after && JSON.stringify(key(plan.spans)) === JSON.stringify(key(spans));
}

/** Formatting of the old text that goes with its words: its kind, the words it was on and, for a hidden link, where it led. */
export interface RemovedFormatting { type: string; text: string; url?: string }

/**
 * The edit of a whole new text that keeps the formatting of a post: the first of its edits that Telegram's rules for this post take
 * and that leaves the new text with each span on its words. Null when the post has no formatting the gateway can keep, the new text
 * is one Telegram changes on its own (whitespace or invisible characters at its edges, carriage returns and other control
 * characters), no formatted words are left, or no edit keeps them.
 */
export function formattedTextEdit(state: PostEditState, after: string): { args: ContentArgs; spans: Span[]; removed: RemovedFormatting[] } | null {
  // Telegram may also drop control and direction-override characters, and invisible ones at the edges: such a text keeps the older
  // plain edit, which reads nothing back.
  if (state.contentUnsupported || !state.post.entities?.length || after !== after.trim() || /[\0-\x08\x0B-\x1F\x7F-\x9F\u030D\u030E\u2028-\u202E]/u.test(after)
    || /^[\u00AD\u115F\u1160\u180E\u200B-\u200F\u2060-\u206F\u3164\uFFA0]|[\u00AD\u115F\u1160\u180E\u200B-\u200F\u2060-\u206F\u3164\uFFA0]$/u.test(after)) return null;
  const before = state.post.message ?? '';
  let original: Span[];
  try {
    original = state.post.entities.map(describeEntity);
  } catch {
    return null;
  }
  const fitted = fit(before, after, original);
  if (!fitted.spans?.length) return null;
  for (const args of edits(before, after, fitted)) {
    try {
      const prepared = prepareContent(state, args, Number.MAX_SAFE_INTEGER);
      if (prepared.status === 'preview' && editLeaves(prepared.plan, after, fitted.spans)) {
        const removed = fitted.dropped.map(d => ({ type: d.type, text: before.slice(d.offset, d.offset + d.length), ...(d.url ? { url: d.url } : {}) }));
        return { args, spans: fitted.spans, removed };
      }
    } catch (err) {
      if (!(err instanceof GatewayError && err.code === 'INVALID_ARGUMENT')) throw err;
    }
  }
  return null;
}

/** Decorative styles: two ranges of one of them that overlap are one range. */
const JOINED = new Set(['bold', 'italic', 'underline', 'strike', 'spoiler']);

/**
 * Ranges of two sources on one text: each once, and overlapping ranges of one decorative style joined. Ranges that only meet stay two:
 * joined, they could cross a range of another kind that one of them ends against.
 */
export function mergeSpans(base: Span[], extra: Span[]): Span[] {
  const key = (s: Span) => JSON.stringify(Object.entries(s).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)));
  const seen = new Set<string>();
  const all = [...base, ...extra].filter(s => (seen.has(key(s)) ? false : (seen.add(key(s)), true)));
  const out: Span[] = all.filter(s => !JOINED.has(s.type));
  for (const type of JOINED) {
    const ranges = all.filter(s => s.type === type).sort((a, b) => a.offset - b.offset);
    for (const range of ranges) {
      const last = out.findLast(s => s.type === type);
      if (last && range.offset < last.offset + last.length) last.length = Math.max(last.length, range.offset + range.length - last.offset);
      else out.push({ ...range });
    }
  }
  return out.sort((a, b) => a.offset - b.offset || b.length - a.length);
}

/** The formatting of an old text that a whole new text does not keep: each range with its words, and a hidden link with its address. */
export function formattingOf(before: string, original: Span[]): RemovedFormatting[] {
  return original.filter(s => !isAutomatic(s.type)).map(s => ({ type: s.type, text: before.slice(s.offset, s.offset + s.length), ...(s.url ? { url: s.url } : {}) }));
}

export function assertContentLength(count: number, limit: number): void {
  if (count > limit) invalid('The content exceeds the account limit of ' + limit + ' Unicode code points.');
}

export function prepareContent(state: PostEditState, a: ContentArgs, limit: number) {
  validateArgs(a);
  const before = state.post.message;
  let value = before;
  const original = (state.post.entities ?? []).map(describeEntity);
  let spans = original;
  let ranges: Range[] = [];
  if (a.op === 'clear_caption') {
    if (!isCaption(state.post)) invalid('Only a media caption can be cleared.');
    value = ''; spans = [];
  } else if (a.op === 'replace_content') {
    value = a.replacement!;
    assertContentLength([...value].length, limit);
    spans = parseSpans(a.entities_json!);
    checkReplacementBoundaries(before, original, value, spans);
  } else {
    const hits = occurrences(before, spans, a);
    const selectorOf = (revision: string, r: { start: number; end: number }) => sha256Hex(JSON.stringify([revision, a.op, a.find ?? a.old_url, r.start, r.end])).slice(0, 24);
    const candidates = hits.map(r => ({
      ...r, selector: selectorOf(state.revision, r),
      before: before.slice(Math.max(0, r.start - 24), r.start), after: before.slice(r.end, r.end + 24)
    }));
    if (a.selector !== undefined) {
      // A selector read before Telegram opened the comments of the post still names its occurrence.
      const found = candidates.find(c => c.selector === a.selector || (state.unopened !== null && selectorOf(state.unopened.revision, c) === a.selector));
      if (!found) throw new GatewayError('EDIT_CONFLICT', 'The occurrence selector is stale or belongs to a different operation.');
      ranges = [found];
    } else if (a.occurrence !== undefined) {
      const found = hits[a.occurrence - 1];
      if (!found) invalid('The requested occurrence does not exist.');
      ranges = [found];
    } else if (!hits.length || (hits.length > 1 && !a.all)) {
      return { status: hits.length ? 'choose_range' as const : 'no_match' as const, total: hits.length, candidates: candidates.slice(0, 12) };
    } else ranges = hits;
    // Bound all-matches expansion before constructing the new string or entity vector.
    const newText = a.replacement ?? a.new_url;
    const oldText = a.find ?? a.old_url!;
    const delta = newText === undefined ? 0 : [...newText].length - [...oldText].length;
    assertContentLength([...before].length + ranges.length * delta, limit);
    for (const r of [...ranges].reverse()) {
      if (a.op === 'add_format' || a.op === 'remove_format') {
        spans = formatRange(value, spans, r, a.style!, a.op === 'add_format');
      } else {
        const replacement = a.replacement ?? a.new_url!;
        const after = value.slice(0, r.start) + replacement + value.slice(r.end);
        spans = patchRange(value, after, spans, r, replacement, a.op === 'replace_visible_url');
        value = after;
      }
    }
  }
  if (!value.length && a.op !== 'clear_caption') invalid('Use clear_caption to remove a caption. Text posts must contain text.');
  if (value.length && !value.trim().length) invalid('Whitespace-only content cannot be submitted losslessly.');
  if (/\p{Cs}/u.test(value)) invalid('Content contains an unpaired surrogate.');
  spans = checkSpans(value, spans);
  const expected = semanticFields(state.post, coverageEntities(spans.map(entityOf)), value);
  const plan: ContentPlan = {
    ...state.target, version: 4, op: a.op, telegramUserId: state.telegramUserId,
    revision: state.revision, value, spans, expected
  };
  const originalSet = new Set(original);
  const updatedSet = new Set(spans);
  const diff = ranges.length ? {
    occurrences: ranges.map(({ start, end }) => ({
      start, end, text: before.slice(start, end),
      before: before.slice(Math.max(0, start - 24), start), after: before.slice(end, end + 24)
    })),
    ...(a.style ? { style: a.style } : { replacement: a.replacement ?? a.new_url }),
    entities_removed: original.filter(s => !updatedSet.has(s)), entities_added: spans.filter(s => !originalSet.has(s)),
  } : { before, after: value, entities_before: original, entities_after: spans };
  return { status: 'preview' as const, plan, diff };
}
