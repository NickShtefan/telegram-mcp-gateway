/**
 * The file manifest of a rich document, for `tg-mcp upload --rich`: the author writes a rich message in Markdown, HTML or JSON blocks
 * with its files named by paths of this machine, and the helper stages each file and gives the document back with every such path
 * replaced by the asset ID of its staged file. The rest of the document is left as the author wrote it, so the files keep the places
 * the author chose. Nothing is kept between runs: a file the document no longer names is not staged and does not come back from an
 * earlier run, and the daemon never sees a path of this machine.
 *
 * Which paths are files is settled by the gateway's own compiler, run here on the client: each candidate path is first replaced by a
 * placeholder ID, the document is compiled, and only the places that became files of the message are replaced. A path that only
 * looks like a file, such as one in a code block, stays as it was written.
 */
import { randomBytes } from 'node:crypto';
import { GatewayError } from '../core/errors.js';
import { parseRichHtml } from '../services/richHtml.js';
import { jsonBlocks, parseRichMarkdown } from '../services/richMarkdown.js';
import { richFiles, type Block } from '../services/richMessage.js';

export const DOC_FORMATS = ['markdown', 'html', 'json'] as const;
export type DocFormat = typeof DOC_FORMATS[number];

/** The format of a document by the name of its file: HTML and JSON by their extensions, rich Markdown otherwise. */
export function docFormat(path: string): DocFormat {
  if (/\.html?$/i.test(path)) return 'html';
  if (/\.json$/i.test(path)) return 'json';
  return 'markdown';
}

/** A place of the document that names files, and how to write it with each file named by an ID. */
interface Edit { start: number; end: number; refs: string[]; make: (id: (ref: string) => string) => string }

export interface DocumentPlan {
  /** The paths the message holds as files, each once, in the order they first stand. */
  refs: string[];
  /** The document with each of those paths replaced by the ID `id` gives it, and everything else as written. */
  render: (id: (ref: string) => string) => string;
}

function refuse(message: string): never { throw new GatewayError('INVALID_ARGUMENT', message); }

/** Whether a file reference names a file of this machine: no asset ID and no address with a scheme, a drive letter of Windows aside. */
export function localRef(ref: string): boolean {
  if (ref === '' || /^as_[0-9a-f]{12}$/.test(ref)) return false;
  return /^[A-Za-z]:[\\/]/.test(ref) || !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(ref);
}

/** The JSON value of blocks: an array, or an object with "blocks". */
function blocksOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object' && Array.isArray((value as { blocks?: unknown }).blocks)) return (value as { blocks: unknown[] }).blocks;
  return refuse('The JSON document is an array of blocks, or an object with "blocks", as request_json rich.blocks takes them.');
}

/** The local files that JSON blocks name in "media", and the same JSON with each named by an ID. */
function jsonEdit(value: unknown, start: number, end: number): Edit | null {
  const refs: string[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== 'object') return;
    const object = node as Record<string, unknown>;
    if (object.type === 'media' && typeof object.media === 'string' && localRef(object.media)) refs.push(object.media);
    Object.values(object).forEach(visit);
  };
  visit(value);
  if (refs.length === 0) return null;
  const make = (id: (ref: string) => string): string => JSON.stringify(value, (_key, inner: unknown) => {
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
      const object = inner as Record<string, unknown>;
      if (object.type === 'media' && typeof object.media === 'string' && localRef(object.media)) return { ...object, media: id(object.media) };
    }
    return inner;
  });
  return { start, end, refs, make };
}

/** Markdown: lines that are one file, ![caption](path "credit"), outside code and formulas, and the JSON of ::: json directives. */
function markdownEdits(text: string): Edit[] {
  const edits: Edit[] = [];
  const lines = text.split('\n');
  let at = 0;
  let fence: { mark: string; length: number } | null = null;
  let math = false;
  let json: { start: number; lines: string[] } | null = null;
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '');
    const next = at + raw.length + 1;
    if (json) {
      if (/^ {0,3}:{3,}[ \t]*$/.test(line)) {
        const source = json.lines.join('\n');
        let value: unknown;
        try { value = JSON.parse(source); } catch { value = undefined; }
        // JSON that does not parse is left to the compiler, which names the mistake.
        const edit = value === undefined ? null : jsonEdit(value, json.start, json.start + source.length);
        if (edit) edits.push(edit);
        json = null;
      } else {
        json.lines.push(raw);
      }
      at = next;
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (open && open[1]![0] === fence.mark && open[1]!.length >= fence.length && line.trim() === open[1]) fence = null;
    } else if (math) {
      if (/^ {0,3}\$\$[ \t]*$/.test(line)) math = false;
    } else if (open) {
      fence = { mark: open[1]![0]!, length: open[1]!.length };
    } else if (/^ {0,3}\$\$[ \t]*$/.test(line)) {
      math = true;
    } else if (/^ {0,3}:{3,}[ \t]*json[ \t]*$/.test(line)) {
      json = { start: next, lines: [] };
    } else {
      // A file line, after the quote marks, list markers and checkboxes that put it in a quote or a list item. The target is the last
      // parenthesis of the line, with a credit in quotes after it if any; a path holds no space, quote or parenthesis.
      const file = /^((?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])(?:[ \t]+\[[ xX]\](?=[ \t]))?))*[ \t]*!\[.*\]\([ \t]*)([^\s"()]+)(?:[ \t]+"[^"]*")?[ \t]*\)[ \t]*$/.exec(line);
      if (file && localRef(file[2]!)) {
        const ref = file[2]!.replace(/\\([!-/:-@[-`{-~])/g, '$1');
        const start = at + file[1]!.length;
        edits.push({ start, end: start + file[2]!.length, refs: [ref], make: id => id(ref) });
      }
    }
    at = next;
  }
  return edits;
}

/** Character references a path in an attribute may hold. */
function unescapeAttribute(value: string): string {
  return value.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(amp|lt|gt|quot|apos));/gi, (whole, dec?: string, hex?: string, name?: string) => {
    if (name) return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[name.toLowerCase()]!;
    const code = dec !== undefined ? Number(dec) : Number.parseInt(hex!, 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** HTML: the src of each <img>, <video>, <audio> and <tg-document> that names a file of this machine. */
function htmlEdits(text: string): Edit[] {
  const edits: Edit[] = [];
  for (const tag of text.matchAll(/<(?:img|video|audio|tg-document)\b([^>]*)>/gi)) {
    const attrs = tag[1]!;
    const src = /(^|\s)src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i.exec(attrs);
    if (!src) continue;
    const written = src[2] ?? src[3] ?? src[4]!;
    const ref = unescapeAttribute(written);
    if (!localRef(ref)) continue;
    // Where the value stands: after the tag name and the part of the attributes before it, inside its quotes if it has them.
    const quoted = src[2] !== undefined || src[3] !== undefined;
    const start = tag.index! + tag[0].indexOf(attrs) + src.index + src[0].length - written.length - (quoted ? 1 : 0);
    edits.push({ start, end: start + written.length, refs: [ref], make: id => id(ref) });
  }
  return edits;
}

/** The blocks of a document, as the gateway compiles it. */
export function compileDocument(text: string, format: DocFormat): Block[] {
  if (format === 'html') return parseRichHtml(text).blocks;
  if (format === 'markdown') return parseRichMarkdown(text);
  let value: unknown;
  try { value = JSON.parse(text); } catch (err) { return refuse(`The JSON document does not parse: ${(err as Error).message}`); }
  return jsonBlocks(blocksOf(value), 'blocks');
}

function apply(text: string, edits: Edit[], id: (edit: number, ref: string) => string): string {
  let out = '';
  let at = 0;
  edits.forEach((edit, index) => {
    out += text.slice(at, edit.start) + edit.make(ref => id(index, ref));
    at = edit.end;
  });
  return out + text.slice(at);
}

/**
 * The files of a document that the message holds as files, and how to write the document with them named by IDs. A mistake of the
 * document is named as the gateway names it, with each file of this machine counted as one asset ID in the columns.
 */
export function planDocument(text: string, format: DocFormat): DocumentPlan {
  let edits: Edit[];
  if (format === 'json') {
    let value: unknown;
    try { value = JSON.parse(text); } catch (err) { return refuse(`The JSON document does not parse: ${(err as Error).message}`); }
    blocksOf(value);
    const edit = jsonEdit(value, 0, text.length);
    edits = edit ? [edit] : [];
  } else {
    edits = format === 'html' ? htmlEdits(text) : markdownEdits(text);
  }
  // Each place a path stands gets a placeholder of its own, which the document does not hold otherwise.
  const placeholders = new Map<string, { edit: number; ref: string }>();
  const keyOf = new Map<string, string>();
  const placeholder = (edit: number, ref: string): string => {
    const key = `${edit}\u0000${ref}`;
    let found = keyOf.get(key);
    while (found === undefined) {
      const candidate = `as_${randomBytes(6).toString('hex')}`;
      if (!text.includes(candidate) && !placeholders.has(candidate)) {
        placeholders.set(candidate, { edit, ref });
        keyOf.set(key, candidate);
        found = candidate;
      }
    }
    return found;
  };
  const files = new Set(richFiles(compileDocument(apply(text, edits, placeholder), format)).map(file => file.media));
  // A place none of whose paths became a file of the message is words, such as a path in code: it stays as written.
  const kept = edits.filter((edit, index) => edit.refs.some(ref => files.has(placeholder(index, ref))));
  const refs: string[] = [];
  for (const edit of kept) for (const ref of edit.refs) if (!refs.includes(ref)) refs.push(ref);
  return { refs, render: id => apply(text, kept, (_edit, ref) => id(ref)) };
}
