/**
 * Rich messages written in HTML: the tags of Telegram's own rich HTML (the "Rich HTML style" of the Bot API), compiled here into the
 * tree rich Markdown and JSON blocks compile to (richMessage.ts). Telegram parses rich HTML on its servers for bots only, so the
 * gateway reads it itself, and the preview shows the result in its rich Markdown.
 *
 * Whitespace is read as HTML reads it: a run of spaces, tabs and line breaks is one space, and none stands at the edges of a block or
 * beside <br>, which breaks a line. <pre> keeps its text as written, without a line break right after its start tag or right before its
 * end. Text outside a block tag forms a paragraph. Files are staged files, named by the asset ID tg-mcp upload printed.
 */
import { GatewayError } from '../core/errors.js';
import { BLOCKS_TOO_DEEP, listOf, mapOf, shows } from './richMarkdown.js';
import { ASSET_ID, inlineOf, MAX_BLOCK_NESTING, plainText, type Align, type Block, type Cell, type FileBlock, type Inline, type ListItem, type ListType, type RichFileKind, type VAlign } from './richMessage.js';
import { ANCHOR_NAME, dateFlags, linkNode, MarkupError, MAX_INLINE_NESTING, type Node } from './sendMarkup.js';

interface Element { tag: string; attrs: Map<string, string>; children: Item[]; at: number }
interface Text { text: string; at: number }
type Item = Element | Text;

const isText = (item: Item): item is Text => 'text' in item;
/** Whitespace of the source: what HTML collapses. A no-break space is a character of the message. */
const SPACE = /[ \t\n\r\f]+/g;
const blank = (item: Item): boolean => isText(item) && item.text.replace(SPACE, '') === '';

/** Styles without attributes, by the inline node they make. */
const WRAP_TAGS: Record<string, string> = {
  b: 'bold', strong: 'bold', i: 'italic', em: 'italic', u: 'underline', ins: 'underline', s: 'strike', strike: 'strike', del: 'strike',
  code: 'code', mark: 'marked', sub: 'sub', sup: 'sup', 'tg-spoiler': 'spoiler',
};
const CELL_ATTRS = ['colspan', 'rowspan', 'align', 'valign'];
/** The tags this build reads, with the attributes each takes. */
const ATTRS: Record<string, string[]> = {
  ...Object.fromEntries(Object.keys(WRAP_TAGS).map(tag => [tag, tag === 'code' ? ['class'] : []])),
  span: ['class'], a: ['href', 'name'], 'tg-emoji': ['emoji-id'], 'tg-time': ['unix', 'format'], 'tg-math': [], br: [], cite: [],
  h1: [], h2: [], h3: [], h4: [], h5: [], h6: [], p: [], pre: ['language'], footer: [], hr: [], 'tg-math-block': [],
  ul: [], ol: ['start', 'type', 'reversed'], li: ['value', 'type'], input: ['type', 'checked'],
  blockquote: ['expandable'], aside: [], details: ['open'], summary: [], figure: [], figcaption: [],
  img: ['src', 'alt', 'tg-spoiler'], video: ['src', 'as', 'tg-spoiler'], audio: ['src', 'as'], 'tg-document': ['src'],
  'tg-map': ['lat', 'long', 'lon', 'zoom', 'width', 'height'], 'tg-collage': [], 'tg-slideshow': [],
  table: ['bordered', 'striped', 'compact'], caption: [], thead: [], tbody: [], tfoot: [], tr: [], th: CELL_ATTRS, td: CELL_ATTRS,
};
/** Tags that stand inside a text. */
const PHRASING = new Set([...Object.keys(WRAP_TAGS), 'span', 'a', 'tg-emoji', 'tg-time', 'tg-math', 'br']);
/** Tags without content and without an end tag. */
const VOID = new Set(['br', 'hr', 'img', 'input']);
/** Tags that may also be written as closing themselves: <tg-map ... />. */
const SELF_CLOSING = new Set([...VOID, 'tg-map', 'video', 'audio', 'tg-document']);
const FILE_TAGS = new Set(['img', 'video', 'audio', 'tg-document']);
const KNOWN = 'p, h1-h6, ul, ol, li, blockquote, aside, details, summary, pre, footer, hr, table, caption, tr, th, td, figure, figcaption, cite, '
  + 'img, video, audio, tg-document, tg-map, tg-collage, tg-slideshow, tg-math-block, a, b, i, u, s, code, mark, sub, sup, tg-spoiler, tg-emoji, tg-time, tg-math, br';
/** Tags of Telegram's rich HTML that this build does not write, with what to do instead. */
const REFUSED: Record<string, string> = {
  'tg-reference': 'References (<tg-reference>) are not written by this build. Link to an anchor instead: <a name="note-1"></a> where the note stands and <a href="#note-1">words</a> where it is cited.',
  'tg-button': 'Buttons inside a rich message are not sent by this build.',
  'tg-button-row': 'Buttons inside a rich message are not sent by this build.',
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
  return value.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]+);/gi, (whole, name: string, offset: number) => {
    if (name[0] !== '#') {
      const code = ENTITIES[name.toLowerCase()];
      return code !== undefined ? String.fromCodePoint(code) : fail(`Unknown reference ${whole}. Named ones: ${Object.keys(ENTITIES).map(known => `&${known};`).join(' ')}; any character as &#NNNN; or &#xHHHH;.`, source, at + offset);
    }
    const code = name[1]!.toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    if (!(code > 0 && code <= 0x10ffff) || (code >= 0xd800 && code <= 0xdfff)) fail(`Invalid character reference ${whole}.`, source, at + offset);
    return String.fromCodePoint(code);
  });
}

function attributes(tag: string, raw: string, source: string, at: number): Map<string, string> {
  const allowed = ATTRS[tag]!;
  const found = new Map<string, string>();
  const pattern = /\s+([a-zA-Z][a-zA-Z0-9-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/gy;
  let consumed = 0;
  for (let m = pattern.exec(raw); m; m = pattern.exec(raw)) {
    const name = m[1]!.toLowerCase();
    if (!allowed.includes(name)) fail(`<${tag}> takes ${allowed.length ? `the attributes ${allowed.join(', ')}` : 'no attributes'}, not "${name}".`, source, at);
    if (found.has(name)) fail(`<${tag}> names "${name}" twice.`, source, at);
    found.set(name, decode(m[2] ?? m[3] ?? m[4] ?? '', source, at));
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
  const tag = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^<>"']|"[^"]*"|'[^']*')*?)(\/?)>/y;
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
    if (!m) fail('A literal "<" is written as &lt;.', source, i);
    const [whole, closing, raw, rawAttrs, selfClosing] = m;
    const name = raw!.toLowerCase();
    flush(i);
    if (!Object.hasOwn(ATTRS, name)) fail(REFUSED[name] ?? `Unsupported tag <${name}>. Rich HTML takes ${KNOWN}.`, source, i);
    if (closing) {
      if (VOID.has(name)) fail(`<${name}> has no end tag.`, source, i);
      const top = stack.pop();
      if (!top || top.tag !== name || rawAttrs!.trim() !== '' || selfClosing) fail(`Unexpected </${name}>${top && top.tag !== name ? `: <${top.tag}> is still open` : ''}.`, source, i);
    } else {
      const element: Element = { tag: name, attrs: attributes(name, rawAttrs!, source, i), children: [], at: i };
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

/** Leaves of a text in order: its words, a line break of <br>, or a formula, which is neither. */
type Leaf = { node: { type: 'text'; value: string } } | 'break' | 'formula';

/** A line break written as <br>, as opposed to one of the source, which is whitespace. */
const BREAKS = new WeakSet<Node>();

/** Collapses whitespace in a text as HTML does: one space for a run, none at its edges or beside a <br>. Changes the nodes in place. */
function collapse(nodes: Node[]): void {
  const leaves: Leaf[] = [];
  const walk = (list: Node[]): void => {
    for (const node of list) {
      if (node.type === 'text') leaves.push(BREAKS.has(node) ? 'break' : { node: node as { type: 'text'; value: string } });
      else if (node.type === 'math') leaves.push('formula');
      else walk((node as { children: Node[] }).children);
    }
  };
  walk(nodes);
  // A space after a space, a line break or the start shows nothing.
  let after = true;
  for (const leaf of leaves) {
    if (leaf === 'break' || leaf === 'formula') { after = leaf === 'break'; continue; }
    let value = leaf.node.value.replace(SPACE, ' ');
    if (after && value.startsWith(' ')) value = value.slice(1);
    if (value !== '') after = value.endsWith(' ');
    leaf.node.value = value;
  }
  // Nor does one before a line break or the end.
  let before = true;
  for (let index = leaves.length - 1; index >= 0; index--) {
    const leaf = leaves[index]!;
    if (leaf === 'break' || leaf === 'formula') { before = leaf === 'break'; continue; }
    if (before && leaf.node.value.endsWith(' ')) leaf.node.value = leaf.node.value.slice(0, -1);
    if (leaf.node.value !== '') before = false;
  }
}

/** What a file of a given tag may be shown as, when the tag leaves the choice to its content. */
export interface FileTag { tag: 'img' | 'video' | 'audio'; kinds: readonly RichFileKind[] }

const FILE_KINDS: Record<FileTag['tag'], readonly RichFileKind[]> = { img: ['photo'], video: ['video', 'animation'], audio: ['audio', 'voice'] };

class Builder {
  private depth = 0;
  /** The files whose tag leaves their presentation to their content, with what that tag allows. */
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
      const out: Block[] = [];
      let run: Item[] = [];
      const end = (): void => { out.push(...this.paragraph(run)); run = []; };
      for (const item of items) {
        if (isText(item) || PHRASING.has(item.tag) || (item.tag === 'img' && item.attrs.get('src')?.startsWith('tg://emoji'))) { run.push(item); continue; }
        end();
        out.push(this.block(item));
      }
      end();
      return out;
    } finally {
      this.depth--;
    }
  }

  /** Text and inline tags between blocks: nothing when they are whitespace, anchors when they are empty anchors, else a paragraph. */
  private paragraph(run: Item[]): Block[] {
    const anchor = (item: Item): boolean => !isText(item) && item.tag === 'a' && !item.attrs.has('href') && item.children.every(blank);
    if (run.every(blank)) return [];
    if (run.every(item => blank(item) || anchor(item))) {
      return run.filter(item => !blank(item)).map(item => ({ t: 'anchor', name: this.anchorName(item as Element) }));
    }
    const text = this.inline(run);
    const first = run.find(item => !blank(item))!;
    if (plainText(text).trim() === '' && !shows(text)) this.fail('These tags hold no words, and a paragraph needs some.', first.at);
    return [{ t: 'paragraph', text }];
  }

  private anchorName(element: Element): string {
    const name = element.attrs.get('name') ?? '';
    if (!ANCHOR_NAME.test(name)) this.fail('The name of an anchor is 1 to 64 letters, digits, "_" or "-".', element.at);
    return name;
  }

  /** The rich text of inline items, `inside` the tag named. */
  private inline(items: Item[], inside?: string): Inline[] {
    const nodes = this.nodes(items, 0, inside);
    collapse(nodes);
    return this.at(items[0]?.at ?? 0, () => inlineOf(nodes));
  }

  /** The text of a block tag, which needs words. */
  private words(element: Element, items = element.children): Inline[] {
    const text = this.inline(items, element.tag);
    if (plainText(text).trim() === '' && !shows(text)) this.fail(`<${element.tag}> holds no words.`, element.at);
    return text;
  }

  private nodes(items: Item[], level: number, inside?: string): Node[] {
    const out: Node[] = [];
    for (const item of items) {
      if (isText(item)) { out.push({ type: 'text', value: item.text }); continue; }
      const { tag, attrs, at } = item;
      if (level >= MAX_INLINE_NESTING) this.fail(`Links and marks are nested more than ${MAX_INLINE_NESTING} levels deep here.`, at);
      const children = (): Node[] => this.nodes(item.children, level + 1, inside);
      const wrap = WRAP_TAGS[tag];
      if (wrap) {
        if (tag === 'code' && attrs.has('class')) this.fail('class="language-..." belongs to a <code> directly inside <pre>.', at);
        out.push({ type: wrap, children: children() });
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
          out.push({ type: 'spoiler', children: children() });
          break;
        case 'a': out.push(this.link(item, children)); break;
        case 'tg-emoji': {
          const id = attrs.get('emoji-id') ?? '';
          if (!/^[1-9]\d{0,18}$/.test(id)) this.fail('<tg-emoji> needs emoji-id, the decimal ID of the custom emoji.', at);
          if (item.children.every(blank)) this.fail('A custom emoji needs its fallback glyph inside: <tg-emoji emoji-id="...">🙂</tg-emoji>.', at);
          out.push({ type: 'custom_emoji', attrs: { document_id: id }, children: children() });
          break;
        }
        case 'img': {
          // Inside a text, an image is a custom emoji: <img src="tg://emoji?id=..." alt="🙂">.
          const emoji = /^tg:\/\/emoji\?id=([1-9]\d{0,18})$/.exec(attrs.get('src') ?? '');
          if (!emoji) this.fail(`A file of a rich message is a block of its own: <img> cannot stand inside ${inside ? `<${inside}>` : 'a text'}. Put it between blocks, in a <figure> for a caption.`, at);
          const alt = attrs.get('alt') ?? '';
          if (alt.replace(SPACE, '') === '') this.fail('A custom emoji needs its fallback glyph as alt: <img src="tg://emoji?id=..." alt="🙂">.', at);
          if (attrs.has('tg-spoiler')) this.fail('tg-spoiler hides a file; a custom emoji goes inside <tg-spoiler> instead.', at);
          out.push({ type: 'custom_emoji', attrs: { document_id: emoji[1]! }, children: [{ type: 'text', value: alt }] });
          break;
        }
        case 'tg-time': {
          const unix = attrs.get('unix') ?? '';
          if (!/^-?\d{1,10}$/.test(unix)) this.fail('<tg-time> needs unix, a date in Unix seconds.', at);
          out.push({ type: 'formatted_date', attrs: { date: Number(unix), flags: dateFlags(attrs.get('format') ?? null, this.source, at) }, children: children() });
          break;
        }
        case 'tg-math': {
          const source = this.raw(item, 'the source of a formula');
          if (source.trim() === '') this.fail('<tg-math> is empty: it holds the source of a formula.', at);
          out.push({ type: 'math', attrs: { source }, children: [] });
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
    return linkNode(href, false, children(), this.source, at, true);
  }

  /** The text of a tag that holds text only: a formula or code. */
  private raw(element: Element, what: string): string {
    const tag = element.children.find(child => !isText(child)) as Element | undefined;
    if (tag) this.fail(`<${element.tag}> holds ${what} as text, without tags such as <${tag.tag}>.`, tag.at);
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
    return { rest: element.children.filter(child => !cites.includes(child as Element)), credit: cites[0] ? this.inline(cites[0].children, 'cite') : [] };
  }

  private code(element: Element): Block {
    const { attrs, at } = element;
    let language = attrs.get('language') ?? '';
    const inner = element.children.filter(child => !blank(child));
    let text: string;
    const only = inner.length === 1 && !isText(inner[0]!) && inner[0].tag === 'code' ? inner[0] : null;
    if (only) {
      // <pre><code class="language-x"> is one block of code in that language.
      const named = only.attrs.get('class');
      if (named !== undefined) {
        const found = /^language-([A-Za-z0-9_+#.-]{1,32})$/.exec(named);
        if (!found) this.fail('The class of <code> in <pre> is language-x, with a word of up to 32 letters, digits or _ + # . -', only.at);
        if (attrs.has('language')) this.fail('Name the language once: <pre><code class="language-x">.', at);
        language = found[1]!;
      }
      text = this.raw(only, 'code');
    } else {
      text = this.raw(element, 'code');
    }
    if (!/^[A-Za-z0-9_+#.-]{0,32}$/.test(language)) this.fail('The language of a code block is a word of up to 32 letters, digits or _ + # . -', at);
    // As in HTML, a line break right after <pre> is not part of the code; nor, as a browser shows it, one right before its end.
    return { t: 'code', text: text.replace(/^\n/, '').replace(/\n$/, ''), language };
  }

  private list(element: Element): Block {
    const { tag, attrs, at } = element;
    if (attrs.has('reversed')) this.fail('A list counting down (reversed) is not written by this build: number it with start and type.', at);
    const type = attrs.get('type') ?? '1';
    if (!['1', 'a', 'A', 'i', 'I'].includes(type)) this.fail('<ol type> is 1, a, A, i or I.', at);
    const ordered = tag === 'ol' ? type as ListType : null;
    const items: ListItem[] = [];
    for (const child of element.children) {
      if (blank(child)) continue;
      if (isText(child) || child.tag !== 'li') this.fail(`A list holds <li> items only; ${isText(child) ? 'text' : `<${child.tag}>`} goes inside one.`, child.at);
      if (child.attrs.has('value') || child.attrs.has('type')) this.fail('An item numbered on its own (<li value> or <li type>) is not written by this build: number the list with <ol start> and <ol type>.', child.at);
      const first = child.children.findIndex(inner => !blank(inner));
      const box = child.children[first];
      let checked: boolean | undefined;
      let rest = child.children;
      if (box && !isText(box) && box.tag === 'input') {
        if (box.attrs.get('type') !== 'checkbox') this.fail('An <input> of a list item is type="checkbox", ticked with checked.', box.at);
        checked = box.attrs.has('checked');
        rest = child.children.slice(first + 1);
      }
      items.push({ blocks: this.flow(rest, child.at), ...(checked !== undefined ? { checked } : {}) });
    }
    if (items.length === 0) this.fail(`<${tag}> holds at least one <li>.`, at);
    const start = attrs.get('start');
    return this.at(at, () => listOf(ordered, start === undefined ? undefined : /^-?\d{1,10}$/.test(start) ? Number(start) : start, items, key => (key ? `<${tag} ${key}>` : `<${tag}>`)));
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
    if (src === undefined) this.fail(`<${tag}> needs src="as_...", the ID tg-mcp upload printed for the staged file.`, at);
    if (!ASSET_ID.test(src)) {
      this.fail(/^https?:/i.test(src) ? 'A file of a rich message is staged first with tg-mcp upload and named by its ID (src="as_..."); the gateway fetches nothing from the web.'
        : /^tg:/i.test(src) ? 'A file of a rich message is staged first with tg-mcp upload and named by its ID (src="as_..."); files already in Telegram are not reused by this build.'
          : 'src is the ID tg-mcp upload printed for the staged file, such as as_1a2b3c4d5e6f.', at);
    }
    if (!element.children.every(blank)) this.fail(`<${tag}> holds nothing: its caption goes in <figcaption>, inside a <figure> with it.`, at);
    if (attrs.has('alt')) this.fail('alt names the glyph of a custom emoji (<img src="tg://emoji?id=..." alt="🙂">). The caption of a picture goes in <figcaption>, inside a <figure> with it.', at);
    const as = attrs.get('as');
    const kinds = tag === 'tg-document' ? null : FILE_KINDS[tag as FileTag['tag']];
    if (as !== undefined && !kinds!.includes(as as RichFileKind)) this.fail(`<${tag} as> is ${kinds!.map(kind => `"${kind}"`).join(' or ')}.`, at);
    const block: FileBlock = { t: 'file', media: src, as: tag === 'tg-document' ? 'document' : (as ?? null) as RichFileKind | null, caption, credit, spoiler: attrs.has('tg-spoiler') };
    if (block.as === null) this.tags.set(block, { tag: tag as FileTag['tag'], kinds: kinds! });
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
          row(inner);
        }
      } else {
        refuse(child.at);
      }
    }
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
 * The blocks of a rich message written in HTML, and the files whose tag leaves their presentation to their content: an <img> is a
 * photo, a <video> a video or GIF and an <audio> music or a voice message, as the file is; preparation checks that it is.
 */
export function parseRichHtml(source: string): { blocks: Block[]; tags: Map<FileBlock, FileTag> } {
  const builder = new Builder(source);
  const blocks = builder.flow(tree(source), 0);
  return { blocks, tags: builder.tags };
}
