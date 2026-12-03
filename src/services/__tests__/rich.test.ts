import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { describe, expect, it } from 'vitest';
import { GatewayError } from '../../core/errors.js';
import { compileMarkup } from '../sendMarkup.js';
import { blockJson, parseRichMarkdown, renderRich, richDocument } from '../richMarkdown.js';
import { inputRichMessage, readRich, richDifferences, richLimitProblem, richLimits, richStats, richTexts, stableJson, type Block, type RichDoc } from '../richMessage.js';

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
      '{#not}', '[not](a link)', 'back\\slash', '- not an item', '---', 'https://example.org/a_b_c', '`tick`', '||not hidden||'];
    for (const words of tricky) {
      const blocks: Block[] = [{ t: 'paragraph', text: [{ t: 'text', v: words }] }, { t: 'heading', level: 3, text: [{ t: 'b', c: [{ t: 'text', v: words }] }] }];
      const shown = renderRich({ blocks });
      expect(stableJson(parseRichMarkdown(shown)), `${words} as ${shown}`).toBe(stableJson(blocks));
      expect(richTexts(parseRichMarkdown(shown)), shown).toEqual([words, words]);
    }
  });

  it('names the line and column of a mistake', () => {
    expect(problem(() => parseRichMarkdown('Intro\n\n```ts\ncode'))).toBe('Markup error at line 3, column 1: This code block is never closed. End it with a line containing only ```.');
    expect(problem(() => parseRichMarkdown('::: details\nx\n:::'))).toMatch(/^Markup error at line 1, column 1: ::: details needs a title after "\|"/);
    expect(problem(() => parseRichMarkdown('::: nope\n:::'))).toBe('Markup error at line 1, column 1: Unknown directive ::: nope. Known: details, quote, pullquote, footer, table, json.');
    expect(problem(() => parseRichMarkdown('::: quote shut | X\ny\n:::'))).toContain('::: quote takes the flags collapsed before "|", not "shut".');
    expect(problem(() => parseRichMarkdown('| a |\n|---|\n| 1 | 2 |'))).toBe('Markup error at line 3, column 1: This row has 2 cells; the header of the table has 1.');
    expect(problem(() => parseRichMarkdown('Look ![x](https://example.org/a.png)'))).toMatch(/^Markup error at line 1, column 6: This build sends rich messages without images\./);
    expect(problem(() => parseRichMarkdown('one\ntwo {#bad name}'))).toMatch(/^Markup error at line 2, column 5: An anchor is \{#name\}/);
    expect(problem(() => richDocument({ markdown: '\n\n' }))).toBe('A rich message needs at least one block: write its Markdown in content.');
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

  it('keeps the inline Markdown of a classic text as it was', () => {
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
    expect(readRich(echoed(doc, { part: true }))!.part).toBe(true);
    expect(readRich({ className: 'Other' })).toBeNull();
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
    expect(renderRich(read.doc, true)).toBe('- item\n\n> said\n\n[photo: a cat]');
  });
});

describe('the size of a rich message', () => {
  it('counts blocks, list items and table rows, nesting, UTF-16 characters and columns', () => {
    const doc = richDocument({ blocks: [{ type: 'paragraph', text: '**a😀**' }, { type: 'list', items: ['x', { blocks: [{ type: 'quote', blocks: [{ type: 'paragraph', text: 'y' }] }] }] },
      { type: 'table', rows: [[{ text: 'w', colspan: 3 }], ['1', '2']] }, { type: 'math', source: 'e^x' }] });
    expect(richStats(doc.blocks)).toEqual({ blocks: 11, depth: 4, length: 11, columns: 3, users: [], emoji: [] });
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
