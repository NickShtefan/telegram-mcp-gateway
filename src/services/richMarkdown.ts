/**
 * The two ways a model writes a rich message, and the one way the gateway shows it.
 *
 * Markdown: headings, paragraphs, lists with checkboxes and nesting, quotes, fenced code, $$ formulas $$, dividers, {#anchors},
 * pipe tables and files on lines of their own, ![caption](as_... "credit"), plus short directives for what Markdown has no syntax for:
 *
 *   ::: details open | Title        ::: quote collapsed | Credit     ::: pullquote | Credit
 *   ::: footer                      ::: table bordered striped compact | Caption
 *   ::: collage | Caption           ::: slideshow | Caption          (files on lines of their own inside)
 *   ::: buttons center              (a row of buttons, one per line; left, center, right or none for the whole width)
 *   ::: json                        (exact blocks as JSON, the same form as request_json rich.blocks; a map is written here)
 *
 * Each directive ends at a line holding only ":::". JSON: blocks with a "type", whose texts are inline Markdown strings. A button,
 * in a row or inside a text, is [label](target){button} or {button primary}: the target an address, tg://user?id=... or copy:words.
 *
 * Both compile to one tree (richMessage.ts). The gateway renders that tree back to this Markdown for the preview and for reading,
 * and checks that each rendered block reads back as the same block: a block Markdown cannot express is shown as ::: json.
 */
import { GatewayError } from '../core/errors.js';
import { fileRefProblem } from './fileUrl.js';
import { addressAt, ANCHOR_NAME, buttonNode, buttonStyle, buttonTarget, charBefore, fileLine, markdownInline, MarkupError, PATH_CHAR, PUNCTUATION, WORD, type AddressMemo } from './sendMarkup.js';
import { ASSET_ID, canonicalText, comparable, inlineOf, listLabel, listValues, MAP_RATIO_MAX, MAP_SIDES_MAX, MAP_ZOOM_MAX, MAX_BLOCK_NESTING, MAX_ROMAN, plainText, RICH_FILE_KINDS, richVersion, richFiles, ROW_BUTTONS_MAX, stableJson, type Align, type Block, type ButtonPiece, type Cell, type FileBlock, type GalleryLayout, type Inline, type ListItem, type ListType, type RichDoc, type RichFileKind, type VAlign } from './richMessage.js';

const invalid = (message: string): never => { throw new GatewayError('INVALID_ARGUMENT', message); };

/** One line of the source: its text and the index of its first character in the whole source. */
interface Line { text: string; at: number }

export const BLOCKS_TOO_DEEP = `Blocks are nested more than ${MAX_BLOCK_NESTING} levels deep here.`;
const tooDeep = BLOCKS_TOO_DEEP;

class Parser {
  private depth = 0;

  constructor(private readonly source: string) {}

  fail(problem: string, at: number): never {
    throw new MarkupError(problem, this.source, at);
  }

  /** The rich text of lines joined by line breaks. An error inside is named at its place in the whole source. */
  inline(lines: Line[]): Inline[] {
    const joined = lines.map(line => line.text).join('\n');
    try {
      return inlineOf(markdownInline(joined, 0, joined.length, true));
    } catch (err) {
      if (!(err instanceof MarkupError) || err.source !== joined) throw err;
      let at = err.index;
      for (const line of lines) {
        if (at <= line.text.length) this.fail(err.problem, line.at + at);
        at -= line.text.length + 1;
      }
      return this.fail(err.problem, lines[lines.length - 1]!.at);
    }
  }

  blocks(lines: Line[]): Block[] {
    if (this.depth >= MAX_BLOCK_NESTING) this.fail(tooDeep, lines[0]?.at ?? 0);
    this.depth++;
    try {
      return this.blocksAt(lines);
    } finally {
      this.depth--;
    }
  }

  private blocksAt(lines: Line[]): Block[] {
    const out: Block[] = [];
    let n = 0;
    while (n < lines.length) {
      const line = lines[n]!;
      if (line.text.trim() === '') { n++; continue; }
      // A divider before a list: "- - -" and "* * *" divide.
      if (DIVIDER.test(line.text)) { out.push({ t: 'divider' }); n++; continue; }
      const block = this.fence(lines, n) ?? this.math(lines, n) ?? this.directive(lines, n) ?? this.quote(lines, n) ?? this.list(lines, n) ?? this.table(lines, n);
      if (block) { out.push(...block.blocks); n = block.next; continue; }
      const heading = headingOf(line.text);
      if (heading) {
        if (heading.text.trim() === '') this.fail('A heading needs words after its # marks.', line.at);
        out.push({ t: 'heading', level: heading.level as 1, text: this.inline([{ text: heading.text, at: line.at + heading.at }]) });
        n++;
        continue;
      }
      const anchor = ANCHOR_LINE.exec(line.text);
      if (anchor) { out.push({ t: 'anchor', name: anchor[1]! }); n++; continue; }
      const file = this.file(line);
      if (file) { out.push(file); n++; continue; }
      // A paragraph runs to a blank line or to a line that starts another block.
      const body: Line[] = [];
      while (n < lines.length && lines[n]!.text.trim() !== '' && (body.length === 0 || !this.interrupts(lines, n))) {
        const raw = lines[n]!;
        const lead = raw.text.length - raw.text.trimStart().length;
        body.push({ text: raw.text.trim(), at: raw.at + lead });
        n++;
      }
      out.push({ t: 'paragraph', text: this.inline(body) });
    }
    return out;
  }

  /** Whether line n starts a block that ends the paragraph before it. */
  private interrupts(lines: Line[], n: number): boolean {
    const text = lines[n]!.text;
    return FENCE.test(text) || mathLine(text) !== null || MATH_FENCE.test(text) || DIRECTIVE.test(text) || /^ {0,3}>/.test(text) || /^ {0,3}#{1,6}(?:[ \t]|$)/.test(text)
      || DIVIDER.test(text) || ANCHOR_LINE.test(text) || /^ {0,3}(?:[-*+]|1[.)])[ \t]+\S/.test(text) || this.tableAt(lines, n) || (FILE_START.test(text) && fileLine(text) !== null);
  }

  /** A line that is one file: ![caption](as_...) or ![caption](https://...), with a credit in quotes after the ID or URL if it has one. */
  private file(line: Line): FileBlock | null {
    const found = FILE_START.test(line.text) ? fileLine(line.text) : null;
    if (!found) return null;
    const problem = fileRefProblem(found.asset);
    if (problem) this.fail(`The file ${found.asset}: ${problem}.`, line.at);
    const words = ([from, to]: [number, number]): Inline[] => (to > from ? this.inline([{ text: line.text.slice(from, to), at: line.at + from }]) : []);
    return { t: 'file', media: found.asset, as: null, caption: words(found.caption), credit: found.credit ? words(found.credit) : [], spoiler: false };
  }

  private fence(lines: Line[], n: number): { blocks: Block[]; next: number } | null {
    const open = FENCE.exec(lines[n]!.text);
    if (!open) return null;
    const indent = open[1]!.length;
    const marks = open[2]!;
    const language = open[3] ?? '';
    if (marks[0] === '`' && (open[4] ?? '').includes('`')) return null;
    if (!/^[A-Za-z0-9_+#.-]{0,32}$/.test(language)) this.fail('The language of a code block is a word of up to 32 letters, digits or _ + # . -', lines[n]!.at);
    let close = n + 1;
    const closing = new RegExp(`^ {0,3}${marks[0] === '`' ? '`' : '~'}{${marks.length},}[ \\t]*$`);
    while (close < lines.length && !closing.test(lines[close]!.text)) close++;
    if (close >= lines.length) this.fail(`This code block is never closed. End it with a line containing only ${marks}.`, lines[n]!.at);
    const text = lines.slice(n + 1, close).map(line => dedent(line.text, indent)).join('\n');
    return { blocks: [{ t: 'code', text, language }], next: close + 1 };
  }

  private math(lines: Line[], n: number): { blocks: Block[]; next: number } | null {
    const line = lines[n]!;
    const one = mathLine(line.text);
    if (one !== null) return { blocks: [{ t: 'math', src: one.trim() }], next: n + 1 };
    if (!MATH_FENCE.test(line.text)) return null;
    let close = n + 1;
    while (close < lines.length && !MATH_FENCE.test(lines[close]!.text)) close++;
    if (close >= lines.length) this.fail('This formula is never closed. End it with a line containing only $$.', line.at);
    const src = lines.slice(n + 1, close).map(inner => inner.text).join('\n').trim();
    if (src === '') this.fail('A formula between $$ lines is empty.', line.at);
    return { blocks: [{ t: 'math', src }], next: close + 1 };
  }

  private directive(lines: Line[], n: number): { blocks: Block[]; next: number } | null {
    const line = lines[n]!;
    const open = DIRECTIVE.exec(line.text);
    if (!open) return null;
    const name = open[1]!.toLowerCase();
    // The innermost open directive ends at the next line holding only colons.
    let depth = 1;
    let close = n + 1;
    for (; close < lines.length; close++) {
      if (DIRECTIVE.test(lines[close]!.text)) depth++;
      else if (/^ {0,3}:{3,}[ \t]*$/.test(lines[close]!.text) && --depth === 0) break;
    }
    if (close >= lines.length) this.fail(`This ::: ${name} block is never closed. End it with a line containing only :::.`, line.at);
    const inner = lines.slice(n + 1, close);
    const rest = open[2] ?? '';
    const restAt = line.at + line.text.length - rest.length;
    const bar = rest.indexOf('|');
    const flags = (bar >= 0 ? rest.slice(0, bar) : '').trim().split(/\s+/).filter(Boolean).map(flag => flag.toLowerCase());
    const raw = bar >= 0 ? rest.slice(bar + 1) : rest;
    const lead = raw.length - raw.trimStart().length;
    const text: Line = { text: raw.trim(), at: restAt + (bar >= 0 ? bar + 1 : 0) + lead };
    const allow = (known: string[]): void => {
      const stray = flags.find(flag => !known.includes(flag));
      if (stray) this.fail(known.length ? `::: ${name} takes the flags ${known.join(', ')} before "|", not "${stray}".` : `::: ${name} takes no flags.`, restAt);
    };
    const words = (): Inline[] => (text.text === '' ? [] : this.inline([text]));
    const next = close + 1;
    const one = (what: string): Inline[] => {
      const blocks = this.blocks(inner);
      if (blocks.length !== 1 || blocks[0]!.t !== 'paragraph') this.fail(`::: ${name} holds one paragraph: ${what}.`, line.at);
      return (blocks[0] as { text: Inline[] }).text;
    };
    switch (name) {
      case 'details': {
        allow(['open']);
        if (text.text === '') this.fail('::: details needs a title after "|": ::: details | Title, or ::: details open | Title for one shown open.', line.at);
        return { blocks: [{ t: 'details', title: words(), open: flags.includes('open'), blocks: this.blocks(inner) }], next };
      }
      case 'quote':
        allow(['collapsed']);
        return { blocks: [{ t: 'quote', blocks: this.blocks(inner), credit: words(), collapsed: flags.includes('collapsed') }], next };
      case 'pullquote':
        allow([]);
        return { blocks: [{ t: 'pullquote', text: one('the quoted words'), credit: words() }], next };
      case 'footer':
        allow([]);
        if (text.text !== '') this.fail('::: footer takes its words on the lines inside it.', line.at);
        return { blocks: [{ t: 'footer', text: one('the words of the footer') }], next };
      case 'table': {
        allow(['bordered', 'striped', 'compact']);
        const blocks = this.blocks(inner);
        if (blocks.length !== 1 || blocks[0]!.t !== 'table') this.fail('::: table holds one pipe table.', line.at);
        const table = blocks[0] as Extract<Block, { t: 'table' }>;
        return { blocks: [{ ...table, caption: words(), bordered: flags.includes('bordered'), striped: flags.includes('striped'), compact: flags.includes('compact') }], next };
      }
      case 'collage': case 'slideshow': {
        allow([]);
        const items = this.blocks(inner);
        if (items.length === 0 || items.some(item => item.t !== 'file')) {
          this.fail(`::: ${name} holds files only, each ![caption](as_...) on a line of its own, or {"type":"media",...} in ::: json.`, line.at);
        }
        return { blocks: [{ t: 'gallery', layout: name as GalleryLayout, items, caption: words(), credit: [] }], next };
      }
      case 'buttons': {
        // The side the row keeps to stands after the name, with or without "|": ::: buttons center.
        const sides = (bar >= 0 ? [...flags, ...(text.text === '' ? [] : [text.text.toLowerCase()])] : text.text.toLowerCase().split(/\s+/).filter(Boolean));
        if (sides.length > 1 || (sides.length === 1 && !ALIGNS.includes(sides[0]!))) this.fail('::: buttons takes left, center or right, or nothing for a row as wide as the message.', restAt);
        // Buttons on lines of their own, blank lines between them or not.
        const blocks = this.blocks(inner);
        const pieces = blocks.every(block => block.t === 'paragraph') ? blocks.flatMap(block => (block as { text: Inline[] }).text) : null;
        if (!pieces || pieces.some(piece => piece.t !== 'button' && !(piece.t === 'text' && piece.v.trim() === ''))) {
          this.fail('::: buttons holds buttons only, each [label](https://...){button} on a line of its own.', line.at);
        }
        try {
          return { blocks: [buttonRowOf(pieces.filter((piece): piece is ButtonPiece => piece.t === 'button'), (sides[0] as Align | undefined) ?? null, key => (key ? `::: buttons ${key}` : '::: buttons'))], next };
        } catch (err) {
          if (err instanceof GatewayError) this.fail(err.message, line.at);
          throw err;
        }
      }
      case 'json': {
        allow([]);
        let value: unknown;
        try { value = JSON.parse(inner.map(item => item.text).join('\n')); } catch { this.fail('::: json holds one JSON block or an array of blocks.', line.at); }
        const blocks = Array.isArray(value) ? value : [value];
        try {
          return { blocks: jsonBlocks(blocks, 'json', this.depth - 1), next };
        } catch (err) {
          if (err instanceof GatewayError) this.fail(err.message, line.at);
          throw err;
        }
      }
      default:
        return this.fail(`Unknown directive ::: ${name}. Known: details, quote, pullquote, footer, table, collage, slideshow, buttons, json.`, line.at);
    }
  }

  private quote(lines: Line[], n: number): { blocks: Block[]; next: number } | null {
    if (!/^ {0,3}>/.test(lines[n]!.text)) return null;
    const body: Line[] = [];
    let at = n;
    while (at < lines.length && /^ {0,3}>/.test(lines[at]!.text)) {
      const { text, at: start } = lines[at]!;
      const mark = text.indexOf('>');
      const cut = mark + (text[mark + 1] === ' ' ? 2 : 1);
      body.push({ text: text.slice(cut), at: start + cut });
      at++;
    }
    const collapsed = /^\[!collapsed\][ \t]*$/i.test(body[0]!.text);
    if (collapsed) body.shift();
    return { blocks: [{ t: 'quote', blocks: this.blocks(body), credit: [], collapsed }], next: at };
  }

  private list(lines: Line[], n: number): { blocks: Block[]; next: number } | null {
    const first = ITEM.exec(lines[n]!.text);
    if (!first) return null;
    const ordered = /\d/.test(first[2]!);
    const items: ListItem[] = [];
    const start = ordered ? Number.parseInt(first[2]!, 10) : 1;
    let at = n;
    while (at < lines.length) {
      const marker = ITEM.exec(lines[at]!.text);
      if (!marker || /\d/.test(marker[2]!) !== ordered) break;
      const { text, at: lineAt } = lines[at]!;
      const markerEnd = marker[1]!.length + marker[2]!.length;
      const gap = marker[3]?.length ?? 0;
      // The content of an item starts after its marker and up to four spaces; more spaces belong to the content.
      const contentIndent = markerEnd + (gap === 0 || gap > 4 ? 1 : gap);
      const firstText = text.slice(Math.min(text.length, contentIndent));
      const body: Line[] = [{ text: firstText, at: lineAt + Math.min(text.length, contentIndent) }];
      at++;
      let blank = false;
      while (at < lines.length) {
        const next = lines[at]!;
        if (next.text.trim() === '') { body.push({ text: '', at: next.at }); blank = true; at++; continue; }
        const indent = indentOf(next.text);
        if (indent >= contentIndent) {
          const cut = cutAt(next.text, contentIndent);
          body.push({ text: next.text.slice(cut), at: next.at + cut });
          blank = false;
          at++;
          continue;
        }
        // A line that is not indented continues the last paragraph of the item when nothing else starts there.
        const lastText = body[body.length - 1]!.text;
        if (!blank && lastText.trim() !== '' && !ITEM.test(next.text) && !this.interrupts(lines, at)) {
          const lead = next.text.length - next.text.trimStart().length;
          body.push({ text: next.text.trimStart(), at: next.at + lead });
          at++;
          continue;
        }
        break;
      }
      while (body.length > 1 && body[body.length - 1]!.text.trim() === '') body.pop();
      const check = /^\[( |x|X)\](?:[ \t]+|$)/.exec(body[0]!.text);
      if (check) body[0] = { text: body[0]!.text.slice(check[0].length), at: body[0]!.at + check[0].length };
      items.push({ blocks: this.blocks(body), ...(check ? { checked: check[1] !== ' ' } : {}) });
      // A blank line ends the list unless the next line is another item of it.
      if (at < lines.length && lines[at - 1]!.text.trim() === '' && !ITEM.test(lines[at]!.text)) break;
    }
    return { blocks: [{ t: 'list', ordered: ordered ? '1' : null, start, items }], next: at };
  }

  /** Whether a pipe table starts at line n: a row, then a delimiter row with as many columns. */
  private tableAt(lines: Line[], n: number): boolean {
    const head = lines[n]?.text;
    const delimiter = lines[n + 1]?.text;
    if (head === undefined || delimiter === undefined || !head.includes('|') || !DELIMITER_ROW.test(delimiter)) return false;
    return splitRow(head).length === splitRow(delimiter).length;
  }

  private table(lines: Line[], n: number): { blocks: Block[]; next: number } | null {
    if (!this.tableAt(lines, n)) return null;
    const aligns: Align[] = splitRow(lines[n + 1]!.text).map(cell => {
      const spec = cell.text.trim();
      return spec.startsWith(':') && spec.endsWith(':') ? 'center' : spec.endsWith(':') ? 'right' : 'left';
    });
    const rows: Cell[][] = [];
    const row = (line: Line, header: boolean): void => {
      const cells = splitRow(line.text);
      // A file right after a table, with "|" in its caption, reads as a row: Markdown ends a table at a blank line.
      if (cells.length > aligns.length) this.fail(`This row has ${cells.length} cells; the header of the table has ${aligns.length}.${!header && FILE_START.test(line.text) && fileLine(line.text) ? ' A file after a table needs a blank line before it.' : ''}`, line.at);
      rows.push(aligns.map((align, index) => {
        const cell = cells[index];
        const raw = cell?.text ?? '';
        const lead = raw.length - raw.trimStart().length;
        const text = cell && raw.trim() !== '' ? this.inline([{ text: raw.trim(), at: line.at + cell.at + lead }]) : [];
        return { text, header, align, valign: 'middle', colspan: 1, rowspan: 1 } satisfies Cell;
      }));
    };
    row(lines[n]!, true);
    let at = n + 2;
    while (at < lines.length && lines[at]!.text.trim() !== '' && lines[at]!.text.includes('|') && !this.interruptsTable(lines[at]!.text)) row(lines[at++]!, false);
    return { blocks: [{ t: 'table', caption: [], bordered: false, striped: false, compact: false, rows }], next: at };
  }

  private interruptsTable(text: string): boolean {
    return FENCE.test(text) || DIRECTIVE.test(text) || /^ {0,3}>/.test(text) || /^ {0,3}#{1,6}(?:[ \t]|$)/.test(text);
  }
}

const FENCE = /^( {0,3})(`{3,}|~{3,})[ \t]*([^\s`]*)(.*)$/;
const MATH_FENCE = /^ {0,3}\$\$[ \t]*$/;
const DIRECTIVE = /^ {0,3}:{3,}[ \t]*([A-Za-z][\w-]*)(.*)$/;
const DIVIDER = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const ANCHOR_LINE = /^ {0,3}\{#([\p{L}\p{N}_-]{1,64})\}[ \t]*$/u;
/** How a line that may be a file starts: the line is a file only when all of it is one, which fileLine finds out. */
const FILE_START = /^\s*!\[/;
/** A list item: indentation, marker, the spaces after it and its text. */
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])(?:([ \t]+)(?=\S)|[ \t]*$)/;
const DELIMITER_ROW = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

/** Index after the spaces and tabs that end `text`. Linear, where a regular expression ending in [ \t]*$ is not on long runs of spaces. */
function trimmedEnd(text: string, from = 0): number {
  let end = text.length;
  while (end > from && (text[end - 1] === ' ' || text[end - 1] === '\t')) end--;
  return end;
}

/**
 * A heading line: its level, its words and their place in the line. The words run from the first non-space after the # marks to the
 * last one before a closing run of # marks that follows a space, as in "## Title ##".
 */
function headingOf(text: string): { level: number; text: string; at: number } | null {
  const open = /^ {0,3}(#{1,6})(?=[ \t]|$)/.exec(text);
  if (!open) return null;
  let start = open[0].length;
  while (start < text.length && (text[start] === ' ' || text[start] === '\t')) start++;
  let end = trimmedEnd(text, start);
  let marks = end;
  while (marks > start && text[marks - 1] === '#') marks--;
  if (marks < end && marks > start && (text[marks - 1] === ' ' || text[marks - 1] === '\t')) end = trimmedEnd(text.slice(0, marks), start);
  return { level: open[1]!.length, text: text.slice(start, end), at: start };
}

/** The formula of a line "$$ formula $$", or null. */
function mathLine(text: string): string | null {
  const open = /^ {0,3}\$\$/.exec(text);
  if (!open) return null;
  const end = trimmedEnd(text);
  if (end - open[0].length < 3 || text[end - 1] !== '$' || text[end - 2] !== '$') return null;
  const inner = text.slice(open[0].length, end - 2);
  return /\S/.test(inner) ? inner : null;
}

function indentOf(text: string): number {
  let width = 0;
  for (const ch of text) {
    if (ch === ' ') width++;
    else if (ch === '\t') width += 4 - (width % 4);
    else break;
  }
  return width;
}

/** Index after the first `width` columns of indentation. */
function cutAt(text: string, width: number): number {
  let seen = 0;
  let i = 0;
  while (i < text.length && seen < width && (text[i] === ' ' || text[i] === '\t')) {
    seen += text[i] === '\t' ? 4 - (seen % 4) : 1;
    i++;
  }
  return i;
}

function dedent(text: string, width: number): string {
  return text.slice(cutAt(text, width));
}

/** Cells of a table row, split at pipes that are not escaped, each with its index in the row's text. */
function splitRow(text: string): Array<{ text: string; at: number }> {
  const cells: Array<{ text: string; at: number }> = [];
  let start = 0;
  let i = 0;
  const trimmed = text.trimEnd();
  if (/^\s*\|/.test(trimmed)) { start = trimmed.indexOf('|') + 1; i = start; }
  for (; i < trimmed.length; i++) {
    if (trimmed[i] === '\\') { i++; continue; }
    if (trimmed[i] === '|') { cells.push({ text: trimmed.slice(start, i), at: start }); start = i + 1; }
  }
  if (start < trimmed.length || !trimmed.endsWith('|')) cells.push({ text: trimmed.slice(start), at: start });
  return cells;
}

/** The blocks of a rich message written in Markdown. Errors name their line and column. */
export function parseRichMarkdown(source: string): Block[] {
  const lines: Line[] = [];
  let at = 0;
  for (const text of source.split('\n')) { lines.push({ text: text.replace(/\r$/, ''), at }); at += text.length + 1; }
  return new Parser(source).blocks(lines);
}

// ---------- JSON blocks ----------

type Json = Record<string, unknown>;

function object(value: unknown, path: string): Json {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(`${path} is a JSON object.`);
  return value as Json;
}

function keys(value: Json, path: string, allowed: string[]): void {
  const stray = Object.keys(value).find(key => !allowed.includes(key));
  if (stray) invalid(`${path} has no key "${stray}". Its keys: ${allowed.join(', ')}.`);
}

function string(value: unknown, path: string, optional = false): string {
  if (value === undefined && optional) return '';
  if (typeof value !== 'string') return invalid(`${path} is a string.`);
  return value;
}

function flag(value: unknown, path: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') return invalid(`${path} is true or false.`);
  return value;
}

function integer(value: unknown, path: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) return invalid(`${path} is a whole number from ${min} to ${max}.`);
  return value;
}

/** A text of a JSON block: inline Markdown of a rich message. */
function words(value: unknown, path: string, optional = false): Inline[] {
  const text = string(value, path, optional);
  try {
    return inlineOf(markdownInline(text, 0, text.length, true));
  } catch (err) {
    // In JSON a file is a block of its own, not a line of a text.
    if (err instanceof GatewayError) invalid(`${path}: ${err.message.replace(/A file of a rich message stands on a line of its own: !\[caption\]\(as_\.\.\.\) or !\[caption\]\(https:\/\/\.\.\.\), not inside other words\./, 'A file of a rich message is a block of its own: {"type":"media","media":"as_..."} or {"type":"media","media":"https://..."}.')}`);
    throw err;
  }
}

function needWords(value: unknown, path: string): Inline[] {
  const text = words(value, path);
  if (plainText(text).trim() === '' && !shows(text)) invalid(`${path} is empty.`);
  return text;
}

/** Whether a text without words still holds something: a custom emoji, a formula, code or an anchor, at any depth. */
export function shows(text: Inline[]): boolean {
  return text.some(piece => piece.t === 'emoji' || piece.t === 'math' || piece.t === 'code' || piece.t === 'anchor' || ('c' in piece && shows(piece.c)));
}

const BLOCK_KEYS: Record<string, string[]> = {
  heading: ['level', 'text'], paragraph: ['text'], code: ['text', 'language'], math: ['source'], footer: ['text'], divider: [], anchor: ['name'],
  list: ['ordered', 'start', 'reversed', 'items'], quote: ['blocks', 'credit', 'collapsed'], pullquote: ['text', 'credit'], details: ['title', 'open', 'blocks'],
  table: ['caption', 'bordered', 'striped', 'compact', 'rows'], media: ['media', 'as', 'caption', 'credit', 'spoiler'],
  collage: ['items', 'caption', 'credit'], slideshow: ['items', 'caption', 'credit'], map: ['lat', 'lon', 'zoom', 'width', 'height', 'caption', 'credit'],
  buttons: ['align', 'buttons'],
};
const ALIGNS: readonly string[] = ['left', 'center', 'right'];

/** A row of buttons, 1 to 8 as Telegram shows them. Shared by Markdown, JSON blocks and HTML. */
export function buttonRowOf(buttons: ButtonPiece[], align: Align | null, name: Naming): Block {
  if (buttons.length === 0 || buttons.length > ROW_BUTTONS_MAX) invalid(`${name('')} holds 1 to ${ROW_BUTTONS_MAX} buttons, as Telegram shows them in a row, not ${buttons.length}.`);
  return { t: 'buttons', align, buttons };
}

/** A button of a JSON row: {"text":"Open","url":"https://..."}, {"text":"Copy","copy_text":"words"}, with a "style" if any. */
function jsonButton(value: unknown, path: string): ButtonPiece {
  const button = object(value, path);
  keys(button, path, ['text', 'url', 'copy_text', 'style']);
  if ((button.url === undefined) === (button.copy_text === undefined)) invalid(`${path} has "url" or "copy_text", one of them.`);
  const label = string(button.text, `${path}.text`);
  const copy = button.url === undefined;
  const target = copy ? string(button.copy_text, `${path}.copy_text`) : string(button.url, `${path}.url`);
  const style = button.style === undefined || button.style === null ? undefined : string(button.style, `${path}.style`);
  try {
    return inlineOf([buttonNode(buttonTarget(target, target, 0, copy ? 'copy' : 'address'), buttonStyle(style, label, 0), markdownInline(label, 0, label.length, true), label, 0)])[0] as ButtonPiece;
  } catch (err) {
    if (err instanceof MarkupError) invalid(`${path}: ${err.problem}`);
    throw err;
  }
}

/** Blocks of a JSON array. Inside a quote, details or a list item it may be empty, as `>` alone is in Markdown; elsewhere it is not. */
function blockList(value: unknown, path: string, depth: number, empty = true): Block[] {
  if (!Array.isArray(value)) return invalid(`${path} is an array of blocks.`);
  if (value.length === 0 && !empty) invalid(`${path} holds at least one block.`);
  if (depth >= MAX_BLOCK_NESTING) invalid(`${path}: ${tooDeep}`);
  return value.map((item, index) => jsonBlock(item, `${path}.${index}`, depth + 1));
}

/**
 * Blocks written as JSON. `path` names the place of an error, such as request_json.rich.blocks; `depth` is how deep they already
 * sit when a ::: json directive holds them.
 */
export function jsonBlocks(value: unknown[], path: string, depth = 0): Block[] {
  return blockList(value, path, depth, false);
}

function jsonBlock(value: unknown, path: string, depth: number): Block {
  const block = object(value, path);
  const type = block.type;
  if (typeof type !== 'string' || !Object.hasOwn(BLOCK_KEYS, type)) {
    return invalid(`${path}.type is one of ${Object.keys(BLOCK_KEYS).join(', ')}.`);
  }
  keys(block, path, ['type', ...BLOCK_KEYS[type]!]);
  switch (type) {
    case 'heading': return { t: 'heading', level: integer(block.level, `${path}.level`, 1, 6, 1) as 1, text: needWords(block.text, `${path}.text`) };
    case 'paragraph': return { t: 'paragraph', text: needWords(block.text, `${path}.text`) };
    case 'code': {
      const language = string(block.language, `${path}.language`, true);
      if (!/^[A-Za-z0-9_+#.-]{0,32}$/.test(language)) invalid(`${path}.language is a word of up to 32 letters, digits or _ + # . -`);
      return { t: 'code', text: string(block.text, `${path}.text`), language };
    }
    case 'math': {
      const src = string(block.source, `${path}.source`);
      if (src.trim() === '') invalid(`${path}.source is empty.`);
      return { t: 'math', src };
    }
    case 'footer': return { t: 'footer', text: needWords(block.text, `${path}.text`) };
    case 'divider': return { t: 'divider' };
    case 'anchor': {
      const name = string(block.name, `${path}.name`);
      if (!ANCHOR_NAME.test(name)) invalid(`${path}.name is 1 to 64 letters, digits, "_" or "-".`);
      return { t: 'anchor', name };
    }
    case 'list': {
      const ordered = block.ordered === undefined || block.ordered === false ? null : block.ordered === true ? '1'
        : typeof block.ordered === 'string' && ['1', 'a', 'A', 'i', 'I'].includes(block.ordered) ? block.ordered as ListType
          : invalid(`${path}.ordered is false, true, or one of "1", "a", "A", "i", "I".`);
      if (ordered === null && block.start !== undefined) invalid(`${path}.start numbers an ordered list: add "ordered":true.`);
      const reversed = flag(block.reversed, `${path}.reversed`);
      if (ordered === null && reversed) invalid(`${path}.reversed counts an ordered list down: add "ordered":true.`);
      if (!Array.isArray(block.items) || block.items.length === 0) invalid(`${path}.items is an array of at least one item.`);
      const items = (block.items as unknown[]).map((item, index) => listItem(item, `${path}.items.${index}`, depth));
      return listOf(ordered, block.start, items, key => (key ? `${path}.${key}` : path), undefined, reversed);
    }
    case 'quote': return { t: 'quote', blocks: blockList(block.blocks, `${path}.blocks`, depth), credit: words(block.credit, `${path}.credit`, true), collapsed: flag(block.collapsed, `${path}.collapsed`) };
    case 'pullquote': return { t: 'pullquote', text: needWords(block.text, `${path}.text`), credit: words(block.credit, `${path}.credit`, true) };
    case 'details': return { t: 'details', title: needWords(block.title, `${path}.title`), open: flag(block.open, `${path}.open`), blocks: blockList(block.blocks, `${path}.blocks`, depth) };
    case 'media': {
      const media = string(block.media, `${path}.media`);
      const problem = fileRefProblem(media);
      if (problem) invalid(`${path}.media: ${problem}.`);
      const as = block.as === undefined ? null : typeof block.as === 'string' && (RICH_FILE_KINDS as readonly string[]).includes(block.as) ? block.as as RichFileKind
        : invalid(`${path}.as is one of ${RICH_FILE_KINDS.join(', ')}; without it the file is shown as what it holds.`);
      return { t: 'file', media, as, caption: words(block.caption, `${path}.caption`, true), credit: words(block.credit, `${path}.credit`, true), spoiler: flag(block.spoiler, `${path}.spoiler`) };
    }
    case 'collage': case 'slideshow': {
      if (!Array.isArray(block.items) || block.items.length === 0) invalid(`${path}.items is an array of at least one file: {"type":"media","media":"as_..."}.`);
      const items = blockList(block.items, `${path}.items`, depth);
      const stray = items.findIndex(item => item.t !== 'file');
      if (stray >= 0) invalid(`${path}.items.${stray} is a file: {"type":"media","media":"as_..."}. A ${type} holds files only.`);
      return { t: 'gallery', layout: type, items, caption: words(block.caption, `${path}.caption`, true), credit: words(block.credit, `${path}.credit`, true) };
    }
    case 'map':
      return mapOf(block, key => (key ? `${path}.${key}` : path), words(block.caption, `${path}.caption`, true), words(block.credit, `${path}.credit`, true));
    case 'buttons': {
      if (!Array.isArray(block.buttons)) invalid(`${path}.buttons is an array of buttons: {"text":"Open","url":"https://..."}.`);
      const align = block.align === undefined || block.align === null ? null : typeof block.align === 'string' && ALIGNS.includes(block.align.toLowerCase()) ? block.align.toLowerCase() as Align
        : invalid(`${path}.align is "left", "center" or "right"; without it the row is as wide as the message.`);
      return buttonRowOf((block.buttons as unknown[]).map((item, index) => jsonButton(item, `${path}.buttons.${index}`)), align, key => (key ? `${path}.${key}` : path));
    }
    default: {
      if (!Array.isArray(block.rows) || block.rows.length === 0) invalid(`${path}.rows is an array of at least one row.`);
      const rows = (block.rows as unknown[]).map((row, r) => {
        if (!Array.isArray(row) || row.length === 0) invalid(`${path}.rows.${r} is an array of at least one cell.`);
        return (row as unknown[]).map((cell, c) => tableCell(cell, `${path}.rows.${r}.${c}`));
      });
      return { t: 'table', caption: words(block.caption, `${path}.caption`, true), bordered: flag(block.bordered, `${path}.bordered`),
        striped: flag(block.striped, `${path}.striped`), compact: flag(block.compact, `${path}.compact`), rows };
    }
  }
}

/** Says where a value was written: `name("start")` for one value, `name("")` for the block. */
type Naming = (key: string) => string;

/**
 * A numbered or bulleted list of `items`, counting from `start`, down when `reversed` (from the number of items without a start),
 * an item with a value of its own taking that number and the items after it counting on from it. Digits count from 0, letters and
 * Roman numerals from 1, Roman numerals up to MAX_ROMAN, past which `advice` says how to number it instead. Shared by JSON blocks and
 * HTML.
 *
 * The list comes out as Telegram keeps it, so that it reads back the same: numbered as its first item is, its start the number of
 * that item, and an item naming a value or a numbering only where it does not follow from the items before it.
 */
export function listOf(ordered: ListType | null, start: unknown, items: ListItem[], name: Naming, advice = 'Lower "start", or number it with "1".', reversed = false): Block {
  if (ordered === null) {
    const own = items.findIndex(item => item.value !== undefined || item.type !== undefined);
    if (own >= 0) invalid(`${name('')}: item ${own + 1} is numbered on its own, and a bulleted list has no numbers. Make the list ordered.`);
    return { t: 'list', ordered, start: integer(start, name('start'), 0, 999_999_999, 1), items };
  }
  const floor = (type: ListType): number => (type === '1' ? 0 : 1);
  const types = items.map(item => item.type ?? ordered);
  // The start is the number of the first item, in its numbering.
  const first = integer(start, name('start'), floor(types[0] ?? ordered), 999_999_999, reversed ? items.length : 1);
  const listed = { start: first, ...(reversed ? { reversed: true as const } : {}), items };
  const values = listValues(listed);
  /** The item whose own value the count of item `index` runs on from, or -1 when it runs from the start. */
  const origin = (index: number): number => { for (let i = index; i >= 0; i--) if (items[i]!.value !== undefined) return i; return -1; };
  values.forEach((value, index) => {
    const type = types[index]!;
    const from = origin(index);
    if (value < floor(type)) {
      invalid(`${name('')}: item ${index + 1} would count to ${value}, and ${type === '1' ? 'digits count from 0' : 'letters and Roman numerals count from 1'}. `
        + (from >= 0 ? `Raise the value of item ${from + 1}, or give the list fewer items after it.` : 'Raise "start", or give the list fewer items.'));
    }
    if ((type === 'i' || type === 'I') && value > MAX_ROMAN) {
      invalid(`${name('')}: Roman numerals go up to ${MAX_ROMAN}, and item ${index + 1} would count to ${value}. `
        + (items[index]!.type !== undefined ? `Number item ${index + 1} in digits, or lower its count.` : from >= 0 ? `Lower the value of item ${from + 1}.` : advice));
    }
  });
  const numbered = types[0] ?? ordered;
  return { t: 'list', ordered: numbered, start: values[0] ?? first, ...(reversed ? { reversed: true as const } : {}), items: items.map((item, index) => {
    const { value: _value, type: _type, ...rest } = item;
    const follows = index === 0 || values[index] === values[index - 1]! + (reversed ? -1 : 1);
    return { ...rest, ...(follows ? {} : { value: values[index]! }), ...(types[index] !== numbered ? { type: types[index]! } : {}) };
  }) };
}

/** A map around a point, each value within Telegram's bounds. Shared by JSON blocks and HTML. */
export function mapOf(values: { lat?: unknown; lon?: unknown; zoom?: unknown; width?: unknown; height?: unknown }, name: Naming, caption: Inline[], credit: Inline[]): Block {
  const degrees = (value: unknown, key: string, limit: number): number => (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit ? value
    : invalid(`${name(key)} is a number of degrees from -${limit} to ${limit}.`));
  const lat = degrees(values.lat, 'lat', 90);
  const lon = degrees(values.lon, 'lon', 180);
  const width = integer(values.width, name('width'), 1, MAP_SIDES_MAX, 800);
  const height = integer(values.height, name('height'), 1, MAP_SIDES_MAX, 400);
  if (width + height > MAP_SIDES_MAX) invalid(`${name('')}: width and height are ${MAP_SIDES_MAX} pixels together at most.`);
  if (width > height * MAP_RATIO_MAX || height > width * MAP_RATIO_MAX) invalid(`${name('')}: the longer side of a map is at most ${MAP_RATIO_MAX} times the shorter one.`);
  return { t: 'map', lat, lon, zoom: integer(values.zoom, name('zoom'), 0, MAP_ZOOM_MAX, 15), width, height, caption, credit };
}

function listItem(value: unknown, path: string, depth: number): ListItem {
  // An item of words holds one paragraph, as deep as the blocks of an item of blocks.
  if (depth >= MAX_BLOCK_NESTING) invalid(`${path}: ${tooDeep}`);
  if (typeof value === 'string') return { blocks: [{ t: 'paragraph', text: needWords(value, path) }] };
  const item = object(value, path);
  keys(item, path, ['text', 'blocks', 'checked', 'value', 'type']);
  if ((item.text === undefined) === (item.blocks === undefined)) invalid(`${path} has "text" or "blocks", one of them.`);
  const blocks = item.text !== undefined ? [{ t: 'paragraph', text: needWords(item.text, `${path}.text`) } as Block] : blockList(item.blocks, `${path}.blocks`, depth);
  const type = item.type === undefined ? undefined : typeof item.type === 'string' && ['1', 'a', 'A', 'i', 'I'].includes(item.type) ? item.type as ListType
    : invalid(`${path}.type is one of "1", "a", "A", "i", "I".`);
  return { blocks, ...(item.checked !== undefined ? { checked: flag(item.checked, `${path}.checked`) } : {}),
    ...(item.value !== undefined ? { value: integer(item.value, `${path}.value`, 0, 999_999_999, 0) } : {}), ...(type ? { type } : {}) };
}

function tableCell(value: unknown, path: string): Cell {
  const plain = { header: false, align: 'left' as Align, valign: 'middle' as VAlign, colspan: 1, rowspan: 1 };
  if (value === null) return { text: null, ...plain };
  if (typeof value === 'string') return { text: words(value, path), ...plain };
  const cell = object(value, path);
  keys(cell, path, ['text', 'header', 'align', 'valign', 'colspan', 'rowspan']);
  const align = cell.align === undefined ? 'left' : ['left', 'center', 'right'].includes(cell.align as string) ? cell.align as Align : invalid(`${path}.align is "left", "center" or "right".`);
  const valign = cell.valign === undefined ? 'middle' : ['top', 'middle', 'bottom'].includes(cell.valign as string) ? cell.valign as VAlign : invalid(`${path}.valign is "top", "middle" or "bottom".`);
  return { text: cell.text === null ? null : words(cell.text, `${path}.text`, true), header: flag(cell.header, `${path}.header`), align, valign,
    colspan: integer(cell.colspan, `${path}.colspan`, 1, 1000, 1), rowspan: integer(cell.rowspan, `${path}.rowspan`, 1, 1000, 1) };
}

// ---------- rendering ----------

/** Characters that always start or end markup in the text of a rich message. */
const SPECIAL = new Set(['\\', '*', '_', '~', '|', '`', '[', ']', '^', '$']);

/**
 * How words are written beside markup. Each way reads back as the same words in most texts, and none in all of them, so a block is
 * written each way in turn until one reads back as itself. Plainly, only what holds markup in the words themselves is escaped, and
 * the closing punctuation of an address that markup follows. With `near`, the markup of the pieces beside the words counts too, and
 * an address that would run into it is cut. With `italic`, italic also looks at the markup around its text, such as the stars of
 * bold, to choose its marker. With `around`, words also look at the markup around their text, and an underscore that is markup at
 * the edge of an italic's own text keeps its stars.
 */
interface Escaping { near: boolean; italic: boolean; around: boolean }
const ESCAPINGS: readonly Escaping[] = [
  { near: false, italic: false, around: false },
  { near: true, italic: false, around: false },
  { near: true, italic: true, around: false },
  { near: true, italic: true, around: true },
];
/** The way of words that are not checked, such as those of a block a reading cannot state: the way that reads back most often. */
let escaping: Escaping = ESCAPINGS[3]!;

/** Whether parentheses in words are escaped too, as in the caption and credit of media: `[photo: caption (credit)]`. */
let parens = false;

function escaped<T>(mode: Escaping, render: () => T): T {
  const was = escaping;
  escaping = mode;
  try {
    return render();
  } finally {
    escaping = was;
  }
}

/**
 * Plain words written so that the inline Markdown of a rich message reads them back as the same words. `before` and `after` are the
 * characters of markup written right before and after them, if any.
 */
function escapeText(value: string, before = '', after = ''): string {
  const plain = !escaping.near;
  let out = '';
  const memo: AddressMemo = {};
  // Markup right after the words: an address at their end would run into it, as only a space, < or > or a backslash ends a web
  // address. A path runs over path characters only: written plainly, one before other markup is written as it is.
  const followed = after !== '' && !/[\s<>\\]/.test(after);
  const runs = !plain || after === '/' || PATH_CHAR.test(after);
  const outBefore = plain ? '' : before;
  const outAfter = plain ? '' : after;
  for (let i = 0; i < value.length;) {
    const ch = value[i]!;
    // A web address or a path is read as written, markers and all: it is written as it is. A backslash ends it, so the escape of a
    // marker right after it reads back as that marker.
    if (WORD.test(ch) && !WORD.test(i > 0 ? charBefore(value, i) : outBefore)) {
      const address = addressAt(value, i, memo, true);
      if (address && followed && address.end === value.length && (address.web || runs) && (!plain || address.token < value.length)) {
        // An address that ends the words, with markup right after that it would run into: a backslash ends it where it ended when
        // it was read. After punctuation that closes it, the first such character is escaped. Unless written plainly, an address
        // that runs to the very end is cut before its last punctuation: what comes before is written as words of its own, then that
        // punctuation escaped, then letters, which neither start an address nor hold markers. The cut also ends a path that began
        // before markup earlier on, as in a~~a/b, where a~~a would run on into a/b.
        let cut = address.token;
        if (cut === value.length) for (cut--; !PUNCTUATION.test(value[cut]!);) cut--;
        out += `${cut === address.token ? value.slice(i, cut) : escapeText(value.slice(i, cut), i > 0 ? value[i - 1] : before, '\\')}\\${value[cut]}`;
        i = cut + 1;
        continue;
      }
      if (address) {
        out += value.slice(i, address.token);
        i = address.token;
        continue;
      }
    }
    const previous = i > 0 ? value[i - 1] : outBefore;
    const next = i + 1 < value.length ? value[i + 1] : outAfter;
    // A brace before # or "button" would make an anchor or a button of the link before it.
    const escape = SPECIAL.has(ch) || (ch === '=' && (next === '=' || previous === '=')) || (ch === '!' && next === '[')
      || (ch === '{' && (next === '#' || BUTTON_START.test(value.slice(i, i + 16)))) || (parens && (ch === '(' || ch === ')'));
    out += escape ? `\\${ch}` : ch;
    i++;
  }
  return out;
}

/** Words the parser takes for the start of a button: written in words, their brace is escaped. */
const BUTTON_START = /^\{[ \t]*button(?![\p{L}\p{N}_-])/iu;

function escapeUrl(url: string): string {
  return url.replace(/[\\()]/g, ch => `\\${ch}`);
}

const WRAP_MARKS: Record<string, string> = { b: '**', i: '*', u: '__', s: '~~', spoiler: '||', sub: '~', sup: '^', mark: '==' };
const DATE_LETTER: Record<string, string> = { relative: 'r', shortTime: 't', longTime: 'T', shortDate: 'd', longDate: 'D', dayOfWeek: 'w' };

/**
 * A rich text as inline Markdown of a rich message. `before` and `after` are the characters of the markup it is written in, such as
 * the stars of bold around it, if any.
 */
export function renderInline(text: Inline[], before = '', after = ''): string {
  const pieces = canonicalText(text);
  const shown = pieces.map(piece => (piece.t === 'i' || piece.t === 'text' ? '' : renderPiece(piece)));
  // Words know the markup around them. An italic run starts and ends with a marker, * or _, chosen once its neighbours are written:
  // it stands for _, which a path runs into. Two texts are never neighbours.
  const edge = (index: number, last: boolean): string => {
    if (index < 0) return before;
    if (index >= pieces.length) return after;
    if (pieces[index]!.t === 'i') return '_';
    return (last ? shown[index]!.at(-1) : shown[index]![0]) ?? '';
  };
  const around = (index: number, last: boolean): string => (!escaping.around && (index < 0 || index >= pieces.length) ? '' : edge(index, last));
  pieces.forEach((piece, index) => {
    if (piece.t === 'text') shown[index] = escapeText(piece.v, around(index - 1, true), around(index + 1, false));
  });
  // Italic beside a star, or around one, is written with underscores: **bold***italic* and **italic** would read as other runs of
  // stars, **bold**_italic_ and _*italic*_ do not. Only the pieces beside it count, unless italic looks around: then the markup
  // around the text counts too, and an underscore that is markup beside it, or a letter or a digit, which would not let an underscore
  // read as italic, keeps the stars; with `around`, so does one at the edge of its own text. Two italic runs are never neighbours, as
  // canonicalText joins them.
  const plain = !escaping.italic;
  const bare = (written: string | undefined, last: boolean): boolean => (last ? written?.at(-1) === '_' && written.at(-2) !== '\\' : written?.[0] === '_');
  return pieces.map((piece, index) => {
    if (piece.t !== 'i') return shown[index]!;
    const inner = renderInline(piece.c, '_', '_');
    const left = plain ? shown[index - 1]?.at(-1) ?? '' : edge(index - 1, true);
    const right = plain ? shown[index + 1]?.[0] ?? '' : edge(index + 1, false);
    const star = [left, right, inner[0], inner.at(-1)].includes('*');
    const underscore = bare(index > 0 ? shown[index - 1] : before, true) || bare(index + 1 < pieces.length ? shown[index + 1] : after, false) || WORD.test(left) || WORD.test(right)
      || (escaping.around && (bare(inner, false) || bare(inner, true)));
    const mark = star && (plain || !underscore) ? '_' : '*';
    return `${mark}${inner}${mark}`;
  }).join('');
}

function renderPiece(piece: Inline): string {
  // A label is written inside brackets.
  const label = (c: Inline[]): string => renderInline(c, '[', ']');
  switch (piece.t) {
    case 'text': return escapeText(piece.v);
    case 'code': {
      const value = plainText(piece.c);
      const ticks = '`'.repeat(Math.max(0, ...[...value.matchAll(/`+/g)].map(run => run[0].length)) + 1);
      return `${ticks}${value}${ticks}`;
    }
    case 'link': return `[${label(piece.c)}](${escapeUrl(piece.url)})`;
    case 'email': return `[${label(piece.c)}](mailto:${escapeUrl(piece.email)})`;
    case 'phone': return `[${label(piece.c)}](tel:${escapeUrl(piece.phone)})`;
    case 'user': return `[${label(piece.c)}](tg://user?id=${piece.id})`;
    case 'emoji': return `![${escaping.around ? escapeText(piece.alt, '[', ']') : escapeText(piece.alt)}](tg://emoji?id=${piece.id})`;
    case 'date': {
      const format = piece.flags.map(flag => DATE_LETTER[flag]).join('');
      return `![${label(piece.c)}](tg://time?unix=${piece.date}${format ? `&format=${format}` : ''})`;
    }
    case 'math': return `$${piece.src}$`;
    case 'anchor': return piece.c.length ? `[${label(piece.c)}]{#${piece.name}}` : `{#${piece.name}}`;
    case 'auto': return renderInline(piece.c);
    case 'other': return piece.c.length ? `[${piece.what}: ${renderInline(piece.c, ' ', ']')}]` : `[${piece.what}]`;
    case 'button':
      // A button of a bot is shown by what it does: it cannot be written.
      if (piece.kind === 'other') return `[${piece.value} button: ${renderInline(piece.c, ' ', ']')}]`;
      return `[${label(piece.c)}](${buttonTargetOf(piece)}){button${piece.style ? ` ${piece.style}` : ''}}`;
    default: {
      const mark = WRAP_MARKS[piece.t]!;
      const inner = renderInline(piece.c, mark[0], mark.at(-1));
      // ~sub~ and ^sup^ hold no bare whitespace: a space inside is written \ , as Pandoc does.
      return `${mark}${piece.t === 'sub' || piece.t === 'sup' ? inner.replace(/(?!\n)\s/g, ws => `\\${ws}`) : inner}${mark}`;
    }
  }
}

/** Where a button leads, as it is written between its parentheses. */
function buttonTargetOf(button: ButtonPiece): string {
  return button.kind === 'user' ? `tg://user?id=${button.value}` : button.kind === 'copy' ? `copy:${escapeUrl(button.value)}` : escapeUrl(button.value);
}

/** The JSON form of a block, as request_json rich.blocks and ::: json take it. */
export function blockJson(block: Block): Json {
  const words = (text: Inline[]): string => renderInline(text);
  switch (block.t) {
    case 'heading': return { type: 'heading', level: block.level, text: words(block.text) };
    case 'paragraph': return { type: 'paragraph', text: words(block.text) };
    case 'code': return { type: 'code', text: block.text, ...(block.language ? { language: block.language } : {}) };
    case 'math': return { type: 'math', source: block.src };
    case 'footer': return { type: 'footer', text: words(block.text) };
    case 'divider': return { type: 'divider' };
    case 'anchor': return { type: 'anchor', name: block.name };
    case 'list': return { type: 'list', ...(block.ordered ? { ordered: block.ordered === '1' ? true : block.ordered } : {}),
      ...(block.ordered && block.start !== (block.reversed ? block.items.length : 1) ? { start: block.start } : {}), ...(block.reversed ? { reversed: true } : {}),
      // An item of one paragraph is written as its words: as a string, or as "text" beside "checked", "value" and "type".
      items: block.items.map(item => {
        const only = item.blocks.length === 1 && item.blocks[0]!.t === 'paragraph' ? words((item.blocks[0] as { text: Inline[] }).text) : null;
        const own = { ...(item.checked !== undefined ? { checked: item.checked } : {}), ...(item.value !== undefined ? { value: item.value } : {}), ...(item.type ? { type: item.type } : {}) };
        if (only !== null && Object.keys(own).length === 0) return only;
        return { ...(only !== null ? { text: only } : { blocks: item.blocks.map(blockJson) }), ...own };
      }) };
    case 'quote': return { type: 'quote', blocks: block.blocks.map(blockJson), ...(block.credit.length ? { credit: words(block.credit) } : {}), ...(block.collapsed ? { collapsed: true } : {}) };
    case 'pullquote': return { type: 'pullquote', text: words(block.text), ...(block.credit.length ? { credit: words(block.credit) } : {}) };
    case 'details': return { type: 'details', title: words(block.title), ...(block.open ? { open: true } : {}), blocks: block.blocks.map(blockJson) };
    case 'table': return { type: 'table', ...(block.caption.length ? { caption: words(block.caption) } : {}), ...(block.bordered ? { bordered: true } : {}),
      ...(block.striped ? { striped: true } : {}), ...(block.compact ? { compact: true } : {}),
      rows: block.rows.map(row => row.map(cell => {
        const options = { ...(cell.header ? { header: true } : {}), ...(cell.align !== 'left' ? { align: cell.align } : {}), ...(cell.valign !== 'middle' ? { valign: cell.valign } : {}),
          ...(cell.colspan !== 1 ? { colspan: cell.colspan } : {}), ...(cell.rowspan !== 1 ? { rowspan: cell.rowspan } : {}) };
        const text = cell.text === null ? null : words(cell.text);
        // A cell without options is written as its words, or as null when it is empty.
        return Object.keys(options).length ? { text, ...options } : text;
      })) };
    case 'file': return { type: 'media', media: block.media, ...(block.as ? { as: block.as } : {}), ...(block.caption.length ? { caption: words(block.caption) } : {}),
      ...(block.credit.length ? { credit: words(block.credit) } : {}), ...(block.spoiler ? { spoiler: true } : {}) };
    case 'gallery': return { type: block.layout, items: block.items.map(blockJson), ...(block.caption.length ? { caption: words(block.caption) } : {}),
      ...(block.credit.length ? { credit: words(block.credit) } : {}) };
    case 'map': return { type: 'map', lat: block.lat, lon: block.lon, zoom: block.zoom, width: block.width, height: block.height,
      ...(block.caption.length ? { caption: words(block.caption) } : {}), ...(block.credit.length ? { credit: words(block.credit) } : {}) };
    case 'buttons': return { type: 'buttons', ...(block.align ? { align: block.align } : {}), buttons: block.buttons.map(button => ({ text: words(button.c),
      ...(button.kind === 'copy' ? { copy_text: button.value } : { url: button.kind === 'user' ? `tg://user?id=${button.value}` : button.value }), ...(button.style ? { style: button.style } : {}) })) };
    // What this build does not author is named by what it is: an embedded page is no file.
    case 'media': return { type: block.what.replace(/ /g, '_') };
    default: return { type: block.t };
  }
}

/** A paragraph's words, with the start of each line escaped where it would start another block. */
function paragraphLines(text: Inline[]): string {
  return renderInline(text).split('\n').map(line => {
    // A number that would start a numbered list keeps its digits: the mark after them is escaped.
    if (/^\d{1,9}[.)](?:[ \t]|$)/.test(line)) return line.replace(/^(\d{1,9})([.)])/, '$1\\$2');
    return /^(?:#{1,6}(?:[ \t]|$)|[-*+](?:[ \t]|$)|>|:::)/.test(line) || DIVIDER.test(line) ? `\\${line}` : line;
  }).join('\n');
}

function indent(text: string, width: number): string {
  return text.split('\n').map((line, index) => (index === 0 || line === '' ? line : ' '.repeat(width) + line)).join('\n');
}

/** Which list a list written in Markdown continues when another of its kind follows it: "-" items or numbered ones. */
function listKind(block: Block): string | null {
  if (block.t !== 'list') return null;
  return block.ordered === null ? '-' : block.ordered === '1' ? '1' : null;
}

/** Whether a list counts down or numbers an item on its own, which Markdown does not state. */
function renumbered(block: Block): boolean {
  return block.t === 'list' && (block.reversed === true || block.items.some(item => item.value !== undefined || item.type !== undefined));
}

/**
 * Blocks written around their leaves: the lists, quotes and details around them in the way of escaping of the moment, and each
 * leaf, a block that holds no blocks Markdown can state, checked by itself once. `written` keeps the form of each leaf for every way
 * the blocks around it are tried in; `markdown` says whether a leaf is written as Markdown, and `unverified` whether the JSON of one
 * does not read back.
 */
interface Leaves { written: Map<Block, string>; markdown: boolean; unverified: boolean }

/** How the blocks inside a block are written: unchecked (`false`), each checked to read back as itself (`true`), or around leaves. */
type Check = boolean | Leaves;

/** Blocks that hold blocks: when one of them cannot be written whole, it is written around its leaves, each checked by itself. */
const CONTAINERS = new Set<Block['t']>(['list', 'quote', 'details', 'gallery']);

/** Lists written around their leaves, with the length of the JSON their leaves are shown in: the list of their kind after them may be shown as Markdown instead of them. */
const aroundLeaves = new WeakMap<Block, number>();

/** How many times a reading has shown JSON that does not read back as its block. */
let unverifiedJson = 0;

/**
 * Whether Markdown can state a block of this kind at all: a list numbered with letters or Roman numerals, counting down or with an
 * item numbered on its own has no Markdown form, nor has a file with a presentation of its own or behind a spoiler, a collage or
 * slideshow with a credit, or a map.
 */
function statable(block: Block): boolean {
  if (block.t === 'file') return block.as === null && !block.spoiler;
  if (block.t === 'gallery') return block.credit.length === 0;
  return block.t !== 'map' && (block.t !== 'list' || (listKind(block) !== null && !renumbered(block)));
}

/** Blocks as rich Markdown, each checked as `check` says. */
function renderBlocks(blocks: Block[], reading: boolean, check: Check): string {
  const out: string[] = [];
  let after: string | null = null;
  blocks.forEach((block, index) => {
    const kind = listKind(block);
    // Two lists of one kind in a row would read back as one list: the second is stated in JSON when it can be. What a reading
    // shows but JSON cannot state is marked with "*" or "1)" instead, so a reader sees two lists; the gateway's own Markdown still
    // reads them as one, which is no preview: a reading is never sent back as it is.
    if (kind !== null && kind === after) {
      after = null;
      if (reading && containsReadOnly(block)) {
        out.push(markdownOf(block, reading, check, true));
        return;
      }
      const inside = check === true ? aroundLeaves.get(blocks[index - 1]!) : undefined;
      const swapped = inside !== undefined ? swap(blocks[index - 1]!, inside, block, reading) : null;
      if (swapped) {
        out[out.length - 1] = swapped[0];
        out.push(swapped[1]);
        after = kind;
        return;
      }
      out.push(typeof check === 'object' ? leafOf(block, reading, check, () => jsonOf(block, reading)) : jsonOf(block, reading));
      return;
    }
    const written = renderBlock(block, reading, check);
    after = written.startsWith('::: json\n') ? null : kind;
    out.push(written);
  });
  return out.join('\n\n');
}

/**
 * A list written around its leaves, `inside` characters of them JSON, and the list of its kind after it, which would be shown as
 * ::: json: when the first as JSON is shorter than both JSON together, or the second has no JSON that reads back, the first is shown
 * as JSON and the second as Markdown instead.
 */
function swap(first: Block, inside: number, second: Block, reading: boolean): [string, string] | null {
  const whole = jsonForm(first);
  if (whole === null) return null;
  const own = renderBlock(second, reading, true);
  if (own.startsWith('::: json\n')) return null;
  const json = jsonForm(second);
  return json === null || whole.length < inside + json.length ? [whole, own] : null;
}

/** A leaf written around by blocks tried in several ways: written once, by `make` or else checked by itself. */
function leafOf(block: Block, reading: boolean, leaves: Leaves, make?: () => string): string {
  let out = leaves.written.get(block);
  if (out !== undefined) return out;
  const before = unverifiedJson;
  // A line of code or a formula that starts with ::: would end a directive around it: such a block is stated in JSON.
  const closes = (block.t === 'code' && /^[ \t]*:::/m.test(block.text)) || (block.t === 'math' && /^[ \t]*:::/m.test(block.src));
  out = make ? make() : closes ? jsonOf(block, reading) : renderBlock(block, reading, true);
  if (unverifiedJson !== before) leaves.unverified = true;
  if (!out.startsWith('::: json\n')) leaves.markdown = true;
  leaves.written.set(block, out);
  return out;
}

/** A shown list label read from a post: one short line whose characters read as themselves. */
function labelOf(label: string): string {
  const line = label.replace(/\s+/g, ' ').trim();
  const chars = [...line];
  const short = chars.length > 24 ? `${chars.slice(0, 23).join('')}\u2026` : line;
  const escaped = escapeText(short);
  return escaped === '' ? '-' : /^[#>+\-:=!{]/.test(escaped) ? `\\${escaped}` : escaped;
}

/** A block as rich Markdown, with the blocks it holds checked as `check` says. */
function markdownOf(block: Block, reading: boolean, check: Check = false, second = false): string {
  const inner = (list: Block[]): string => renderBlocks(list, reading, check);
  switch (block.t) {
    case 'heading': return `${'#'.repeat(block.level)} ${renderInline(block.text)}`;
    case 'paragraph': return paragraphLines(block.text);
    case 'code': {
      const longest = Math.max(2, ...[...block.text.matchAll(/^ {0,3}(`{3,})/gm)].map(run => run[1]!.length));
      const fence = '`'.repeat(longest + 1);
      return `${fence}${block.language}\n${block.text}\n${fence}`;
    }
    case 'footer': return `::: footer\n${paragraphLines(block.text)}\n:::`;
    case 'divider': return '---';
    case 'anchor': return `{#${block.name}}`;
    case 'math': return `$$\n${block.src}\n$$`;
    case 'list': {
      const values = listValues(block);
      return block.items.map((item, index) => {
        const marker = item.label !== undefined ? labelOf(item.label) : block.ordered === null ? (second ? '*' : '-')
          : `${listLabel(values[index]!, item.type ?? block.ordered).slice(0, second ? -1 : undefined)}${second ? ')' : ''}`;
        const check = item.checked === undefined ? '' : item.checked ? '[x] ' : '[ ] ';
        let body = inner(item.blocks);
        // Only what the parser takes for a checkbox is escaped: [x] before a space or the end of the line, not [x](...) of a link or button.
        if (item.checked === undefined && /^\[( |x|X)\](?:[ \t\n]|$)/.test(body)) body = `\\${body}`;
        return `${marker} ${check}${indent(body, marker.length + 1)}`.trimEnd();
      }).join('\n');
    }
    case 'quote': {
      if (block.credit.length) return `::: quote${block.collapsed ? ' collapsed' : ''} | ${renderInline(block.credit)}\n${inner(block.blocks)}\n:::`;
      const body = inner(block.blocks);
      const lines = [...(block.collapsed ? ['[!collapsed]'] : []), ...(/^\[!collapsed\][ \t]*(?:\n|$)/i.test(body) ? [`\\${body}`] : [body]).join('\n').split('\n')];
      return lines.map(line => (line === '' ? '>' : `> ${line}`)).join('\n');
    }
    case 'pullquote': return `::: pullquote${block.credit.length ? ` | ${renderInline(block.credit)}` : ''}\n${paragraphLines(block.text)}\n:::`;
    case 'details': return `::: details${block.open ? ' open' : ''} | ${renderInline(block.title)}\n${inner(block.blocks)}\n:::`;
    case 'table': {
      const cell = (value: Cell): string => (value.text === null ? '' : renderInline(value.text).replace(/(?<!\\)\|/g, '\\|'));
      const columns = block.rows[0]?.length ?? 0;
      const delimiter = (block.rows[0] ?? []).map(value => (value.align === 'center' ? ':---:' : value.align === 'right' ? '---:' : '---'));
      const lines = [`| ${(block.rows[0] ?? []).map(cell).join(' | ')} |`, `| ${delimiter.join(' | ')} |`, ...block.rows.slice(1).map(row => `| ${row.map(cell).join(' | ')} |`)];
      const flags = [block.bordered ? 'bordered' : '', block.striped ? 'striped' : '', block.compact ? 'compact' : ''].filter(Boolean).join(' ');
      const wrapped = flags || block.caption.length;
      return columns === 0 ? '' : wrapped ? `::: table${flags ? ` ${flags}` : ''}${block.caption.length ? ` | ${renderInline(block.caption)}` : ''}\n${lines.join('\n')}\n:::` : lines.join('\n');
    }
    case 'media': return `${shownMedia(block.what, block.caption, block.credit)}${block.items?.length ? `\n${inner(block.items)}` : ''}`;
    case 'gallery':
      // A gallery a message holds is shown with its words, the credit in parentheses, around the files it shows; a gallery of staged files
      // is written as it is sent.
      if (reading && containsReadOnly(block)) {
        const credited = block.credit.length > 0;
        const words = block.caption.length || credited ? ` | ${[block.caption.length ? wordsOf(block.caption, credited) : '', credited ? `(${wordsOf(block.credit, true)})` : ''].filter(Boolean).join(' ')}` : '';
        return `::: ${block.layout}${words}\n${inner(block.items)}\n:::`;
      }
      return `::: ${block.layout}${block.caption.length ? ` | ${renderInline(block.caption)}` : ''}\n${inner(block.items)}\n:::`;
    case 'map': return shownMedia(`map: ${block.lat.toFixed(6)}, ${block.lon.toFixed(6)}, zoom ${block.zoom}, ${block.width}x${block.height}`, block.caption, block.credit);
    case 'file': {
      // A file a message holds is shown by what it is: only a staged file is sent.
      if (!ASSET_ID.test(block.media)) {
        const place = filePlaces?.get(block);
        return shownMedia(`${block.spoiler ? 'hidden ' : ''}${FILE_WORDS[block.as ?? 'document']}${place === undefined ? '' : ` ${place}`}`, block.caption, block.credit);
      }
      // The credit is written in quotes. Its parentheses are escaped unless they pair up: one left open, or a closing one alone, would
      // take the place of the parenthesis that closes the file.
      const plain = block.credit.length ? renderInline(block.credit, '"', '"') : '';
      const credit = plain === '' ? '' : ` "${paired(plain) ? plain : withParens(() => renderInline(block.credit, '"', '"'))}"`;
      return `![${renderInline(block.caption, '[', ']')}](${block.media}${credit})`;
    }
    // A label is written as the words of a paragraph: a line in it that would start a block, or end the row, is escaped.
    case 'buttons': return `::: buttons${block.align ? ` ${block.align}` : ''}\n${paragraphLines(block.buttons.flatMap((button, index): Inline[] => (index ? [{ t: 'text', v: '\n' }, button] : [button])))}\n:::`;
    case 'other': return [`[${block.what}]${block.text.length ? ` ${wordsOf(block.text)}` : ''}`, ...(block.blocks.length ? [inner(block.blocks)] : [])].join('\n');
  }
}

/** The place of each file of the message a reading renders, in reading order. */
let filePlaces: Map<Block, number> | null = null;

/** What a reading calls a file of each presentation. */
const FILE_WORDS: Record<RichFileKind, string> = { photo: 'photo', video: 'video', animation: 'GIF', audio: 'audio', voice: 'voice message', document: 'file' };

/** Media a reading shows by what it is, with its caption and its credit: `[photo 1: caption (credit)]`. */
function shownMedia(what: string, caption: Inline[], credit: Inline[]): string {
  // With a credit in parentheses after the caption, parentheses in either are escaped, so that it is clear where each ends.
  const credited = credit.length > 0;
  return `[${what}${caption.length ? `: ${wordsOf(caption, credited)}` : ''}${credited ? ` (${wordsOf(credit, true)})` : ''}]`;
}

/** Whether every parenthesis of written words that is not escaped closes or is closed by another. */
function paired(written: string): boolean {
  let open = 0;
  for (let i = 0; i < written.length; i++) {
    if (written[i] === '\\') i++;
    else if (written[i] === '(') open++;
    else if (written[i] === ')' && --open < 0) return false;
  }
  return open === 0;
}

/** Words written with their parentheses escaped. */
function withParens(render: () => string): string {
  const was = parens;
  parens = true;
  try {
    return render();
  } finally {
    parens = was;
  }
}

/**
 * Words a reading shows but cannot check in their place, such as a caption or a button label: written as a paragraph of them, in the
 * first way that reads back as that paragraph, else in the way of words that are not checked. With `bracketed`, parentheses are
 * escaped too.
 */
function wordsOf(text: Inline[], bracketed = false): string {
  const paragraph: Block = { t: 'paragraph', text };
  const write = (): string => {
    const was = parens;
    parens = bracketed;
    try {
      return markdownOf(paragraph, true);
    } finally {
      parens = was;
    }
  };
  if (holdsReadOnly(text)) return write();
  const expected = expectedOf([paragraph]);
  let last: string | undefined;
  for (const mode of ESCAPINGS) {
    const markdown = escaped(mode, write);
    if (markdown !== last && readsAs(markdown, expected)) return markdown;
    last = markdown;
  }
  return write();
}

/** Blocks as the parser makes them, to compare a reading of Markdown or JSON with. */
function expectedOf(blocks: Block[]): string {
  return stableJson(blocks.map(normalized));
}

/** Whether `markdown` reads back as the blocks `expected` states. */
function readsAs(markdown: string, expected: string): boolean {
  try {
    return stableJson(parseRichMarkdown(markdown)) === expected;
  } catch {
    return false;
  }
}

/**
 * A block as ::: json, written each way of escaping in turn until one reads back as the block. A preview must show what is sent: a
 * block whose JSON would not read back as itself is refused, so nothing is approved that its preview misstates.
 */
function jsonOf(block: Block, reading: boolean): string {
  const form = jsonForm(block);
  if (form !== null) return form;
  const first = JSON.stringify(escaped(ESCAPINGS[0]!, () => blockJson(block)));
  if (!reading) {
    const start = [...first];
    const shown = start.length > 120 ? `${start.slice(0, 119).join('')}\u2026` : first;
    invalid(`A ${block.t} block of this message cannot be shown exactly as it would be sent, so it is not prepared: ${shown}. Write it in other words.`);
  }
  unverifiedJson++;
  return `::: json\n${first}\n:::`;
}

/** A block as ::: json in the first way of escaping whose JSON reads back as the block, or null when none does. */
function jsonForm(block: Block): string | null {
  const expected = expectedOf([block]);
  let last: string | undefined;
  for (const mode of ESCAPINGS) {
    const json = JSON.stringify(escaped(mode, () => blockJson(block)));
    if (json === last) continue;
    last = json;
    let same = false;
    try { same = stableJson(jsonBlocks([JSON.parse(json) as unknown], 'json')) === expected; } catch { same = false; }
    if (same) return `::: json\n${json}\n:::`;
  }
  return null;
}

/**
 * One block as rich Markdown, written each way of escaping in turn until one reads back as the block. A list, quote or details that
 * no way writes whole is then written around its leaves, each checked by itself, in each way in turn, so that only a leaf Markdown
 * cannot state is shown as ::: json; if that does not read back either, or every leaf would be JSON, the whole block is. The block
 * is checked a few times as a whole and each leaf once, so the time stays linear however deep it is. A reading of a block that holds
 * what Markdown cannot state, such as media, is never the same block: the blocks it holds are checked one by one.
 */
function renderBlock(block: Block, reading: boolean, check: Check = true): string {
  if (!check) return markdownOf(block, reading);
  if (block.t === 'media' || block.t === 'other' || (reading && containsReadOnly(block))) return markdownOf(block, reading, true);
  const container = CONTAINERS.has(block.t) && statable(block);
  if (typeof check === 'object') return container ? markdownOf(block, reading, check) : leafOf(block, reading, check);
  if (!statable(block)) return jsonOf(block, reading);
  const expected = expectedOf([block]);
  let last: string | undefined;
  for (const mode of ESCAPINGS) {
    const markdown = escaped(mode, () => markdownOf(block, reading));
    if (markdown !== last && readsAs(markdown, expected)) return markdown;
    last = markdown;
  }
  if (container) {
    const leaves: Leaves = { written: new Map(), markdown: false, unverified: false };
    for (const mode of ESCAPINGS) {
      const markdown = escaped(mode, () => markdownOf(block, reading, leaves));
      if (leaves.unverified) break;
      if (markdown === last || !readsAs(markdown, expected)) {
        last = markdown;
        continue;
      }
      const whole = leaves.markdown ? null : jsonForm(block);
      if (whole !== null && whole.length <= markdown.length) return whole;
      if (block.t === 'list') aroundLeaves.set(block, [...leaves.written.values()].reduce((sum, leaf) => sum + (leaf.startsWith('::: json\n') ? leaf.length : 0), 0));
      return markdown;
    }
  }
  return jsonOf(block, reading);
}

const readOnly = new WeakMap<Block, boolean>();

/** Whether words hold what a reading shows but Markdown cannot state. */
function holdsReadOnly(text: Inline[]): boolean {
  return text.some(piece => piece.t === 'auto' || piece.t === 'other' || (piece.t === 'button' && !authorable(piece)) || ('c' in piece && holdsReadOnly(piece.c)));
}

/**
 * Whether this build writes a button as it was read: not one of a bot, one styled as a link, an address that names a profile (which
 * this build sends as a profile, another kind), or words to copy on several lines.
 */
function authorable(button: ButtonPiece): boolean {
  if (button.kind === 'other' || button.style === 'link') return false;
  if (button.kind === 'url') return !/^tg:\/\/user(?![\p{L}\p{N}._-])/iu.test(button.value);
  return button.kind !== 'copy' || !/[\n\r]/.test(button.value);
}

/** Whether a block holds what a reading shows but Markdown cannot state. Each block is looked at once. */
function containsReadOnly(block: Block): boolean {
  const known = readOnly.get(block);
  if (known !== undefined) return known;
  const text = holdsReadOnly;
  let found: boolean;
  switch (block.t) {
    case 'heading': case 'paragraph': case 'footer': found = text(block.text); break;
    case 'list': found = block.items.some(item => item.label !== undefined || item.blocks.some(containsReadOnly)); break;
    case 'quote': found = text(block.credit) || block.blocks.some(containsReadOnly); break;
    case 'pullquote': found = text(block.text) || text(block.credit); break;
    case 'details': found = text(block.title) || block.blocks.some(containsReadOnly); break;
    case 'table': found = text(block.caption) || block.rows.some(row => row.some(cell => cell.text !== null && text(cell.text))); break;
    case 'file': found = !ASSET_ID.test(block.media) || text(block.caption) || text(block.credit); break;
    case 'gallery': found = text(block.caption) || text(block.credit) || block.items.some(containsReadOnly); break;
    case 'map': found = text(block.caption) || text(block.credit); break;
    case 'buttons': found = text(block.buttons); break;
    default: found = block.t === 'media' || block.t === 'other';
  }
  readOnly.set(block, found);
  return found;
}

/** A block with canonical texts, as the parser makes it. */
function normalized(block: Block): Block {
  return JSON.parse(JSON.stringify(block, (key, value: unknown) => (Array.isArray(value) && (key === 'text' || key === 'c' || key === 'credit' || key === 'title' || key === 'caption')
    && value.every(item => typeof item === 'object' && item !== null && 't' in item) ? canonicalText(value as Inline[]) : value))) as Block;
}

/**
 * A document as rich Markdown: what the preview shows and what reading shows. Direction and detection are stated apart. A preview
 * reads back as the document it shows; where its blocks together would not, the whole document is shown as ::: json.
 */
export function renderRich(doc: Pick<RichDoc, 'blocks'>, reading = false): string {
  // What Telegram detected by itself (mentions, hashtags, addresses) is shown as the plain words it found it in: it is linked again when sent.
  if (reading) {
    const blocks = comparable(doc.blocks);
    // Each file a message holds is shown with its place among them, which tg_get_media takes as file=N.
    filePlaces = new Map(richFiles(blocks).map((file, index) => [file, index + 1]));
    try {
      return renderBlocks(blocks, true, true);
    } finally {
      filePlaces = null;
    }
  }
  const markdown = renderBlocks(doc.blocks, false, true);
  return readsAs(markdown, expectedOf(doc.blocks)) ? markdown : `::: json\n[${doc.blocks.map(block => jsonOf(block, false).slice(9, -4)).join(',\n')}]\n:::`;
}

/** A rich document from Markdown, from JSON blocks or from blocks parsed already (HTML, richHtml.ts), with its options. */
export function richDocument(input: { markdown?: string; blocks?: unknown[]; parsed?: Block[]; rtl?: boolean; autolink?: boolean }): RichDoc {
  const blocks = input.parsed ?? (input.blocks !== undefined ? jsonBlocks(input.blocks, 'request_json.rich.blocks') : parseRichMarkdown(input.markdown ?? ''));
  if (blocks.length === 0) invalid('A rich message needs at least one block: write its Markdown or HTML in content.');
  return { v: richVersion(blocks), rtl: input.rtl === true, autolink: input.autolink !== false, blocks };
}

