/**
 * Rich messages: the gateway's own document tree, what it becomes on the wire and what Telegram returns.
 *
 * A rich message is a tree of blocks (headings, paragraphs, lists, quotes, tables...) whose texts are trees of styles. The gateway
 * compiles the author's Markdown, HTML or JSON into this tree locally, so that the approved tree is exactly what is sent: Telegram's own
 * Markdown and HTML sources of a rich message are for bots only. The tree is versioned; the plan stores it as it is.
 *
 * Mentions, hashtags, cashtags, bot commands, card numbers and TON addresses are not written by the sender: with automatic
 * detection on, Telegram finds them in the text, as it does in a classic message, and it refuses them written out as texts of their
 * own (RICH_MESSAGE_RICH_TEXT_INVALID, each of the six seen live on layer 234). A link to an anchor is a link to "#name".
 */
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { GatewayError } from '../core/errors.js';
import { GEO_TOLERANCE_METERS, metersBetween } from './geo.js';
import { BUTTON_INSIDE, MAX_INLINE_NESTING, type ButtonStyle, type ButtonTarget, type Node } from './sendMarkup.js';
import type { Span } from './postEntities.js';

/**
 * The newest version of the tree a plan stores that this build sends. A document carries the lowest version that states it: 2 only
 * when a list counts down or numbers an item on its own, which a build of version 1 would send counting up. A plan of a newer
 * version is prepared again.
 */
export const RICH_VERSION = 2;
export type RichVersion = 1 | 2;

/**
 * How deep blocks may nest inside quotes, lists and directives: far beyond Telegram's own limit, which is checked later with the
 * account's numbers, and short of the stack. Blocks Telegram returns nested deeper are read as their plain words.
 */
export const MAX_BLOCK_NESTING = 64;

export type DateFlag = NonNullable<Span['flags']>[number];
export const DATE_FLAGS: readonly DateFlag[] = ['relative', 'shortTime', 'longTime', 'shortDate', 'longDate', 'dayOfWeek'];

/** Styles that wrap a text and have no attribute. */
export const WRAPS = ['b', 'i', 'u', 's', 'code', 'spoiler', 'sub', 'sup', 'mark'] as const;
export type Wrap = typeof WRAPS[number];

/** What Telegram finds in a text by itself when automatic detection is on. */
export const AUTO_KINDS = ['mention', 'hashtag', 'cashtag', 'bot_command', 'bank_card', 'ton_address', 'url', 'email', 'phone'] as const;
export type AutoKind = typeof AUTO_KINDS[number];

/** One piece of a rich text. A text is a list of pieces. */
export type Inline =
  | { t: 'text'; v: string }
  | { t: Wrap; c: Inline[] }
  /** A web or tg link, or "#name": a link to an anchor of the message. */
  | { t: 'link'; url: string; c: Inline[] }
  | { t: 'email'; email: string; c: Inline[] }
  | { t: 'phone'; phone: string; c: Inline[] }
  /** A mention of a user by their ID, with words of the author's choice. */
  | { t: 'user'; id: string; c: Inline[] }
  | { t: 'emoji'; id: string; alt: string }
  | { t: 'date'; date: number; flags: DateFlag[]; c: Inline[] }
  | { t: 'math'; src: string }
  /** A named place of the message, with the words written there, or none. */
  | { t: 'anchor'; name: string; c: Inline[] }
  /** Read only: something Telegram detected in the text. */
  | { t: 'auto'; kind: AutoKind; c: Inline[] }
  /** A button with its label, inside a text or in a row of buttons. */
  | ButtonPiece
  /** Read only: a part of a text this build does not author (an image, a button, a correction). */
  | { t: 'other'; what: string; c: Inline[] };

/**
 * A button of a rich message, `c` its label. `kind` and `value` say what it does: opens the address (url), opens the profile of the
 * user of that ID (user), or copies the text (copy). Read only: "other", a button of a bot, `value` naming what it is (callback, web
 * app...), and the style "link", which Telegram gives callback buttons only.
 */
export type ButtonPiece = { t: 'button'; kind: ButtonTarget['kind'] | 'other'; value: string; style: ButtonStyle | 'link' | null; c: Inline[] };
/** The most buttons Telegram shows in one row. */
export const ROW_BUTTONS_MAX = 8;

export type ListType = '1' | 'a' | 'A' | 'i' | 'I';
/** What a file of a rich message is shown as. */
export const RICH_FILE_KINDS = ['photo', 'video', 'animation', 'audio', 'voice', 'document'] as const;
export type RichFileKind = typeof RICH_FILE_KINDS[number];
/** A staged file as a request names it: the ID tg-mcp upload printed. */
export const ASSET_ID = /^as_[0-9a-f]{12}$/;
/** How a gallery shows its files: side by side in a collage, or one at a time in a slideshow. */
export const GALLERY_LAYOUTS = ['collage', 'slideshow'] as const;
export type GalleryLayout = typeof GALLERY_LAYOUTS[number];
/** What a collage or a slideshow shows: photos, videos and GIFs. */
export const GALLERY_KINDS: readonly RichFileKind[] = ['photo', 'video', 'animation'];
/** Zoom of a map, and the most pixels its two sides take together, as TDLib checks them. */
export const MAP_ZOOM_MAX = 24;
export const MAP_SIDES_MAX = 10_000;
/** The longer side of a map is at most this many times the shorter one. */
export const MAP_RATIO_MAX = 20;
/**
 * Telegram keeps a map at least this many pixels wide, scaling a narrower one up with its proportions, and at most this many high.
 * Seen live: 640x320 was kept as 800x400, 100x100 and 300x600 as 800x800, 2000x1000 as 2000x800, 5000x250 as it was.
 */
export const MAP_KEPT_SIDE = 800;

/** The size Telegram keeps for a map sent at `width` by `height` pixels. */
export function keptMapSize(width: number, height: number): { width: number; height: number } {
  const tall = width < MAP_KEPT_SIDE ? Math.round((height * MAP_KEPT_SIDE) / width) : height;
  return { width: Math.max(width, MAP_KEPT_SIDE), height: Math.min(tall, MAP_KEPT_SIDE) };
}
export type Align = 'left' | 'center' | 'right';
export type VAlign = 'top' | 'middle' | 'bottom';

export interface ListItem {
  blocks: Block[];
  /** Whether the item has a checkbox and whether it is ticked; absent for an item without one. */
  checked?: boolean;
  /** Read only: the label Telegram stored for an item of a numbered list, when it is not the number it counts to. */
  label?: string;
  /** In a numbered list, the number of an item that does not follow the item before it; the items after it count on from it. */
  value?: number;
  /** In a numbered list, the numbering of an item that is not numbered as the list is. */
  type?: ListType;
}

export interface Cell {
  /** null: an empty cell. Telegram keeps it as an empty text, so the two compare equal. */
  text: Inline[] | null;
  header: boolean;
  align: Align;
  valign: VAlign;
  colspan: number;
  rowspan: number;
}

export type Block =
  | { t: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: Inline[] }
  | { t: 'paragraph'; text: Inline[] }
  | { t: 'code'; text: string; language: string }
  | { t: 'footer'; text: Inline[] }
  | { t: 'divider' }
  | { t: 'anchor'; name: string }
  | { t: 'math'; src: string }
  /**
   * `ordered` is null for a bulleted list. Items of a numbered list count from `start`, down when `reversed`; an item with a `value`
   * takes that number, and the items after it count on from it.
   */
  | { t: 'list'; ordered: ListType | null; start: number; reversed?: true; items: ListItem[] }
  | { t: 'quote'; blocks: Block[]; credit: Inline[]; collapsed: boolean }
  | { t: 'pullquote'; text: Inline[]; credit: Inline[] }
  | { t: 'details'; title: Inline[]; open: boolean; blocks: Block[] }
  | { t: 'table'; caption: Inline[]; bordered: boolean; striped: boolean; compact: boolean; rows: Cell[][] }
  /**
   * A photo, video, animation, audio file, voice message or document with its caption. `media` is the staged file a request names
   * (as_...), or the photo or document a message holds ("photo:ID", "document:ID"). `as` is null where the request leaves the
   * presentation to the content of the file.
   */
  | { t: 'file'; media: string; as: RichFileKind | null; caption: Inline[]; credit: Inline[]; spoiler: boolean }
  /** A collage or a slideshow of files, with its caption. */
  | { t: 'gallery'; layout: GalleryLayout; items: Block[]; caption: Inline[]; credit: Inline[] }
  /** A map around a point (degrees), at a zoom of 0 to 24, drawn `width` by `height` pixels, with its caption. */
  | { t: 'map'; lat: number; lon: number; zoom: number; width: number; height: number; caption: Inline[]; credit: Inline[] }
  /** Read only: an embedded page, an embedded post and the like, with its caption. */
  | { t: 'media'; what: string; caption: Inline[]; credit: Inline[]; items?: Block[] }
  /** A row of 1 to 8 buttons, aligned to one side or, with null, as wide as the message. */
  | { t: 'buttons'; align: Align | null; buttons: ButtonPiece[] }
  /** Read only: a block this build does not author. */
  | { t: 'other'; what: string; text: Inline[]; blocks: Block[] };

export interface RichDoc {
  v: RichVersion;
  /** The message reads from right to left. */
  rtl: boolean;
  /** Telegram finds links, mentions, hashtags and the like in the text by itself. */
  autolink: boolean;
  blocks: Block[];
}

const invalid = (message: string): never => { throw new GatewayError('INVALID_ARGUMENT', message); };

// ---------- from the inline Markdown compiler ----------

const NODE_WRAPS: Record<string, Wrap> = {
  bold: 'b', italic: 'i', underline: 'u', strike: 's', code: 'code', spoiler: 'spoiler', sub: 'sub', sup: 'sup', marked: 'mark',
};

/** The plain words of a text, without its styles. */
export function plainText(text: Inline[]): string {
  return text.map(piece => {
    switch (piece.t) {
      case 'text': return piece.v;
      case 'emoji': return piece.alt;
      case 'math': return piece.src;
      default: return 'c' in piece ? plainText(piece.c) : '';
    }
  }).join('');
}

/** The rich text of nodes the inline Markdown compiler made in its rich mode. */
export function inlineOf(nodes: Node[]): Inline[] {
  const out: Inline[] = [];
  for (const node of nodes) {
    if (node.type === 'text') { out.push({ t: 'text', v: (node as { value: string }).value }); continue; }
    const { attrs = {}, children } = node as Exclude<Node, { type: 'text' }>;
    if (node.type !== 'button' && children.some(child => child.type === 'button')) invalid(`Markup error: ${BUTTON_INSIDE}`);
    const c = inlineOf(children);
    const wrap = NODE_WRAPS[node.type];
    if (wrap) { out.push({ t: wrap, c }); continue; }
    switch (node.type) {
      case 'text_url': out.push({ t: 'link', url: attrs.url!, c }); break;
      case 'anchor_link': out.push({ t: 'link', url: `#${attrs.name!}`, c }); break;
      case 'email': out.push({ t: 'email', email: attrs.email!, c }); break;
      case 'phone': out.push({ t: 'phone', phone: attrs.phone!, c }); break;
      case 'mention_name': out.push({ t: 'user', id: attrs.user_id!, c }); break;
      case 'custom_emoji': {
        const alt = plainText(c);
        if (alt.trim() === '') invalid('Markup error: a custom emoji needs its fallback glyph as the label.');
        out.push({ t: 'emoji', id: attrs.document_id!, alt });
        break;
      }
      case 'formatted_date': out.push({ t: 'date', date: attrs.date!, flags: [...attrs.flags ?? []], c }); break;
      case 'math': out.push({ t: 'math', src: attrs.source! }); break;
      case 'anchor': out.push({ t: 'anchor', name: attrs.name!, c }); break;
      case 'button': out.push({ t: 'button', kind: attrs.button!.kind, value: attrs.button!.value, style: attrs.button!.style, c }); break;
      default: invalid(`Markup error: ${node.type} is not part of a rich message.`);
    }
  }
  return canonicalText(out);
}

// ---------- canonical form ----------

const isWrap = (t: string): boolean => (WRAPS as readonly string[]).includes(t);

/** The same text written one way: neighbouring words joined, empty words and empty styles dropped. */
export function canonicalText(text: Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const piece of text) {
    if (!('c' in piece)) { join(out, piece); continue; }
    const c = canonicalText(piece.c);
    // A style around nothing shows nothing; an anchor without words still names its place.
    if (c.length === 0 && (isWrap(piece.t) || piece.t === 'auto')) continue;
    join(out, { ...piece, c } as Inline);
  }
  return out;
}

/**
 * Puts a canonical piece after a canonical text. Two neighbouring words are one word, and two neighbouring runs of one style are one
 * run (**a****b** and **ab** look the same): as both runs are canonical already, only the first piece of the second can join the last
 * piece of the first, so the second run's pieces are moved in after that one, never read again. The runs changed in place are the
 * ones canonicalText made, never the caller's.
 */
function join(out: Inline[], piece: Inline): void {
  const last = out[out.length - 1];
  if (piece.t === 'text') {
    if (piece.v === '') return;
    if (last?.t === 'text') { out[out.length - 1] = { t: 'text', v: last.v + piece.v }; return; }
  } else if (last && last.t === piece.t && isWrap(piece.t)) {
    const into = (last as { c: Inline[] }).c;
    const from = (piece as { c: Inline[] }).c;
    if (from.length > 0) join(into, from[0]!);
    for (let index = 1; index < from.length; index++) into.push(from[index]!);
    return;
  }
  out.push(piece);
}

/** A web address as the URL standard writes it: Telegram stores "https://example.org" as "https://example.org/". */
function standardUrl(url: string): string {
  return /^https?:\/\//i.test(url) && URL.canParse(url) ? new URL(url).href : url;
}

/** A text as it is compared: what Telegram detected by itself taken back to the words it found it in, and web addresses in their standard form. */
function comparableText(text: Inline[]): Inline[] {
  return canonicalText(text.flatMap(piece => (piece.t === 'auto' ? comparableText(piece.c)
    : piece.t === 'link' ? [{ ...piece, url: standardUrl(piece.url), c: comparableText(piece.c) }]
      : piece.t === 'button' ? [comparableButton(piece)]
        : 'c' in piece ? [{ ...piece, c: comparableText(piece.c) } as Inline] : [piece])));
}

/** A button as it is compared: its label canonical, its web address in its standard form. */
function comparableButton(button: ButtonPiece): ButtonPiece {
  return { ...button, value: button.kind === 'url' ? standardUrl(button.value) : button.value, c: comparableText(button.c) };
}

function mapBlockTexts(block: Block, map: (text: Inline[]) => Inline[]): Block {
  const blocks = (list: Block[]): Block[] => list.map(inner => mapBlockTexts(inner, map));
  switch (block.t) {
    case 'heading': case 'paragraph': case 'footer': return { ...block, text: map(block.text) };
    case 'list': return { ...block, items: block.items.map(item => ({ ...item, blocks: blocks(item.blocks) })) };
    case 'quote': return { ...block, blocks: blocks(block.blocks), credit: map(block.credit) };
    case 'pullquote': return { ...block, text: map(block.text), credit: map(block.credit) };
    case 'details': return { ...block, title: map(block.title), blocks: blocks(block.blocks) };
    case 'table': return { ...block, caption: map(block.caption), rows: block.rows.map(row => row.map(cell => ({ ...cell, text: map(cell.text ?? []) }))) };
    case 'file': case 'map': return { ...block, caption: map(block.caption), credit: map(block.credit) };
    case 'gallery': return { ...block, items: blocks(block.items), caption: map(block.caption), credit: map(block.credit) };
    case 'media': return { ...block, caption: map(block.caption), credit: map(block.credit), ...(block.items ? { items: blocks(block.items) } : {}) };
    case 'buttons': return { ...block, buttons: block.buttons.map(button => ({ ...button, ...(map([button])[0] as ButtonPiece) })) };
    case 'other': return { ...block, text: map(block.text), blocks: blocks(block.blocks) };
    default: return block;
  }
}

/**
 * The blocks of a document as they are compared: canonical texts without what Telegram detected by itself, web addresses in their
 * standard form, and an empty cell as an empty text, as Telegram stores them.
 */
export function comparable(blocks: Block[]): Block[] {
  return blocks.map(block => mapBlockTexts(block, comparableText));
}

/** JSON with the keys of every object in one order: two equal trees give one string. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) => (inner && typeof inner === 'object' && !Array.isArray(inner)
    ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : inner));
}

/** Whether Telegram linked anything in the blocks by itself: a mention, a hashtag, a web address and the like. */
function hasDetected(blocks: Block[]): boolean {
  const detected = (text: Inline[]): boolean => text.some(piece => piece.t === 'auto' || ('c' in piece && detected(piece.c)));
  let found = false;
  for (const block of blocks) mapBlockTexts(block, text => { found ||= detected(text); return text; });
  return found;
}

/**
 * Where a rich message read back differs from the approved document: its content (rich_content), its direction, and links Telegram
 * made by itself when the request turned that off (automatic_detection). A message read in `part` holds its first blocks, the last of
 * them perhaps cut: the blocks before that one are compared with the blocks approved at their places, and rich_part names the rest,
 * which was not compared.
 */
export function richDifferences(approved: RichDoc, read: RichDoc | null, part = false): string[] {
  if (read === null) return ['rich_content'];
  const whole = part ? read.blocks.slice(0, -1) : read.blocks;
  const expected = nearMaps(part ? approved.blocks.slice(0, whole.length) : approved.blocks, whole);
  // A part with more blocks than were approved differs already.
  const same = !(part && read.blocks.length > approved.blocks.length) && stableJson(comparable(whole)) === stableJson(comparable(expected));
  return [
    ...(same ? [] : ['rich_content']),
    ...(read.rtl !== approved.rtl ? ['direction'] : []),
    ...(!approved.autolink && hasDetected(read.blocks) ? ['automatic_detection'] : []),
    ...(part ? ['rich_part'] : []),
  ];
}

/**
 * Approved blocks with each map as Telegram keeps it: at the size it draws it, and at the point it keeps, where that point is within
 * GEO_TOLERANCE_METERS of the approved one.
 */
function nearMaps(approved: Block[], read: Block[]): Block[] {
  const kept = richMaps(read);
  let index = 0;
  return mapLeaves(approved, block => {
    if (block.t !== 'map') return block;
    const point = kept[index++];
    // A map Telegram returns at the size it was sent, as it may in the queue of scheduled messages, is kept at that size.
    const drawn = point?.width === block.width && point.height === block.height ? block : { ...block, ...keptMapSize(block.width, block.height) };
    return point && metersBetween(block, point) <= GEO_TOLERANCE_METERS ? { ...drawn, lat: point.lat, lon: point.lon } : drawn;
  });
}

/** Every string of an authored document that reaches Telegram: words, glyphs, formulas, code, link, mail and phone targets and anchor names. */
export function richTexts(blocks: Block[]): string[] {
  const out: string[] = [];
  const text = (pieces: Inline[]): void => {
    for (const piece of pieces) {
      if (piece.t === 'text') out.push(piece.v);
      else if (piece.t === 'emoji') out.push(piece.alt);
      else if (piece.t === 'math') out.push(piece.src);
      else if (piece.t === 'link') out.push(piece.url);
      else if (piece.t === 'email') out.push(piece.email);
      else if (piece.t === 'phone') out.push(piece.phone);
      else if (piece.t === 'anchor') out.push(piece.name);
      else if (piece.t === 'button') out.push(piece.value);
      if ('c' in piece) text(piece.c);
    }
  };
  const walk = (list: Block[]): void => {
    for (const block of list) {
      switch (block.t) {
        case 'heading': case 'paragraph': case 'footer': text(block.text); break;
        case 'code': out.push(block.text); break;
        case 'math': out.push(block.src); break;
        case 'anchor': out.push(block.name); break;
        case 'list': for (const item of block.items) walk(item.blocks); break;
        case 'quote': walk(block.blocks); text(block.credit); break;
        case 'pullquote': text(block.text); text(block.credit); break;
        case 'details': text(block.title); walk(block.blocks); break;
        case 'table': text(block.caption); for (const row of block.rows) for (const cell of row) if (cell.text) text(cell.text); break;
        case 'file': case 'map': text(block.caption); text(block.credit); break;
        case 'gallery': walk(block.items); text(block.caption); text(block.credit); break;
        case 'buttons': text(block.buttons); break;
        default: break;
      }
    }
  };
  walk(blocks);
  return out;
}

/** What a refusal of a rich message means for the request, when Telegram's code says little. */
export function richHint(telegramCode: string | undefined): string | undefined {
  if (telegramCode === 'PREMIUM_ACCOUNT_REQUIRED') return 'Telegram sends a rich message only from an account with Telegram Premium.';
  if (telegramCode === 'ENTITY_BOUNDS_INVALID' || telegramCode === 'ENTITIES_TOO_LONG') return 'Telegram refused the styles or links of the rich message.';
  return undefined;
}

// ---------- size ----------

export interface RichStats {
  /** Blocks, list items and table rows, as Telegram counts them. */
  blocks: number;
  /** Deepest nesting of blocks and styles. */
  depth: number;
  /** Characters of all texts, formulas and custom emoji glyphs, in UTF-16 code units. */
  length: number;
  /** Most columns of one table: the columns its cells span in a row, and those a cell above still covers. */
  columns: number;
  /** The places of photos, videos, audio files and documents; the limit of the account counts the files stored for them. */
  media: number;
  /** IDs of the users the message mentions by ID. */
  users: string[];
  /** The custom emoji it shows, each ID with each glyph written for it once. */
  emoji: Array<{ id: string; alt: string }>;
}

/** Columns of a table as a reader sees them: a cell that spans rows keeps its columns taken in the rows below it. */
function tableColumns(rows: Cell[][]): number {
  // The cells of rows above that still cover columns, in the order of their first column: that column, the column after their last
  // one, and the row where they end. Each row walks them once and merges its own cells in, which are in column order already, so time
  // grows with the cells and the rows each of them spans (at most 1000), with no sorting.
  type Span = { from: number; to: number; until: number };
  let live: Span[] = [];
  let widest = 0;
  for (const [index, row] of rows.entries()) {
    const placed: Span[] = [];
    let next = 0;
    let column = 0;
    for (const cell of row) {
      // A cell takes the first column that no cell from a row above still covers.
      for (; next < live.length && live[next]!.from <= column; next++) column = Math.max(column, live[next]!.to);
      placed.push({ from: column, to: column + cell.colspan, until: index + cell.rowspan });
      column += cell.colspan;
      widest = Math.max(widest, column);
    }
    const merged: Span[] = [];
    let a = 0;
    let b = 0;
    while (a < live.length || b < placed.length) {
      const span = b >= placed.length || (a < live.length && live[a]!.from <= placed[b]!.from) ? live[a++]! : placed[b++]!;
      if (span.until > index + 1) merged.push(span);
    }
    live = merged;
  }
  return widest;
}

export function richStats(blocks: Block[]): RichStats {
  const stats: RichStats = { blocks: 0, depth: 0, length: 0, columns: 0, media: 0, users: [], emoji: [] };
  const users = new Set<string>();
  const emoji = new Map<string, { id: string; alt: string }>();
  const text = (pieces: Inline[], depth: number): void => {
    for (const piece of pieces) {
      stats.depth = Math.max(stats.depth, depth + 1);
      if (piece.t === 'text') stats.length += piece.v.length;
      else if (piece.t === 'emoji') { stats.length += piece.alt.length; emoji.set(`${piece.id}:${piece.alt}`, { id: piece.id, alt: piece.alt }); }
      else if (piece.t === 'math') stats.length += piece.src.length;
      if (piece.t === 'user') users.add(piece.id);
      if (piece.t === 'button' && piece.kind === 'user') users.add(piece.value);
      if ('c' in piece) text(piece.c, depth + 1);
    }
  };
  const walk = (list: Block[], depth: number): void => {
    for (const block of list) {
      stats.blocks++;
      stats.depth = Math.max(stats.depth, depth);
      switch (block.t) {
        case 'heading': case 'paragraph': case 'footer': text(block.text, depth); break;
        case 'code': stats.length += block.text.length; break;
        case 'math': stats.length += block.src.length; break;
        case 'list':
          for (const item of block.items) { stats.blocks++; walk(item.blocks, depth + 1); }
          break;
        case 'quote': walk(block.blocks, depth + 1); text(block.credit, depth); break;
        case 'pullquote': text(block.text, depth); text(block.credit, depth); break;
        case 'details': text(block.title, depth); walk(block.blocks, depth + 1); break;
        case 'table':
          text(block.caption, depth);
          stats.columns = Math.max(stats.columns, tableColumns(block.rows));
          for (const row of block.rows) {
            stats.blocks++;
            for (const cell of row) if (cell.text) text(cell.text, depth + 1);
          }
          break;
        case 'file': stats.media++; text(block.caption, depth); text(block.credit, depth); break;
        case 'gallery': walk(block.items, depth + 1); text(block.caption, depth); text(block.credit, depth); break;
        case 'map': text(block.caption, depth); text(block.credit, depth); break;
        case 'buttons': text(block.buttons, depth); break;
        default: break;
      }
    }
  };
  walk(blocks, 1);
  stats.users = [...users];
  stats.emoji = [...emoji.values()];
  return stats;
}

/** Limits of rich messages from the configuration of the account; null where it holds no number. */
export interface RichLimits {
  length: number | null;
  blocks: number | null;
  depth: number | null;
  media: number | null;
  columns: number | null;
  /** Who may post rich messages: "premium" for accounts with Telegram Premium, as Telegram's configuration says it. */
  posting: string | null;
}

/** Telegram's documented defaults (TDLib) apply to a missing key; a key that holds something else gives null. */
export function richLimits(app: Api.help.TypeAppConfig): RichLimits {
  const entries = app.className === 'help.AppConfig' && app.config.className === 'JsonObject' ? app.config.value : [];
  const limit = (key: string, fallback: number): number | null => {
    const entry = entries.find(item => item.key === key);
    if (!entry) return fallback;
    return entry.value.className === 'JsonNumber' && Number.isSafeInteger(entry.value.value) && entry.value.value > 0 ? entry.value.value : null;
  };
  const posting = entries.find(item => item.key === 'rich_message_posting')?.value;
  return { length: limit('rich_message_length_limit', 32_768), blocks: limit('rich_message_max_blocks', 500), depth: limit('rich_message_max_depth', 16),
    media: limit('rich_message_max_media', 50), columns: limit('rich_message_max_table_cols', 20), posting: posting?.className === 'JsonString' ? posting.value : null };
}

/** What makes a document too large for the account, or null. */
export function richLimitProblem(stats: RichStats, limits: RichLimits): string | null {
  const known = (value: number | null, key: string): number => {
    if (value === null) throw new GatewayError('UNAVAILABLE', `Invalid Telegram configuration for ${key}.`);
    return value;
  };
  const checks: Array<[number, number, string]> = [
    [stats.length, known(limits.length, 'rich_message_length_limit'), 'characters of text (UTF-16 code units, formulas and emoji glyphs included)'],
    [stats.blocks, known(limits.blocks, 'rich_message_max_blocks'), 'blocks, list items and table rows'],
    [stats.depth, known(limits.depth, 'rich_message_max_depth'), 'levels of nested blocks and styles'],
    [stats.columns, known(limits.columns, 'rich_message_max_table_cols'), 'columns in one table'],
    // A message without files is not held to a number of files the configuration may not give.
    ...(stats.media > 0 ? [[stats.media, known(limits.media, 'rich_message_max_media'), 'photos, videos, audio files and documents (a file in several places counted once)'] as [number, number, string]] : []),
  ];
  const over = checks.find(([value, limit]) => value > limit);
  return over ? `The rich message has ${over[0]} ${over[2]}; this account's limit is ${over[1]} (Telegram configuration).` : null;
}

// ---------- to the wire ----------

/** Where the users a message mentions by ID come from: the entity cache of the sending account. */
export type InputUserOf = (id: string) => Api.TypeInputUser;

function wireText(text: Inline[], users: InputUserOf): Api.TypeRichText {
  if (text.length === 0) return new Api.TextEmpty();
  if (text.length > 1) return new Api.TextConcat({ texts: text.map(piece => wirePiece(piece, users)) });
  return wirePiece(text[0]!, users);
}

function wirePiece(piece: Inline, users: InputUserOf): Api.TypeRichText {
  const inner = (): Api.TypeRichText => wireText((piece as { c: Inline[] }).c, users);
  switch (piece.t) {
    case 'text': return new Api.TextPlain({ text: piece.v });
    case 'b': return new Api.TextBold({ text: inner() });
    case 'i': return new Api.TextItalic({ text: inner() });
    case 'u': return new Api.TextUnderline({ text: inner() });
    case 's': return new Api.TextStrike({ text: inner() });
    case 'code': return new Api.TextFixed({ text: inner() });
    case 'spoiler': return new Api.TextSpoiler({ text: inner() });
    case 'sub': return new Api.TextSubscript({ text: inner() });
    case 'sup': return new Api.TextSuperscript({ text: inner() });
    case 'mark': return new Api.TextMarked({ text: inner() });
    // A link to an anchor names it as TDLib does: "#" and the name, URL-encoded.
    case 'link': return new Api.TextUrl({ text: inner(), url: piece.url.startsWith('#') ? `#${encodeURIComponent(piece.url.slice(1))}` : piece.url, webpageId: bigInt.zero });
    case 'email': return new Api.TextEmail({ text: inner(), email: piece.email });
    case 'phone': return new Api.TextPhone({ text: inner(), phone: piece.phone });
    case 'user': users(piece.id); return new Api.TextMentionName({ text: inner(), userId: bigInt(piece.id) });
    case 'emoji': return new Api.TextCustomEmoji({ documentId: bigInt(piece.id), alt: piece.alt });
    case 'date': return new Api.TextDate({ text: inner(), date: piece.date, ...Object.fromEntries(piece.flags.map(flag => [flag, true])) });
    case 'math': return new Api.TextMath({ source: piece.src });
    case 'anchor': return new Api.TextAnchor({ text: inner(), name: piece.name });
    case 'button': return new Api.TextButton({ text: inner(), type: wireButtonType(piece, users), style: wireButtonStyle(piece) });
    default: return invalid(`A rich message of this build does not send ${piece.t}.`);
  }
}

/** What a button does, as Telegram takes it from a user account. The profile of a user is named by the user as the account knows them. */
function wireButtonType(button: ButtonPiece, users: InputUserOf): Api.TypeInlineButtonType {
  switch (button.kind) {
    case 'url': return new Api.InlineButtonTypeUrl({ url: button.value });
    case 'user': return new Api.InputInlineButtonTypeUserProfile({ userId: users(button.value) });
    case 'copy': return new Api.InlineButtonTypeCopy({ copyText: button.value });
    default: return invalid(`A rich message of this build does not send a ${button.value} button.`);
  }
}

function wireButtonStyle(button: ButtonPiece): Api.RichButtonStyle | undefined {
  switch (button.style) {
    case 'primary': return new Api.RichButtonStyle({ bgPrimary: true });
    case 'danger': return new Api.RichButtonStyle({ bgDanger: true });
    case 'success': return new Api.RichButtonStyle({ bgSuccess: true });
    case null: return undefined;
    default: return invalid('A rich message of this build does not send a button in the style "link".');
  }
}

/** A piece of a quote as Telegram takes it. A quote keeps no mention of a user, so it names none. */
export function quoteRichText(text: Inline[]): Api.TypeRichText {
  return wireText(text, id => invalid(`A quote names no user, not ${id}.`));
}

/** Largest number written in Roman numerals: beyond it they would need signs that have no letter. */
export const MAX_ROMAN = 3999;

/**
 * Number of item `value` of a numbered list as Telegram stores it ("3", "c", "iii"): readers see a dot after it. Letters count
 * from 1 and Roman numerals from 1 to 3999; any other number is written in digits, so a number read from a post stays short.
 */
export function listNumber(value: number, type: ListType): string {
  if (type === '1' || !Number.isSafeInteger(value) || value < 1 || ((type === 'i' || type === 'I') && value > MAX_ROMAN)) return String(value);
  if (type === 'a' || type === 'A') {
    let label = '';
    for (let n = value; n > 0; n = Math.floor((n - 1) / 26)) label = String.fromCharCode(97 + ((n - 1) % 26)) + label;
    return type === 'A' ? label.toUpperCase() : label;
  }
  const numerals: Array<[number, string]> = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
  let label = '';
  let n = value;
  for (const [amount, numeral] of numerals) while (n >= amount) { label += numeral; n -= amount; }
  return type === 'i' ? label.toLowerCase() : label;
}

/** Label readers see for item `value` of a numbered list: its number and a dot. */
export function listLabel(value: number, type: ListType): string {
  return `${listNumber(value, type)}.`;
}

const ROMAN_DIGITS: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };

/** The number a label of a numbered list stands for, the inverse of listNumber; undefined when it is no number of that numbering. */
export function listValueOf(num: unknown, type: ListType): number | undefined {
  if (typeof num !== 'string') return undefined;
  const label = num.endsWith('.') ? num.slice(0, -1) : num;
  let value: number | undefined;
  if (/^\d{1,9}$/.test(label)) {
    value = Number(label);
  } else if ((type === 'a' || type === 'A') && /^[a-z]{1,6}$/i.test(label)) {
    value = [...label.toLowerCase()].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 96, 0);
  } else if ((type === 'i' || type === 'I') && /^[ivxlcdm]{1,15}$/i.test(label)) {
    const digits = [...label.toLowerCase()].map(letter => ROMAN_DIGITS[letter]!);
    value = digits.reduce((sum, digit, index) => sum + (digit < (digits[index + 1] ?? 0) ? -digit : digit), 0);
  }
  // Only the label listNumber writes for the value stands for it: "IIII" or "b" in digits is a label, not a number.
  return value !== undefined && listNumber(value, type) === label ? value : undefined;
}

/** The number each item of a numbered list counts to: from `start`, up or down, and on from an item with a value of its own. */
export function listValues(list: { start: number; reversed?: true; items: Array<Pick<ListItem, 'value'>> }): number[] {
  let next = list.start;
  return list.items.map(item => {
    const value = item.value ?? next;
    next = value + (list.reversed ? -1 : 1);
    return value;
  });
}

export type FileBlock = Extract<Block, { t: 'file' }>;

/** A file of a rich message as Telegram holds it after its upload, with what it is shown as. */
export interface HeldRichFile { as: RichFileKind; held: Api.InputPhoto | Api.InputDocument }

/** What the blocks of a request are written with: the users it mentions by ID and the block of each of its files. */
interface Wire { users: InputUserOf; file: (block: FileBlock) => Api.TypePageBlock }

/** The blocks that hold blocks, with those blocks: lists by their items, quotes, details, and collages and slideshows by their items. */
function innerBlocks(block: Block): Block[][] {
  switch (block.t) {
    case 'list': return block.items.map(item => item.blocks);
    case 'quote': case 'details': return [block.blocks];
    case 'gallery': return [block.items];
    case 'media': return block.items ? [block.items] : [];
    case 'other': return [block.blocks];
    default: return [];
  }
}

/** The version a document needs: 2 when a list of it counts down or numbers an item on its own, else 1. */
export function richVersion(blocks: Block[]): RichVersion {
  const renumbered = (list: Block[]): boolean => list.some(block => (block.t === 'list'
    && (block.reversed === true || block.items.some(item => item.value !== undefined || item.type !== undefined))) || innerBlocks(block).some(renumbered));
  return renumbered(blocks) ? 2 : 1;
}

/** The files of a document in the order its request names them: the order of their blocks, read from the top, inner blocks first. */
export function richFiles(blocks: Block[]): FileBlock[] {
  const out: FileBlock[] = [];
  const walk = (list: Block[]): void => {
    for (const block of list) {
      if (block.t === 'file') out.push(block);
      for (const inner of innerBlocks(block)) walk(inner);
    }
  };
  walk(blocks);
  return out;
}

/** The collage or slideshow each file of a gallery stands in. */
export function galleryFiles(blocks: Block[]): Map<FileBlock, GalleryLayout> {
  const out = new Map<FileBlock, GalleryLayout>();
  const walk = (list: Block[]): void => {
    for (const block of list) {
      if (block.t === 'gallery') for (const item of block.items) if (item.t === 'file') out.set(item, block.layout);
      for (const inner of innerBlocks(block)) walk(inner);
    }
  };
  walk(blocks);
  return out;
}

/** The blocks with each block that holds no blocks replaced, read from the top, inner blocks first. */
function mapLeaves(blocks: Block[], replace: (block: Block) => Block): Block[] {
  const map = (list: Block[]): Block[] => list.map((block): Block => {
    switch (block.t) {
      case 'list': return { ...block, items: block.items.map(item => ({ ...item, blocks: map(item.blocks) })) };
      case 'quote': case 'details': case 'other': return { ...block, blocks: map(block.blocks) };
      case 'gallery': return { ...block, items: map(block.items) };
      case 'media': return block.items ? { ...block, items: map(block.items) } : block;
      default: return replace(block);
    }
  });
  return map(blocks);
}

/** The blocks with each file replaced, in the order richFiles lists them. */
export function withFiles(blocks: Block[], replace: (block: FileBlock, index: number) => FileBlock): Block[] {
  let index = 0;
  return mapLeaves(blocks, block => (block.t === 'file' ? replace(block, index++) : block));
}

export type MapBlock = Extract<Block, { t: 'map' }>;

/** The maps of blocks, in the order of their blocks. */
export function richMaps(blocks: Block[]): MapBlock[] {
  const out: MapBlock[] = [];
  mapLeaves(blocks, block => { if (block.t === 'map') out.push(block); return block; });
  return out;
}

function wireBlocks(blocks: Block[], wire: Wire): Api.TypePageBlock[] {
  return blocks.map(block => wireBlock(block, wire));
}

function wireBlock(block: Block, wire: Wire): Api.TypePageBlock {
  const { users } = wire;
  const text = (value: Inline[]): Api.TypeRichText => wireText(value, users);
  switch (block.t) {
    case 'heading': {
      const Heading = [Api.PageBlockHeading1, Api.PageBlockHeading2, Api.PageBlockHeading3, Api.PageBlockHeading4, Api.PageBlockHeading5, Api.PageBlockHeading6][block.level - 1]!;
      return new Heading({ text: text(block.text) });
    }
    case 'paragraph': return new Api.PageBlockParagraph({ text: text(block.text) });
    case 'code': return new Api.PageBlockPreformatted({ text: block.text === '' ? new Api.TextEmpty() : new Api.TextPlain({ text: block.text }), language: block.language });
    case 'footer': return new Api.PageBlockFooter({ text: text(block.text) });
    case 'divider': return new Api.PageBlockDivider();
    case 'anchor': return new Api.PageBlockAnchor({ name: block.name });
    case 'math': return new Api.PageBlockMath({ source: block.src });
    case 'list':
      // As TDLib sends them: every item holds blocks, and an item of a numbered list carries its label, value and numbering.
      if (block.ordered === null) {
        return new Api.PageBlockList({ items: block.items.map(item => new Api.PageListItemBlocks({
          checkbox: item.checked !== undefined || undefined, checked: item.checked === true || undefined, blocks: wireBlocks(item.blocks, wire) })) });
      }
      {
        // Each item carries the number it counts to and its numbering: Telegram shows "num", and keeps the rest as it was sent.
        const values = listValues(block);
        return new Api.PageBlockOrderedList({ reversed: block.reversed, start: 0, items: block.items.map((item, index) => new Api.PageListOrderedItemBlocks({
          checkbox: item.checked !== undefined || undefined, checked: item.checked === true || undefined, num: listNumber(values[index]!, item.type ?? block.ordered!),
          blocks: wireBlocks(item.blocks, wire), value: values[index]!, type: item.type ?? block.ordered! })) });
      }
    case 'quote': return new Api.PageBlockBlockquoteBlocks({ collapsed: block.collapsed || undefined, blocks: wireBlocks(block.blocks, wire), caption: text(block.credit) });
    case 'pullquote': return new Api.PageBlockPullquote({ text: text(block.text), caption: text(block.credit) });
    case 'details': return new Api.PageBlockDetails({ open: block.open || undefined, blocks: wireBlocks(block.blocks, wire), title: text(block.title) });
    case 'table':
      return new Api.PageBlockTable({ bordered: block.bordered || undefined, striped: block.striped || undefined, compact: block.compact || undefined, title: text(block.caption),
        rows: block.rows.map(row => new Api.PageTableRow({ cells: row.map(cell => new Api.PageTableCell({
          header: cell.header || undefined, alignCenter: cell.align === 'center' || undefined, alignRight: cell.align === 'right' || undefined,
          valignMiddle: cell.valign === 'middle' || undefined, valignBottom: cell.valign === 'bottom' || undefined,
          text: cell.text === null ? undefined : text(cell.text), colspan: cell.colspan !== 1 ? cell.colspan : undefined, rowspan: cell.rowspan !== 1 ? cell.rowspan : undefined,
        })) })) });
    case 'file': return wire.file(block);
    case 'gallery': {
      const Gallery = block.layout === 'collage' ? Api.PageBlockCollage : Api.PageBlockSlideshow;
      return new Gallery({ items: wireBlocks(block.items, wire), caption: new Api.PageCaption({ text: text(block.caption), credit: text(block.credit) }) });
    }
    case 'buttons':
      return new Api.PageBlockButtonRow({ alignLeft: block.align === 'left' || undefined, alignCenter: block.align === 'center' || undefined, alignRight: block.align === 'right' || undefined,
        buttons: block.buttons.map(button => new Api.PageButton({ text: text(button.c), type: wireButtonType(button, users), style: wireButtonStyle(button) })) });
    case 'map':
      return new Api.InputPageBlockMap({ geo: new Api.InputGeoPoint({ lat: block.lat, long: block.lon }), zoom: block.zoom, w: block.width, h: block.height,
        caption: new Api.PageCaption({ text: text(block.caption), credit: text(block.credit) }) });
    default: return invalid(`A rich message of this build does not send ${block.t} blocks.`);
  }
}

/** The block of a file Telegram holds, as TDLib writes it: a GIF animation is a video that plays by itself in a loop. */
function fileBlock(block: FileBlock, file: HeldRichFile, users: InputUserOf): Api.TypePageBlock {
  const caption = new Api.PageCaption({ text: wireText(block.caption, users), credit: wireText(block.credit, users) });
  const spoiler = block.spoiler || undefined;
  const id = file.held.id;
  switch (file.as) {
    case 'photo': return new Api.PageBlockPhoto({ spoiler, photoId: id, caption });
    case 'video': return new Api.PageBlockVideo({ spoiler, videoId: id, caption });
    case 'animation': return new Api.PageBlockVideo({ autoplay: true, loop: true, spoiler, videoId: id, caption });
    case 'audio': case 'voice': return new Api.PageBlockAudio({ audioId: id, caption });
    case 'document': return new Api.PageBlockDocument({ documentId: id, caption });
  }
}

/**
 * The request form of a document. Users mentioned by ID are named by `users`, which throws for a user the account does not know.
 * `files` are the files of the document as Telegram holds them after their upload, in the order richFiles lists them: the request
 * names each photo and document once, in the order of their blocks.
 */
export function inputRichMessage(doc: RichDoc, users: InputUserOf, files: HeldRichFile[] = []): Api.InputRichMessage {
  const mentioned = new Map<string, Api.TypeInputUser>();
  const collect: InputUserOf = id => {
    const user = mentioned.get(id) ?? users(id);
    mentioned.set(id, user);
    return user;
  };
  const photos: Api.InputPhoto[] = [];
  const documents: Api.InputDocument[] = [];
  let next = 0;
  const file = (block: FileBlock): Api.TypePageBlock => {
    const held = files[next++];
    if (!held) throw new GatewayError('UNAVAILABLE', 'A file of the rich message was not uploaded. Nothing was sent.');
    // Each photo and document is named once, however many blocks show it.
    const list: Array<Api.InputPhoto | Api.InputDocument> = held.held instanceof Api.InputPhoto ? photos : documents;
    if (!list.some(known => known.id.equals(held.held.id))) list.push(held.held);
    return fileBlock(block, held, collect);
  };
  const blocks = wireBlocks(doc.blocks, { users: collect, file });
  if (next !== files.length) throw new GatewayError('UNAVAILABLE', 'The uploaded files are not the files of the rich message. Nothing was sent.');
  return new Api.InputRichMessage({ rtl: doc.rtl || undefined, noautolink: !doc.autolink || undefined, blocks, photos: photos.length ? photos : undefined,
    documents: documents.length ? documents : undefined, users: mentioned.size ? [...mentioned.values()] : undefined });
}

// ---------- from the wire ----------

const AUTO_CLASSES: Record<string, AutoKind> = {
  TextMention: 'mention', TextHashtag: 'hashtag', TextCashtag: 'cashtag', TextBotCommand: 'bot_command', TextBankCard: 'bank_card',
  TextTonAddress: 'ton_address', TextAutoUrl: 'url', TextAutoEmail: 'email', TextAutoPhone: 'phone',
};
const WRAP_CLASSES: Record<string, Wrap> = {
  TextBold: 'b', TextItalic: 'i', TextUnderline: 'u', TextStrike: 's', TextFixed: 'code', TextSpoiler: 'spoiler', TextSubscript: 'sub', TextSuperscript: 'sup', TextMarked: 'mark',
};

type Raw = { className?: string } & Record<string, unknown>;

/** Fields of texts and blocks that hold texts or blocks, in the order a reader sees them. */
const WORD_FIELDS = ['title', 'text', 'texts', 'items', 'blocks', 'cover', 'rows', 'cells', 'buttons', 'caption', 'credit'];

/**
 * The plain words of a text or of blocks Telegram returned, read without recursion: what is nested deeper than the gateway reads is
 * shown as its words, so that the gateway's own code never overflows the stack on a message, whatever the library decoded. Blocks,
 * list items and table cells are kept apart by a space.
 */
function rawWords(raw: unknown): string {
  const out: string[] = [];
  let apart = false;
  const words = (value: unknown): void => {
    const text = String(value ?? '');
    if (text === '') return;
    if (apart) out.push(' ');
    apart = false;
    out.push(text);
  };
  const stack: unknown[] = [raw];
  while (stack.length > 0) {
    const item = stack.pop();
    if (Array.isArray(item)) {
      for (let index = item.length - 1; index >= 0; index--) stack.push(item[index]);
      continue;
    }
    const node = item as Raw | null | undefined;
    if (!node || typeof node !== 'object') continue;
    const cls = String(node.className ?? '');
    if (cls === 'TextPlain') { words(node.text); continue; }
    if (cls === 'TextCustomEmoji') { words(node.alt); continue; }
    if (cls === 'TextMath' || cls === 'PageBlockMath') { words(node.source); continue; }
    if (cls.startsWith('Page') && out.length > 0) apart = true;
    for (let index = WORD_FIELDS.length - 1; index >= 0; index--) {
      const value = node[WORD_FIELDS[index]!];
      if (value && typeof value === 'object') stack.push(value);
    }
  }
  return out.join('');
}

/**
 * A rich text Telegram returned, as the gateway reads it. Unknown forms are kept as what they are, never dropped. `level` counts the
 * styles, links and the like around it: what is nested deeper than a message of the gateway can be is read as its plain words.
 */
export function readText(raw: unknown, level = 0): Inline[] {
  const node = raw as Raw | null | undefined;
  if (!node?.className) return [];
  const cls = node.className;
  if (cls === 'TextEmpty') return [];
  if (cls === 'TextPlain') return [{ t: 'text', v: String(node.text ?? '') }];
  if (cls === 'TextConcat') {
    // Texts joined inside joined texts are one level: they are read without recursion.
    const out: Inline[] = [];
    const stack: unknown[] = [node];
    while (stack.length > 0) {
      const item = stack.pop() as Raw | null | undefined;
      if (item?.className !== 'TextConcat') { out.push(...readText(item, level)); continue; }
      const texts = Array.isArray(item.texts) ? item.texts as unknown[] : [];
      for (let index = texts.length - 1; index >= 0; index--) stack.push(texts[index]);
    }
    return canonicalText(out);
  }
  if (level >= MAX_INLINE_NESTING) {
    const words = rawWords(node);
    return words === '' ? [] : [{ t: 'text', v: words }];
  }
  const inner = (): Inline[] => readText(node.text, level + 1);
  if (Object.hasOwn(WRAP_CLASSES, cls)) return [{ t: WRAP_CLASSES[cls]!, c: inner() }];
  if (Object.hasOwn(AUTO_CLASSES, cls)) return [{ t: 'auto', kind: AUTO_CLASSES[cls]!, c: inner() }];
  switch (cls) {
    case 'TextUrl': {
      const url = String(node.url ?? '');
      if (!url.startsWith('#')) return [{ t: 'link', url, c: inner() }];
      let name = url.slice(1);
      try { name = decodeURIComponent(name); } catch { /* kept as written */ }
      return [{ t: 'link', url: `#${name}`, c: inner() }];
    }
    case 'TextEmail': return [{ t: 'email', email: String(node.email ?? ''), c: inner() }];
    case 'TextPhone': return [{ t: 'phone', phone: String(node.phone ?? ''), c: inner() }];
    case 'TextMentionName': return [{ t: 'user', id: String(node.userId ?? ''), c: inner() }];
    case 'TextCustomEmoji': return [{ t: 'emoji', id: String(node.documentId ?? ''), alt: String(node.alt ?? '') }];
    case 'TextDate': return [{ t: 'date', date: Number(node.date ?? 0), flags: DATE_FLAGS.filter(flag => node[flag] === true), c: inner() }];
    case 'TextMath': return [{ t: 'math', src: String(node.source ?? '') }];
    case 'TextAnchor': return [{ t: 'anchor', name: String(node.name ?? ''), c: inner() }];
    case 'TextImage': return [{ t: 'other', what: 'image', c: [] }];
    case 'TextDiff': return [{ t: 'other', what: 'correction', c: inner() }];
    case 'TextButton': return [readButton(node, inner())];
    default: return [{ t: 'other', what: cls, c: [] }];
  }
}

/** What the buttons of bots do, by the class Telegram returns: shown, never pressed. */
const BOT_BUTTONS: Record<string, string> = {
  InlineButtonTypeCallback: 'callback', InlineButtonTypeUrlAuth: 'login', InputInlineButtonTypeUrlAuth: 'login', InlineButtonTypeWebView: 'web app',
  InlineButtonTypeGame: 'game', InlineButtonTypeBuy: 'payment', InlineButtonTypeSwitchInline: 'inline query', InlineButtonTypeDisabled: 'disabled',
};

/** A button Telegram returned, with its label read already. What a bot's button carries for its bot (callback data, queries) is not read. */
function readButton(node: Raw, label: Inline[]): ButtonPiece {
  const type = (node.type ?? {}) as Raw;
  const style = (node.style ?? {}) as Raw;
  const shown: ButtonPiece['style'] = style.bgPrimary === true ? 'primary' : style.bgDanger === true ? 'danger' : style.bgSuccess === true ? 'success' : style.link === true ? 'link' : null;
  const user = type.userId as Raw | string | number | undefined;
  switch (type.className) {
    case 'InlineButtonTypeUrl': return { t: 'button', kind: 'url', value: String(type.url ?? ''), style: shown, c: label };
    case 'InlineButtonTypeUserProfile': return { t: 'button', kind: 'user', value: String(user ?? ''), style: shown, c: label };
    case 'InputInlineButtonTypeUserProfile': return { t: 'button', kind: 'user', value: String((user as Raw | undefined)?.userId ?? ''), style: shown, c: label };
    case 'InlineButtonTypeCopy': return { t: 'button', kind: 'copy', value: String(type.copyText ?? ''), style: shown, c: label };
    default: return { t: 'button', kind: 'other', value: BOT_BUTTONS[String(type.className)] ?? 'unknown', style: shown, c: label };
  }
}

const HEADINGS: Record<string, 1 | 2 | 3 | 4 | 5 | 6> = {
  PageBlockHeading1: 1, PageBlockHeading2: 2, PageBlockHeading3: 3, PageBlockHeading4: 4, PageBlockHeading5: 5, PageBlockHeading6: 6,
};
const MEDIA_BLOCKS: Record<string, string> = { PageBlockEmbed: 'embedded page', PageBlockEmbedPost: 'embedded post' };
const GALLERY_BLOCKS: Record<string, GalleryLayout> = { PageBlockCollage: 'collage', PageBlockSlideshow: 'slideshow' };
/**
 * The documents of a rich message that are voice messages, by their IDs: Telegram names a document of a block by its ID only, and an audio
 * block shows music or a voice message by the document it holds.
 */
type Voices = ReadonlySet<string>;

function isVoice(raw: Raw): boolean {
  const attributes = (Array.isArray(raw.attributes) ? raw.attributes : []) as Raw[];
  return attributes.some(attribute => attribute?.className === 'DocumentAttributeAudio' && attribute.voice === true);
}

/** A file block Telegram returned, named by the photo or document it shows. */
function readFile(node: Raw, cls: string, voices: Voices): Block {
  const caption = readCaption(node.caption);
  if (cls === 'PageBlockPhoto') return { t: 'file', media: `photo:${String(node.photoId ?? '')}`, as: 'photo', ...caption, spoiler: node.spoiler === true };
  const id = String((cls === 'PageBlockVideo' ? node.videoId : cls === 'PageBlockAudio' ? node.audioId : node.documentId) ?? '');
  // A video block shows a video or, playing by itself in a loop, a GIF animation, whatever file it holds; an audio block music or a voice message.
  const as: RichFileKind = cls === 'PageBlockDocument' ? 'document'
    : cls === 'PageBlockVideo' ? (node.autoplay === true && node.loop === true ? 'animation' : 'video')
      : voices.has(id) ? 'voice' : 'audio';
  return { t: 'file', media: `document:${id}`, as, ...caption, spoiler: cls === 'PageBlockVideo' && node.spoiler === true };
}
const FILE_BLOCKS = new Set(['PageBlockPhoto', 'PageBlockVideo', 'PageBlockAudio', 'PageBlockDocument']);
const LIST_TYPES = new Set<string>(['1', 'a', 'A', 'i', 'I']);

function readCaption(raw: unknown): { caption: Inline[]; credit: Inline[] } {
  const caption = raw as Raw | undefined;
  return { caption: readText(caption?.text), credit: readText(caption?.credit) };
}

/**
 * An item Telegram returned with a text in place of blocks holds one paragraph: the same item as the gateway sends it, nested as
 * deep as its blocks would be.
 */
function itemBlocks(item: Raw, depth: number, voices: Voices): Block[] {
  if (Array.isArray(item.blocks)) return readBlocks(item.blocks, depth, voices);
  return [readBlock({ className: 'PageBlockParagraph', text: item.text }, depth, voices)];
}

/**
 * Blocks Telegram returned, as the gateway reads them. Unknown forms are kept as what they are, never dropped. `depth` counts the
 * quotes, lists and the like around them: blocks nested deeper than a message of the gateway can be are read as their plain words.
 */
export function readBlocks(raw: unknown, depth = 0, voices: Voices = new Set()): Block[] {
  return (Array.isArray(raw) ? raw : []).map(block => readBlock(block, depth, voices));
}

function readBlock(raw: unknown, depth: number, voices: Voices): Block {
  const node = (raw ?? {}) as Raw;
  const cls = node.className ?? 'unknown';
  if (depth >= MAX_BLOCK_NESTING) {
    const words = rawWords(node);
    return { t: 'other', what: 'blocks nested too deep', text: words === '' ? [] : [{ t: 'text', v: words }], blocks: [] };
  }
  const inner = (list: unknown): Block[] => readBlocks(list, depth + 1, voices);
  if (Object.hasOwn(HEADINGS, cls)) return { t: 'heading', level: HEADINGS[cls]!, text: readText(node.text) };
  if (FILE_BLOCKS.has(cls)) return readFile(node, cls, voices);
  if (Object.hasOwn(GALLERY_BLOCKS, cls)) return { t: 'gallery', layout: GALLERY_BLOCKS[cls]!, items: inner(node.items), ...readCaption(node.caption) };
  if (cls === 'PageBlockMap' || cls === 'InputPageBlockMap') {
    const geo = (node.geo ?? {}) as Raw;
    const number = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
    // A map without a point is read as what it is, by its caption.
    if (geo.className !== 'GeoPoint' && geo.className !== 'InputGeoPoint') return { t: 'media', what: 'map', ...readCaption(node.caption) };
    return { t: 'map', lat: number(geo.lat), lon: number(geo.long), zoom: number(node.zoom), width: number(node.w), height: number(node.h), ...readCaption(node.caption) };
  }
  if (Object.hasOwn(MEDIA_BLOCKS, cls)) {
    // An embedded post holds its own blocks, the files among them.
    const held = Array.isArray(node.blocks) ? node.blocks : Array.isArray(node.items) ? node.items : null;
    const items = held ? { items: inner(held) } : {};
    return { t: 'media', what: MEDIA_BLOCKS[cls]!, ...readCaption(node.caption), ...items };
  }
  switch (cls) {
    case 'PageBlockParagraph': return { t: 'paragraph', text: readText(node.text) };
    case 'PageBlockPreformatted': return { t: 'code', text: plainText(readText(node.text)), language: String(node.language ?? '') };
    case 'PageBlockFooter': return { t: 'footer', text: readText(node.text) };
    case 'PageBlockDivider': return { t: 'divider' };
    case 'PageBlockAnchor': return { t: 'anchor', name: String(node.name ?? '') };
    case 'PageBlockMath': return { t: 'math', src: String(node.source ?? '') };
    case 'PageBlockList':
      return { t: 'list', ordered: null, start: 1, items: (node.items as Raw[] ?? []).map(item => ({ blocks: itemBlocks(item, depth + 1, voices), ...(item.checkbox ? { checked: item.checked === true } : {}) })) };
    case 'PageBlockOrderedList': {
      const items = node.items as Raw[] ?? [];
      // Telegram keeps no numbering "1": an item without one is numbered in digits, unless the list names another. The list is numbered
      // as its first item is, as the gateway writes it, and an item numbered otherwise names its own.
      const typeOf = (value: unknown): ListType | undefined => (typeof value === 'string' && LIST_TYPES.has(value) ? value as ListType : undefined);
      const types = items.map(item => typeOf(item.type) ?? typeOf(node.type) ?? '1');
      const ordered = types[0] ?? typeOf(node.type) ?? '1';
      const reversed = node.reversed === true;
      // The number of an item is its value, or, where Telegram keeps none (a list of another client, or a value of 0 a flag leaves
      // out), the number its label stands for. A list counting down without either starts at its number of items, as the gateway's own.
      const valueOf = (item: Raw, type: ListType): number | undefined => (typeof item.value === 'number' ? item.value : listValueOf(item.num, type));
      const first = items[0] ? valueOf(items[0], types[0]!) : undefined;
      const start = first ?? (typeof node.start === 'number' && node.start > 0 ? node.start : reversed ? items.length : 1);
      let next = start;
      return { t: 'list', ordered, start, ...(reversed ? { reversed: true as const } : {}), items: items.map((item, index) => {
        const expected = next;
        const value = valueOf(item, types[index]!) ?? expected;
        next = value + (reversed ? -1 : 1);
        const type = types[index]!;
        // Telegram stores the number without its dot. A label that is not the number the item counts to is kept: it is what readers see.
        const label = typeof item.num === 'string' && ![listNumber(value, type), listLabel(value, type)].includes(item.num) ? { label: item.num } : {};
        return { blocks: itemBlocks(item, depth + 1, voices), ...(item.checkbox ? { checked: item.checked === true } : {}), ...label,
          ...(value !== expected ? { value } : {}), ...(type !== ordered ? { type } : {}) };
      }) };
    }
    case 'PageBlockBlockquote': {
      const text = readText(node.text);
      return { t: 'quote', blocks: text.length ? [{ t: 'paragraph', text }] : [], credit: readText(node.caption), collapsed: node.collapsed === true };
    }
    case 'PageBlockBlockquoteBlocks': return { t: 'quote', blocks: inner(node.blocks), credit: readText(node.caption), collapsed: node.collapsed === true };
    case 'PageBlockPullquote': return { t: 'pullquote', text: readText(node.text), credit: readText(node.caption) };
    case 'PageBlockDetails': return { t: 'details', title: readText(node.title), open: node.open === true, blocks: inner(node.blocks) };
    case 'PageBlockTable':
      return { t: 'table', caption: readText(node.title), bordered: node.bordered === true, striped: node.striped === true, compact: node.compact === true,
        rows: (node.rows as Raw[] ?? []).map(row => (row.cells as Raw[] ?? []).map(cell => ({
          text: cell.text === undefined || cell.text === null ? null : readText(cell.text), header: cell.header === true,
          align: cell.alignRight === true ? 'right' : cell.alignCenter === true ? 'center' : 'left',
          valign: cell.valignBottom === true ? 'bottom' : cell.valignMiddle === true ? 'middle' : 'top',
          colspan: typeof cell.colspan === 'number' && cell.colspan > 0 ? cell.colspan : 1, rowspan: typeof cell.rowspan === 'number' && cell.rowspan > 0 ? cell.rowspan : 1,
        } satisfies Cell))) };
    case 'PageBlockButtonRow': return { t: 'buttons', align: node.alignLeft === true ? 'left' : node.alignCenter === true ? 'center' : node.alignRight === true ? 'right' : null,
      buttons: (Array.isArray(node.buttons) ? node.buttons as Raw[] : []).map(button => readButton(button ?? {}, readText(button?.text))) };
    case 'PageBlockTitle': case 'PageBlockSubtitle': case 'PageBlockHeader': case 'PageBlockSubheader': case 'PageBlockKicker': case 'PageBlockThinking':
      return { t: 'other', what: cls.replace(/^PageBlock/, '').toLowerCase(), text: readText(node.text), blocks: [] };
    // The author of a post and the title of its related articles are shown by their words.
    case 'PageBlockAuthorDate': return { t: 'other', what: 'authordate', text: readText(node.author), blocks: [] };
    case 'PageBlockRelatedArticles': return { t: 'other', what: 'relatedarticles', text: readText(node.title), blocks: [] };
    case 'PageBlockCover': return { t: 'other', what: 'cover', text: [], blocks: [readBlock(node.cover, depth + 1, voices)] };
    default: return { t: 'other', what: cls.replace(/^PageBlock/, '').toLowerCase() || 'unknown', text: [], blocks: [] };
  }
}

/** A rich message Telegram returned. `part` is true when the message holds only its first part: messages.getRichMessage returns the rest. */
export function readRich(raw: unknown): { doc: RichDoc; part: boolean } | null {
  const rich = raw as Raw | null | undefined;
  if (rich?.className !== 'RichMessage') return null;
  const voices = new Set<string>();
  for (const document of Array.isArray(rich.documents) ? rich.documents as Raw[] : []) {
    if (document?.className === 'Document' && isVoice(document)) voices.add(String(document.id ?? ''));
  }
  return {
    doc: (() => { const blocks = readBlocks(rich.blocks, 0, voices); return { v: richVersion(blocks), rtl: rich.rtl === true, autolink: true, blocks }; })(),
    part: rich.part === true,
  };
}

/**
 * The characters a rich message holds before Telegram may return only its start. It returns whole blocks of up to about 8,192 characters
 * together, and returned messages of 5,500 characters whole: below this bound a missing block is a difference.
 */
const CUT_LENGTH = 6_000;

/**
 * Where an entry of the schedule queue differs from the approved rich message, as far as the queue shows it. It may show nothing of the
 * content (no rich message, one without blocks, or only blocks Telegram marks as unsupported, and no words of its own in their place),
 * only the start of a long message, or some blocks as unsupported: what it does not show is no difference. `shown` says which it was.
 * In the queue, unlike in the chat, Telegram does not mark the start of a long message as a part: fewer blocks than approved are taken
 * for the start when they match the first ones approved and the next one passes CUT_LENGTH. `blocks` then counts them.
 */
export function queuedRichDifferences(approved: RichDoc, message: { message?: string; richMessage?: unknown }): { shown: 'whole' | 'some' | 'nothing'; differences: string[]; blocks?: { returned: number; approved: number } } {
  const read = readRich(message.richMessage);
  const unsupported = (block: Block): boolean => block.t === 'other' && block.what === 'unsupported';
  // A block that holds one it does not show is not compared either.
  const hidden = (block: Block): boolean => unsupported(block) || innerBlocks(block).some(list => list.some(hidden));
  if (read === null || read.doc.blocks.every(unsupported)) return message.message ? { shown: 'whole', differences: ['rich_content'] } : { shown: 'nothing', differences: [] };
  const doc = { ...read.doc, blocks: read.doc.blocks.map((block, index) => (hidden(block) ? approved.blocks[index] ?? block : block)) };
  const hides = read.doc.blocks.some(hidden);
  const returned = doc.blocks.length;
  if (!read.part && returned < approved.blocks.length && richStats(approved.blocks.slice(0, returned + 1)).length > CUT_LENGTH) {
    const differences = richDifferences({ ...approved, blocks: approved.blocks.slice(0, returned) }, doc);
    if (!differences.includes('rich_content')) return { shown: 'some', differences, ...(hides ? {} : { blocks: { returned, approved: approved.blocks.length } }) };
  }
  return { shown: read.part || hides ? 'some' : 'whole', differences: richDifferences(approved, doc, read.part).filter(name => name !== 'rich_part') };
}

/**
 * The files of a rich message Telegram returned, in the order a reading shows them: for each the photo or document to download it
 * from, or null when the message does not carry it. null when the message holds no rich message.
 */
export function richFileSources(raw: unknown): Array<Raw | null> | null {
  const read = readRich(raw);
  if (!read) return null;
  const rich = raw as Raw;
  const byId = (list: unknown, cls: string): Map<string, Raw> => new Map((Array.isArray(list) ? list as Raw[] : [])
    .filter(item => item?.className === cls).map(item => [String(item.id ?? ''), item]));
  const photos = byId(rich.photos, 'Photo');
  const documents = byId(rich.documents, 'Document');
  return richFiles(read.doc.blocks).map(block => {
    const [where, id] = [block.media.slice(0, block.media.indexOf(':')), block.media.slice(block.media.indexOf(':') + 1)];
    return (where === 'photo' ? photos : documents).get(id) ?? null;
  });
}
