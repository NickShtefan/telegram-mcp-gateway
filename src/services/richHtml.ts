/**
 * Rich messages written in HTML: the tags of Telegram's own rich HTML (the "Rich HTML style" of the Bot API), compiled here into the
 * tree rich Markdown and JSON blocks compile to (richMessage.ts). Telegram parses rich HTML on its servers for bots only, so the
 * gateway reads it itself, and the preview shows the result in its rich Markdown.
 *
 * Whitespace is read as HTML reads it: a run of spaces, tabs and line breaks is one space, and none stands at the edges of a block or
 * beside <br>, which breaks a line, nor does a <br> at the edges of a block. Whitespace at the edge of a style, link or date stands
 * between words, outside it, and a style inside the same style adds nothing: rich Markdown says no more, and the preview shows exactly
 * what is sent. What rich Markdown cannot say, such as italic inside a word, is refused at its tag with what to write instead. <pre>
 * keeps its text as written, without a line break right after its start tag or right before its end. Text outside a block tag forms a
 * paragraph; spaces and <br> between blocks are layout. Files are staged files, named by the asset ID tg-mcp upload printed.
 */
import { GatewayError } from '../core/errors.js';
import { fileRefProblem } from './fileUrl.js';
import { BLOCKS_TOO_DEEP, buttonRowOf, listOf, mapOf, renderRich, shows } from './richMarkdown.js';
import { ASSET_ID, inlineOf, MAX_BLOCK_NESTING, plainText, type Align, type Block, type ButtonPiece, type Cell, type FileBlock, type Inline, type ListItem, type ListType, type RichFileKind, type VAlign } from './richMessage.js';
import { ANCHOR_NAME, BUTTON_INSIDE, buttonNode, buttonStyle, buttonTarget, dateFlags, linkNode, MarkupError, MAX_INLINE_NESTING, WORD, type Node } from './sendMarkup.js';

interface Element { tag: string; attrs: Map<string, string>; children: Item[]; at: number }
interface Text { text: string; at: number }
type Item = Element | Text;

const isText = (item: Item): item is Text => 'text' in item;
/** Whitespace of the source: what HTML collapses. A no-break space is a character of the message. */
const SPACE = /[ \t\n\r\f]+/g;
const blank = (item: Item): boolean => isText(item) && item.text.replace(SPACE, '') === '';
/** Layout between blocks: whitespace, no-break spaces and <br>. */
const spacer = (item: Item): boolean => (isText(item) ? item.text.replace(SPACE, '').replace(/\u00a0/g, '') === '' : item.tag === 'br');

/** Styles without attributes, by the inline node they make. */
const WRAP_TAGS: Record<string, string> = {
  b: 'bold', strong: 'bold', i: 'italic', em: 'italic', u: 'underline', ins: 'underline', s: 'strike', strike: 'strike', del: 'strike',
  code: 'code', mark: 'marked', sub: 'sub', sup: 'sup', 'tg-spoiler': 'spoiler',
};
/** Inline nodes whose words keep the spaces at their edges: code, and a formula, which has no words. */
const KEEPS_SPACES = new Set(['code', 'math']);
/** Styles, which show nothing without words. */
const STYLES = new Set(Object.values(WRAP_TAGS).filter(type => type !== 'code'));
const CELL_ATTRS = ['colspan', 'rowspan', 'align', 'valign'];
/** The tags this build reads, with the attributes each takes. */
const ATTRS: Record<string, string[]> = {
  ...Object.fromEntries(Object.keys(WRAP_TAGS).map(tag => [tag, tag === 'code' ? ['class'] : []])),
  span: ['class'], a: ['href', 'name'], 'tg-emoji': ['emoji-id'], 'tg-time': ['unix', 'format'], 'tg-math': [], br: [], cite: [],
  h1: [], h2: [], h3: [], h4: [], h5: [], h6: [], p: [], pre: [], footer: [], hr: [], 'tg-math-block': [],
  ul: [], ol: ['start', 'type', 'reversed'], li: ['value', 'type'], input: ['type', 'checked'],
  blockquote: ['expandable'], aside: [], details: ['open'], summary: [], figure: [], figcaption: [],
  img: ['src', 'alt', 'tg-spoiler'], video: ['src', 'as', 'tg-spoiler'], audio: ['src', 'as'], 'tg-document': ['src'],
  'tg-map': ['lat', 'long', 'lon', 'zoom', 'width', 'height'], 'tg-collage': [], 'tg-slideshow': [],
  table: ['bordered', 'striped', 'compact'], caption: [], thead: [], tbody: [], tfoot: [], tr: [], th: CELL_ATTRS, td: CELL_ATTRS,
  // The attributes of the buttons of bots are read too, so that such a button is refused for what it is.
  'tg-button': ['type', 'style', 'url', 'text', 'data', 'query', 'forward-text', 'request-write-access', 'allow-user-chats', 'allow-bot-chats', 'allow-group-chats', 'allow-channel-chats'],
  'tg-button-row': ['align'],
};
/** What each type of <tg-button> a user account sends takes, besides type and style. */
const BUTTON_TYPES: Record<string, string> = { url: 'url', copy_text: 'text' };
/** Types of <tg-button> only bots send. */
const BOT_BUTTON_TYPES = new Set(['callback_data', 'web_app', 'login_url', 'switch_inline_query', 'switch_inline_query_current_chat', 'switch_inline_query_chosen_chat', 'disabled', 'pay', 'callback_game']);
/** Tags that stand inside a text. */
const PHRASING = new Set([...Object.keys(WRAP_TAGS), 'span', 'a', 'tg-emoji', 'tg-time', 'tg-math', 'br', 'tg-button']);
/** Tags without content and without an end tag. */
const VOID = new Set(['br', 'hr', 'img', 'input']);
/** Tags that may also be written as closing themselves: <tg-map ... />. */
const SELF_CLOSING = new Set([...VOID, 'tg-map', 'video', 'audio', 'tg-document']);
const FILE_TAGS = new Set(['img', 'video', 'audio', 'tg-document']);
const KNOWN = 'p, h1-h6, ul, ol, li, blockquote, aside, details, summary, pre, footer, hr, table, caption, tr, th, td, figure, figcaption, cite, '
  + 'img, video, audio, tg-document, tg-map, tg-collage, tg-slideshow, tg-math-block, tg-button-row, a, b, i, u, s, code, mark, sub, sup, tg-spoiler, tg-emoji, tg-time, tg-math, tg-button, br';
/** Tags of Telegram's rich HTML that this build does not write, with what to do instead. */
const REFUSED: Record<string, string> = {
  'tg-reference': 'References (<tg-reference>) are not written by this build. Link to an anchor instead: <a name="note-1"></a> where the note stands and <a href="#note-1">words</a> where it is cited.',
  'tg-thinking': '<tg-thinking> belongs to the drafts of bots, not to a message.',
};

/** Named references Telegram's rich HTML takes, by the character each stands for. */
const ENTITIES: Record<string, number> = {
  lt: 0x3c, gt: 0x3e, amp: 0x26, quot: 0x22, apos: 0x27, nbsp: 0xa0, hellip: 0x2026, mdash: 0x2014, ndash: 0x2013,
  lsquo: 0x2018, rsquo: 0x2019, ldquo: 0x201c, rdquo: 0x201d,
};

function fail(problem: string, source: string, at: number): never {
  throw new MarkupError(problem, source, at);
}

/** Text with its character references replaced; `at` is where it starts in the source. */
function decode(value: string, source: string, at: number): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string, offset: number) => {
    if (name[0] !== '#') {
      const code = Object.hasOwn(ENTITIES, name.toLowerCase()) ? ENTITIES[name.toLowerCase()] : undefined;
      return code !== undefined ? String.fromCodePoint(code) : fail(`Unknown reference ${whole}. Named ones: ${Object.keys(ENTITIES).map(known => `&${known};`).join(' ')}; any character as &#NNNN; or &#xHHHH;.`, source, at + offset);
    }
    const code = name[1]!.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    if (!(code > 0 && code <= 0x10ffff) || (code >= 0xd800 && code <= 0xdfff)) fail(`Invalid character reference ${whole}.`, source, at + offset);
    return String.fromCodePoint(code);
  });
}

/** Text of an attribute or of words with its character references replaced, as the parser reads them; a bad reference is refused. */
export function decodeReferences(value: string): string {
  return decode(value, value, 0);
}

/** A tag as the parser reads one: `<`, an optional `/`, the name, the attributes, an optional `/` and `>`. */
export const HTML_TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^<>"']|"[^"]*"|'[^']*')*?)(\/?)>/y;
/** One attribute of a tag as the parser reads it: its name and its value in double, single or no quotes. */
export const HTML_ATTRIBUTE = /\s+([a-zA-Z][a-zA-Z0-9-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gy;

/** The attributes of a tag, `raw` as written from `from` in the source; a refusal names the tag at `at`, a bad reference its own place. */
function attributes(tag: string, raw: string, source: string, at: number, from: number): Map<string, string> {
  const allowed = ATTRS[tag]!;
  const found = new Map<string, string>();
  const pattern = new RegExp(HTML_ATTRIBUTE);
  let consumed = 0;
  for (let m = pattern.exec(raw); m; m = pattern.exec(raw)) {
    const name = m[1]!.toLowerCase();
    if (!allowed.includes(name)) fail(`<${tag}> takes ${allowed.length ? `the attributes ${allowed.join(', ')}` : 'no attributes'}, not "${name}".`, source, at);
    if (found.has(name)) fail(`<${tag}> names "${name}" twice.`, source, at);
    const value = m[2] ?? m[3] ?? m[4] ?? '';
    const end = from + pattern.lastIndex - (m[2] !== undefined || m[3] !== undefined ? 1 : 0);
    found.set(name, decode(value, source, end - value.length));
    consumed = pattern.lastIndex;
  }
  if (raw.slice(consumed).trim() !== '') fail(`The attributes of <${tag}> are malformed: write name="value".`, source, at);
  return found;
}

/** Most tags nested in one another: the blocks and the styles a rich message may nest, together. */
const MAX_TAG_DEPTH = MAX_BLOCK_NESTING + MAX_INLINE_NESTING;

/** The tags and texts of the source, as a tree. */
function tree(source: string): Item[] {
  const root: Item[] = [];
  const stack: Element[] = [];
  const sink = (): Item[] => (stack.length ? stack[stack.length - 1]!.children : root);
  const tag = new RegExp(HTML_TAG);
  let i = 0;
  let from = 0;
  const flush = (to: number): void => {
    if (to > from) sink().push({ text: decode(source.slice(from, to), source, from), at: from });
  };
  while (i < source.length) {
    if (source[i] !== '<') { i++; continue; }
    if (source.startsWith('<!--', i)) fail('Comments (<!-- -->) are not part of a message. Remove them.', source, i);
    if (source[i + 1] === '!' || source[i + 1] === '?') fail('Declarations such as <!DOCTYPE> are not part of a message: start with its content.', source, i);
    tag.lastIndex = i;
    const m = tag.exec(source);
    if (!m) fail(/^<\/?[a-zA-Z]/.test(source.slice(i, i + 3)) ? 'This tag does not end: close the quotes of its attributes and end it with ">". A literal "<" is written as &lt;.' : 'A literal "<" is written as &lt;.', source, i);
    const [whole, closing, raw, rawAttrs, selfClosing] = m;
    const name = raw!.toLowerCase();
    flush(i);
    if (!Object.hasOwn(ATTRS, name)) {
      // In code, an unknown tag is most likely a "<" of the code itself: List<String>.
      const code = stack.some(open => open.tag === 'pre' || open.tag === 'code');
      fail(code ? `In code a literal "<" is written as &lt;: here <${raw}> reads as a tag.`
        : Object.hasOwn(REFUSED, name) ? REFUSED[name]! : `Unsupported tag <${name}>. A literal "<" is written as &lt;; the tags of rich HTML are ${KNOWN}.`, source, i);
    }
    if (closing) {
      if (VOID.has(name)) fail(`<${name}> has no end tag.`, source, i);
      const top = stack.pop();
      if (!top || top.tag !== name || rawAttrs!.trim() !== '' || selfClosing) fail(`Unexpected </${name}>${top && top.tag !== name ? `: <${top.tag}> is still open` : ''}.`, source, i);
    } else {
      const element: Element = { tag: name, attrs: attributes(name, rawAttrs!, source, i, i + 1 + raw!.length), children: [], at: i };
      sink().push(element);
      if (selfClosing && !SELF_CLOSING.has(name)) fail(`<${name}/> does not close itself: write <${name}>...</${name}>.`, source, i);
      if (!selfClosing && !VOID.has(name)) {
        if (stack.length >= MAX_TAG_DEPTH) fail(`Tags are nested more than ${MAX_TAG_DEPTH} levels deep here.`, source, i);
        stack.push(element);
      }
    }
    i += whole.length;
    from = i;
  }
  flush(i);
  const open = stack[stack.length - 1];
  if (open) fail(`<${open.tag}> is never closed.`, source, open.at);
  return root;
}

/** Leaves of a text in order: its words or a line break of <br>, or a formula, which is neither. */
type Leaf = { node: TextNode; br: boolean } | 'formula';

/** A line break written as <br>, as opposed to one of the source, which is whitespace. */
const BREAKS = new WeakSet<Node>();

/** Where each style of a text was written, and as which tag: a refusal about a style names its place. */
const PLACES = new WeakMap<Node, { tag: string; at: number }>();

/**
 * Collapses whitespace in a text as HTML does: one space for a run, none at its edges or beside a <br>, and no <br> at its edges, which
 * a browser draws as nothing at the end and rich Markdown cannot write at either. Changes the nodes in place.
 */
function collapse(nodes: Node[]): void {
  const leaves: Leaf[] = [];
  const walk = (list: Node[]): void => {
    for (const node of list) {
      if (isTextNode(node)) leaves.push({ node, br: BREAKS.has(node) });
      else if (node.type === 'math') leaves.push('formula');
      else walk((node as { children: Node[] }).children);
    }
  };
  walk(nodes);
  // A space after a space, a line break or the start shows nothing.
  let after = true;
  for (const leaf of leaves) {
    if (leaf === 'formula' || leaf.br) { after = leaf !== 'formula'; continue; }
    let value = leaf.node.value.replace(SPACE, ' ');
    if (after && value.startsWith(' ')) value = value.slice(1);
    if (value !== '') after = value.endsWith(' ');
    leaf.node.value = value;
  }
  // Nor does one before a line break or the end.
  let before = true;
  for (let index = leaves.length - 1; index >= 0; index--) {
    const leaf = leaves[index]!;
    if (leaf === 'formula' || leaf.br) { before = leaf !== 'formula'; continue; }
    if (before && leaf.node.value.endsWith(' ')) leaf.node.value = leaf.node.value.slice(0, -1);
    if (leaf.node.value !== '') before = false;
  }
  // Nor a line break before the first words or after the last.
  for (const order of [leaves, [...leaves].reverse()]) {
    for (const leaf of order) {
      if (leaf === 'formula' || (!leaf.br && leaf.node.value !== '')) break;
      leaf.node.value = '';
    }
  }
}

type TextNode = { type: 'text'; value: string };
const isTextNode = (node: Node): node is TextNode => node.type === 'text';

/**
 * Moves whitespace or a line break at the edge of a style, link, anchor, custom emoji or date out of it, between the words it
 * separates: <b>Note: </b>text is **Note:** text, and so is <b>Note:&nbsp;</b>text with its no-break space. A style left without words
 * is dropped. Runs after collapse(), so no two spaces of the source meet.
 */
function hoisted(nodes: Node[]): Node[] {
  const out: Node[] = [];
  for (const node of nodes) {
    if (isTextNode(node) || KEEPS_SPACES.has(node.type) || !('children' in node)) {
      if (!isTextNode(node) || node.value !== '') out.push(node);
      continue;
    }
    const children = hoisted(node.children);
    const before: Node[] = [];
    const after: Node[] = [];
    // A label keeps its no-break spaces, as Telegram does; ordinary spaces at its edge are layout.
    const lead = node.type === 'button' ? /^ +/ : /^[^\S\n]+/;
    const trail = node.type === 'button' ? / +$/ : /[^\S\n]+$/;
    for (;;) {
      const first = children[0];
      if (!first || !isTextNode(first)) break;
      if (BREAKS.has(first)) { before.push(children.shift()!); continue; }
      const space = lead.exec(first.value)?.[0];
      if (!space) break;
      before.push({ type: 'text', value: space });
      if (first.value === space) children.shift(); else children[0] = { type: 'text', value: first.value.slice(space.length) };
    }
    for (;;) {
      const last = children[children.length - 1];
      if (!last || !isTextNode(last)) break;
      if (BREAKS.has(last)) { after.unshift(children.pop()!); continue; }
      const space = trail.exec(last.value)?.[0];
      if (!space) break;
      after.unshift({ type: 'text', value: space });
      if (last.value === space) children.pop(); else children[children.length - 1] = { type: 'text', value: last.value.slice(0, -space.length) };
    }
    if (children.length === 0 && !STYLES.has(node.type)) {
      // An anchor of nothing but spaces keeps them: it says what it says.
      out.push(node);
      continue;
    }
    if (children.length) {
      const kept = { ...node, children } as Node;
      const place = PLACES.get(node);
      if (place) PLACES.set(kept, place);
      out.push(...before, kept, ...after);
    } else {
      out.push(...before, ...after);
    }
  }
  return out;
}

/** Styles rich Markdown cannot write inside a word, as its markers would not read as markup there: *, __ and ==. */
const WORDLESS_EDGES = new Set(['italic', 'underline', 'marked']);

/**
 * Whether a text has no words, as the label of a link in rich Markdown needs some: only whitespace, as JavaScript trims it, formulas,
 * which hold none, and styles of them. A custom emoji has words: its glyph.
 */
function wordless(nodes: Node[]): boolean {
  return nodes.every(node => (isTextNode(node) ? node.value.trim() === '' : wordless((node as { children: Node[] }).children)));
}

/** The tag of a file and what it may be shown as: within that, a file without as is shown as what it holds. */
export interface FileTag { tag: 'img' | 'video' | 'audio'; kinds: readonly RichFileKind[] }

const FILE_KINDS: Record<FileTag['tag'], readonly RichFileKind[]> = { img: ['photo'], video: ['video', 'animation'], audio: ['audio', 'voice'] };

class Builder {
  private depth = 0;
  /** The files of <img>, <video> and <audio>, with what each tag allows. */
  readonly tags = new Map<FileBlock, FileTag>();

  constructor(private readonly source: string) {}

  private fail(problem: string, at: number): never {
    return fail(problem, this.source, at);
  }

  /** Runs `make`; a refusal that names no place is named at `at`. */
  private at<T>(at: number, make: () => T): T {
    try {
      return make();
    } catch (err) {
      if (err instanceof GatewayError && !(err instanceof MarkupError) && err.code === 'INVALID_ARGUMENT') this.fail(err.message.replace(/^Markup error: /, ''), at);
      throw err;
    }
  }

  /** Blocks of a container: block tags, and runs of text and inline tags between them as paragraphs. */
  flow(items: Item[], at: number): Block[] {
    if (this.depth >= MAX_BLOCK_NESTING) this.fail(BLOCKS_TOO_DEEP, at);
    this.depth++;
    try {
      const top = this.depth === 1;
      const out: Block[] = [];
      let run: Item[] = [];
      const add = (blocks: Block[], at: number): void => {
        if (top) for (const block of blocks) this.showable(block, at);
        out.push(...blocks);
      };
      const end = (): void => {
        if (run.length) add(this.paragraph(run), (run.find(item => !spacer(item)) ?? run[0]!).at);
        run = [];
      };
      for (const item of items) {
        if (isText(item) || PHRASING.has(item.tag) || (item.tag === 'img' && /^tg:\/\/emoji/i.test(item.attrs.get('src') ?? ''))) { run.push(item); continue; }
        end();
        add([this.block(item)], item.at);
      }
      end();
      return out;
    } finally {
      this.depth--;
    }
  }

  /** The preview shows a block of the message as rich Markdown: what it cannot show exactly is refused here, where its tag stands. */
  private showable(block: Block, at: number): void {
    try {
      renderRich({ blocks: [block] });
    } catch (err) {
      if (err instanceof GatewayError && err.code === 'INVALID_ARGUMENT') {
        this.fail('The preview, written in rich Markdown, cannot show this block exactly as it would be sent, so it is not prepared. Most often two styles, or a style and a sign, '
          + 'touch so that their marks run together: put a space between them, or write it in other words.', at);
      }
      throw err;
    }
  }

  /** Text and inline tags between blocks: nothing when they are layout, anchors when they are empty anchors, else a paragraph. */
  private paragraph(run: Item[]): Block[] {
    const anchor = (item: Item): boolean => !isText(item) && item.tag === 'a' && !item.attrs.has('href') && item.children.every(blank);
    if (run.every(item => spacer(item) || anchor(item))) {
      return run.filter(anchor).map(item => ({ t: 'anchor', name: this.anchorName(item as Element) }));
    }
    const text = this.inline(run);
    const first = run.find(item => !blank(item))!;
    if (plainText(text).trim() === '' && !shows(text)) this.fail('These tags hold no words, and a paragraph needs some.', first.at);
    return [{ t: 'paragraph', text }];
  }

  private anchorName(element: Element): string {
    if (!element.attrs.has('name')) this.fail('<a> needs href, or name for an anchor.', element.at);
    const name = element.attrs.get('name')!;
    if (!ANCHOR_NAME.test(name)) this.fail('The name of an anchor is 1 to 64 letters, digits, "_" or "-".', element.at);
    return name;
  }

  /** The rich text of inline items, `inside` the tag named. */
  private inline(items: Item[], inside?: string): Inline[] {
    const nodes = this.nodes(items, 0, inside);
    collapse(nodes);
    return this.at((items.find(item => !spacer(item)) ?? items[0])?.at ?? 0, () => {
      const kept = hoisted(nodes);
      this.writable(kept);
      return inlineOf(kept);
    });
  }

  /**
   * Refuses what HTML can say and rich Markdown, in which the preview is written, cannot, with what to write instead: italic,
   * underline or a highlight inside a word; a line break, or code or a formula with spaces, in a subscript or superscript; and a
   * subscript beside a strikethrough or a "~", or a superscript after a "^", whose markers would run together; and a formula right
   * before a digit, where $ would not end it. `parent` is the type of the node that holds `nodes`, if any.
   */
  private writable(nodes: Node[], script?: { tag: string; at: number }, parent?: string): void {
    nodes.forEach((node, index) => {
      if (isTextNode(node)) {
        // A <br> at the edge of a block is empty, and moved out of every style around it.
        if (script && BREAKS.has(node)) this.fail(`<${script.tag}> holds one line: close it before the <br>.`, script.at);
        return;
      }
      const place = PLACES.get(node);
      const next = nodes[index + 1];
      if (place && node.type === 'math' && next && isTextNode(next) && /^[0-9]/.test(next.value)) {
        this.fail('A formula (<tg-math>) does not stand right before a digit: rich Markdown, in which the preview is written, would not end it there. Put a space between them.', place.at);
      }
      if (script && place && (node.type === 'code' || node.type === 'math')) {
        const text = node.type === 'math' ? node.attrs!.source! : plainText(inlineOf(node.children));
        if (/\s/.test(text)) this.fail(`${node.type === 'math' ? 'A formula' : 'Code'} inside <${script.tag}> holds no spaces, which the preview cannot show there: write it without them, or outside the <${script.tag}>.`, place.at);
      }
      if (!('children' in node)) return;
      this.writable(node.children, script ?? (place && (node.type === 'sub' || node.type === 'sup') ? place : undefined), node.type);
      if (!place) return;
      const before = nodes[index - 1];
      const after = nodes[index + 1];
      const strike = (beside: Node | undefined): boolean => beside?.type === 'strike';
      if (node.type === 'sub' && (strike(before) || strike(after) || strike(node.children[0]) || strike(node.children.at(-1))
        || (parent === 'strike' && (index === 0 || index === nodes.length - 1)) || (before && isTextNode(before) && before.value.endsWith('~')))) {
        this.fail(`<${place.tag}> stands right beside a strikethrough or a "~" here: rich Markdown writes both with ~, so the preview cannot show them together. Put a space or other words between them.`, place.at);
      }
      if (node.type === 'sup' && before && isTextNode(before) && before.value.endsWith('^')) {
        this.fail(`<${place.tag}> stands right after a "^" here: rich Markdown writes a superscript with ^, so the preview cannot show it. Put a space between them.`, place.at);
      }
      if (!WORDLESS_EDGES.has(node.type)) return;
      const left = before && isTextNode(before) ? [...before.value.slice(-2)].at(-1) ?? '' : '';
      const right = after && isTextNode(after) ? [...after.value.slice(0, 2)][0] ?? '' : '';
      const touched = WORD.test(left) ? left : WORD.test(right) ? right : null;
      if (touched !== null) {
        this.fail(`<${place.tag}> stands inside a word here, beside "${touched}": the preview, written in rich Markdown, cannot show italic, underline or a highlight within a word. `
          + `Put a space between, or take the whole word into the <${place.tag}>.`, place.at);
      }
    });
  }

  /** The text of a block tag, which needs words. */
  private words(element: Element, items = element.children): Inline[] {
    const text = this.inline(items, element.tag);
    if (plainText(text).trim() === '' && !shows(text)) this.fail(`<${element.tag}> holds no words.`, element.at);
    return text;
  }

  /** Inline nodes of `items`, `level` tags deep, inside the block tag `inside` and the styles `styles`. */
  private nodes(items: Item[], level: number, inside?: string, styles: ReadonlySet<string> = new Set()): Node[] {
    const out: Node[] = [];
    for (const item of items) {
      if (isText(item)) { out.push({ type: 'text', value: item.text }); continue; }
      const { tag, attrs, at } = item;
      if (level >= MAX_INLINE_NESTING) this.fail(`Links and marks are nested more than ${MAX_INLINE_NESTING} levels deep here.`, at);
      if (styles.has('code') && tag !== 'br' && tag !== 'code') this.fail(`<code> holds plain text: a literal "<" in it is written &lt;, and <${tag}> goes around the <code>, not inside it.`, at);
      const children = (within = styles): Node[] => this.nodes(item.children, level + 1, inside, within);
      const wrap = WRAP_TAGS[tag];
      if (wrap) {
        if (tag === 'code' && attrs.has('class')) this.fail('class="language-..." belongs to a <code> directly inside <pre>.', at);
        // A style inside the same style adds nothing: <s><del>x</del></s> is struck once.
        if (styles.has(wrap)) {
          out.push(...children());
        } else {
          const node = { type: wrap, children: children(new Set([...styles, wrap])) } as Node;
          PLACES.set(node, { tag, at });
          out.push(node);
        }
        continue;
      }
      switch (tag) {
        case 'br': {
          const node: Node = { type: 'text', value: '\n' };
          BREAKS.add(node);
          out.push(node);
          break;
        }
        case 'span':
          if (attrs.get('class') !== 'tg-spoiler') this.fail('<span> is taken only as <span class="tg-spoiler">.', at);
          if (styles.has('spoiler')) out.push(...children());
          else out.push({ type: 'spoiler', children: children(new Set([...styles, 'spoiler'])) });
          break;
        // What stands inside a link is marked so: a button cannot stand there.
        case 'a': out.push(this.link(item, () => children(new Set([...styles, 'a'])))); break;
        case 'tg-button': {
          if (styles.size > 0) this.fail(BUTTON_INSIDE, at);
          out.push(this.button(item, () => children(new Set([...styles, 'tg-button']))));
          break;
        }
        case 'tg-emoji': {
          const id = attrs.get('emoji-id') ?? '';
          if (!/^[1-9]\d{0,18}$/.test(id)) this.fail('<tg-emoji> needs emoji-id, the decimal ID of the custom emoji.', at);
          const glyph = children();
          if (wordless(glyph)) this.fail('A custom emoji needs its fallback glyph inside: <tg-emoji emoji-id="...">🙂</tg-emoji>.', at);
          out.push({ type: 'custom_emoji', attrs: { document_id: id }, children: glyph });
          break;
        }
        case 'img': {
          // Inside a text, an image is a custom emoji: <img src="tg://emoji?id=..." alt="🙂">.
          const src = attrs.get('src') ?? '';
          const emoji = /^tg:\/\/emoji\?id=([1-9]\d{0,18})$/i.exec(src);
          if (!emoji && /^tg:\/\/emoji/i.test(src)) this.fail('The ID of a custom emoji is its decimal number: <img src="tg://emoji?id=5368324170671202286" alt="🙂">.', at);
          if (!emoji) this.fail(`A file of a rich message is a block of its own: <img> cannot stand inside ${inside ? `<${inside}>` : 'a text'}. Put it between blocks, in a <figure> for a caption.`, at);
          // The glyph is the value of an attribute: the whitespace around it is not text of the message.
          const alt = (attrs.get('alt') ?? '').replace(/^[ \t\n\r\f]+|[ \t\n\r\f]+$/g, '');
          if (alt.trim() === '') this.fail('A custom emoji needs its fallback glyph as alt: <img src="tg://emoji?id=..." alt="🙂">.', at);
          if (attrs.has('tg-spoiler')) this.fail('tg-spoiler hides a file; a custom emoji goes inside <tg-spoiler> instead.', at);
          out.push({ type: 'custom_emoji', attrs: { document_id: emoji[1]! }, children: [{ type: 'text', value: alt }] });
          break;
        }
        case 'tg-time': {
          const unix = attrs.get('unix') ?? '';
          if (!/^-?\d{1,10}$/.test(unix)) this.fail('<tg-time> needs unix, a date in Unix seconds.', at);
          const label = children();
          if (wordless(label)) this.fail('<tg-time> needs words inside, shown where the date cannot be: <tg-time unix="..." format="w">Friday</tg-time>.', at);
          out.push({ type: 'formatted_date', attrs: { date: Number(unix), flags: dateFlags(attrs.get('format') ?? null, this.source, at) }, children: label });
          break;
        }
        case 'tg-math': {
          const source = this.raw(item, 'the source of a formula').trim();
          if (source === '') this.fail('<tg-math> is empty: it holds the source of a formula.', at);
          if (/(?<!\\)\$/.test(source)) this.fail('A formula inside a text writes a dollar sign as \\$, as LaTeX does: a bare "$" would end it.', at);
          const formula: Node = { type: 'math', attrs: { source }, children: [] };
          PLACES.set(formula, { tag, at });
          out.push(formula);
          break;
        }
        default:
          this.fail(FILE_TAGS.has(tag) || tag === 'tg-map' || tag === 'figure'
            ? `A file or map of a rich message is a block of its own: <${tag}> cannot stand inside ${inside ? `<${inside}>` : 'a text'}. Put it between blocks.`
            : tag === 'cite' ? '<cite> names the credit inside <blockquote>, <aside> or <figcaption>, once.'
              : tag === 'input' ? '<input type="checkbox"> stands first in an <li>.'
                : `<${tag}> is a block: it cannot stand inside ${inside ? `<${inside}>` : 'a text'}.${inside === 'p' ? ' Close the <p> before it.' : ''}`, at);
      }
    }
    return out;
  }

  private link(element: Element, children: () => Node[]): Node {
    const { attrs, at } = element;
    const href = attrs.get('href');
    if (href !== undefined && attrs.has('name')) this.fail('An <a> is a link (href) or an anchor (name), not both.', at);
    if (href === undefined) {
      if (!attrs.has('name')) this.fail('<a> needs href, or name for an anchor.', at);
      return { type: 'anchor', attrs: { name: this.anchorName(element) }, children: children() };
    }
    if (/^tg:\/\/emoji/i.test(href)) this.fail('A custom emoji is <tg-emoji emoji-id="...">🙂</tg-emoji>, not a link.', at);
    if (/^tg:\/\/time/i.test(href)) this.fail('A date is <tg-time unix="..." format="...">label</tg-time>, not a link.', at);
    const label = children();
    if (wordless(label)) this.fail('A link needs words inside <a>: they are what people tap.', at);
    try {
      return linkNode(href, false, label, this.source, at, true);
    } catch (err) {
      // The rules of links are those of rich Markdown; their advice is given in HTML.
      if (err instanceof MarkupError) this.fail(err.problem.replace(/\[label\]\(([^)]*)\)/g, '<a href="$1">label</a>'), err.index);
      throw err;
    }
  }

  /**
   * A button: type="url" with url, an http, https or tg:// address (tg://user?id=... opens the profile of a user), or type="copy_text"
   * with text, the words it copies; style primary, danger or success. Its label holds words and custom emoji.
   */
  private button(element: Element, children: () => Node[]): Node {
    const { attrs, at } = element;
    const type = attrs.get('type')?.toLowerCase();
    if (type !== undefined && BOT_BUTTON_TYPES.has(type)) this.fail(`<tg-button type="${type}"> is a button of bots. A user account sends type="url" (an http, https or tg:// address; tg://user?id=... opens a profile) or type="copy_text".`, at);
    if (type === undefined || !Object.hasOwn(BUTTON_TYPES, type)) this.fail('<tg-button> takes type="url" with url, or type="copy_text" with text.', at);
    const takes = BUTTON_TYPES[type]!;
    const stray = [...attrs.keys()].find(name => name !== 'type' && name !== 'style' && name !== takes);
    if (stray) this.fail(`<tg-button type="${type}"> takes ${takes} and style, not ${stray}.`, at);
    const value = attrs.get(takes);
    if (value === undefined) this.fail(`<tg-button type="${type}"> needs ${takes}.`, at);
    try {
      return buttonNode(buttonTarget(value, this.source, at, type === 'url' ? 'address' : 'copy'), buttonStyle(attrs.get('style'), this.source, at), children(), this.source, at);
    } catch (err) {
      // The rules of buttons are those of rich Markdown; their advice is given in HTML.
      if (err instanceof MarkupError) this.fail(err.problem.replace('(copy:words)', '(type="copy_text")'), err.index);
      throw err;
    }
  }

  /** A row of buttons: <tg-button> tags only, with align left, center or right, or none for a row as wide as the message. */
  private buttonRow(element: Element): Block {
    const align = element.attrs.get('align')?.toLowerCase();
    if (align !== undefined && !['left', 'center', 'right'].includes(align)) this.fail('<tg-button-row> takes align="left", "center" or "right", or none for a row as wide as the message.', element.at);
    const stray = element.children.find(child => !blank(child) && (isText(child) || child.tag !== 'tg-button'));
    if (stray) this.fail('<tg-button-row> holds <tg-button> tags only.', stray.at);
    const buttons = element.children.filter(child => !isText(child)) as Element[];
    const pieces = buttons.map(button => {
      const nodes = this.nodes([button], 0, 'tg-button-row');
      collapse(nodes);
      return this.at(button.at, () => inlineOf(hoisted(nodes)).find((piece): piece is ButtonPiece => piece.t === 'button')!);
    });
    return this.at(element.at, () => buttonRowOf(pieces, (align as Align | undefined) ?? null, key => (key ? `<tg-button-row ${key}>` : '<tg-button-row>')));
  }

  /** The text of a tag that holds text only: a formula or code. */
  private raw(element: Element, what: string): string {
    const tag = element.children.find(child => !isText(child)) as Element | undefined;
    if (tag) this.fail(`<${element.tag}> holds ${what} as text, without tags such as <${tag.tag}>: a literal "<" is written as &lt;.`, tag.at);
    return element.children.map(child => (child as Text).text).join('');
  }

  private block(element: Element): Block {
    const { tag, attrs, at } = element;
    switch (tag) {
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6':
        return { t: 'heading', level: Number(tag[1]) as 1, text: this.words(element) };
      case 'p': return { t: 'paragraph', text: this.words(element) };
      case 'footer': return { t: 'footer', text: this.words(element) };
      case 'hr': return { t: 'divider' };
      case 'pre': return this.code(element);
      case 'tg-math-block': {
        const src = this.raw(element, 'the source of a formula').trim();
        if (src === '') this.fail('<tg-math-block> is empty: it holds the source of a formula.', at);
        return { t: 'math', src };
      }
      case 'ul': case 'ol': return this.list(element);
      case 'blockquote': {
        const { rest, credit } = this.cited(element);
        return { t: 'quote', blocks: this.flow(rest, at), credit, collapsed: attrs.has('expandable') };
      }
      case 'aside': {
        const { rest, credit } = this.cited(element);
        return { t: 'pullquote', text: this.words(element, rest), credit };
      }
      case 'details': {
        const first = element.children.findIndex(child => !blank(child));
        const summary = element.children[first];
        if (!summary || isText(summary) || summary.tag !== 'summary') this.fail('<details> starts with <summary>Title</summary>.', at);
        return { t: 'details', title: this.words(summary), open: attrs.has('open'), blocks: this.flow(element.children.slice(first + 1), at) };
      }
      case 'figure': return this.figure(element);
      case 'img': case 'video': case 'audio': case 'tg-document': return this.file(element, [], []);
      case 'tg-map': return this.map(element, [], []);
      case 'tg-collage': case 'tg-slideshow': return this.gallery(element);
      case 'table': return this.table(element);
      case 'tg-button-row': return this.buttonRow(element);
      default: {
        const home: Record<string, string> = {
          li: '<ul> or <ol>', summary: 'a <details>, first', figcaption: 'a <figure>, <tg-collage> or <tg-slideshow>', cite: '<blockquote>, <aside> or <figcaption>',
          caption: 'a <table>', tr: 'a <table>', thead: 'a <table>', tbody: 'a <table>', tfoot: 'a <table>', th: 'a <tr>', td: 'a <tr>',
        };
        return this.fail(tag === 'input' ? '<input type="checkbox"> stands first in an <li>.' : `<${tag}> stands inside ${home[tag] ?? 'a text'}.`, at);
      }
    }
  }

  /** The children of a quote or caption without its <cite>, and the credit that one holds. */
  private cited(element: Element): { rest: Item[]; credit: Inline[] } {
    const cites = element.children.filter(child => !isText(child) && child.tag === 'cite') as Element[];
    if (cites.length > 1) this.fail(`<${element.tag}> names its credit in one <cite>.`, cites[1]!.at);
    // Words on both sides of a <cite> stay apart.
    return { rest: element.children.map(child => (cites.includes(child as Element) ? { text: ' ', at: child.at } : child)), credit: cites[0] ? this.inline(cites[0].children, 'cite') : [] };
  }

  private code(element: Element): Block {
    let language = '';
    const inner = element.children.filter(child => !blank(child));
    let text: string;
    const only = inner.length === 1 && !isText(inner[0]!) && inner[0].tag === 'code' ? inner[0] : null;
    if (only) {
      // <pre><code class="language-x"> is one block of code in that language.
      const named = only.attrs.get('class');
      if (named !== undefined) {
        const found = /^language-([A-Za-z0-9_+#.-]{1,32})$/.exec(named);
        if (!found) this.fail('The class of <code> in <pre> is language-x, with a word of up to 32 letters, digits or _ + # . -', only.at);
        language = found[1]!;
      }
      text = this.raw(only, 'code');
    } else {
      text = this.raw(element, 'code');
    }
    // As in HTML, a line break right after <pre> is not part of the code; nor, as a browser shows it, one right before its end.
    return { t: 'code', text: text.replace(/^\n/, '').replace(/\n$/, ''), language };
  }

  private list(element: Element): Block {
    const { tag, attrs, at } = element;
    const type = attrs.get('type') ?? '1';
    if (!['1', 'a', 'A', 'i', 'I'].includes(type)) this.fail('<ol type> is 1, a, A, i or I.', at);
    const ordered = tag === 'ol' ? type as ListType : null;
    const items: ListItem[] = [];
    for (const child of element.children) {
      if (blank(child)) continue;
      if (isText(child) || child.tag !== 'li') this.fail(`A list holds <li> items only; ${isText(child) ? 'text' : `<${child.tag}>`} goes inside one.`, child.at);
      if (tag === 'ul' && (child.attrs.has('value') || child.attrs.has('type'))) this.fail('An item of a bulleted list has no number: <li value> and <li type> number an item of an <ol>.', child.at);
      const value = child.attrs.get('value');
      if (value !== undefined && !/^\d{1,9}$/.test(value)) this.fail('<li value> is a whole number from 0 to 999999999.', child.at);
      const own = child.attrs.get('type');
      if (own !== undefined && !['1', 'a', 'A', 'i', 'I'].includes(own)) this.fail('<li type> is 1, a, A, i or I.', child.at);
      const first = child.children.findIndex(inner => !blank(inner));
      const box = child.children[first];
      let checked: boolean | undefined;
      let rest = child.children;
      if (box && !isText(box) && box.tag === 'input') {
        if (box.attrs.get('type') !== 'checkbox') this.fail('An <input> of a list item is type="checkbox", ticked with checked.', box.at);
        checked = box.attrs.has('checked');
        rest = child.children.slice(first + 1);
      }
      items.push({ blocks: this.flow(rest, child.at), ...(checked !== undefined ? { checked } : {}), ...(value !== undefined ? { value: Number(value) } : {}),
        ...(own !== undefined ? { type: own as ListType } : {}) });
    }
    if (items.length === 0) this.fail(`<${tag}> holds at least one <li>.`, at);
    const start = attrs.get('start');
    return this.at(at, () => listOf(ordered, start === undefined ? undefined : /^-?\d{1,10}$/.test(start) ? Number(start) : start, items, key => (key ? `<${tag} ${key}>` : `<${tag}>`),
      'Lower start, or number it with type="1".', attrs.has('reversed')));
  }

  /** A file or map with the caption and credit of its <figcaption>. */
  private figure(element: Element): Block {
    const parts = element.children.filter(child => !blank(child));
    const captions = parts.filter(child => !isText(child) && child.tag === 'figcaption') as Element[];
    const shown = parts.filter(child => !captions.includes(child as Element));
    const what = shown[0];
    if (captions.length > 1 || shown.length !== 1 || isText(what!) || !(FILE_TAGS.has(what.tag) || what.tag === 'tg-map')) {
      this.fail('A <figure> holds one file or map (<img>, <video>, <audio>, <tg-document> or <tg-map>) and one <figcaption>.', element.at);
    }
    const { caption, credit } = captions[0] ? this.caption(captions[0]) : { caption: [], credit: [] };
    return what.tag === 'tg-map' ? this.map(what, caption, credit) : this.file(what, caption, credit);
  }

  private caption(element: Element): { caption: Inline[]; credit: Inline[] } {
    const { rest, credit } = this.cited(element);
    return { caption: this.inline(rest, 'figcaption'), credit };
  }

  private file(element: Element, caption: Inline[], credit: Inline[]): FileBlock {
    const { tag, attrs, at } = element;
    const src = attrs.get('src');
    if (src === undefined) this.fail(`<${tag}> needs src: "as_...", the ID tg-mcp upload printed for the staged file, or the https URL of the file.`, at);
    if (!ASSET_ID.test(src)) {
      const problem = fileRefProblem(src);
      if (problem) {
        this.fail(/^tg:\/\/emoji/i.test(src) ? 'A custom emoji (<img src="tg://emoji?id=..." alt="🙂">) stands in a text, such as a <p>, not alone or in a <figure> or gallery.'
          : /^tg:/i.test(src) ? 'A file of a rich message is named by the ID tg-mcp upload printed (src="as_...") or by its https URL; files already in Telegram are not reused by this build.'
            : `src: ${problem}.`, at);
      }
    }
    if (!element.children.every(blank)) this.fail(`<${tag}> holds nothing: its caption goes in <figcaption>, inside a <figure> with it.`, at);
    if (attrs.has('alt')) this.fail('alt names the glyph of a custom emoji (<img src="tg://emoji?id=..." alt="🙂">). The caption of a picture goes in <figcaption>, inside a <figure> with it.', at);
    const as = attrs.get('as');
    const kinds = tag === 'tg-document' ? null : FILE_KINDS[tag as FileTag['tag']];
    if (as !== undefined && !kinds!.includes(as as RichFileKind)) this.fail(`<${tag} as> is ${kinds!.map(kind => `"${kind}"`).join(' or ')}.`, at);
    const block: FileBlock = { t: 'file', media: src, as: tag === 'tg-document' ? 'document' : (as ?? null) as RichFileKind | null, caption, credit, spoiler: attrs.has('tg-spoiler') };
    if (kinds) this.tags.set(block, { tag: tag as FileTag['tag'], kinds });
    return block;
  }

  private map(element: Element, caption: Inline[], credit: Inline[]): Block {
    const { attrs, at } = element;
    if (!element.children.every(blank)) this.fail('<tg-map> holds nothing: its caption goes in <figcaption>, inside a <figure> with it.', at);
    if (attrs.has('long') && attrs.has('lon')) this.fail('<tg-map> takes long or lon, not both.', at);
    const lon = attrs.has('lon') ? 'lon' : 'long';
    const value = (key: string, pattern: RegExp): unknown => {
      const written = attrs.get(key);
      return written !== undefined && pattern.test(written) ? Number(written) : written;
    };
    const degrees = /^-?\d{1,3}(?:\.\d{1,15})?$/;
    const whole = /^-?\d{1,10}$/;
    return this.at(at, () => mapOf({ lat: value('lat', degrees), lon: value(lon, degrees), zoom: value('zoom', whole), width: value('width', whole), height: value('height', whole) },
      key => (key ? `<tg-map ${key === 'lon' ? lon : key}>` : '<tg-map>'), caption, credit));
  }

  private gallery(element: Element): Block {
    const { tag, at } = element;
    const items: Block[] = [];
    let captioned: { caption: Inline[]; credit: Inline[] } | null = null;
    const refuse = (where: number): never => this.fail(`A <${tag}> holds photos, videos and GIFs (<img> and <video>, each alone or in a <figure>) and one <figcaption>.`, where);
    for (const child of element.children) {
      if (blank(child)) continue;
      if (isText(child)) return refuse(child.at);
      if (child.tag === 'figcaption') {
        if (captioned) refuse(child.at);
        captioned = this.caption(child);
      } else if (child.tag === 'img' || child.tag === 'video') {
        items.push(this.file(child, [], []));
      } else if (child.tag === 'figure') {
        const inner = child.children.find(part => !blank(part) && !isText(part) && part.tag !== 'figcaption');
        if (!inner || isText(inner) || (inner.tag !== 'img' && inner.tag !== 'video')) refuse(child.at);
        items.push(this.figure(child));
      } else {
        refuse(child.at);
      }
    }
    if (items.length === 0) this.fail(`<${tag}> holds at least one file.`, at);
    return { t: 'gallery', layout: tag === 'tg-collage' ? 'collage' : 'slideshow', items, caption: captioned?.caption ?? [], credit: captioned?.credit ?? [] };
  }

  private table(element: Element): Block {
    const { attrs, at } = element;
    const rows: Cell[][] = [];
    // Rows of <tfoot> close the table, wherever it is written.
    const footer: Element[] = [];
    let caption: Inline[] | null = null;
    const refuse = (where: number): never => this.fail('A <table> holds one <caption> and <tr> rows, also inside <thead>, <tbody> and <tfoot>; a row holds <th> and <td> cells.', where);
    const row = (tr: Element): void => {
      const cells: Cell[] = [];
      for (const child of tr.children) {
        if (blank(child)) continue;
        if (isText(child) || (child.tag !== 'th' && child.tag !== 'td')) return refuse(child.at);
        cells.push(this.cell(child));
      }
      if (cells.length === 0) this.fail('<tr> holds at least one <th> or <td>.', tr.at);
      rows.push(cells);
    };
    for (const child of element.children) {
      if (blank(child)) continue;
      if (isText(child)) return refuse(child.at);
      if (child.tag === 'caption') {
        if (caption) refuse(child.at);
        caption = this.inline(child.children, 'caption');
      } else if (child.tag === 'tr') {
        row(child);
      } else if (child.tag === 'thead' || child.tag === 'tbody' || child.tag === 'tfoot') {
        for (const inner of child.children) {
          if (blank(inner)) continue;
          if (isText(inner) || inner.tag !== 'tr') return refuse(inner.at);
          if (child.tag === 'tfoot') footer.push(inner); else row(inner);
        }
      } else {
        refuse(child.at);
      }
    }
    footer.forEach(row);
    if (rows.length === 0) this.fail('<table> holds at least one <tr>.', at);
    return { t: 'table', caption: caption ?? [], bordered: attrs.has('bordered'), striped: attrs.has('striped'), compact: attrs.has('compact'), rows };
  }

  private cell(element: Element): Cell {
    const { tag, attrs, at } = element;
    const one = <T extends string>(key: string, values: readonly T[], fallback: T): T => {
      const written = attrs.get(key);
      if (written === undefined) return fallback;
      if (!(values as readonly string[]).includes(written)) this.fail(`<${tag} ${key}> is ${values.map(value => `"${value}"`).join(', ')}.`, at);
      return written as T;
    };
    const span = (key: string): number => {
      const written = attrs.get(key);
      if (written === undefined) return 1;
      if (!/^\d{1,4}$/.test(written) || Number(written) < 1 || Number(written) > 1000) this.fail(`<${tag} ${key}> is a whole number from 1 to 1000.`, at);
      return Number(written);
    };
    return { text: this.inline(element.children, tag), header: tag === 'th', align: one<Align>('align', ['left', 'center', 'right'], 'left'),
      valign: one<VAlign>('valign', ['top', 'middle', 'bottom'], 'middle'), colspan: span('colspan'), rowspan: span('rowspan') };
  }
}

/**
 * The blocks of a rich message written in HTML, and the tag of each file: an <img> is a photo, a <video> a video or GIF and an <audio>
 * music or a voice message, as the file is; preparation decides which and checks that the file fits its tag.
 */
export function parseRichHtml(source: string): { blocks: Block[]; tags: Map<FileBlock, FileTag> } {
  const builder = new Builder(source);
  const blocks = builder.flow(tree(source), 0);
  return { blocks, tags: builder.tags };
}
