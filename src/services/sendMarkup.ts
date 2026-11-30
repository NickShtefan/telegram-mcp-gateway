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
import type { Span } from './postEntities.js';

export type MarkupFormat = 'markdown' | 'html' | 'plain';

export interface Compiled {
  text: string;
  spans: Span[];
}

type Attrs = { url?: string; user_id?: string; document_id?: string; language?: string; collapsed?: boolean; date?: number; flags?: Span['flags'] };
type Node = { type: 'text'; value: string } | { type: string; attrs?: Attrs; children: Node[] };

function fail(message: string, source: string, index: number): never {
  const before = source.slice(0, index);
  const line = before.split('\n').length;
  const column = index - (before.lastIndexOf('\n') + 1) + 1;
  throw new GatewayError('INVALID_ARGUMENT', `Markup error at line ${line}, column ${column}: ${message}`);
}

const DATE_FLAGS: Record<string, NonNullable<Span['flags']>[number]> = {
  r: 'relative', t: 'shortTime', T: 'longTime', d: 'shortDate', D: 'longDate', w: 'dayOfWeek',
};
const DATE_LETTERS = Object.fromEntries(Object.entries(DATE_FLAGS).map(([letter, flag]) => [flag, letter]));

function dateFlags(format: string | null, source: string, index: number): NonNullable<Span['flags']> {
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

function linkNode(url: string, image: boolean, children: Node[], source: string, index: number): Node {
  const special = specialLink(url, image, source, index);
  if (special) return { ...special, children };
  if (image) fail('Images are not part of a text message. Send media with kind=media, or a rich post with kind=rich.', source, index);
  try { validateUrl(url); } catch { fail('A link needs an absolute http, https or tg URL without spaces.', source, index); }
  return { type: 'text_url', attrs: { url }, children };
}

// ---------- Markdown ----------

const PUNCTUATION = /[!-/:-@[-`{-~]/;
const WORD = /[\p{L}\p{N}]/u;

function charBefore(s: string, i: number): string {
  if (i <= 0) return '';
  const low = s.charCodeAt(i - 1);
  return low >= 0xdc00 && low <= 0xdfff && i >= 2 ? s.slice(i - 2, i) : s[i - 1]!;
}
function charAfter(s: string, i: number): string {
  if (i >= s.length) return '';
  return String.fromCodePoint(s.codePointAt(i)!);
}

/** Marker characters and the styles of a single and a doubled marker. */
const MARKERS: Record<string, { one?: string; two: string; wordBound: boolean }> = {
  '*': { one: 'italic', two: 'bold', wordBound: false },
  '_': { one: 'italic', two: 'underline', wordBound: true },
  '~': { two: 'strike', wordBound: false },
  '|': { two: 'spoiler', wordBound: false },
};

interface Run { ch: string; length: number; open: boolean; close: boolean; boundBefore: boolean; boundAfter: boolean }
type Item = { node: Node } | { run: Run };

/** End of a backtick code span starting at `i`. */
function codeSpanEnd(s: string, i: number, end: number): { content: [number, number]; next: number } | null {
  let ticks = 0;
  while (i + ticks < end && s[i + ticks] === '`') ticks++;
  for (let j = i + ticks; j < end; j++) {
    if (s[j] !== '`') continue;
    let run = 0;
    while (j + run < end && s[j + run] === '`') run++;
    if (run === ticks) return { content: [i + ticks, j], next: j + run };
    j += run - 1;
  }
  return null;
}

/** `[label](target)` starting at the opening bracket. */
function bracketLink(s: string, open: number, end: number): { label: [number, number]; url: string; next: number } | null {
  let depth = 0;
  let close = -1;
  for (let j = open; j < end; j++) {
    if (s[j] === '\\' && j + 1 < end) { j++; continue; }
    if (s[j] === '[') depth++;
    else if (s[j] === ']' && --depth === 0) { close = j; break; }
  }
  if (close < 0 || s[close + 1] !== '(') return null;
  let paren = 0;
  for (let j = close + 1; j < end; j++) {
    if (s[j] === '\\' && j + 1 < end) { j++; continue; }
    if (s[j] === '\n') return null;
    if (s[j] === '(') paren++;
    else if (s[j] === ')' && --paren === 0) {
      const url = s.slice(close + 2, j).trim().replace(/\\([!-/:-@[-`{-~])/g, '$1');
      return { label: [open + 1, close], url, next: j + 1 };
    }
  }
  return null;
}

/** How many marker characters one pairing consumes: 2 for the doubled style, 1 for italic, 0 for no pairing. */
function pairing(opener: Run, closer: Run): number {
  const marker = MARKERS[opener.ch]!;
  // A word-bound marker never pairs inside a word: snake_case and __init__ stay literal.
  const bounded = opener.boundBefore && closer.boundAfter;
  if (opener.length >= 2 && closer.length >= 2 && (!marker.wordBound || bounded)) return 2;
  // A single star pairs only at word edges, so 5*6 and 7*8 keeps its stars.
  return marker.one && bounded ? 1 : 0;
}

function literal(items: Item[]): Node[] {
  const out: Node[] = [];
  for (const item of items) {
    const node: Node = 'node' in item ? item.node : { type: 'text', value: item.run.ch.repeat(item.run.length) };
    const last = out[out.length - 1];
    if (node.type === 'text' && last?.type === 'text') (last as { value: string }).value += (node as { value: string }).value;
    else if (node.type !== 'text' || (node as { value: string }).value) out.push(node);
  }
  return out;
}

function markdownInline(s: string, start: number, end: number): Node[] {
  const items: Item[] = [];
  let text = '';
  const flush = () => { if (text) { items.push({ node: { type: 'text', value: text } }); text = ''; } };
  let i = start;
  while (i < end) {
    const ch = s[i]!;
    if (ch === '\\' && i + 1 < end && PUNCTUATION.test(s[i + 1]!)) { text += s[i + 1]; i += 2; continue; }
    if (ch === '`') {
      const code = codeSpanEnd(s, i, end);
      if (code && code.content[1] > code.content[0]) {
        flush();
        items.push({ node: { type: 'code', children: [{ type: 'text', value: s.slice(...code.content) }] } });
        i = code.next;
        continue;
      }
    }
    const image = ch === '!' && s[i + 1] === '[';
    if (ch === '[' || image) {
      const link = bracketLink(s, image ? i + 1 : i, end);
      if (link) {
        flush();
        items.push({ node: linkNode(link.url, image, markdownInline(s, link.label[0], link.label[1]), s, i) });
        i = link.next;
        continue;
      }
    }
    if (Object.hasOwn(MARKERS, ch)) {
      let length = 1;
      while (i + length < end && s[i + length] === ch) length++;
      const before = i > start ? charBefore(s, i) : '';
      const after = i + length < end ? charAfter(s, i + length) : '';
      // A lone ~ or | is ordinary punctuation, and four or more markers in a row are a separator.
      const usable = length <= 3 && (length >= 2 || MARKERS[ch]!.one !== undefined);
      if (usable) {
        flush();
        items.push({ run: { ch, length, open: after !== '' && !/\s/.test(after), close: before !== '' && !/\s/.test(before),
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

  for (let c = 0; c < items.length; c++) {
    const item = items[c]!;
    if (!('run' in item) || !item.run.close) continue;
    const closer = item.run;
    while (closer.length > 0) {
      let found = -1;
      let use = 0;
      for (let o = c - 1; o >= 0 && found < 0; o--) {
        const candidate = items[o]!;
        if (!('run' in candidate) || !candidate.run.open || candidate.run.ch !== closer.ch) continue;
        use = pairing(candidate.run, closer);
        if (use) found = o;
      }
      if (found < 0) break;
      const opener = (items[found] as { run: Run }).run;
      const marker = MARKERS[closer.ch]!;
      const inner = items.splice(found + 1, c - found - 1);
      items.splice(found + 1, 0, { node: { type: use === 2 ? marker.two : marker.one!, children: literal(inner) } });
      opener.length -= use;
      closer.length -= use;
      c = found + 2;
      if (opener.length === 0) { items.splice(found, 1); c--; }
    }
  }
  return literal(items);
}

const FENCE = /^```([A-Za-z0-9_+#.-]{0,32})[ \t]*$/;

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

function flatten(nodes: Node[]): Compiled {
  let text = '';
  const spans: Span[] = [];
  const walk = (list: Node[]) => {
    for (const node of list) {
      if (node.type === 'text') { text += (node as { value: string }).value; continue; }
      const start = text.length;
      walk((node as { children: Node[] }).children);
      const attrs = (node as { attrs?: Attrs }).attrs ?? {};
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

/**
 * Telegram drops whitespace at the edges of a message and of formatted ranges. Apply the same rule
 * locally so the preview equals the delivered message. A custom emoji always covers its exact glyph.
 */
export function normalizeCompiled(input: Compiled): Compiled {
  const lead = input.text.length - input.text.trimStart().length;
  const text = input.text.trim();
  const spans: Span[] = [];
  for (const span of input.spans) {
    let start = Math.max(0, span.offset - lead);
    let end = Math.min(text.length, span.offset + span.length - lead);
    if (span.type !== 'custom_emoji') {
      while (start < end && /\s/.test(text[start]!)) start++;
      while (end > start && /\s/.test(text[end - 1]!)) end--;
    }
    if (end > start) spans.push({ ...span, offset: start, length: end - start });
  }
  // Parents before their children, as Telegram orders nested entities.
  spans.sort((a, b) => a.offset - b.offset || b.length - a.length);
  return { text, spans };
}

export function compileMarkup(source: string, format: Exclude<MarkupFormat, 'plain'>): Compiled {
  return normalizeCompiled(flatten(format === 'html' ? parseHtml(source) : parseMarkdown(source)));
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
  const ordered = [...spans].sort((a, b) => a.offset - b.offset || b.length - a.length);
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
