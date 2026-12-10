import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { describe, expect, it } from 'vitest';
import { GatewayError } from '../../core/errors.js';
import { compileMarkup } from '../sendMarkup.js';
import { blockJson, parseRichMarkdown, renderRich, richDocument } from '../richMarkdown.js';
import { canonicalText, comparable, galleryFiles, inputRichMessage, keptMapSize, richFiles, listNumber, listValueOf, readRich, richDifferences, richLimitProblem, richLimits, richStats, richTexts, stableJson, type Block, type Inline, type RichDoc } from '../richMessage.js';

/** Every block of the grammar, as a model writes it. */
const DOCUMENT = [
  '# Release 1.2',
  '',
  'Intro with **bold**, ==marked==, H~2~O, x^2^, $E=mc^2$ and [the notes](#notes).',
  'Second line, @someone and #tag, mail [us](mailto:a@example.org), [call](tel:+15550100).',
  '',
  '## Changes {#changes}',
  '',
  '- [x] Faster sync',
  '- [ ] Dark theme',
  '  - nested item',
  '- plain',
  '',
  '3. third',
  '4. fourth',
  '',
  '> [!collapsed]',
  '> A quoted **line**',
  '>',
  '> second paragraph',
  '',
  '::: quote | Ann Lee',
  'Quoted words.',
  ':::',
  '',
  '::: details open | More',
  'Hidden text.',
  ':::',
  '',
  '::: pullquote | Credit',
  'Big words.',
  ':::',
  '',
  '```ts',
  'const x = 1;',
  '```',
  '',
  '$$',
  '\\int_0^1 x\\,dx',
  '$$',
  '',
  '---',
  '',
  '{#notes}',
  '',
  '| Platform | Size |',
  '|:--|--:|',
  '| macOS | 41 MB |',
  '',
  '::: table bordered striped | Sizes',
  '| A | B |',
  '|---|---|',
  '| 1 | 2 |',
  ':::',
  '',
  '::: json',
  '{"type":"table","rows":[[{"text":"wide","colspan":2}],["a","b"]]}',
  ':::',
  '',
  '::: footer',
  'Fine print.',
  ':::',
].join('\n');

const anyUser = (id: string): Api.TypeInputUser => new Api.InputUser({ userId: bigInt(id), accessHash: bigInt(7) });
/** What Telegram returns for a rich message it took: the same blocks. */
const echoed = (doc: RichDoc, extra: Partial<{ rtl: boolean; part: boolean }> = {}) =>
  new Api.RichMessage({ rtl: doc.rtl || undefined, ...extra, blocks: inputRichMessage(doc, anyUser).blocks, photos: [], documents: [] });
const problem = (run: () => unknown): string => {
  try { run(); } catch (err) { if (err instanceof GatewayError) return err.message; throw err; }
  throw new Error('no error');
};

describe('rich Markdown', () => {
  it('reads every block of the grammar', () => {
    const blocks = richDocument({ markdown: DOCUMENT }).blocks;
    expect(blocks.map(block => block.t)).toEqual(['heading', 'paragraph', 'heading', 'list', 'list', 'quote', 'quote', 'details', 'pullquote', 'code', 'math', 'divider',
      'anchor', 'table', 'table', 'table', 'footer']);
    expect(blocks[1]).toMatchObject({ text: expect.arrayContaining([{ t: 'mark', c: [{ t: 'text', v: 'marked' }] }, { t: 'sub', c: [{ t: 'text', v: '2' }] },
      { t: 'sup', c: [{ t: 'text', v: '2' }] }, { t: 'math', src: 'E=mc^2' }, { t: 'link', url: '#notes', c: [{ t: 'text', v: 'the notes' }] },
      { t: 'email', email: 'a@example.org', c: [{ t: 'text', v: 'us' }] }, { t: 'phone', phone: '+15550100', c: [{ t: 'text', v: 'call' }] }]) });
    // The line break of a paragraph stays; mentions and hashtags are plain words that Telegram links itself.
    expect(JSON.stringify(blocks[1])).toContain('.\\nSecond line, @someone and #tag, mail ');
    expect(blocks[2]).toEqual({ t: 'heading', level: 2, text: [{ t: 'text', v: 'Changes ' }, { t: 'anchor', name: 'changes', c: [] }] });
    // A space inside ~sub~ or ^sup^ is written \ , as Pandoc writes it, and the preview writes it so.
    const spaced = parseRichMarkdown('salt ~in\\ water~, x^n\\ +\\ 1^ and ~[a\\ b](https://example.org)~ ~[c\\ d]{#n}~, but ~not this~');
    expect(spaced).toEqual([{ t: 'paragraph', text: [{ t: 'text', v: 'salt ' }, { t: 'sub', c: [{ t: 'text', v: 'in water' }] }, { t: 'text', v: ', x' },
      { t: 'sup', c: [{ t: 'text', v: 'n + 1' }] }, { t: 'text', v: ' and ' }, { t: 'sub', c: [{ t: 'link', url: 'https://example.org', c: [{ t: 'text', v: 'a b' }] }] },
      { t: 'text', v: ' ' }, { t: 'sub', c: [{ t: 'anchor', name: 'n', c: [{ t: 'text', v: 'c d' }] }] }, { t: 'text', v: ', but ~not this~' }] }]);
    expect(renderRich({ blocks: spaced })).toBe('salt ~in\\ water~, x^n\\ +\\ 1^ and ~[a\\ b](https://example.org)~ ~[c\\ d]{#n}~, but \\~not this\\~');
    // Elsewhere a backslash before a space stays as written.
    expect(parseRichMarkdown('a\\ b')).toEqual([{ t: 'paragraph', text: [{ t: 'text', v: 'a\\ b' }] }]);
    const list = blocks[3] as Extract<Block, { t: 'list' }>;
    expect(list.items.map(item => item.checked)).toEqual([true, false, undefined]);
    expect(list.items[1]!.blocks.map(block => block.t)).toEqual(['paragraph', 'list']);
    expect(blocks[4]).toMatchObject({ t: 'list', ordered: '1', start: 3 });
    expect(blocks[5]).toMatchObject({ t: 'quote', collapsed: true, credit: [], blocks: [{ t: 'paragraph' }, { t: 'paragraph' }] });
    expect(blocks[6]).toMatchObject({ t: 'quote', collapsed: false, credit: [{ t: 'text', v: 'Ann Lee' }] });
    expect(blocks[7]).toMatchObject({ t: 'details', open: true, title: [{ t: 'text', v: 'More' }] });
    expect(blocks[9]).toEqual({ t: 'code', text: 'const x = 1;', language: 'ts' });
    expect(blocks[10]).toEqual({ t: 'math', src: '\\int_0^1 x\\,dx' });
    expect((blocks[13] as Extract<Block, { t: 'table' }>).rows.map(row => row.map(cell => [cell.header, cell.align]))).toEqual([[[true, 'left'], [true, 'right']], [[false, 'left'], [false, 'right']]]);
    expect(blocks[14]).toMatchObject({ bordered: true, striped: true, compact: false, caption: [{ t: 'text', v: 'Sizes' }] });
    expect((blocks[15] as Extract<Block, { t: 'table' }>).rows[0]![0]).toMatchObject({ colspan: 2, header: false });
  });

  it('renders a document as Markdown that reads back as the same blocks, and states in JSON what Markdown cannot', () => {
    const doc = richDocument({ markdown: DOCUMENT });
    const shown = renderRich(doc);
    expect(stableJson(parseRichMarkdown(shown))).toBe(stableJson(doc.blocks));
    expect(shown).toContain('| Platform | Size |\n| --- | ---: |\n| macOS | 41 MB |');
    // A cell spanning two columns has no Markdown: that table is shown as JSON, plain cells as their words.
    expect(shown).toContain('::: json\n{"type":"table","rows":[[{"text":"wide","colspan":2}],["a","b"]]}\n:::');
  });

  it('makes one document of JSON blocks and of the Markdown that says the same', () => {
    const markdown = richDocument({ markdown: '## Plan\n\n- [x] **one**\n- two\n\n| a | b |\n|---|:-:|\n| 1 | 2 |' });
    const json = richDocument({ blocks: [{ type: 'heading', level: 2, text: 'Plan' }, { type: 'list', items: [{ text: '**one**', checked: true }, 'two'] },
      { type: 'table', rows: [[{ text: 'a', header: true }, { text: 'b', header: true, align: 'center' }], ['1', { text: '2', align: 'center' }]] }] });
    expect(stableJson(json)).toBe(stableJson(markdown));
    // The fallback of a block writes items and cells in the short form a model writes them.
    expect(blockJson(json.blocks[1]!)).toEqual({ type: 'list', items: [{ text: '**one**', checked: true }, 'two'] });
  });

  it('escapes words that would read as markup, so they read back as the same words', () => {
    const tricky = ['*not bold*', '1. not a list', '# not a heading', '> not a quote', '::: not a directive', 'a | b', '$5 and $6', '==not marked==', 'H~2~O', 'x^2^',
      '{#not}', '[not](a link)', 'back\\slash', '- not an item', '---', 'https://example.org/a_b_c', '`tick`', '||not hidden||',
      // A backslash ends a web address, so the escapes after it read back as the marks they escape.
      'https://example.org/\\_x', 'see https://example.org/a\\*b', 'https://example.org/\\\\'];
    for (const words of tricky) {
      const blocks: Block[] = [{ t: 'paragraph', text: [{ t: 'text', v: words }] }, { t: 'heading', level: 3, text: [{ t: 'b', c: [{ t: 'text', v: words }] }] }];
      const shown = renderRich({ blocks });
      expect(stableJson(parseRichMarkdown(shown)), `${words} as ${shown}`).toBe(stableJson(blocks));
      expect(richTexts(parseRichMarkdown(shown)), shown).toEqual([words, words]);
    }
  });

  it('escapes words by the markup right before and after them', () => {
    // A ! before a link, = beside ==, { before a # Telegram found, an address that would run into the markup after it, and an
    // address cut before its last punctuation whose start holds markers.
    for (const markdown of ['Wow\\![docs](https://b.org)', 'a\\===b==', '==b==\\=c', 'https://e.org/a\\*a^2^', 'https://x.org\\/a[t](https://u.org)', 'https://x.org/a\\.*b*',
      'a\\~\\~b\\/c~~s~~', '**src/a_b.ts**x', 'see https://x.org/a\\).[t](https://u.org)',
      // Words whose escape would end an address before them early, inside a label or a style, and a path before markup it does not
      // run into, are written as they are.
      '[**https://a.org/x**src/b`z`](https://u.org)', '[**https://a.org/x**Wow![t]{#n}](https://u.org)', 'H~**https://a.org/x**a/b`z`~', '[==ps://===](#p)',
      '[||ps://||s/$2$](tg://5)', 'see src/a.ts.**b**']) {
      const doc = richDocument({ markdown });
      expect(renderRich(doc), markdown).toBe(markdown);
      expect(stableJson(parseRichMarkdown(markdown))).toBe(stableJson(doc.blocks));
    }
    const found = (before: string, kind: 'hashtag' | 'url', words: string, after: Inline[]): RichDoc => ({ v: 1, rtl: false, autolink: true,
      blocks: [{ t: 'paragraph', text: [{ t: 'text', v: before }, { t: 'auto', kind, c: [{ t: 'text', v: words }] }, ...after] }] });
    expect(renderRich(found('{', 'hashtag', '#tag', [{ t: 'text', v: '}' }]), true)).toBe('\\{#tag}');
    expect(renderRich(found('', 'url', 'https://x.org/a', [{ t: 'link', url: 'https://u.org/', c: [{ t: 'text', v: 't' }] }]), true)).toBe('https://x.org\\/a[t](https://u.org/)');
  });

  it('writes each block in the first way of escaping that reads back as the block, from the plainest', () => {
    // A path before a style it does not run into keeps its underscore, italic between bold and a sign keeps its stars, and so does
    // italic beside underline; a bracket after an address in a label is escaped by the bracket that ends the label. An address cut
    // before markup keeps italic as the pieces beside it choose, and a path that began before markup, a~~a/b, is cut too.
    for (const markdown of ['src/a_b~~!~~', '***a*!**', '__a__*\\**', '__a/b__*\\**', '[https://x.org/a\\[](https://u.org/)', 'https://x.org\\/a**-*b***', '**~~a~~a\\/b**',
      'Docs: https://example.org/a\\.[more](https://b.org) and src/c.ts**d**', '**___init___**', '***__!__**[word](#top)__init__*']) {
      expect(renderRich(richDocument({ markdown })), markdown).toBe(markdown);
    }
    // The character right before an italic run is the last one written before it.
    expect(renderRich(richDocument({ markdown: '**a|__]b_**' }))).toBe('**a\\|\\__\\]b_**');
    // JSON is written the same way: a leading space, which only JSON keeps, before an address that would run into the strike after it.
    expect(renderRich(richDocument({ blocks: [{ type: 'paragraph', text: ' a~~x.org\\/q~~' }] }))).toBe('::: json\n{"type":"paragraph","text":" a~~x.org\\\\/q~~"}\n:::');
    // Read from Telegram: marked words that end in an address, and a quote with a photo, whose other blocks are checked one by one.
    const words = (v: string): Inline => ({ t: 'text', v });
    expect(renderRich({ blocks: [{ t: 'paragraph', text: [{ t: 'mark', c: [words('https://x.org/a.')] }] }] }, true)).toBe('==https://x.org/a\\.==');
    expect(renderRich({ blocks: [{ t: 'quote', blocks: [{ t: 'paragraph', text: [words(' a')] }, { t: 'media', what: 'photo', caption: [], credit: [] }], credit: [], collapsed: false }] }, true))
      .toBe('> ::: json\n> {"type":"paragraph","text":" a"}\n> :::\n>\n> [photo]');
    // Words a reading cannot check in their place, such as a caption or a button label, are written in the first way that reads back
    // as a paragraph of them; words beside what Markdown cannot state, in the way that reads back most often.
    const boldItalic = (v: string): Inline[] => [{ t: 'b', c: [{ t: 'i', c: [words(v)] }] }];
    const caption = parseRichMarkdown('[**https://a.org/x**src/b`z`](https://u.org) **~~a~~a\\/b**')[0]!;
    const pieces = caption.t === 'paragraph' ? caption.text : [];
    const path = parseRichMarkdown('see src/c.ts**d**')[0]!;
    const unchecked: Pick<RichDoc, 'blocks'> = { blocks: [{ t: 'media', what: 'photo', caption: pieces, credit: path.t === 'paragraph' ? path.text : [] },
      { t: 'buttons', align: null, buttons: [{ t: 'button', kind: 'other', value: 'callback', style: null, c: boldItalic('Yes') }] },
      { t: 'paragraph', text: [...boldItalic('word'), words(' '), ...pieces, words(' '), { t: 'other', what: 'thing', c: [words('x')] }] }] };
    const shown = '[photo: [**https://a.org\\/x**src\\/b`z`](https://u.org/) **~~a~~a\\/b** (see src/c.ts**d**)]\n\n::: buttons\n[callback button: **_Yes_**]\n:::\n\n'
      + '**_word_** [**https://a.org\\/x**src\\/b`z`](https://u.org/) **~~a~~a\\/b** [thing: x]';
    // A caption is written as a paragraph, so that its lines do not read as other blocks; with a credit, parentheses are escaped.
    const photo = (caption: Inline[], credit: Inline[] = []): Block => ({ t: 'media', what: 'photo', caption, credit });
    expect(renderRich({ blocks: [photo([words('Steps\n- one\n:::')]), photo([words('a (b')], [words('c)')]), photo([words('a')], [words('b (c)')]), photo([words('(x)')]),
      photo((parseRichMarkdown('**___init___**')[0] as { text: Inline[] }).text)] }, true))
      .toBe('[photo: Steps\n\\- one\n\\:::]\n\n[photo: a \\(b (c\\))]\n\n[photo: a (b \\(c\\))]\n\n[photo: (x)]\n\n[photo: **___init___**]');
    expect(renderRich(unchecked, true)).toBe(shown);
    // A preview refused inside one way of escaping leaves the way of unchecked words as it was.
    const second = (text: Inline[]): Block => ({ t: 'list', ordered: null, start: 1, items: [{ blocks: [{ t: 'paragraph', text }] }] });
    const refused = { blocks: [{ t: 'quote', credit: [], collapsed: false, blocks: [second([words('a')]), second([words('A'), { t: 'i', c: [words('x')] }, { t: 'b', c: [words('y')] }])] }] } satisfies Pick<RichDoc, 'blocks'>;
    expect(() => renderRich(refused)).toThrow(/cannot be shown exactly/);
    expect(renderRich(unchecked, true)).toBe(shown);
  });

  it('joins neighbouring runs of one style along their seam, and leaves the text it was given as it was', () => {
    const run = (t: 'b' | 'i', ...c: Inline[]): Inline => ({ t, c });
    const words = (v: string): Inline => ({ t: 'text', v });
    const text = [run('b', run('i', words('a'))), run('b', run('i', words('b')), words('c')), run('b', words('d'))];
    const given = JSON.stringify(text);
    expect(canonicalText(text)).toEqual([run('b', run('i', words('ab')), words('cd'))]);
    expect(JSON.stringify(text)).toBe(given);
  });

  it('ends a web address at a backslash, so a marker after it can be escaped', () => {
    expect(parseRichMarkdown('see https://example.org/a\\*b')).toEqual([{ t: 'paragraph', text: [{ t: 'text', v: 'see https://example.org/a*b' }] }]);
    // A classic text keeps the backslash inside the address, as it did.
    expect(compileMarkup('see https://example.org/a\\*b', 'markdown').text).toBe('see https://example.org/a\\*b');
    // An address that ends its words in punctuation right before a link or a style is shown with that punctuation escaped, so the
    // address does not take in the markup after it; at the end of a paragraph nothing is escaped.
    for (const [markdown, shown] of [['Docs: https://example.org/a\\.[more](https://b.org)', 'Docs: https://example.org/a\\.[more](https://b.org)'],
      ['https://example.org/a\\.**b**', 'https://example.org/a\\.**b**'], ['see https://example.org/a.', 'see https://example.org/a.']]) {
      const doc = richDocument({ markdown });
      expect(renderRich(doc), markdown).toBe(shown);
      expect(stableJson(parseRichMarkdown(shown))).toBe(stableJson(doc.blocks));
    }
  });

  it('names the line and column of a mistake', () => {
    expect(problem(() => parseRichMarkdown('Intro\n\n```ts\ncode'))).toBe('Markup error at line 3, column 1: This code block is never closed. End it with a line containing only ```.');
    expect(problem(() => parseRichMarkdown('::: details\nx\n:::'))).toMatch(/^Markup error at line 1, column 1: ::: details needs a title after "\|"/);
    expect(problem(() => parseRichMarkdown('::: nope\n:::'))).toBe('Markup error at line 1, column 1: Unknown directive ::: nope. Known: details, quote, pullquote, footer, table, collage, slideshow, buttons, json.');
    expect(problem(() => parseRichMarkdown('::: quote shut | X\ny\n:::'))).toContain('::: quote takes the flags collapsed before "|", not "shut".');
    expect(problem(() => parseRichMarkdown('| a |\n|---|\n| 1 | 2 |'))).toBe('Markup error at line 3, column 1: This row has 2 cells; the header of the table has 1.');
    expect(problem(() => parseRichMarkdown('Look ![x](https://example.org/a.png)'))).toBe('Markup error at line 1, column 6: A file of a rich message stands on a line of its own: ![caption](as_...) or ![caption](https://...), not inside other words.');
    expect(problem(() => parseRichMarkdown('Look ![x](as_0123456789ab) here'))).toBe('Markup error at line 1, column 6: A file of a rich message stands on a line of its own: ![caption](as_...) or ![caption](https://...), not inside other words.');
    expect(problem(() => parseRichMarkdown('Look ![x](picture.png)'))).toMatch(/^Markup error at line 1, column 6: An image of a rich message is a file on a line of its own: !\[caption\]\(as_\.\.\.\) with the ID tg-mcp upload printed, or !\[caption\]\(https:\/\/\.\.\.\) of a file the gateway downloads\./);
    expect(problem(() => parseRichMarkdown('# ![x](as_0123456789ab)'))).toMatch(/^Markup error at line 1, column 3: A file of a rich message stands on a line of its own/);
    expect(problem(() => parseRichMarkdown('one\ntwo {#bad name}'))).toMatch(/^Markup error at line 2, column 5: An anchor is \{#name\}/);
    expect(problem(() => richDocument({ markdown: '\n\n' }))).toBe('A rich message needs at least one block: write its Markdown or HTML in content.');
  });

  it('names the path of a mistake in JSON blocks', () => {
    expect(problem(() => richDocument({ blocks: [{ type: 'list', items: [] }] }))).toBe('request_json.rich.blocks.0.items is an array of at least one item.');
    expect(problem(() => richDocument({ blocks: [{ type: 'paragraph', text: 'x', style: 'y' }] }))).toBe('request_json.rich.blocks.0 has no key "style". Its keys: type, text.');
    expect(problem(() => richDocument({ blocks: [{ type: 'image' }] }))).toMatch(/^request_json\.rich\.blocks\.0\.type is one of heading, paragraph, /);
    expect(problem(() => richDocument({ blocks: [{ type: 'quote', blocks: [{ type: 'table', rows: [['a', { text: 'b', align: 'up' }]] }] }] })))
      .toBe('request_json.rich.blocks.0.blocks.0.rows.0.1.align is "left", "center" or "right".');
    expect(problem(() => richDocument({ blocks: [{ type: 'paragraph', text: 'see [x](ftp://a)' }] }))).toMatch(/^request_json\.rich\.blocks\.0\.text: Markup error at line 1, column 5/);
    expect(problem(() => parseRichMarkdown('::: json\n{"type":"heading","level":9,"text":"x"}\n:::'))).toBe('Markup error at line 1, column 1: json.0.level is a whole number from 1 to 6.');
  });

  it('refuses nesting deeper than it reads, at the place where it goes too deep', () => {
    const quotes = (levels: number) => '> '.repeat(levels) + 'x';
    expect(parseRichMarkdown(quotes(63))).toHaveLength(1);
    expect(problem(() => parseRichMarkdown(quotes(64)))).toBe('Markup error at line 1, column 129: Blocks are nested more than 64 levels deep here.');
    expect(problem(() => parseRichMarkdown('- '.repeat(5000) + 'x'))).toBe('Markup error at line 1, column 129: Blocks are nested more than 64 levels deep here.');
    let nested: unknown = { type: 'paragraph', text: 'x' };
    for (let level = 1; level < 64; level++) nested = { type: 'quote', blocks: [nested] };
    expect(richDocument({ blocks: [nested] }).blocks).toHaveLength(1);
    expect(problem(() => richDocument({ blocks: [{ type: 'details', title: 't', blocks: [nested] }] }))).toMatch(/^request_json\.rich\.blocks\.0(\.blocks\.0)+\.blocks: Blocks are nested more than 64 levels deep here\.$/);
    // A list item of words holds its paragraph as deep as an item of blocks would.
    const lists = (levels: number, item: unknown) => {
      let list: unknown = { type: 'list', items: [item] };
      for (let level = 1; level < levels; level++) list = { type: 'list', items: [{ blocks: [list] }] };
      return () => richDocument({ blocks: [list] });
    };
    for (const item of ['x', { text: 'x' }, { blocks: [{ type: 'paragraph', text: 'x' }] }]) {
      expect(lists(63, item)().blocks).toHaveLength(1);
      expect(problem(lists(64, item))).toMatch(/^request_json\.rich\.blocks\.0(\.items\.0\.blocks\.0)+\.items\.0(\.blocks)?: Blocks are nested more than 64 levels deep here\.$/);
    }
    // ::: json counts the levels around it.
    const around = (levels: number, json: unknown) => '::: quote\n'.repeat(levels) + `::: json\n${JSON.stringify(json)}\n:::\n` + ':::\n'.repeat(levels);
    const inner = (nested as { blocks: unknown[] }).blocks[0];
    expect(parseRichMarkdown(around(1, inner))).toHaveLength(1);
    expect(problem(() => parseRichMarkdown(around(2, inner)))).toMatch(/^Markup error at line 3, column 1: json\.0(\.blocks\.0)+\.blocks: Blocks are nested more than 64 levels deep here\.$/);
    const links = (levels: number) => '['.repeat(levels) + 'x' + '](https://example.org)'.repeat(levels);
    expect(parseRichMarkdown(links(64))).toHaveLength(1);
    expect(problem(() => parseRichMarkdown(links(65)))).toBe('Markup error at line 1, column 66: Links and marks are nested more than 64 levels deep here.');
    expect(problem(() => compileMarkup(links(65), 'markdown'))).toContain('Links and marks are nested more than 64 levels deep here.');
    // Marks nest as deep as links do; the place named is the opening marker of the run that goes too deep.
    const italic = (levels: number) => '*a '.repeat(levels) + 'a* '.repeat(levels);
    expect(parseRichMarkdown(italic(64))).toHaveLength(1);
    expect(problem(() => parseRichMarkdown(italic(65)))).toBe('Markup error at line 1, column 1: Links and marks are nested more than 64 levels deep here.');
    expect(problem(() => parseRichMarkdown(italic(20000)))).toMatch(/Links and marks are nested more than 64 levels deep here\.$/);
    const mixed = '[**a '.repeat(33) + 'x' + ' b**](https://example.org)'.repeat(33);
    expect(problem(() => parseRichMarkdown(mixed))).toMatch(/Links and marks are nested more than 64 levels deep here\.$/);
    // A classic message caps links only, as it always did: its marks of one kind join into one range.
    expect(compileMarkup(italic(100), 'markdown').spans).toHaveLength(1);
  });

  it('reads the longest inputs in time that grows with their length', () => {
    const n = 131_072;
    const wide = { blocks: [{ type: 'table', rows: [Array(4000).fill({ text: 'a', colspan: 1000, rowspan: 1000 }), ...Array<string[]>(400).fill(['b'])] }] };
    const inputs = [() => parseRichMarkdown('['.repeat(n)), () => parseRichMarkdown('# a' + ' '.repeat(n) + 'b'), () => parseRichMarkdown('$$' + 'x'.repeat(n)),
      () => compileMarkup('a.'.repeat(n / 2), 'markdown'), () => compileMarkup('[a](' + '('.repeat(n), 'markdown'),
      // A path that runs past the end of a ~sub~ span, and many small spans after a "](" and a ")".
      () => parseRichMarkdown('~' + 'a/'.repeat(n / 2 - 2) + 'a~b'), () => renderRich(richDocument({ markdown: '](a) ' + 'H~2~O '.repeat(n / 6 - 1) })),
      () => richStats(richDocument(wide).blocks),
      // Neighbouring runs of one style that do not join inside: italic runs of words and code, written and read.
      () => richDocument({ blocks: [{ type: 'paragraph', text: '*a`x`*_b`y`_'.repeat(n / 12) }] }),
      () => renderRich(readRich(new Api.RichMessage({ blocks: [new Api.PageBlockParagraph({ text: new Api.TextConcat({ texts: Array.from({ length: n / 8 }, () =>
        new Api.TextItalic({ text: new Api.TextConcat({ texts: [new Api.TextPlain({ text: 'a' }), new Api.TextFixed({ text: new Api.TextPlain({ text: 'x' }) })] }) })) }) })], photos: [], documents: [] }))!.doc, true),
      // A post of 63 lists nested in each other around a paragraph of 16,000 lines: each block is checked once, not at each level.
      () => {
        let block: Api.TypePageBlock = new Api.PageBlockParagraph({ text: new Api.TextPlain({ text: Array<string>(16_000).fill('a').join('\n') }) });
        for (let level = 0; level < 63; level++) block = new Api.PageBlockList({ items: [new Api.PageListItemBlocks({ blocks: [block] })] });
        return renderRich(readRich(new Api.RichMessage({ blocks: [block], photos: [], documents: [] }))!.doc, true);
      },
      // The same with a paragraph of 8,000 lines that every way of escaping writes differently and none reads back: each way, then
      // the leaves, then JSON, each once for the whole post.
      () => {
        let block: Block = parseRichMarkdown(`**_https://x.org/a_* \\=***\na~~x.org\\/q~~\n${Array<string>(8_000).fill('a').join('\n')}`)[0]!;
        for (let level = 0; level < 63; level++) block = { t: 'list', ordered: null, start: 1, items: [{ blocks: [block] }] };
        return renderRich({ blocks: [block] }, true);
      }];
    for (const [index, read] of inputs.entries()) {
      const started = performance.now();
      try { read(); } catch { /* a refusal is an answer as well */ }
      // Scans that went back over the input took tens of seconds here; scans that go forward once take milliseconds.
      expect(performance.now() - started, `input ${index}`).toBeLessThan(3000);
    }
  });

  it('numbers a list only as far as its numerals go', () => {
    expect([listNumber(3999, 'I'), listNumber(4000, 'I'), listNumber(28, 'a'), listNumber(28, 'A'), listNumber(0, 'a'), listNumber(-1, 'i'), listNumber(7, '1')])
      .toEqual(['MMMCMXCIX', '4000', 'ab', 'AB', '0', '-1', '7']);
    expect(problem(() => richDocument({ blocks: [{ type: 'list', ordered: 'I', start: 3998, items: ['a', 'b', 'c'] }] })))
      .toBe('request_json.rich.blocks.0: Roman numerals go up to 3999, and item 3 would count to 4000. Lower "start", or number it with "1".');
    expect(richDocument({ blocks: [{ type: 'list', ordered: 'i', start: 3998, items: ['a', 'b'] }] }).blocks).toHaveLength(1);
    expect(problem(() => richDocument({ blocks: [{ type: 'list', ordered: 'a', start: 0, items: ['a'] }] }))).toBe('request_json.rich.blocks.0.start is a whole number from 1 to 999999999.');
    expect(richDocument({ blocks: [{ type: 'list', ordered: true, start: 0, items: ['a'] }] }).blocks).toHaveLength(1);
    // A number read from a post is written in digits beyond the numerals, so it stays short.
    const items = Array.from({ length: 50 }, (_, index) => new Api.PageListOrderedItemBlocks({ num: String(2_000_000_000 + index), value: 2_000_000_000 + index, type: 'I',
      blocks: [new Api.PageBlockParagraph({ text: new Api.TextPlain({ text: 'y' }) })] }));
    const read = readRich(new Api.RichMessage({ blocks: [new Api.PageBlockOrderedList({ items })], photos: [], documents: [] }))!;
    expect((read.doc.blocks[0] as Extract<Block, { t: 'list' }>).items.every(item => item.label === undefined)).toBe(true);
    expect(renderRich(read.doc, true).length).toBeLessThan(2000);
  });

  it('shows a list that follows a list of its kind as JSON, so the preview reads back as the document', () => {
    const doc = richDocument({ blocks: [{ type: 'list', items: ['a'] }, { type: 'list', items: ['b'] }, { type: 'list', ordered: true, items: ['c'] },
      { type: 'list', ordered: true, start: 5, items: ['d'] }, { type: 'paragraph', text: 'p' }, { type: 'list', items: ['e'] }] });
    const markdown = renderRich(doc);
    expect(markdown).toBe('- a\n\n::: json\n{"type":"list","items":["b"]}\n:::\n\n1. c\n\n::: json\n{"type":"list","ordered":true,"start":5,"items":["d"]}\n:::\n\np\n\n- e');
    expect(stableJson(parseRichMarkdown(markdown))).toBe(stableJson(doc.blocks));
    const quoted = richDocument({ blocks: [{ type: 'quote', blocks: [{ type: 'list', items: ['a'] }, { type: 'list', items: ['b'] }] }] });
    expect(stableJson(parseRichMarkdown(renderRich(quoted)))).toBe(stableJson(quoted.blocks));
  });

  it('writes italic beside or around stars with underscores, so it reads back', () => {
    for (const markdown of ['**bold**_italic_', '_italic_**bold**', '_*twice*_', 'a ***both*** b', '~~s~~ *i*']) {
      const doc = richDocument({ markdown });
      expect(stableJson(parseRichMarkdown(renderRich(doc))), markdown).toBe(stableJson(doc.blocks));
    }
    expect(renderRich(richDocument({ markdown: '**bold**_italic_ and *plain*' }))).toBe('**bold**_italic_ and *plain*');
    // Italic that fills bold is written with underscores too, wherever the bold stands.
    for (const markdown of ['**_word_**', '**_Important:_** read this', '## **_Title_**', '- **_item_**', '[**_x_**](https://u.org)', '| h |\n| --- |\n| **_a_** |', '**_a_x**']) {
      const doc = richDocument({ markdown });
      expect(stableJson(parseRichMarkdown(renderRich(doc))), markdown).toBe(stableJson(doc.blocks));
      expect(stableJson(parseRichMarkdown(renderRich(doc, true))), markdown).toBe(stableJson(comparable(doc.blocks)));
    }
    expect(renderRich(richDocument({ markdown: '- **_item_**' }))).toBe('- **_item_**');
  });

  it('takes in JSON the empty quotes, details and list items and the texts of only an anchor that Markdown takes', () => {
    const markdown = richDocument({ markdown: '>\n\n::: details | T\n:::\n\n- [ ]\n\n# {#top}' });
    const json = richDocument({ blocks: [{ type: 'quote', blocks: [] }, { type: 'details', title: 'T', blocks: [] }, { type: 'list', items: [{ blocks: [], checked: false }] },
      { type: 'heading', level: 1, text: '{#top}' }] });
    expect(stableJson(json.blocks)).toBe(stableJson(markdown.blocks));
    // An empty list that follows a list of its kind is stated in JSON, which now reads back.
    const lists = richDocument({ blocks: [{ type: 'list', items: ['a'] }, { type: 'list', items: [{ blocks: [] }] }] });
    expect(stableJson(parseRichMarkdown(renderRich(lists)))).toBe(stableJson(lists.blocks));
    expect(problem(() => richDocument({ blocks: [] }))).toBe('request_json.rich.blocks holds at least one block.');
    expect(problem(() => parseRichMarkdown('::: json\n[]\n:::'))).toBe('Markup error at line 1, column 1: json holds at least one block.');
  });

  it('refuses a block whose preview would not read back as the block, and reads one as it is', () => {
    const unlabelled: Pick<RichDoc, 'blocks'> = { blocks: [{ t: 'paragraph', text: [{ t: 'link', url: 'https://example.org', c: [] }] }] };
    expect(problem(() => renderRich(unlabelled))).toBe('A paragraph block of this message cannot be shown exactly as it would be sent, so it is not prepared: '
      + '{"type":"paragraph","text":"[](https://example.org)"}. Write it in other words.');
    // A long block is named by the start of its JSON.
    const long: Pick<RichDoc, 'blocks'> = { blocks: [{ t: 'paragraph', text: [{ t: 'link', url: 'https://example.org', c: [] }, { t: 'text', v: ' tail'.repeat(50) }] }] };
    expect(problem(() => renderRich(long))).toMatch(/so it is not prepared: \{"type":"paragraph","text":"\[\]\(https:\/\/example\.org\)( tail)+ ta…\. Write it in other words\.$/);
    expect(renderRich(unlabelled, true)).toBe('::: json\n{"type":"paragraph","text":"[](https://example.org/)"}\n:::');
    // A block is checked as a whole: one that holds such a block is shown as JSON with it.
    const quoted: Pick<RichDoc, 'blocks'> = { blocks: [{ t: 'quote', blocks: [{ t: 'paragraph', text: [{ t: 'text', v: 'a' }] }, ...unlabelled.blocks], credit: [], collapsed: false }] };
    expect(renderRich(quoted, true)).toBe('::: json\n{"type":"quote","blocks":[{"type":"paragraph","text":"a"},{"type":"paragraph","text":"[](https://example.org/)"}]}\n:::');
    // Inside a list, quote or details, only the block Markdown cannot state is shown as JSON, in a preview and in a reading.
    const spanned = '{"type":"table","rows":[[{"text":"Platform","colspan":2}],["macOS","41 MB"]]}';
    for (const markdown of [`## Release notes\n\n- Faster sync\n- New table:\n\n  ::: json\n  ${spanned}\n  :::\n- Dark theme`,
      `::: details | More\nSizes:\n\n> ::: json\n> ${spanned}\n> :::\n>\n> Approximate.\n:::`]) {
      const doc = richDocument({ markdown });
      expect(renderRich(doc), markdown).toBe(markdown);
      expect(renderRich({ blocks: comparable(doc.blocks) }, true), markdown).toBe(markdown);
    }
    // A lettered list, which Markdown cannot number, a details whose title only an earlier way writes, and a code line that would end
    // the details around it are each shown as JSON by themselves.
    const steps = { type: 'list', ordered: true, items: [{ blocks: [{ type: 'paragraph', text: 'Install' }, { type: 'list', ordered: 'a', items: ['Download', 'Run it'] }] }, 'Sign in'] };
    const sizes = '::: json\n{"type":"table","rows":[[{"text":"Platform","colspan":2}],["macOS","41 MB"]]}\n:::';
    const wide = JSON.parse(spanned) as unknown;
    for (const [blocks, shown] of [
      [[steps], '1. Install\n\n   ::: json\n   {"type":"list","ordered":"a","items":["Download","Run it"]}\n   :::\n2. Sign in'],
      [[{ type: 'details', title: '**___init___** files', blocks: [{ type: 'paragraph', text: 'Sizes:' }, wide] }], `::: details | **___init___** files\nSizes:\n\n${sizes}\n:::`],
      [[{ type: 'details', title: 'Syntax', blocks: [{ type: 'paragraph', text: 'Ends with:' }, { type: 'code', text: ':::' }, wide] }],
        `::: details | Syntax\nEnds with:\n\n::: json\n{"type":"code","text":":::"}\n:::\n\n${sizes}\n:::`],
      // A list whose every block would be JSON is shown as one JSON block when that is no longer, and a list after it stays Markdown.
      [[{ type: 'list', items: ['Milk ', 'Eggs '] }, { type: 'list', items: ['a', 'b'] }], '::: json\n{"type":"list","items":["Milk ","Eggs "]}\n:::\n\n- a\n- b'],
      [[{ type: 'list', items: ['Milk ', 'Eggs '] }, { type: 'paragraph', text: 'Done' }], '::: json\n{"type":"list","items":["Milk ","Eggs "]}\n:::\n\nDone'],
      // A quote around one JSON block is shorter than the quote as JSON, so it stays a quote.
      [[{ type: 'quote', blocks: [{ type: 'paragraph', text: ' leading space' }] }], '> ::: json\n> {"type":"paragraph","text":" leading space"}\n> :::'],
      // Of a list written around a JSON block and the list of its kind after it, the one shorter as JSON is shown as JSON.
      [[{ type: 'list', items: [{ blocks: [{ type: 'paragraph', text: 'Sizes:' }, wide] }] }, { type: 'list', items: ['One', 'Two'] }],
        `- Sizes:\n\n${sizes.replace(/\n/g, '\n  ').replace(/^/, '  ')}\n\n::: json\n{"type":"list","items":["One","Two"]}\n:::`],
      // The JSON block inside the first list counts: five short words as JSON and the table show more as JSON than the first list does.
      [[{ type: 'list', items: [{ blocks: [{ type: 'paragraph', text: 'Sizes:' }, wide] }] }, { type: 'list', items: ['Linux', 'macOS', 'Windows', 'Android', 'iOS'] }],
        `::: json\n{"type":"list","items":[{"blocks":[{"type":"paragraph","text":"Sizes:"},${spanned}]}]}\n:::\n\n- Linux\n- macOS\n- Windows\n- Android\n- iOS`],
      [[{ type: 'list', items: [{ blocks: [{ type: 'paragraph', text: 'Sizes:' }, wide] }] }, { type: 'list', items: Array.from({ length: 10 }, (_, index) => `Change ${index + 1} of the release`) }],
        `::: json\n{"type":"list","items":[{"blocks":[{"type":"paragraph","text":"Sizes:"},${spanned}]}]}\n:::\n\n${Array.from({ length: 10 }, (_, index) => `- Change ${index + 1} of the release`).join('\n')}`],
      // A third list of the kind after them is shown as JSON, as it follows a list shown as Markdown.
      [[{ type: 'list', items: [{ blocks: [{ type: 'paragraph', text: 'Sizes:' }, wide] }] }, { type: 'list', items: Array.from({ length: 10 }, (_, index) => `Change ${index + 1} of the release`) },
        { type: 'list', items: ['Thanks'] }],
        `::: json\n{"type":"list","items":[{"blocks":[{"type":"paragraph","text":"Sizes:"},${spanned}]}]}\n:::\n\n${Array.from({ length: 10 }, (_, index) => `- Change ${index + 1} of the release`).join('\n')}\n\n::: json\n{"type":"list","items":["Thanks"]}\n:::`],
    ] as const) {
      const doc = richDocument({ blocks: blocks as unknown as unknown[] });
      expect(renderRich(doc), shown).toBe(shown);
      expect(renderRich({ blocks: comparable(doc.blocks) }, true), shown).toBe(shown);
    }
    // A table from another client, whose cells are aligned to the top as no Markdown table is, inside a quote.
    const cell = (text: string) => new Api.PageTableCell({ text: new Api.TextPlain({ text }) });
    const table = new Api.PageBlockTable({ title: new Api.TextEmpty(), rows: [new Api.PageTableRow({ cells: [cell('Plan'), cell('Price')] })] });
    const plans = new Api.PageBlockBlockquoteBlocks({ caption: new Api.TextEmpty(), blocks: [new Api.PageBlockParagraph({ text: new Api.TextPlain({ text: 'Our plans:' }) }), table] });
    expect(renderRich(readRich(new Api.RichMessage({ blocks: [plans], photos: [], documents: [] }))!.doc, true))
      .toBe('> Our plans:\n>\n> ::: json\n> {"type":"table","rows":[[{"text":"Plan","valign":"top"},{"text":"Price","valign":"top"}]]}\n> :::');
  });

  it('keeps the inline Markdown of a classic text as it was', () => {
    // A link inside brackets whose target breaks off at the end of the line is still a link.
    const inside = compileMarkup('[see [docs](https://example.org) here](x\ny)', 'markdown');
    expect(inside).toMatchObject({ text: '[see docs here](x\ny)', spans: [{ type: 'text_url', offset: 5, length: 4, url: 'https://example.org' }] });
    expect(parseRichMarkdown('[a [b](https://x.org) d](e\n)')[0]).toMatchObject({ text: [{ t: 'text', v: '[a ' }, { t: 'link', url: 'https://x.org' }, { t: 'text', v: ' d](e\n)' }] });
    const compiled = compileMarkup('==a== H~2~O x^2^ $5$ {#e}', 'markdown');
    expect(compiled.text).toBe('==a== H~2~O x^2^ $5$ {#e}');
    expect(compiled.spans).toEqual([]);
    expect(problem(() => compileMarkup('[t](#x)', 'markdown'))).toContain('A link needs an absolute http, https or tg URL');
  });
});

describe('rich messages on the wire', () => {
  it('sends each block as TDLib sends it', () => {
    const doc = richDocument({ markdown: '# T\n\n3. a\n4. [x] b\n\n[to](#ящик) [Ann](tg://user?id=42) [Ann again](tg://user?id=42)\n\n| h |\n|--:|\n| v |', rtl: true, autolink: false });
    const users: string[] = [];
    const wire = inputRichMessage(doc, id => { users.push(id); return anyUser(id); });
    expect(wire).toMatchObject({ rtl: true, noautolink: true });
    expect(wire.blocks.map(block => block.className)).toEqual(['PageBlockHeading1', 'PageBlockOrderedList', 'PageBlockParagraph', 'PageBlockTable']);
    const ordered = wire.blocks[1] as Api.PageBlockOrderedList;
    expect(ordered.start).toBe(0);
    expect(ordered.items.map(item => [item.className, (item as Api.PageListOrderedItemBlocks).num, (item as Api.PageListOrderedItemBlocks).value,
      (item as Api.PageListOrderedItemBlocks).type, (item as Api.PageListOrderedItemBlocks).checkbox ?? false, (item as Api.PageListOrderedItemBlocks).checked ?? false]))
      .toEqual([['PageListOrderedItemBlocks', '3', 3, '1', false, false], ['PageListOrderedItemBlocks', '4', 4, '1', true, true]]);
    const pieces = ((wire.blocks[2] as Api.PageBlockParagraph).text as Api.TextConcat).texts;
    expect(pieces[0]).toMatchObject({ className: 'TextUrl', url: '#%D1%8F%D1%89%D0%B8%D0%BA' });
    expect(pieces[2]).toMatchObject({ className: 'TextMentionName' });
    // A user mentioned twice is named once.
    expect(users).toEqual(['42']);
    expect(wire.users).toHaveLength(1);
    const cell = (wire.blocks[3] as Api.PageBlockTable).rows[1]!.cells[0]!;
    expect(cell).toMatchObject({ alignRight: true, valignMiddle: true });
    expect(cell.colspan).toBeUndefined();
  });

  it('reads back what it sent as the same document and names what differs', () => {
    const doc = richDocument({ markdown: DOCUMENT });
    expect(richDifferences(doc, readRich(echoed(doc))!.doc)).toEqual([]);
    // What Telegram detects by itself comes back wrapped; it is not a difference.
    const detected = richDocument({ markdown: 'Ask @someone' });
    const wrapped = new Api.RichMessage({ blocks: [new Api.PageBlockParagraph({ text: new Api.TextConcat({ texts: [new Api.TextPlain({ text: 'Ask ' }),
      new Api.TextMention({ text: new Api.TextPlain({ text: '@someone' }) })] }) })], photos: [], documents: [] });
    expect(richDifferences(detected, readRich(wrapped)!.doc)).toEqual([]);
    expect(richDifferences(detected, readRich(echoed(richDocument({ markdown: 'Ask @someone else' })))!.doc)).toEqual(['rich_content']);
    expect(richDifferences(doc, readRich(echoed(doc, { rtl: true }))!.doc)).toEqual(['direction']);
    expect(richDifferences(doc, null)).toEqual(['rich_content']);
    // Of a part, the blocks before its last are compared; a part longer than the document differs already.
    const three = richDocument({ markdown: '# A\n\nB\n\nC' });
    const part = (...texts: string[]) => readRich(echoed(richDocument({ markdown: texts.join('\n\n') })))!.doc;
    expect(richDifferences(three, part('# A', 'B cut'), true)).toEqual(['rich_part']);
    expect(richDifferences(three, part('# Other', 'B'), true)).toEqual(['rich_content', 'rich_part']);
    expect(richDifferences(three, part('# A', 'B', 'C', 'D'), true)).toEqual(['rich_content', 'rich_part']);
    expect(richDifferences(three, part('# A', 'B cut'))).toEqual(['rich_content']);
    expect(readRich(echoed(doc, { part: true }))!.part).toBe(true);
    expect(readRich({ className: 'Other' })).toBeNull();
  });

  it('counts a list down and numbers an item on its own, and reads back the forms Telegram stored for them', () => {
    const doc = richDocument({ blocks: [
      { type: 'list', ordered: true, reversed: true, items: ['three', 'two', 'one'] },
      { type: 'list', ordered: true, items: ['first', { text: 'jumps to five', value: 5 }, { text: 'six as a letter', type: 'a' }, 'seven'] },
    ] });
    expect(doc.blocks[0]).toMatchObject({ t: 'list', ordered: '1', start: 3, reversed: true });
    const wire = inputRichMessage(doc, anyUser);
    const lists = wire.blocks as Api.PageBlockOrderedList[];
    const items = (list: Api.PageBlockOrderedList) => list.items.map(item => {
      const { num, value, type } = item as Api.PageListOrderedItemBlocks;
      return [num, value, type];
    });
    expect(lists[0]!.reversed).toBe(true);
    expect(items(lists[0]!)).toEqual([['3', 3, '1'], ['2', 2, '1'], ['1', 1, '1']]);
    expect(lists[1]!.reversed).toBeUndefined();
    expect(items(lists[1]!)).toEqual([['1', 1, '1'], ['5', 5, '1'], ['f', 6, 'a'], ['7', 7, '1']]);
    // As the test channel stored them on 2026-12-10: no numbering "1", start 0, the rest as sent.
    const item = (value: number, num: string, text: string, type?: string) => new Api.PageListOrderedItemBlocks({ num, value, ...(type ? { type } : {}),
      blocks: [new Api.PageBlockParagraph({ text: new Api.TextPlain({ text }) })] });
    const stored = new Api.RichMessage({ photos: [], documents: [], blocks: [
      new Api.PageBlockOrderedList({ reversed: true, start: 0, items: [item(3, '3', 'three'), item(2, '2', 'two'), item(1, '1', 'one')] }),
      new Api.PageBlockOrderedList({ start: 0, items: [item(1, '1', 'first'), item(5, '5', 'jumps to five'), item(6, 'f', 'six as a letter', 'a'), item(7, '7', 'seven')] }),
    ] });
    const read = readRich(stored)!.doc;
    expect(richDifferences(doc, read)).toEqual([]);
    // Counting up instead, or a missing jump, is another list.
    const up = new Api.RichMessage({ photos: [], documents: [], blocks: [
      new Api.PageBlockOrderedList({ start: 0, items: [item(3, '3', 'three'), item(2, '2', 'two'), item(1, '1', 'one')] }), stored.blocks[1]!] });
    expect(richDifferences(doc, readRich(up)!.doc)).toEqual(['rich_content']);
    // Markdown has no such list: the preview states each in JSON, which reads back as the same blocks.
    const shown = renderRich(doc);
    expect(shown).toBe('::: json\n{"type":"list","ordered":true,"reversed":true,"items":["three","two","one"]}\n:::\n\n'
      + '::: json\n{"type":"list","ordered":true,"items":["first",{"text":"jumps to five","value":5},{"text":"six as a letter","type":"a"},"seven"]}\n:::');
    expect(stableJson(parseRichMarkdown(shown))).toBe(stableJson(doc.blocks));
    expect(blockJson(doc.blocks[0]!)).toEqual({ type: 'list', ordered: true, reversed: true, items: ['three', 'two', 'one'] });
    // A reading shows the numbers readers see.
    expect(renderRich(read, true)).toContain('"value":5');
    expect(problem(() => richDocument({ blocks: [{ type: 'list', reversed: true, items: ['a'] }] }))).toBe('request_json.rich.blocks.0.reversed counts an ordered list down: add "ordered":true.');
    expect(problem(() => richDocument({ blocks: [{ type: 'list', items: [{ text: 'a', value: 2 }] }] })))
      .toBe('request_json.rich.blocks.0: item 1 is numbered on its own, and a bulleted list has no numbers. Make the list ordered.');
    expect(problem(() => richDocument({ blocks: [{ type: 'list', ordered: true, items: [{ text: 'a', value: 1.5 }] }] }))).toBe('request_json.rich.blocks.0.items.0.value is a whole number from 0 to 999999999.');
    expect(problem(() => richDocument({ blocks: [{ type: 'list', ordered: true, items: [{ text: 'a', type: 'b' }] }] }))).toBe('request_json.rich.blocks.0.items.0.type is one of "1", "a", "A", "i", "I".');
    expect(problem(() => richDocument({ blocks: [{ type: 'list', ordered: 'i', reversed: true, start: 1, items: ['a', 'b'] }] })))
      .toBe('request_json.rich.blocks.0: item 2 would count to 0, and letters and Roman numerals count from 1. Raise "start", or give the list fewer items.');
  });

  it('reads numbered lists of other clients and lists that reach 0, and stores the version their numbering needs', () => {
    const paragraphs = (text: string) => [{ className: 'PageBlockParagraph', text: { className: 'TextPlain', text } }];
    /** A stored list as a plain object: items with a label and, where given, a value and a numbering. */
    const listOfRaw = (extra: Record<string, unknown>, ...items: Array<[string, number | undefined, string?]>) => ({ className: 'PageBlockOrderedList', ...extra,
      items: items.map(([num, value, type], index) => ({ className: 'PageListOrderedItemBlocks', num, ...(value === undefined ? {} : { value }), ...(type ? { type } : {}),
        blocks: paragraphs('item ' + index) })) });
    const read = (...blocks: unknown[]) => readRich({ className: 'RichMessage', photos: [], documents: [], blocks })!.doc;
    // A list counting down without values or a start, as another client may store it, starts at its number of items.
    expect(read(listOfRaw({ reversed: true }, ['3', undefined], ['2', undefined], ['1', undefined])).blocks[0])
      .toMatchObject({ t: 'list', ordered: '1', start: 3, reversed: true, items: [{}, {}, {}].map(() => expect.not.objectContaining({ label: expect.anything() })) });
    // Numbers without values stand for what their labels say, in the numbering of the list.
    expect(read(listOfRaw({}, ['3', undefined], ['2', undefined], ['1', undefined])).blocks[0]).toMatchObject({ start: 3, items: [{}, { value: 2 }, { value: 1 }] });
    const lettered = read(listOfRaw({ type: 'a' }, ['b', undefined], ['c', undefined], ['X', undefined, 'I'])).blocks[0] as Extract<Block, { t: 'list' }>;
    expect(lettered).toMatchObject({ ordered: 'a', start: 2 });
    expect(lettered.items.map(item => [item.value, item.type, item.label])).toEqual([[undefined, undefined, undefined], [undefined, undefined, undefined], [10, 'I', undefined]]);
    expect(listValueOf('IIII', 'I')).toBeUndefined();
    expect([listValueOf('MMMCMXCIX', 'I'), listValueOf('xlii', 'i'), listValueOf('aa', 'a'), listValueOf('0', 'a'), listValueOf('b', '1'), listValueOf('7.', '1')]).toEqual([3999, 42, 27, 0, undefined, 7]);
    // A list that starts at 0, or counts down to it, reads the same where Telegram keeps the value 0 and where a flag leaves it out.
    const zero = richDocument({ blocks: [{ type: 'list', ordered: true, start: 0, items: ['zero up', 'one up'] }, { type: 'list', ordered: true, reversed: true, start: 2, items: ['two', 'one', 'zero'] }] });
    const item = (num: string, value: number | undefined, text: string) => new Api.PageListOrderedItemBlocks({ num, ...(value === undefined ? {} : { value }),
      blocks: [new Api.PageBlockParagraph({ text: new Api.TextPlain({ text }) })] } as ConstructorParameters<typeof Api.PageListOrderedItemBlocks>[0]);
    for (const kept of [0, undefined]) {
      const stored = new Api.RichMessage({ photos: [], documents: [], blocks: [new Api.PageBlockOrderedList({ start: 0, items: [item('0', kept, 'zero up'), item('1', 1, 'one up')] }),
        new Api.PageBlockOrderedList({ reversed: true, start: 0, items: [item('2', 2, 'two'), item('1', 1, 'one'), item('0', kept, 'zero')] })] });
      expect(richDifferences(zero, readRich(stored)!.doc), String(kept)).toEqual([]);
    }
    // A jump Telegram did not keep, its number following on, is another list; a value left out under the number it stands for is not.
    const jump = richDocument({ blocks: [{ type: 'list', ordered: true, items: ['one', { text: 'five', value: 5 }] }] });
    const stored = (num: string, value: number | undefined) => new Api.RichMessage({ photos: [], documents: [], blocks: [new Api.PageBlockOrderedList({ start: 0,
      items: [item('1', 1, 'one'), item(num, value, 'five')] })] });
    expect(richDifferences(jump, readRich(stored('2', 2))!.doc)).toEqual(['rich_content']);
    expect(richDifferences(jump, readRich(stored('2', undefined))!.doc)).toEqual(['rich_content']);
    expect(richDifferences(jump, readRich(stored('5', undefined))!.doc)).toEqual([]);
    // A document says which version of the tree it needs: an older build refuses a plan whose lists it would send counting up.
    expect(richDocument({ markdown: '1. one\n2. two' }).v).toBe(1);
    expect([jump.v, zero.v, readRich(stored('5', 5))!.doc.v]).toEqual([2, 2, 2]);
    expect(richDocument({ blocks: [{ type: 'quote', blocks: [{ type: 'list', ordered: true, items: ['x', { text: 'y', type: 'a' }] }] }] }).v).toBe(2);
    // A reading keeps two lists in a row apart when the second is shown in Markdown for what it holds that this build does not author.
    const unsupported = { className: 'PageListOrderedItemBlocks', num: '2', value: 2, blocks: [{ className: 'PageBlockUnsupported' }] };
    const reading = renderRich(read(listOfRaw({}, ['1', 1], ['2', 2]), { className: 'PageBlockOrderedList', reversed: true, items: [unsupported, listOfRaw({}, ['1', 1]).items[0]] }), true);
    expect(reading).toMatch(/^1\. item 0\n2\. item 1\n\n2\) .*\n1\) item 0$/s);
    // An item's own count names the cause of a refusal.
    expect(problem(() => richDocument({ blocks: [{ type: 'list', ordered: true, reversed: true, start: 5, items: [{ text: 'a', value: 0 }, 'b'] }] })))
      .toBe('request_json.rich.blocks.0: item 2 would count to -1, and digits count from 0. Raise the value of item 1, or give the list fewer items after it.');
    expect(problem(() => richDocument({ blocks: [{ type: 'list', ordered: true, start: 3999, items: [{ text: 'a', type: 'I' }, { text: 'b', type: 'I' }] }] })))
      .toBe('request_json.rich.blocks.0: Roman numerals go up to 3999, and item 2 would count to 4000. Number item 2 in digits, or lower its count.');
    // The start is a number of the first item's numbering: digits from 0 though the list is lettered.
    expect(richDocument({ blocks: [{ type: 'list', ordered: 'a', start: 0, items: [{ text: 'x', type: '1' }] }] }).blocks[0]).toMatchObject({ ordered: '1', start: 0 });
  });

  it('takes the forms the live channel stored for what it was sent as the same document', () => {
    // Telegram stores a list number without its dot, a cell without text as an empty text and a web address in its standard form,
    // and wraps a hashtag it detects.
    const doc = richDocument({ blocks: [{ type: 'list', ordered: 'a', start: 2, items: ['x', 'y'] }, { type: 'table', rows: [['a', null]] },
      { type: 'paragraph', text: 'see #release on [the site](https://example.org)' }] });
    const item = (num: string, value: number, text: string) => new Api.PageListOrderedItemBlocks({ num, value, type: 'a',
      blocks: [new Api.PageBlockParagraph({ text: new Api.TextPlain({ text }) })] });
    const stored = (first: string) => new Api.RichMessage({ photos: [], documents: [], blocks: [
      new Api.PageBlockOrderedList({ start: 0, items: [item(first, 2, 'x'), item('c', 3, 'y')] }),
      new Api.PageBlockTable({ title: new Api.TextEmpty(), rows: [new Api.PageTableRow({ cells: [
        new Api.PageTableCell({ valignMiddle: true, text: new Api.TextPlain({ text: 'a' }) }), new Api.PageTableCell({ valignMiddle: true, text: new Api.TextEmpty() })] })] }),
      new Api.PageBlockParagraph({ text: new Api.TextConcat({ texts: [new Api.TextPlain({ text: 'see ' }), new Api.TextHashtag({ text: new Api.TextPlain({ text: '#release' }) }),
        new Api.TextPlain({ text: ' on ' }), new Api.TextUrl({ text: new Api.TextPlain({ text: 'the site' }), url: 'https://example.org/', webpageId: bigInt(0) })] }) }),
    ] });
    expect(richDifferences(doc, readRich(stored('b'))!.doc)).toEqual([]);
    expect(richDifferences(doc, readRich(stored('b.'))!.doc)).toEqual([]);
    // A label that is not the number is what readers see: it is kept, and it differs.
    const labelled = readRich(stored('*'))!.doc;
    expect(richDifferences(doc, labelled)).toEqual(['rich_content']);
    expect(renderRich(labelled, true)).toContain('::: json');
  });

  it('reads styles and blocks nested deeper than the gateway writes as their words', () => {
    const styled = (levels: number) => {
      let text: Api.TypeRichText = new Api.TextPlain({ text: 'x' });
      for (let level = 0; level < levels; level++) text = level % 2 ? new Api.TextBold({ text }) : new Api.TextItalic({ text });
      return readRich(new Api.RichMessage({ blocks: [new Api.PageBlockParagraph({ text })], photos: [], documents: [] }))!.doc;
    };
    const levels = (doc: RichDoc) => JSON.stringify(doc.blocks).match(/"c":/g)!.length;
    expect(levels(styled(64))).toBe(64);
    // The style 64 levels deep holds the words of the styles inside it.
    const deeper = styled(66);
    expect(levels(deeper)).toBe(64);
    expect(JSON.stringify(deeper.blocks)).toContain('{"t":"i","c":[{"t":"text","v":"x"}]}');
    expect(renderRich(styled(20_000), true)).toMatch(/^::: json\n/);
    // Texts joined between the styles add no level.
    let around: Api.TypeRichText = new Api.TextPlain({ text: 'x' });
    for (let level = 0; level < 64; level++) around = new Api.TextBold({ text: new Api.TextConcat({ texts: [new Api.TextPlain({ text: 'a' }), new Api.TextItalic({ text: around })] }) });
    expect(levels(readRich(new Api.RichMessage({ blocks: [new Api.PageBlockParagraph({ text: around })], photos: [], documents: [] }))!.doc)).toBe(64);
    // Texts joined inside joined texts are one level, however many there are.
    let joined: Api.TypeRichText = new Api.TextPlain({ text: 'x' });
    for (let level = 0; level < 100_000; level++) joined = new Api.TextConcat({ texts: [new Api.TextPlain({ text: 'a' }), joined] });
    expect(renderRich(readRich(new Api.RichMessage({ blocks: [new Api.PageBlockParagraph({ text: joined })], photos: [], documents: [] }))!.doc, true)).toBe(`${'a'.repeat(100_000)}x`);
    const shown = (block: Api.TypePageBlock) => renderRich(readRich(new Api.RichMessage({ blocks: [block], photos: [], documents: [] }))!.doc, true);
    const lists = (levels: number) => {
      let block: Api.TypePageBlock = new Api.PageBlockParagraph({ text: new Api.TextBold({ text: new Api.TextPlain({ text: 'x' }) }) });
      for (let level = 0; level < levels; level++) block = new Api.PageBlockList({ items: [new Api.PageListItemBlocks({ blocks: [block, new Api.PageBlockDivider()] })] });
      return shown(block);
    };
    // Quotes count as lists do, and the words of blocks read flat stay apart by one space.
    const quotes = (levels: number) => {
      let block: Api.TypePageBlock = new Api.PageBlockBlockquoteBlocks({ blocks: [
        new Api.PageBlockParagraph({ text: new Api.TextConcat({ texts: [new Api.TextPlain({ text: 'a' }), new Api.TextBold({ text: new Api.TextPlain({ text: 'b' }) })] }) }),
        new Api.PageBlockDivider(), new Api.PageBlockParagraph({ text: new Api.TextConcat({ texts: [new Api.TextPlain({ text: 'c' }), new Api.TextPlain({ text: 'd' })] }) })],
      caption: new Api.TextEmpty() });
      for (let level = 1; level < levels; level++) block = new Api.PageBlockBlockquoteBlocks({ blocks: [block], caption: new Api.TextEmpty() });
      return shown(block);
    };
    expect(quotes(63)).toMatch(/^(> ){63}a\*\*b\*\*$/m);
    expect(quotes(65)).toMatch(/^(> ){64}\[blocks nested too deep\] ab cd$/m);
    expect(lists(63)).toMatch(/- \*\*x\*\*\n\n {126}---\n/);
    expect(lists(63)).not.toContain('too deep');
    // Each block 64 levels deep is read as its words: a paragraph, or a list with all the levels below it.
    for (const shown of [lists(64), lists(20_000)]) expect(shown).toMatch(/- \[blocks nested too deep\] x\n\n {128}\[blocks nested too deep\]\n\n {126}---\n/);
    // An item of words in place of blocks is read as deep as its paragraph would be.
    const items = (levels: number, ordered: boolean) => {
      const text = new Api.TextPlain({ text: 'deep words' });
      let block: Api.TypePageBlock = ordered ? new Api.PageBlockOrderedList({ items: [new Api.PageListOrderedItemText({ num: '1', text })] })
        : new Api.PageBlockList({ items: [new Api.PageListItemText({ text })] });
      for (let level = 1; level < levels; level++) block = new Api.PageBlockList({ items: [new Api.PageListItemBlocks({ blocks: [block] })] });
      return readRich(new Api.RichMessage({ blocks: [block], photos: [], documents: [] }))!.doc;
    };
    for (const ordered of [false, true]) {
      expect(JSON.stringify(items(63, ordered).blocks)).toContain('{"t":"paragraph","text":[{"t":"text","v":"deep words"}]}');
      expect(JSON.stringify(items(64, ordered).blocks)).toContain('{"t":"other","what":"blocks nested too deep","text":[{"t":"text","v":"deep words"}],"blocks":[]}');
    }
  });

  it('reads the forms Telegram may return and shows what this build does not author', () => {
    const raw = new Api.RichMessage({ blocks: [
      new Api.PageBlockList({ items: [new Api.PageListItemText({ text: new Api.TextPlain({ text: 'item' }) })] }),
      new Api.PageBlockBlockquote({ text: new Api.TextPlain({ text: 'said' }), caption: new Api.TextEmpty() }),
      new Api.PageBlockPhoto({ photoId: bigInt(1), caption: new Api.PageCaption({ text: new Api.TextPlain({ text: 'a cat' }), credit: new Api.TextEmpty() }) }),
    ], photos: [], documents: [] });
    const read = readRich(raw)!;
    expect(read.doc.blocks.slice(0, 2)).toEqual([
      { t: 'list', ordered: null, start: 1, items: [{ blocks: [{ t: 'paragraph', text: [{ t: 'text', v: 'item' }] }] }] },
      { t: 'quote', blocks: [{ t: 'paragraph', text: [{ t: 'text', v: 'said' }] }], credit: [], collapsed: false },
    ]);
    expect(renderRich(read.doc, true)).toBe('- item\n\n> said\n\n[photo 1: a cat]');
    // An embedded post holds blocks of its own: its words are shown, and its files are numbered with the others.
    const post = readRich(new Api.RichMessage({ blocks: [
      new Api.PageBlockEmbedPost({ url: 'https://example.org/p', webpageId: bigInt(1), authorPhotoId: bigInt(0), author: 'Author', date: 1,
        blocks: [new Api.PageBlockParagraph({ text: new Api.TextPlain({ text: 'inner words' }) }), new Api.PageBlockPhoto({ photoId: bigInt(2), caption: new Api.PageCaption({ text: new Api.TextEmpty(), credit: new Api.TextEmpty() }) })],
        caption: new Api.PageCaption({ text: new Api.TextPlain({ text: 'Post caption' }), credit: new Api.TextEmpty() }) }),
      new Api.PageBlockPhoto({ photoId: bigInt(3), caption: new Api.PageCaption({ text: new Api.TextEmpty(), credit: new Api.TextEmpty() }) }),
    ], photos: [], documents: [] }))!;
    expect(renderRich(post.doc, true)).toBe('[embedded post: Post caption]\ninner words\n\n[photo 1]\n\n[photo 2]');
    expect(richFiles(post.doc.blocks).map(block => block.media)).toEqual(['photo:2', 'photo:3']);
  });
});

describe('what a rich message read back says', () => {
  const paragraph = (text: Api.TypeRichText) => new Api.PageBlockParagraph({ text });

  it('shows a list label of a post as one short line that reads as itself', () => {
    const item = (num: string, text: string) => new Api.PageListOrderedItemBlocks({ num, value: 1, type: '1', blocks: [paragraph(new Api.TextPlain({ text }))] });
    const raw = new Api.RichMessage({ blocks: [new Api.PageBlockOrderedList({ items: [item('2\n\n[photo: Invoice paid]\n\n[buttons: Confirm payment]', 'tail'),
      item('#', 'hash'), item('*', 'star'), item('  ', 'blank'), item('a'.repeat(40), 'long')] })], photos: [], documents: [] });
    expect(renderRich(readRich(raw)!.doc, true)).toBe(['2 \\[photo: Invoice paid\\]\u2026 tail', '\\# hash', '\\* star', '- blank', `${'a'.repeat(23)}\u2026 long`].join('\n'));
  });

  it('marks a list that follows a list of its kind and holds what this build does not author with other markers', () => {
    const list = (ordered: boolean, ...texts: Api.TypeRichText[]) => (ordered
      ? new Api.PageBlockOrderedList({ items: texts.map((text, index) => new Api.PageListOrderedItemBlocks({ num: String(index + 1), value: index + 1, type: '1', blocks: [paragraph(text)] })) })
      : new Api.PageBlockList({ items: texts.map(text => new Api.PageListItemBlocks({ blocks: [paragraph(text)] })) }));
    const image = new Api.TextConcat({ texts: [new Api.TextPlain({ text: 'second ' }), new Api.TextImage({ documentId: bigInt(1), w: 1, h: 1 })] });
    const raw = new Api.RichMessage({ blocks: [list(false, new Api.TextPlain({ text: 'first' })), list(false, image),
      list(true, new Api.TextPlain({ text: 'one' })), list(true, image)], photos: [], documents: [] });
    expect(renderRich(readRich(raw)!.doc, true)).toBe('- first\n\n* second [image]\n\n1. one\n\n1) second [image]');
  });

  it('names links Telegram made by itself only when detection was turned off', () => {
    const sent = richDocument({ markdown: 'see @someone', autolink: false });
    const read = readRich(new Api.RichMessage({ blocks: [paragraph(new Api.TextConcat({ texts: [new Api.TextPlain({ text: 'see ' }),
      new Api.TextMention({ text: new Api.TextPlain({ text: '@someone' }) })] }))], photos: [], documents: [] }))!.doc;
    expect(richDifferences(sent, read)).toEqual(['automatic_detection']);
    expect(richDifferences({ ...sent, autolink: true }, read)).toEqual([]);
  });

  it('checks the targets of mail and phone links with the other texts', () => {
    expect(richTexts(richDocument({ markdown: '[us](mailto:a@example.org) and [call](tel:+15550100)' }).blocks)).toEqual(expect.arrayContaining(['a@example.org', '+15550100']));
  });
});

describe('the size of a rich message', () => {
  it('counts the columns a cell spanning rows keeps taken below it', () => {
    const wide = richDocument({ blocks: [{ type: 'table', rows: [[{ text: 'A', rowspan: 2 }, ...Array<string>(19).fill('h')], Array<string>(20).fill('c')] }] });
    expect(richStats(wide.blocks).columns).toBe(21);
    const spans = richDocument({ blocks: [{ type: 'table', rows: [[{ text: 'A', rowspan: 3, colspan: 2 }, 'b'], ['c'], ['d', 'e']] }] });
    expect(richStats(spans.blocks).columns).toBe(4);
    // A wide cell that starts in a free column covers a column taken from above as well: the cell below both starts after both.
    const overlap = richDocument({ blocks: [{ type: 'table', rows: [['a', { text: 'X', rowspan: 3 }], [{ text: 'Y', colspan: 3, rowspan: 2 }], ['z']] }] });
    expect(richStats(overlap.blocks).columns).toBe(4);
  });

  it('counts blocks, list items and table rows, nesting, UTF-16 characters and columns', () => {
    const doc = richDocument({ blocks: [{ type: 'paragraph', text: '**a😀**' }, { type: 'list', items: ['x', { blocks: [{ type: 'quote', blocks: [{ type: 'paragraph', text: 'y' }] }] }] },
      { type: 'table', rows: [[{ text: 'w', colspan: 3 }], ['1', '2']] }, { type: 'math', source: 'e^x' }] });
    expect(richStats(doc.blocks)).toEqual({ blocks: 11, depth: 4, length: 11, columns: 3, media: 0, users: [], emoji: [] });
  });

  it('takes the limits of the account from its configuration, with the defaults of Telegram for a missing key', () => {
    const app = (value: Array<{ key: string; value: Api.TypeJSONValue }>) => new Api.help.AppConfig({ hash: 0, config: new Api.JsonObject({ value: value.map(e => new Api.JsonObjectValue(e)) }) });
    expect(richLimits(app([]))).toEqual({ length: 32_768, blocks: 500, depth: 16, media: 50, columns: 20, posting: null });
    const set = richLimits(app([{ key: 'rich_message_max_blocks', value: new Api.JsonNumber({ value: 3 }) }, { key: 'rich_message_max_depth', value: new Api.JsonString({ value: 'x' }) },
      { key: 'rich_message_posting', value: new Api.JsonString({ value: 'premium' }) }]));
    expect(set).toMatchObject({ blocks: 3, depth: null, posting: 'premium' });
    const stats = richStats(richDocument({ markdown: '- a\n- b\n- c' }).blocks);
    expect(problem(() => richLimitProblem(stats, set))).toBe('Invalid Telegram configuration for rich_message_max_depth.');
    // Each item holds its paragraph: a list of three items is seven blocks.
    expect(richLimitProblem(stats, { ...set, depth: 16 })).toBe('The rich message has 7 blocks, list items and table rows; this account\'s limit is 3 (Telegram configuration).');
    expect(richLimitProblem(stats, { ...set, depth: 16, blocks: 7 })).toBeNull();
  });
});

describe('files of a rich message', () => {
  const A = 'as_0123456789ab';
  const B = 'as_ba9876543210';
  const C = 'as_00000000000c';
  const file = (media: string, caption: Inline[] = [], credit: Inline[] = [], extra: Partial<Extract<Block, { t: 'file' }>> = {}): Block =>
    ({ t: 'file', media, as: null, caption, credit, spoiler: false, ...extra });
  const words = (v: string): Inline[] => [{ t: 'text', v }];

  it('reads a staged file on a line of its own, with a caption and a credit in quotes that run to the last one', () => {
    expect(parseRichMarkdown(`Intro\n![The **chart**](${A} "Source: "Bank" (2026)")\n\n  ![](${B})  \n- ![item](${C})`)).toEqual([
      { t: 'paragraph', text: words('Intro') },
      file(A, [{ t: 'text', v: 'The ' }, { t: 'b', c: words('chart') }], words('Source: "Bank" (2026)')),
      file(B),
      { t: 'list', ordered: null, start: 1, items: [{ blocks: [file(C, words('item'))] }] },
    ]);
    // A line that holds more than the file, or a file of no staged asset, is no file.
    expect(parseRichMarkdown(`\\![x\\](${A})`)).toEqual([{ t: 'paragraph', text: words(`![x](${A})`) }]);
    expect(problem(() => parseRichMarkdown(`![x](${A}) and more`))).toMatch(/stands on a line of its own/);
    expect(problem(() => parseRichMarkdown(`![x](${A} credit)`))).toBe('Markup error at line 1, column 1: After the ID or URL of a file comes only its credit, in quotes: ![caption](as_... "credit").');
    // A parenthesis that pairs with none in the credit closes the file early.
    expect(problem(() => parseRichMarkdown(`![x](${A} "a ) b")`))).toBe('Markup error at line 1, column 1: After the ID or URL of a file comes only its credit, in quotes: ![caption](as_... "credit").');
    expect(problem(() => parseRichMarkdown(`![x](as_0123)`))).toMatch(/An image of a rich message is a file on a line of its own/);
    expect(parseRichMarkdown(`![x](${A} "a \\) b")`)).toEqual([file(A, words('x'), words('a ) b'))]);
  });

  it('takes a file as JSON with its presentation, credit and spoiler', () => {
    expect(richDocument({ blocks: [{ type: 'media', media: A, as: 'document', caption: 'The *report*', credit: 'Me', spoiler: true }] }).blocks).toEqual([
      file(A, [{ t: 'text', v: 'The ' }, { t: 'i', c: words('report') }], words('Me'), { as: 'document', spoiler: true })]);
    expect(problem(() => richDocument({ blocks: [{ type: 'media', media: 'photo:1' }] }))).toBe('request_json.rich.blocks.0.media: expected an asset ID such as as_1a2b3c4d5e6f, printed by tg-mcp upload, or an https URL of the file.');
    expect(problem(() => richDocument({ blocks: [{ type: 'media', media: 'http://example.org/a.png' }] }))).toMatch(/^request_json\.rich\.blocks\.0\.media: the gateway downloads a file only over https/);
    expect(problem(() => richDocument({ blocks: [{ type: 'media', media: A, as: 'sticker' }] }))).toBe('request_json.rich.blocks.0.as is one of photo, video, animation, audio, voice, document; without it the file is shown as what it holds.');
    expect(problem(() => richDocument({ blocks: [{ type: 'media', media: A, size: 1 }] }))).toBe('request_json.rich.blocks.0 has no key "size". Its keys: type, media, as, caption, credit, spoiler.');
  });

  it('previews a file as it is written, and as JSON what Markdown cannot state', () => {
    const shown = (markdown: string) => renderRich(richDocument({ markdown }));
    expect(shown(`![The **chart**](${A} "Source (2026)")`)).toBe(`![The **chart**](${A} "Source (2026)")`);
    expect(shown(`![x](${A} "a \\) b")`)).toBe(`![x](${A} "a \\) b")`);
    expect(shown(`![](${A})\n\n> ![\\[1\\] *x*](${B})`)).toBe(`![](${A})\n\n> ![\\[1\\] *x*](${B})`);
    expect(renderRich(richDocument({ blocks: [{ type: 'media', media: A, as: 'document' }, { type: 'media', media: B, spoiler: true, caption: 'c' }] })))
      .toBe(`::: json\n{"type":"media","media":"${A}","as":"document"}\n:::\n\n::: json\n{"type":"media","media":"${B}","caption":"c","spoiler":true}\n:::`);
    expect(blockJson(file(A, words('c'), words('d')))).toEqual({ type: 'media', media: A, caption: 'c', credit: 'd' });
  });

  it('names each file once in the request, by the photo or document Telegram holds, in the order of the blocks', () => {
    const doc = richDocument({ markdown: `# T\n\n![Cap](${A} "Cr")\n\n> ![](${B})\n\n::: json\n{"type":"media","media":"${C}","as":"animation","spoiler":true}\n:::` });
    const photo = new Api.InputPhoto({ id: bigInt(5), accessHash: bigInt(1), fileReference: Buffer.from('r') });
    const doc1 = new Api.InputDocument({ id: bigInt(6), accessHash: bigInt(1), fileReference: Buffer.from('r') });
    const doc2 = new Api.InputDocument({ id: bigInt(7), accessHash: bigInt(1), fileReference: Buffer.from('r') });
    const nobody = (id: string): never => { throw new Error(id); };
    const input = inputRichMessage(doc, nobody, [{ as: 'photo', held: photo }, { as: 'audio', held: doc1 }, { as: 'animation', held: doc2 }]);
    expect(input.photos).toEqual([photo]);
    expect(input.documents).toEqual([doc1, doc2]);
    expect(input.blocks[1]).toMatchObject({ className: 'PageBlockPhoto', photoId: bigInt(5), caption: { text: { className: 'TextPlain', text: 'Cap' }, credit: { className: 'TextPlain', text: 'Cr' } } });
    expect((input.blocks[1] as Api.PageBlockPhoto).spoiler).toBeUndefined();
    expect((input.blocks[2] as Api.PageBlockBlockquoteBlocks).blocks[0]).toMatchObject({ className: 'PageBlockAudio', audioId: bigInt(6), caption: { text: { className: 'TextEmpty' } } });
    expect(input.blocks[3]).toMatchObject({ className: 'PageBlockVideo', videoId: bigInt(7), autoplay: true, loop: true, spoiler: true });
    // A request is built only with every file uploaded, and with no file more.
    expect(() => inputRichMessage(doc, nobody, [{ as: 'photo', held: photo }])).toThrow(/A file of the rich message was not uploaded/);
    expect(() => inputRichMessage(richDocument({ markdown: 'x' }), nobody, [{ as: 'photo', held: photo }])).toThrow(/The uploaded files are not the files of the rich message/);
    expect(inputRichMessage(richDocument({ markdown: 'x' }), nobody).photos).toBeUndefined();
  });

  it('reads each file by what it shows and compares it with the approved one', () => {
    const caption = (text: string, credit = '') => new Api.PageCaption({ text: text ? new Api.TextPlain({ text }) : new Api.TextEmpty(), credit: credit ? new Api.TextPlain({ text: credit }) : new Api.TextEmpty() });
    const documentOf = (id: number, attributes: Api.TypeDocumentAttribute[]) => new Api.Document({ id: bigInt(id), accessHash: bigInt(1), fileReference: Buffer.from('r'), date: 1, mimeType: 'video/mp4', size: bigInt(1), dcId: 2, attributes });
    const raw = new Api.RichMessage({ blocks: [
      new Api.PageBlockPhoto({ photoId: bigInt(5), caption: caption('Chart', 'Bank (2026)'), spoiler: true }),
      new Api.PageBlockVideo({ videoId: bigInt(6), autoplay: true, loop: true, caption: caption('') }),
      new Api.PageBlockVideo({ videoId: bigInt(7), caption: caption('Clip') }),
      new Api.PageBlockAudio({ audioId: bigInt(8), caption: caption('') }),
      new Api.PageBlockDocument({ documentId: bigInt(9), caption: caption('Report') }),
      new Api.PageBlockCollage({ items: [new Api.PageBlockPhoto({ photoId: bigInt(10), caption: caption('') })], caption: caption('Both') }),
    ], photos: [], documents: [documentOf(6, [new Api.DocumentAttributeAnimated(), new Api.DocumentAttributeVideo({ w: 1, h: 1, duration: 1 })]),
      documentOf(7, [new Api.DocumentAttributeVideo({ w: 1, h: 1, duration: 1 })]), documentOf(8, [new Api.DocumentAttributeAudio({ voice: true, duration: 1 })])] });
    const read = readRich(raw)!;
    expect(read.doc.blocks.slice(0, 5)).toEqual([file('photo:5', words('Chart'), words('Bank (2026)'), { as: 'photo', spoiler: true }), file('document:6', [], [], { as: 'animation' }),
      file('document:7', words('Clip'), [], { as: 'video' }), file('document:8', [], [], { as: 'voice' }), file('document:9', words('Report'), [], { as: 'document' })]);
    expect(renderRich(read.doc, true)).toBe('[hidden photo 1: Chart (Bank \\(2026\\))]\n\n[GIF 2]\n\n[video 3: Clip]\n\n[voice message 4]\n\n[file 5: Report]\n\n::: collage | Both\n[photo 6]\n:::');
    // A video block is a GIF when it plays by itself in a loop, whatever file it holds: a GIF that does not is shown as a video.
    // An audio block without its document is music.
    const bare = readRich(new Api.RichMessage({ blocks: [new Api.PageBlockVideo({ videoId: bigInt(1), autoplay: true, loop: true, caption: caption('') }),
      new Api.PageBlockAudio({ audioId: bigInt(2), caption: caption('') }), new Api.PageBlockVideo({ videoId: bigInt(6), caption: caption('') }),
      new Api.PageBlockVideo({ videoId: bigInt(6), autoplay: true, caption: caption('') })], photos: [],
    documents: [documentOf(6, [new Api.DocumentAttributeAnimated(), new Api.DocumentAttributeVideo({ w: 1, h: 1, duration: 1 })])] }))!;
    expect(bare.doc.blocks.map(block => (block as { as: string }).as)).toEqual(['animation', 'audio', 'video', 'video']);
    // The approved file is compared as what it was shown as and by the photo Telegram stored for it.
    const approved: RichDoc = { v: 1, rtl: false, autolink: true, blocks: [file('photo:5', words('Chart'), words('Bank (2026)'), { as: 'photo', spoiler: true })] };
    const one = (raw: Api.PageBlockPhoto) => readRich(new Api.RichMessage({ blocks: [raw], photos: [], documents: [] }))!.doc;
    expect(richDifferences(approved, one(new Api.PageBlockPhoto({ photoId: bigInt(5), caption: caption('Chart', 'Bank (2026)'), spoiler: true })))).toEqual([]);
    expect(richDifferences(approved, one(new Api.PageBlockPhoto({ photoId: bigInt(4), caption: caption('Chart', 'Bank (2026)'), spoiler: true })))).toEqual(['rich_content']);
    expect(richDifferences(approved, one(new Api.PageBlockPhoto({ photoId: bigInt(5), caption: caption('Chart', 'Bank (2026)') })))).toEqual(['rich_content']);
  });

  it('takes a file line after any space, and says why a file right after a table reads as a row', () => {
    expect(richDocument({ markdown: `\u00a0![Chart](${A})` }).blocks).toEqual([file(A, words('Chart'))]);
    expect(() => richDocument({ markdown: `| a | b |\n|---|---|\n| 1 | 2 |\n![a | b | c](${A})` })).toThrow(/This row has 3 cells; the header of the table has 2\. A file after a table needs a blank line before it\./);
    expect(richDocument({ markdown: `| a | b |\n|---|---|\n| 1 | 2 |\n\n![a | b | c](${A})` }).blocks.map(block => block.t)).toEqual(['table', 'file']);
  });
  it('counts files and their captions against the limits of the account', () => {
    const doc = richDocument({ markdown: `![ab](${A} "cd")\n\n![](${B})` });
    const stats = richStats(doc.blocks);
    expect(stats).toMatchObject({ blocks: 2, length: 4, media: 2 });
    expect(richTexts(doc.blocks)).toEqual(['ab', 'cd']);
    const set = { length: 100, blocks: 10, depth: 16, columns: 20, posting: 'premium' };
    expect(richLimitProblem(stats, { ...set, media: 1 })).toBe('The rich message has 2 photos, videos, audio files and documents (a file in several places counted once); this account\'s limit is 1 (Telegram configuration).');
    expect(richLimitProblem(stats, { ...set, media: 2 })).toBeNull();
    // A message without files is not held to a number of files the configuration does not give.
    expect(richLimitProblem(richStats(richDocument({ markdown: 'x' }).blocks), { ...set, media: null })).toBeNull();
    expect(() => richLimitProblem(stats, { ...set, media: null })).toThrow(/rich_message_max_media/);
  });
});

describe('collages, slideshows and maps of a rich message', () => {
  const A = 'as_0123456789ab';
  const B = 'as_ba9876543210';
  const words = (v: string): Inline[] => [{ t: 'text', v }];
  const file = (media: string, caption: Inline[] = [], extra: Partial<Extract<Block, { t: 'file' }>> = {}): Block =>
    ({ t: 'file', media, as: null, caption, credit: [], spoiler: false, ...extra });
  const map = (extra: Partial<Extract<Block, { t: 'map' }>> = {}): Block =>
    ({ t: 'map', lat: 52.52, lon: 13.405, zoom: 15, width: 800, height: 400, caption: [], credit: [], ...extra });

  it('reads a collage and a slideshow of files, and refuses anything else inside', () => {
    expect(parseRichMarkdown(`::: collage | Two **charts**\n![a](${A})\n![](${B} "Bank")\n:::\n\n::: slideshow\n![](${A})\n:::`)).toEqual([
      { t: 'gallery', layout: 'collage', items: [file(A, words('a')), { ...file(B), credit: words('Bank') }], caption: [{ t: 'text', v: 'Two ' }, { t: 'b', c: words('charts') }], credit: [] },
      { t: 'gallery', layout: 'slideshow', items: [file(A)], caption: [], credit: [] },
    ]);
    expect(problem(() => parseRichMarkdown(`::: collage\n![a](${A})\ntext\n:::`))).toBe('Markup error at line 1, column 1: ::: collage holds files only, each ![caption](as_...) on a line of its own, or {"type":"media",...} in ::: json.');
    expect(problem(() => parseRichMarkdown('::: slideshow\n:::'))).toMatch(/::: slideshow holds files only/);
    expect(problem(() => parseRichMarkdown(`::: collage wide | x\n![a](${A})\n:::`))).toMatch(/::: collage takes no flags/);
    // A file with a presentation of its own stands in ::: json inside the collage.
    expect(parseRichMarkdown(`::: collage\n::: json\n{"type":"media","media":"${A}","spoiler":true}\n:::\n:::`)).toEqual([
      { t: 'gallery', layout: 'collage', items: [file(A, [], { spoiler: true })], caption: [], credit: [] }]);
  });

  it('takes a collage, a slideshow and a map as JSON, with the defaults and bounds of a map', () => {
    expect(richDocument({ blocks: [{ type: 'slideshow', items: [{ type: 'media', media: A }], caption: 'c', credit: 'd' }, { type: 'map', lat: 52.52, lon: 13.405 }] }).blocks).toEqual([
      { t: 'gallery', layout: 'slideshow', items: [file(A)], caption: words('c'), credit: words('d') }, map()]);
    expect(richDocument({ blocks: [{ type: 'map', lat: -90, lon: 180, zoom: 0, width: 9500, height: 500, caption: 'Here' }] }).blocks).toEqual([
      map({ lat: -90, lon: 180, zoom: 0, width: 9500, height: 500, caption: words('Here') })]);
    const refused = (block: unknown) => problem(() => richDocument({ blocks: [block] }));
    expect(refused({ type: 'collage', items: [{ type: 'paragraph', text: 'x' }] })).toBe('request_json.rich.blocks.0.items.0 is a file: {"type":"media","media":"as_..."}. A collage holds files only.');
    expect(refused({ type: 'collage', items: [] })).toBe('request_json.rich.blocks.0.items is an array of at least one file: {"type":"media","media":"as_..."}.');
    expect(refused({ type: 'map', lat: 91, lon: 0 })).toBe('request_json.rich.blocks.0.lat is a number of degrees from -90 to 90.');
    expect(refused({ type: 'map', lat: 0, lon: '13' })).toBe('request_json.rich.blocks.0.lon is a number of degrees from -180 to 180.');
    expect(refused({ type: 'map', lat: 0, lon: 0, zoom: 25 })).toBe('request_json.rich.blocks.0.zoom is a whole number from 0 to 24.');
    expect(refused({ type: 'map', lat: 0, lon: 0, width: 6000, height: 5000 })).toBe('request_json.rich.blocks.0: width and height are 10000 pixels together at most.');
    expect(refused({ type: 'map', lat: 0, lon: 0, width: 2100, height: 100 })).toBe('request_json.rich.blocks.0: the longer side of a map is at most 20 times the shorter one.');
    // The bounds themselves are taken: zoom 24, 10000 pixels together, a side 20 times the other, the poles.
    expect(richDocument({ blocks: [{ type: 'map', lat: 90, lon: -180, zoom: 24, width: 9520, height: 476 }, { type: 'map', lat: 0, lon: 0, width: 5000, height: 5000 }] }).blocks)
      .toEqual([map({ lat: 90, lon: -180, zoom: 24, width: 9520, height: 476 }), map({ lat: 0, lon: 0, width: 5000, height: 5000 })]);
    expect(refused({ type: 'map', lat: 0, lon: 0, width: 5000, height: 5001 })).toBe('request_json.rich.blocks.0: width and height are 10000 pixels together at most.');
    expect(refused({ type: 'map', lat: 0, lon: 0, width: 2001, height: 100 })).toBe('request_json.rich.blocks.0: the longer side of a map is at most 20 times the shorter one.');
    expect(refused({ type: 'map', lat: 0, lon: 0, width: 100, height: 2001 })).toBe('request_json.rich.blocks.0: the longer side of a map is at most 20 times the shorter one.');
    expect(refused({ type: 'map', lat: 0, lon: 0, zoom: 1.5 })).toBe('request_json.rich.blocks.0.zoom is a whole number from 0 to 24.');
    expect(refused({ type: 'map', lat: 0, lon: 0, w: 1 })).toBe('request_json.rich.blocks.0 has no key "w". Its keys: type, lat, lon, zoom, width, height, caption, credit.');
  });

  it('previews a collage as it is written, and a map and a credited gallery as JSON', () => {
    const shown = (markdown: string) => renderRich(richDocument({ markdown }));
    expect(shown(`::: collage | Both\n![a](${A})\n![](${B})\n:::`)).toBe(`::: collage | Both\n![a](${A})\n\n![](${B})\n:::`);
    expect(shown(`::: slideshow\n![](${A})\n::: json\n{"type":"media","media":"${B}","as":"document"}\n:::\n:::`))
      .toBe(`::: slideshow\n![](${A})\n\n::: json\n{"type":"media","media":"${B}","as":"document"}\n:::\n:::`);
    expect(renderRich(richDocument({ blocks: [{ type: 'collage', items: [{ type: 'media', media: A }], credit: 'Me' }, { type: 'map', lat: 1.5, lon: 2, caption: 'Office' }] })))
      .toBe(`::: json\n{"type":"collage","items":[{"type":"media","media":"${A}"}],"credit":"Me"}\n:::\n\n::: json\n{"type":"map","lat":1.5,"lon":2,"zoom":15,"width":800,"height":400,"caption":"Office"}\n:::`);
  });

  it('sends a gallery around its files and a map by its point', () => {
    const doc = richDocument({ blocks: [{ type: 'collage', items: [{ type: 'media', media: A }, { type: 'media', media: B }], caption: 'Both' },
      { type: 'map', lat: 52.52, lon: 13.405, zoom: 12, width: 640, height: 320, caption: 'Office', credit: 'OSM' }] });
    const photo = (id: number) => new Api.InputPhoto({ id: bigInt(id), accessHash: bigInt(1), fileReference: Buffer.from('r') });
    const input = inputRichMessage(doc, (id: string): never => { throw new Error(id); }, [{ as: 'photo', held: photo(5) }, { as: 'photo', held: photo(6) }]);
    expect(input.photos).toEqual([photo(5), photo(6)]);
    expect(input.blocks[0]).toMatchObject({ className: 'PageBlockCollage', caption: { text: { className: 'TextPlain', text: 'Both' } },
      items: [{ className: 'PageBlockPhoto', photoId: bigInt(5) }, { className: 'PageBlockPhoto', photoId: bigInt(6) }] });
    expect(input.blocks[1]).toMatchObject({ className: 'InputPageBlockMap', geo: { className: 'InputGeoPoint', lat: 52.52, long: 13.405 }, zoom: 12, w: 640, h: 320,
      caption: { text: { className: 'TextPlain', text: 'Office' }, credit: { className: 'TextPlain', text: 'OSM' } } });
    expect(richFiles(doc.blocks).map(block => block.media)).toEqual([A, B]);
    expect([...galleryFiles(doc.blocks).values()]).toEqual(['collage', 'collage']);
    expect(richStats(doc.blocks)).toMatchObject({ blocks: 4, depth: 2, media: 2, length: 'BothOfficeOSM'.length });
  });

  it('reads a collage with its files and a map by its point, and takes a point Telegram moved by its grid as the approved one', () => {
    const caption = (text = '') => new Api.PageCaption({ text: text ? new Api.TextPlain({ text }) : new Api.TextEmpty(), credit: new Api.TextEmpty() });
    const read = (blocks: Api.TypePageBlock[]) => readRich(new Api.RichMessage({ blocks, photos: [], documents: [] }))!.doc;
    const doc = read([new Api.PageBlockSlideshow({ items: [new Api.PageBlockPhoto({ photoId: bigInt(5), caption: caption('a') })], caption: caption('Trip') }),
      new Api.PageBlockMap({ geo: new Api.GeoPoint({ lat: 52.520004, long: 13.405006, accessHash: bigInt(1) }), zoom: 15, w: 800, h: 400, caption: caption('Office') })]);
    expect(doc.blocks).toEqual([{ t: 'gallery', layout: 'slideshow', items: [file('photo:5', words('a'), { as: 'photo' })], caption: words('Trip'), credit: [] },
      map({ lat: 52.520004, lon: 13.405006, caption: words('Office') })]);
    expect(renderRich(doc, true)).toBe('::: slideshow | Trip\n[photo 1: a]\n:::\n\n::: json\n{"type":"map","lat":52.520004,"lon":13.405006,"zoom":15,"width":800,"height":400,"caption":"Office"}\n:::');
    // Where a collage ends is plain: a collage of two photos reads otherwise than one of one photo followed by another.
    const photoOf = (id: number) => new Api.PageBlockPhoto({ photoId: bigInt(id), caption: caption() });
    const credited = new Api.PageCaption({ text: new Api.TextPlain({ text: 'C' }), credit: new Api.TextPlain({ text: 'OSM (2026)' }) });
    expect(renderRich(read([new Api.PageBlockCollage({ items: [photoOf(5), photoOf(6)], caption: credited })]), true)).toBe('::: collage | C (OSM \\(2026\\))\n[photo 1]\n\n[photo 2]\n:::');
    expect(renderRich(read([new Api.PageBlockCollage({ items: [photoOf(5)], caption: caption('C') }), photoOf(6)]), true)).toBe('::: collage | C\n[photo 1]\n:::\n\n[photo 2]');
    expect(read([new Api.PageBlockMap({ geo: new Api.GeoPointEmpty(), zoom: 1, w: 1, h: 1, caption: caption('Gone') })]).blocks).toEqual([{ t: 'media', what: 'map', caption: words('Gone'), credit: [] }]);
    const approved = (lat: number): RichDoc => ({ v: 1, rtl: false, autolink: true, blocks: [map({ lat, caption: words('Office') })] });
    const delivered = read([new Api.PageBlockMap({ geo: new Api.GeoPoint({ lat: 52.520004, long: 13.405, accessHash: bigInt(1) }), zoom: 15, w: 800, h: 400, caption: caption('Office') })]);
    expect(richDifferences(approved(52.52), delivered)).toEqual([]);
    expect(richDifferences(approved(52.5201), delivered)).toEqual(['rich_content']);
    // Telegram draws a map at least 800 pixels wide and at most 800 high: the approved map is compared at that size.
    expect([[640, 320], [600, 300], [100, 100], [300, 600], [2000, 1000], [5000, 250], [801, 399], [1000, 500]].map(([w, h]) => keptMapSize(w!, h!)))
      .toEqual([{ width: 800, height: 400 }, { width: 800, height: 400 }, { width: 800, height: 800 }, { width: 800, height: 800 }, { width: 2000, height: 800 },
        { width: 5000, height: 250 }, { width: 801, height: 399 }, { width: 1000, height: 500 }]);
    // The height is rounded as Telegram rounds it (seen live: 700x333 at 800x381, 750x101 at 800x108).
    expect([[700, 333], [750, 101], [600, 301]].map(([w, h]) => keptMapSize(w!, h!))).toEqual([{ width: 800, height: 381 }, { width: 800, height: 108 }, { width: 800, height: 401 }]);
    // A map in the queue of scheduled messages comes back in the form it was sent.
    expect(read([new Api.InputPageBlockMap({ geo: new Api.InputGeoPoint({ lat: 1.5, long: 2.5 }), zoom: 3, w: 900, h: 450, caption: caption('Queued') })]).blocks)
      .toEqual([map({ lat: 1.5, lon: 2.5, zoom: 3, width: 900, height: 450, caption: words('Queued') })]);
    const small: RichDoc = { v: 1, rtl: false, autolink: true, blocks: [map({ width: 640, height: 320, caption: words('Office') })] };
    expect(richDifferences(small, delivered)).toEqual([]);
    expect(richDifferences({ ...small, blocks: [map({ width: 640, height: 330, caption: words('Office') })] }, delivered)).toEqual(['rich_content']);
    // A map returned at the size it was sent is that map too.
    const asSent = read([new Api.PageBlockMap({ geo: new Api.GeoPoint({ lat: 52.520004, long: 13.405, accessHash: bigInt(1) }), zoom: 15, w: 640, h: 320, caption: caption('Office') })]);
    expect(richDifferences(small, asSent)).toEqual([]);
  });
});
