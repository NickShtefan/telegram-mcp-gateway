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

/** The smallest change from one text to another, grown to grapheme boundaries of the old one: [start, end) of it and what replaces it. */
function smallestChange(before: string, after: string): { start: number; end: number; inserted: string } {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start++;
  let tail = 0;
  while (tail < shorter - start && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  let end = before.length - tail;
  // Text outside the change is the same in both, so the change only grows into it.
  const points = boundaries(before);
  while (start > 0 && !points.has(start)) start--;
  while (end < before.length && !points.has(end)) end++;
  return { start, end, inserted: after.slice(start, after.length - (before.length - end)) };
}

const wordLike = /[\p{L}\p{N}_]/u;

/**
 * The formatting of the new text when each span keeps what it covered: a span before or after the change stays on its words, one
 * that holds the change grows or shrinks with it, and words added right at its edge join it only when they continue a word of it
 * ("site" becoming "sites", not "site. P.S."), and one inside the words that change goes with them. Null when a span covers part of
 * the change and part of what stays, or holds a change that only a replacement of the whole span can make, such as a mention.
 */
export function keptSpans(before: string, after: string, spans: Span[]): Span[] | null {
  const { start, end, inserted } = smallestChange(before, after);
  const delta = inserted.length - (end - start);
  const joins = (left: string | undefined, right: string | undefined) => left !== undefined && right !== undefined && wordLike.test(left) && wordLike.test(right);
  const resizable = (s: Span) => isStyle(s.type) || s.type === 'text_url';
  const kept: Span[] = [];
  for (const s of spans) {
    const last = s.offset + s.length;
    const grows = (s.offset < start && last > end) || (start !== end && s.offset <= start && last >= end)
      || (start === end && inserted !== '' && ((last === start && joins(before[last - 1], inserted[0])) || (s.offset === end && joins(inserted[inserted.length - 1], before[end]))));
    if (grows) {
      if (!resizable(s)) return null;
      // A span whose words are all taken away goes with them.
      if (s.length + delta > 0) kept.push({ ...s, offset: Math.min(s.offset, start), length: s.length + delta });
    } else if (last <= start) kept.push(s);
    else if (s.offset >= end) kept.push({ ...s, offset: s.offset + delta });
    // So does a span inside the words that change: the words it covered are gone.
    else if (s.offset >= start && last <= end) continue;
    else return null;
  }
  return kept;
}

/**
 * Edits that turn a whole old text into a new one, as op=replace_range of one place or, where no place can, op=replace_content with
 * the formatting kept: the most readable first. A place is the words that changed, the letters that changed, or for words added
 * alone, the character next to them; each with the one of its equal places it is.
 */
export function wholeTextEdits(before: string, after: string, spans: Span[]): ContentArgs[] {
  if (before === after || before === '') return [];
  const { start, end } = smallestChange(before, after);
  const points = boundaries(before);
  const tail = before.length - end;
  const place = (from: number, to: number): ContentArgs | null => {
    if (from >= to || !points.has(from) || !points.has(to)) return null;
    const find = before.slice(from, to);
    let occurrence = 0;
    for (let at = before.indexOf(find); at >= 0 && at <= from; at = before.indexOf(find, at + 1)) {
      if (points.has(at) && points.has(at + find.length)) occurrence++;
      if (at === from) return { op: 'replace_range', find, replacement: after.slice(from, after.length - (before.length - to)), occurrence };
    }
    return null;
  };
  const grow = (test: (c: string) => boolean) => {
    let from = start; let to = end;
    while (from > 0 && test(before[from - 1]!)) from--;
    while (to < before.length && test(before[to]!)) to++;
    return place(from, to);
  };
  const previous = [...points.keys()].filter(at => at < start).reduce((a, b) => Math.max(a, b), -1);
  const kept = keptSpans(before, after, spans);
  const edits = [
    grow(c => !/\s/u.test(c)),
    grow(c => wordLike.test(c)),
    place(start, end),
    ...(start === end && previous >= 0 ? [place(previous, start)] : []),
    ...(start === end && tail > 0 ? [place(end, points.get(end)!)] : []),
    ...(kept ? [{ op: 'replace_content' as const, replacement: after, entities_json: JSON.stringify(kept) }] : []),
  ].filter((edit): edit is ContentArgs => edit !== null);
  // The same place may come from several of the ways above.
  return edits.filter((edit, index) => edits.findIndex(other => JSON.stringify(other) === JSON.stringify(edit)) === index);
}

/** Whether a prepared edit leaves exactly the new text with the spans expected of it. */
export function editLeaves(plan: { value: string; spans: Span[] }, after: string, spans: Span[]): boolean {
  const key = (list: Span[]) => list.map(s => JSON.stringify(Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b))))).sort();
  return plan.value === after && JSON.stringify(key(plan.spans)) === JSON.stringify(key(spans));
}

/**
 * The edit of a whole new text that keeps the formatting of a post: the first of wholeTextEdits that Telegram's rules for this post
 * take and that leaves the new text with each span on its words. Null when the post has no formatting to keep, none is left on the
 * words of the new text, or no edit keeps it.
 */
export function formattedTextEdit(state: PostEditState, after: string): { args: ContentArgs; spans: Span[] } | null {
  const before = state.post.message ?? '';
  const original = (state.post.entities ?? []).map(describeEntity);
  if (!original.length || state.contentUnsupported) return null;
  const spans = keptSpans(before, after, original);
  // A text whose formatted words are all gone has no formatting left to keep: it is the older plain edit.
  if (!spans?.length) return null;
  for (const args of wholeTextEdits(before, after, original)) {
    try {
      const prepared = prepareContent(state, args, Number.MAX_SAFE_INTEGER);
      if (prepared.status === 'preview' && editLeaves(prepared.plan, after, spans)) return { args, spans };
    } catch (err) {
      if (!(err instanceof GatewayError && err.code === 'INVALID_ARGUMENT')) throw err;
    }
  }
  return null;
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
