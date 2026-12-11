/**
 * The file manifest of a rich document, for `tg-mcp upload --rich`: the author writes a rich message in Markdown, HTML or JSON blocks
 * with its files named by paths of this machine, and the helper stages each file and gives the document back with every such path
 * replaced by the asset ID of its staged file. The rest of the document is left byte for byte as the author wrote it. Nothing is kept
 * between runs: a file the document no longer names is not staged and does not come back from an earlier run, and the daemon never
 * sees a path of this machine.
 *
 * Which written paths are files is settled by the gateway's own compiler, run here on the client. Every place that could name a
 * file is found by a wide search: the target of a `![caption](target)` line in Markdown, a `"media"` string of JSON blocks, a `src`
 * of a file tag in HTML. Each such place gets a placeholder ID of its own, the document is compiled, and only the places whose
 * placeholder became a file of the message count. A path in code, in words or outside the blocks stays as it was written.
 */
import { randomBytes } from 'node:crypto';
import { GatewayError } from '../core/errors.js';
import { decodeReferences, HTML_ATTRIBUTE, HTML_TAG, parseRichHtml } from '../services/richHtml.js';
import { jsonBlocks, parseRichMarkdown } from '../services/richMarkdown.js';
import { richFiles, type Block } from '../services/richMessage.js';

export const DOC_FORMATS = ['markdown', 'html', 'json'] as const;
export type DocFormat = typeof DOC_FORMATS[number];

/** The longest content tg_send takes, with its markup, and the JSON of rich.blocks. */
export const RICH_CONTENT_MAX = 131_072;
/** The files a rich message holds by Telegram's default limit; the helper stages no more for one document. */
export const RICH_DOCUMENT_FILES_MAX = 50;

/** The format of a document by the name of its file: HTML and JSON by their extensions, rich Markdown otherwise. */
export function docFormat(path: string): DocFormat {
  if (/\.html?$/i.test(path)) return 'html';
  if (/\.json$/i.test(path)) return 'json';
  return 'markdown';
}

/** A place of the document where a file reference is written: the characters from `start` to `end`, and the reference they stand for. */
interface Place { start: number; end: number; ref: string }

export interface DocumentPlan {
  /** The paths the message holds as files, each once, in the order they first stand. */
  refs: string[];
  /** The document with each place of those paths replaced by the ID `id` gives its path, and every other character as written. */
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

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch (err) { return refuse(`The JSON document does not parse: ${(err as Error).message}`); }
}

/** Each `"media":"..."` string: in JSON blocks, and in the ::: json directives of Markdown, wherever they stand. */
function mediaPlaces(text: string): Place[] {
  const places: Place[] = [];
  for (const found of text.matchAll(/"media"[ \t\r\n]*:[ \t\r\n]*"((?:[^"\\\n]|\\.)*)"/g)) {
    let ref: string;
    try { ref = JSON.parse(`"${found[1]!}"`) as string; } catch { continue; }
    const start = found.index! + found[0].length - 1 - found[1]!.length;
    places.push({ start, end: start + found[1]!.length, ref });
  }
  return places;
}

/** The target of each line that ends in ![caption](target) or ![caption](target "credit"), in whatever block it stands. */
function fileLinePlaces(text: string): Place[] {
  const places: Place[] = [];
  let at = 0;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    // As the compiler reads a file line: the target follows the last "](", and a credit runs to the last quote.
    const file = /!\[.*\]\(([ \t]*)([^\s"()]+)(?:[ \t]+".*")?[ \t]*\)[ \t]*$/.exec(line);
    if (file) {
      const start = at + file.index + file[0].lastIndexOf('](', file[0].length - file[2]!.length) + 2 + file[1]!.length;
      places.push({ start, end: start + file[2]!.length, ref: file[2]!.replace(/\\([!-/:-@[-`{-~])/g, '$1') });
    }
    at += raw.length + 1;
  }
  return places;
}

const FILE_TAGS = new Set(['img', 'video', 'audio', 'tg-document']);

/** The src of each <img>, <video>, <audio> and <tg-document>, tags read as the gateway's parser reads them. */
function htmlPlaces(text: string): Place[] {
  const places: Place[] = [];
  const tag = new RegExp(HTML_TAG);
  for (let i = text.indexOf('<'); i >= 0; i = text.indexOf('<', i + 1)) {
    tag.lastIndex = i;
    const m = tag.exec(text);
    if (!m) continue;
    if (m[1] === '' && FILE_TAGS.has(m[2]!.toLowerCase())) {
      const raw = m[3]!;
      const from = i + 1 + m[2]!.length;
      const attribute = new RegExp(HTML_ATTRIBUTE);
      for (let found = attribute.exec(raw); found; found = attribute.exec(raw)) {
        if (found[1]!.toLowerCase() !== 'src') continue;
        const written = found[2] ?? found[3] ?? found[4];
        if (written === undefined) break;
        let ref: string;
        try { ref = decodeReferences(written); } catch { break; }
        const quoted = found[4] === undefined;
        const start = from + found.index + found[0].length - written.length - (quoted ? 1 : 0);
        places.push({ start, end: start + written.length, ref });
        break;
      }
    }
    i += m[0].length - 1;
  }
  return places;
}

/** The blocks of a document, as the gateway compiles it. */
export function compileDocument(text: string, format: DocFormat): Block[] {
  if (format === 'html') return parseRichHtml(text).blocks;
  if (format === 'markdown') return parseRichMarkdown(text);
  return jsonBlocks(blocksOf(parseJson(text)), 'blocks');
}

/** The file references of a document as the gateway compiles it: asset IDs and URLs, in the order of the message. */
export function documentFiles(text: string, format: DocFormat): string[] {
  return richFiles(compileDocument(text, format)).map(file => file.media);
}

function apply(text: string, places: Place[], id: (place: number) => string): string {
  let out = '';
  let at = 0;
  places.forEach((place, index) => {
    out += text.slice(at, place.start) + id(index);
    at = place.end;
  });
  return out + text.slice(at);
}

/**
 * The files of a document that the message holds as files, and how to write the document with them named by IDs. A mistake of the
 * document is named as the gateway names it, with each file of this machine written as an asset ID.
 */
export function planDocument(text: string, format: DocFormat): DocumentPlan {
  if (format === 'json') blocksOf(parseJson(text));
  const found = format === 'html' ? htmlPlaces(text) : format === 'json' ? mediaPlaces(text) : [...fileLinePlaces(text), ...mediaPlaces(text)];
  // In the order they stand, each once: a place inside another is not a place of its own.
  const places: Place[] = [];
  for (const place of found.filter(place => localRef(place.ref)).sort((a, b) => a.start - b.start)) {
    if (places.length === 0 || place.start >= places.at(-1)!.end) places.push(place);
  }
  if (places.length > 0xffffff) refuse('The document names more files than one message can hold.');
  // Each place gets a placeholder of its own: a prefix the document does not hold, and its index.
  let prefix: string;
  do prefix = `as_${randomBytes(3).toString('hex')}`; while (text.includes(prefix));
  const placeholder = (index: number): string => prefix + index.toString(16).padStart(6, '0');
  const files = new Set(documentFiles(apply(text, places, placeholder), format));
  // A place whose placeholder did not become a file of the message is words, such as a path in code: it stays as written.
  const kept = places.filter((_place, index) => files.has(placeholder(index)));
  const refs = [...new Set(kept.map(place => place.ref))];
  if (refs.length > RICH_DOCUMENT_FILES_MAX) {
    refuse(`The document names ${refs.length} files; a rich message holds ${RICH_DOCUMENT_FILES_MAX} by Telegram's default limit. Stage the files of a larger message with tg-mcp upload <file>... and name them by their IDs.`);
  }
  const render = (id: (ref: string) => string): string => apply(text, kept, index => id(kept[index]!.ref));
  // The printed document is what tg_send takes: its length counts as the gateway counts it, each path written as an asset ID.
  const sized = render(() => 'as_000000000000');
  const length = format === 'json' ? JSON.stringify(blocksOf(parseJson(sized))).length : sized.length;
  if (length > RICH_CONTENT_MAX) refuse(`The document comes to ${length} characters with its files named by IDs; a rich message with its markup fits in ${RICH_CONTENT_MAX}.`);
  return { refs, render };
}
