import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { describe, expect, it } from 'vitest';
import { renderRich } from '../richMarkdown.js';
import { quoteRichText, readRich } from '../richMessage.js';
import { locateRichQuote, readQuotePieces, richQuoteDigest, richQuoteLength, richQuoteText } from '../richQuote.js';
import { locateQuote, quoteDifferences, quotePlace, quoteShown, quoteTooLong, sourceDigest } from '../sendQuote.js';

const failure = (run: () => unknown): string => {
  try { run(); } catch (err) { return `${(err as { code?: string }).code}: ${(err as Error).message}`; }
  throw new Error('expected an error');
};
const plain = (text: string) => new Api.TextPlain({ text });
const concat = (...texts: Api.TypeRichText[]) => new Api.TextConcat({ texts });
const paragraph = (text: Api.TypeRichText) => new Api.PageBlockParagraph({ text });
const caption = (text: Api.TypeRichText, credit: Api.TypeRichText = new Api.TextEmpty()) => new Api.PageCaption({ text, credit });
const rich = (...blocks: Api.TypePageBlock[]) => new Api.RichMessage({ blocks, photos: [], documents: [] });
const at = (located: ReturnType<typeof locateRichQuote>) => ({ text: located.quote.text, offset: located.quote.offset, pieces: located.quote.pieces });
const several = (fitting: number, times: number) => `INVALID_ARGUMENT: The quote stands in ${fitting} places of message 7 with the formatting it shows, and its Markdown does not tell which one it was copied from. `
  + `Quote more words, or quote the words alone, without Markdown, and add "quote_occurrence" (1 to ${Math.min(times, 10_000)}): they stand ${times} times.`;

describe('a quote of a rich message', () => {
  // A heading, a paragraph with styles, a link and code, a list, a quote block with a credit, a table and a formula.
  const message = rich(
    new Api.PageBlockHeading1({ text: plain('Release notes') }),
    paragraph(concat(plain('Faster '), new Api.TextBold({ text: plain('sync') }), plain(' and '), new Api.TextUrl({ text: plain('docs'), url: 'https://example.org', webpageId: bigInt.zero }),
      plain(' with '), new Api.TextFixed({ text: plain('npm i') }), plain('.'))),
    new Api.PageBlockList({ items: [new Api.PageListItemText({ text: plain('one') }), new Api.PageListItemBlocks({ blocks: [paragraph(plain('two')), paragraph(new Api.TextItalic({ text: plain('three') }))] })] }),
    new Api.PageBlockBlockquote({ text: plain('Wise words'), caption: plain('Ann') }),
    new Api.PageBlockDivider(),
    new Api.PageBlockTable({ title: new Api.TextEmpty(), rows: [new Api.PageTableRow({ cells: [new Api.PageTableCell({ text: plain('A1') }), new Api.PageTableCell({}), new Api.PageTableCell({ text: plain('C1') })] })] }),
    new Api.PageBlockMath({ source: 'E=mc^2' }),
  );

  it('counts the place in the texts of the message joined by line breaks, without the texts that hold no words', () => {
    expect(richQuoteText(message, 7)).toBe('Release notes\nFaster sync and docs with npm i.\none\ntwo\nthree\nWise words\nAnn\nA1\nC1\nE=mc^2');
    const located = locateRichQuote(message, 7, 'Wise words', undefined);
    expect(at(located)).toEqual({ text: 'Wise words', offset: 'Release notes\nFaster sync and docs with npm i.\none\ntwo\nthree\n'.length, pieces: [[{ t: 'text', v: 'Wise words' }]] });
    expect(located).toMatchObject({ from: 62, total: 88, notes: [] });
    // An empty cell is no text of a quote: the cells beside it stand one line apart.
    expect(locateRichQuote(message, 7, 'A1 C1', undefined).quote.pieces).toEqual([[{ t: 'text', v: 'A1' }], [{ t: 'text', v: 'C1' }]]);
  });

  it('keeps bold, italic and the like, and keeps only the words of links and code, with a note', () => {
    const located = locateRichQuote(message, 7, 'sync and docs with npm', undefined);
    expect(located.quote.pieces).toEqual([[{ t: 'b', c: [{ t: 'text', v: 'sync' }] }, { t: 'text', v: ' and docs with npm' }]]);
    expect(located.notes).toEqual(['The quoted words carry formatting a quote does not keep, such as a link, code, a mark, a mention or an image: a quote of a rich message keeps bold, '
      + 'italic, underline, strikethrough, spoilers, subscript, superscript, dates, custom emoji and formulas.']);
    // A part of a style keeps the style.
    expect(locateRichQuote(message, 7, 'ync', undefined).quote.pieces).toEqual([[{ t: 'b', c: [{ t: 'text', v: 'ync' }] }]]);
    // A link beside the quoted words, outside them, gives no note; a style that starts where the quote ends is no part of it.
    expect(locateRichQuote(message, 7, 'Faster sync', undefined)).toMatchObject({ notes: [], quote: { pieces: [[{ t: 'text', v: 'Faster ' }, { t: 'b', c: [{ t: 'text', v: 'sync' }] }]] } });
    expect(locateRichQuote(rich(paragraph(concat(plain('Faster'), new Api.TextBold({ text: plain(' sync') })))), 7, 'Faster', undefined).quote.pieces).toEqual([[{ t: 'text', v: 'Faster' }]]);
  });

  it('runs across texts: the first and the last in part, those between whole, whatever whitespace stands between them', () => {
    const located = locateRichQuote(message, 7, 'notes\n\nFaster sync', undefined);
    expect(at(located)).toMatchObject({ text: 'notes\nFaster sync', offset: 8 });
    expect(located.quote.pieces).toEqual([[{ t: 'text', v: 'notes' }], [{ t: 'text', v: 'Faster ' }, { t: 'b', c: [{ t: 'text', v: 'sync' }] }]]);
    const list = locateRichQuote(message, 7, 'one two three', undefined);
    expect(list.quote.pieces).toEqual([[{ t: 'text', v: 'one' }], [{ t: 'text', v: 'two' }], [{ t: 'i', c: [{ t: 'text', v: 'three' }] }]]);
    expect(list.quote.text).toBe('one\ntwo\nthree');
    // The credit of a quote block is a text of its own.
    expect(locateRichQuote(message, 7, 'words Ann', undefined).quote.pieces).toEqual([[{ t: 'text', v: 'words' }], [{ t: 'text', v: 'Ann' }]]);
  });

  it('quotes a formula whole or not at all', () => {
    expect(locateRichQuote(message, 7, 'E=mc^2', undefined).quote.pieces).toEqual([[{ t: 'math', src: 'E=mc^2' }]]);
    expect(failure(() => locateRichQuote(message, 7, 'C1 E=mc', undefined))).toBe('INVALID_ARGUMENT: The quote cuts the formula "E=mc^2" of message 7: quote it whole or leave it out.');
    const inline = rich(paragraph(concat(plain('So '), new Api.TextMath({ source: 'x^2' }), plain(' grows.'))));
    expect(locateRichQuote(inline, 7, 'So x^2 grows', undefined).quote.pieces).toEqual([[{ t: 'text', v: 'So ' }, { t: 'math', src: 'x^2' }, { t: 'text', v: ' grows' }]]);
    expect(failure(() => locateRichQuote(inline, 7, 'x^', undefined))).toContain('The quote cuts the formula "x^2"');
  });

  it('keeps dates, custom emoji, spoilers, sub and sup, and the new words of a correction', () => {
    const styled = rich(paragraph(concat(
      new Api.TextDate({ text: plain('Monday'), date: 1790000000, longDate: true }), plain(' '), new Api.TextCustomEmoji({ documentId: bigInt('5368324170671202286'), alt: '👍' }), plain(' '),
      new Api.TextSpoiler({ text: plain('secret') }), plain(' H'), new Api.TextSubscript({ text: plain('2') }), plain('O x'), new Api.TextSuperscript({ text: plain('2') }), plain(' '),
      new Api.TextDiff({ text: plain('new'), oldText: plain('old') }), plain(' '), new Api.TextMarked({ text: plain('marked') }))));
    const located = locateRichQuote(styled, 7, 'Monday 👍 secret H2O x2 new marked', undefined);
    expect(located.quote.pieces).toEqual([[
      { t: 'date', date: 1790000000, flags: ['longDate'], c: [{ t: 'text', v: 'Monday' }] }, { t: 'text', v: ' ' }, { t: 'emoji', id: '5368324170671202286', alt: '👍' }, { t: 'text', v: ' ' },
      { t: 'spoiler', c: [{ t: 'text', v: 'secret' }] }, { t: 'text', v: ' H' }, { t: 'sub', c: [{ t: 'text', v: '2' }] }, { t: 'text', v: 'O x' }, { t: 'sup', c: [{ t: 'text', v: '2' }] },
      { t: 'text', v: ' new marked' }]]);
    expect(located.notes).toHaveLength(1);
    // What Telegram links by itself is no formatting of the author.
    const linked = rich(paragraph(concat(plain('Ask '), new Api.TextMention({ text: plain('@devwip') }), plain(' about '), new Api.TextHashtag({ text: plain('#release') }))));
    expect(locateRichQuote(linked, 7, 'Ask @devwip about #release', undefined)).toMatchObject({ notes: [], quote: { pieces: [[{ t: 'text', v: 'Ask @devwip about #release' }]] } });
  });

  it('reads captions and credits of files, details, galleries and nested quotes in the order a reader sees them', () => {
    const files = rich(
      new Api.PageBlockPhoto({ photoId: bigInt(1), caption: caption(plain('Photo caption'), plain('Photo credit')) }),
      new Api.PageBlockDetails({ title: plain('More'), blocks: [paragraph(plain('Hidden'))] }),
      new Api.PageBlockCollage({ items: [new Api.PageBlockVideo({ videoId: bigInt(2), caption: caption(plain('Inner')) })], caption: caption(plain('Gallery')) }),
      new Api.PageBlockBlockquoteBlocks({ blocks: [paragraph(plain('Quoted'))], caption: plain('Credit') }),
      new Api.PageBlockPullquote({ text: plain('Big'), caption: new Api.TextEmpty() }),
      new Api.PageBlockPreformatted({ text: plain('code()'), language: 'ts' }),
      new Api.PageBlockFooter({ text: plain('Fine print') }),
      new Api.PageBlockButtonRow({ buttons: [] }),
      new Api.PageBlockOrderedList({ items: [new Api.PageListOrderedItemText({ num: '1', text: plain('first') })] }),
    );
    expect(richQuoteText(files, 7)).toBe('Photo caption\nPhoto credit\nMore\nHidden\nInner\nGallery\nQuoted\nCredit\nBig\ncode()\nFine print\nfirst');
  });

  it('reads covers, authors, embedded posts, maps, audio, documents, slideshows, table titles, related articles and ordered items of blocks', () => {
    const blocks = rich(
      new Api.PageBlockCover({ cover: new Api.PageBlockPhoto({ photoId: bigInt(1), caption: caption(plain('Cover caption')) }) }),
      new Api.PageBlockAuthorDate({ author: plain('Ann Lee'), publishedDate: 0 }),
      new Api.PageBlockEmbedPost({ url: 'https://example.org', webpageId: bigInt.zero, authorPhotoId: bigInt.zero, author: 'x', date: 0,
        blocks: [paragraph(plain('Embedded'))], caption: caption(plain('Post caption'), plain('Post credit')) }),
      new Api.PageBlockEmbed({ caption: caption(plain('Embed caption')) }),
      new Api.PageBlockMap({ geo: new Api.GeoPointEmpty(), zoom: 1, w: 1, h: 1, caption: caption(plain('Map caption')) }),
      new Api.PageBlockAudio({ audioId: bigInt(3), caption: caption(plain('Audio caption')) }),
      new Api.PageBlockDocument({ documentId: bigInt(4), caption: caption(plain('Document caption')) }),
      new Api.PageBlockSlideshow({ items: [new Api.PageBlockPhoto({ photoId: bigInt(5), caption: caption(plain('Slide')) })], caption: caption(plain('Show')) }),
      new Api.PageBlockTable({ title: plain('Table title'), rows: [] }),
      new Api.PageBlockRelatedArticles({ title: plain('Related'), articles: [] }),
      new Api.PageBlockOrderedList({ items: [new Api.PageListOrderedItemBlocks({ num: '1', blocks: [paragraph(plain('Ordered block'))] })] }),
    );
    expect(richQuoteText(blocks, 7)).toBe(['Cover caption', 'Ann Lee', 'Embedded', 'Post caption', 'Post credit', 'Embed caption', 'Map caption', 'Audio caption',
      'Document caption', 'Slide', 'Show', 'Table title', 'Related', 'Ordered block'].join('\n'));
  });

  it('counts the place in UTF-16 units and the characters a reader sees in code points', () => {
    const emoji = rich(paragraph(plain('😀 smile')), paragraph(plain('next')));
    expect(locateRichQuote(emoji, 7, 'next', undefined)).toMatchObject({ quote: { offset: '😀 smile\n'.length, pieces: [[{ t: 'text', v: 'next' }]] }, from: 9, total: 12 });
    expect(locateRichQuote(emoji, 7, 'smile next', undefined).quote.pieces).toEqual([[{ t: 'text', v: 'smile' }], [{ t: 'text', v: 'next' }]]);
  });

  it('keeps whole characters: a letter with its marks, and an invisible joiner after the last letter', () => {
    expect(failure(() => locateRichQuote(rich(paragraph(plain('café ok'))), 7, 'cafe', undefined))).toContain('The quote splits a character of message 7');
    expect(locateRichQuote(rich(paragraph(plain('ab‍c'))), 7, 'ab', undefined).quote.pieces).toEqual([[{ t: 'text', v: 'ab‍' }]]);
  });

  it('leaves an image out with a note, and quotes a custom emoji whole or not at all', () => {
    const image = rich(paragraph(concat(plain('a '), new Api.TextImage({ documentId: bigInt(9), w: 1, h: 1 }), plain(' b'))));
    expect(locateRichQuote(image, 7, 'a b', undefined)).toMatchObject({ quote: { pieces: [[{ t: 'text', v: 'a  b' }]] }, notes: [expect.stringContaining('or an image')] });
    const emoji = rich(paragraph(concat(plain('x '), new Api.TextCustomEmoji({ documentId: bigInt(8), alt: '👍👍' }))));
    expect(failure(() => locateRichQuote(emoji, 7, 'x 👍', undefined))).toBe('INVALID_ARGUMENT: The quote cuts the custom emoji 👍👍 of message 7: quote it whole or leave it out.');
    expect(locateRichQuote(emoji, 7, 'x 👍👍', undefined).quote.pieces).toEqual([[{ t: 'text', v: 'x ' }, { t: 'emoji', id: '8', alt: '👍👍' }]]);
  });

  it('refuses what it cannot quote: no texts, too many texts, words not in the texts, and a message it cannot read', () => {
    expect(failure(() => locateRichQuote(rich(new Api.PageBlockDivider()), 7, 'x', undefined))).toBe('INVALID_ARGUMENT: Message 7 has no text to quote. Omit "quote".');
    const many = rich(...Array.from({ length: 33 }, (_, index) => paragraph(plain(`p${index}`))));
    expect(locateRichQuote(many, 7, Array.from({ length: 32 }, (_, index) => `p${index}`).join(' '), undefined).quote.pieces).toHaveLength(32);
    expect(failure(() => locateRichQuote(many, 7, Array.from({ length: 33 }, (_, index) => `p${index}`).join(' '), undefined)))
      .toBe('INVALID_ARGUMENT: The quote runs over 33 texts of message 7, such as paragraphs, list items and table cells; Telegram quotes up to 32. Quote fewer words.');
    expect(failure(() => locateRichQuote(message, 7, 'Slower **sync**', undefined))).toContain('The quote is not a part of the texts of message 7. Quote its words without the Markdown');
    // Any words not found are told the markers of a reading are no part of the texts: italic, subscript and marks as well.
    for (const marked of ['and *soft* and', 'H~2~O', '==marked==']) expect(failure(() => locateRichQuote(message, 7, marked, undefined))).toContain('without the Markdown tg_get_message shows them in');
    expect(failure(() => locateRichQuote(message, 7, 'faster SYNC', undefined))).toBe('INVALID_ARGUMENT: The quote is not a part of the texts of message 7. It differs from the text in upper and lower case.');
    expect(failure(() => locateRichQuote({}, 7, 'x', undefined))).toContain('Message 7 holds a rich message this build cannot read, so it cannot be quoted.');
    expect(failure(() => locateRichQuote(rich({ className: 'PageBlockFuture' } as unknown as Api.TypePageBlock), 7, 'x', undefined))).toContain('holds a block this build cannot quote around (Future)');
    // A backslash a reading wrote before a marker is no part of the words.
    const marked = rich(paragraph(plain('a*b [c]')));
    expect(locateRichQuote(marked, 7, 'a\\*b \\[c\\]', undefined).quote.text).toBe('a*b [c]');
    // Places that overlap are each a place, and only those.
    expect(failure(() => locateRichQuote(rich(paragraph(plain('aaababab'))), 7, 'aab', 2))).toBe('INVALID_ARGUMENT: The quote stands once in message 7; "quote_occurrence":2 names none of them.');
    expect(failure(() => locateRichQuote(rich(paragraph(plain('abababa'))), 7, 'aba', undefined))).toContain('The quote stands 3 times in message 7.');
    // Equal places are picked by number.
    const twice = rich(paragraph(plain('same')), paragraph(plain('same')));
    expect(failure(() => locateRichQuote(twice, 7, 'same', undefined))).toContain('The quote stands 2 times in message 7.');
    expect(locateRichQuote(twice, 7, 'same', 2).quote.offset).toBe(5);
    expect(failure(() => locateRichQuote(twice, 7, 'same', 3))).toBe('INVALID_ARGUMENT: The quote stands 2 times in message 7; "quote_occurrence":3 names none of them.');
  });

  it('finds words copied with the Markdown of a reading: its styles, links, code, list markers, formulas and quote blocks', () => {
    const copied = locateRichQuote(message, 7, '**sync** and [docs](https://example.org/) with `npm i`.\n\n- one', undefined);
    expect(copied.quote.pieces).toEqual([[{ t: 'b', c: [{ t: 'text', v: 'sync' }] }, { t: 'text', v: ' and docs with npm i.' }], [{ t: 'text', v: 'one' }]]);
    expect(copied.notes).toContain('The quote was read as the Markdown tg_get_message shows: its markers are no part of the quoted words.');
    for (const formula of ['$E=mc^2$', '$$E=mc^2$$']) expect(locateRichQuote(message, 7, formula, undefined).quote.pieces).toEqual([[{ t: 'math', src: 'E=mc^2' }]]);
    // A reading shows the credit of a quote block first; a quote counts it after the words, and so does the Markdown read back.
    expect(locateRichQuote(message, 7, '::: quote | Ann\nWise words\n:::', undefined).quote.pieces).toEqual([[{ t: 'text', v: 'Wise words' }], [{ t: 'text', v: 'Ann' }]]);
    // Words found as written are taken as written.
    expect(locateRichQuote(rich(paragraph(plain('a **literal** b'))), 7, 'a **literal** b', undefined)).toMatchObject({ notes: [], quote: { pieces: [[{ t: 'text', v: 'a **literal** b' }]] } });
  });

  it('finds where the Markdown a quote copied fits: the same words with at least its formatting, in the same kind of block', () => {
    const bold = (text: string) => new Api.TextBold({ text: plain(text) });
    // Two places hold **sync**: the plain word of the heading is no place of it. Which one was copied, the Markdown does not tell,
    // with quote_occurrence or without; the words alone are counted wherever they stand.
    const twice = rich(new Api.PageBlockHeading2({ text: plain('Sync notes: sync') }), paragraph(concat(plain('Faster '), bold('sync'))), paragraph(concat(plain('More '), bold('sync'), plain(' here'))));
    expect(failure(() => locateRichQuote(twice, 7, '**sync**', undefined))).toBe(several(2, 3));
    expect(failure(() => locateRichQuote(twice, 7, '**sync**', 1))).toBe(several(2, 3));
    expect(failure(() => locateRichQuote(twice, 7, 'sync', undefined))).toContain('The quote stands 3 times in message 7.');
    expect(locateRichQuote(twice, 7, 'sync', 2).quote.offset).toBe('Sync notes: sync\nFaster '.length);
    expect(failure(() => locateRichQuote(twice, 7, 'sync', 4))).toContain('The quote stands 3 times in message 7; "quote_occurrence":4 names none of them.');
    // More words fit in one place.
    expect(locateRichQuote(twice, 7, '**sync** here', undefined).quote.offset).toBe('Sync notes: sync\nFaster sync\nMore '.length);
    expect(failure(() => locateRichQuote(twice, 7, '**sync** here', 2))).toContain('The quote stands once in message 7; "quote_occurrence":2 names none of them.');
    // The number of an item, its checkbox and the level of a heading are part of what the Markdown copied.
    const item = (text: string, num: string, checked?: boolean) => new Api.PageListOrderedItemText({ num, text: plain(text), ...(checked === undefined ? {} : { checkbox: true, checked }) });
    const steps = rich(new Api.PageBlockOrderedList({ items: ['Install', 'Run', 'Test', 'Ship', 'Wait', 'Read', 'Install'].map((text, index) => item(text, String(index + 1))) }),
      new Api.PageBlockList({ items: [new Api.PageListItemText({ text: plain('Ship it'), checkbox: true, checked: false })] }),
      new Api.PageBlockList({ items: [new Api.PageListItemText({ text: plain('Configure') })] }));
    expect(at(locateRichQuote(steps, 7, '7. Install', undefined))).toMatchObject({ offset: 'Install\nRun\nTest\nShip\nWait\nRead\n'.length });
    expect(locateRichQuote(steps, 7, '1. Install', undefined).quote.offset).toBe(0);
    const elsewhere = 'Its words stand there, but tg_get_message shows them with other formatting or in another block: quote the words alone, without Markdown.';
    // A list counting down, or with an item numbered on its own, is quoted with the numbers readers see.
    const counted = (text: string, value: number, type?: string) => new Api.PageListOrderedItemBlocks({ num: type === 'a' ? 'abcdefg'[value - 1]! : String(value), value,
      ...(type ? { type } : {}), blocks: [paragraph(plain(text))] });
    const down = rich(new Api.PageBlockOrderedList({ reversed: true, start: 0, items: [counted('three', 3), counted('two', 2), counted('one', 1)] }),
      new Api.PageBlockOrderedList({ start: 0, items: [counted('first', 1, 'a'), counted('fifth', 5, 'a'), counted('sixth in digits', 6)] }));
    expect(locateRichQuote(down, 7, '2. two', undefined).quote.offset).toBe('three\n'.length);
    expect(locateRichQuote(down, 7, '2. two\n1. one', undefined).quote.text).toBe('two\none');
    expect(locateRichQuote(down, 7, '6. sixth in digits', undefined).quote.text).toBe('sixth in digits');
    for (const copy of ['1. two', '5. fifth', '4. two']) expect(failure(() => locateRichQuote(down, 7, copy, undefined))).toContain(elsewhere);
    for (const copy of ['8. Install', '- [x] Ship it', '## Configure', '> Configure']) expect(failure(() => locateRichQuote(steps, 7, copy, undefined))).toContain(elsewhere);
    expect(locateRichQuote(steps, 7, '- [ ] Ship it', undefined).quote.text).toBe('Ship it');
    // A heading of another level, and a text the Markdown places that starts amid a text of the message, stand nowhere.
    const headed = rich(new Api.PageBlockHeading2({ text: plain('Configure') }), new Api.PageBlockHeading2({ text: plain('Install and configure') }));
    expect(locateRichQuote(headed, 7, '## Configure', undefined).quote.offset).toBe(0);
    expect(failure(() => locateRichQuote(headed, 7, '# Configure', undefined))).toContain(elsewhere);
    // The words of a heading in other upper and lower case are told as such, though the lower case stands in another text.
    expect(failure(() => locateRichQuote(headed, 7, '## configure', undefined))).toBe('INVALID_ARGUMENT: The quote is not a part of the texts of message 7. It differs from the text in upper and lower case.');
    // Also after a letter whose lower case is longer.
    const dotted = rich(paragraph(plain('\u0130stanbul')), new Api.PageBlockHeading2({ text: plain('Configure') }), paragraph(plain('configure')));
    expect(failure(() => locateRichQuote(dotted, 7, '## configure', undefined))).toBe('INVALID_ARGUMENT: The quote is not a part of the texts of message 7. It differs from the text in upper and lower case.');
    // A formula stated stands only where the message holds one.
    expect(failure(() => locateRichQuote(rich(paragraph(plain('E=mc^2 holds'))), 7, '$E=mc^2$', undefined))).toContain(elsewhere);
    // A code block copied with its fences: its own whitespace is no part of the quoted words.
    expect(at(locateRichQuote(rich(paragraph(plain('x')), new Api.PageBlockPreformatted({ text: plain('  indented'), language: '' })), 7, '```\n  indented\n```', undefined)))
      .toEqual({ text: 'indented', offset: 4, pieces: [[{ t: 'text', v: 'indented' }]] });
    // A link to another place, and bold where the words are plain, are other formatting.
    const linked = rich(paragraph(concat(new Api.TextUrl({ text: plain('docs'), url: 'https://b.example', webpageId: bigInt.zero }), plain(' sync now'))));
    expect(failure(() => locateRichQuote(linked, 7, '[docs](https://a.example)', undefined))).toContain(elsewhere);
    expect(failure(() => locateRichQuote(linked, 7, '**sync** now', undefined))).toContain(elsewhere);
    expect(locateRichQuote(linked, 7, '[docs](https://b.example) sync', undefined).quote.text).toBe('docs sync');
    // A style the copy leaves out may stand there, as when it starts inside bold words; a style it states must.
    expect(locateRichQuote(message, 7, 'sync and docs with npm i.\n\n- one', undefined).quote.pieces)
      .toEqual([[{ t: 'b', c: [{ t: 'text', v: 'sync' }] }, { t: 'text', v: ' and docs with npm i.' }], [{ t: 'text', v: 'one' }]]);
    expect(locateRichQuote(message, 7, '- two\n- *three*', undefined).quote.text).toBe('two\nthree');
    expect(failure(() => locateRichQuote(message, 7, '- *two*', undefined))).toContain(elsewhere);
    // Words the copy states in bold stand in bold and italic; bold and italic stated do not stand in bold alone.
    const styled = rich(paragraph(concat(plain('It is '), new Api.TextBold({ text: new Api.TextItalic({ text: plain('very fast') }) }), plain(', '), bold('fast'), plain(' and safe.'))));
    expect(locateRichQuote(styled, 7, 'is **very fast**,', undefined).quote.offset).toBe(3);
    expect(failure(() => locateRichQuote(styled, 7, ', ***fast*** and', undefined))).toContain(elsewhere);
    // Words copied with Markdown in other upper and lower case, and Markdown that would split a letter with its mark.
    expect(failure(() => locateRichQuote(twice, 7, 'Faster **SYNC**', undefined))).toBe('INVALID_ARGUMENT: The quote is not a part of the texts of message 7. It differs from the text in upper and lower case.');
    expect(failure(() => locateRichQuote(rich(paragraph(bold('cafe\u0301 time'))), 7, '**cafe**', undefined))).toContain('The quote splits a character of message 7');
  });

  it('refuses a quote that reads one way as its characters and another as Markdown, and tells how to name either', () => {
    const twoWays = 'INVALID_ARGUMENT: The quote reads two ways in message 7: its characters stand in one place and the Markdown tg_get_message shows in another. To quote the formatted words, write them without Markdown and pick the place with "quote_occurrence"; to quote the characters, copy them with the code marks or escapes tg_get_message shows around them.';
    // The reading escapes the stars the author wrote: bare stars are Markdown.
    const urgent = rich(paragraph(plain('He wrote *urgent* in the subject.')), paragraph(concat(plain('This is '), new Api.TextItalic({ text: plain('urgent') }))));
    expect(failure(() => locateRichQuote(urgent, 7, '*urgent*', undefined))).toBe(twoWays);
    expect(locateRichQuote(urgent, 7, '\\*urgent\\*', undefined).quote.offset).toBe(9);
    expect(locateRichQuote(urgent, 7, 'urgent', 2).quote.pieces).toEqual([[{ t: 'i', c: [{ t: 'text', v: 'urgent' }] }]]);
    // Code shows its characters as they are: its marks tell it from the styled words.
    const code = rich(paragraph(concat(plain('Use '), new Api.TextFixed({ text: plain('**bold**') }), plain(' for '), new Api.TextBold({ text: plain('bold') }), plain(' text.'))));
    expect(failure(() => locateRichQuote(code, 7, '**bold**', undefined))).toBe(twoWays);
    expect(locateRichQuote(code, 7, '`**bold**`', undefined).quote).toMatchObject({ text: '**bold**', offset: 4 });
    expect(locateRichQuote(code, 7, 'bold', 2).quote.pieces).toEqual([[{ t: 'b', c: [{ t: 'text', v: 'bold' }] }]]);
    const block = rich(new Api.PageBlockPreformatted({ text: plain('- milk\n- eggs'), language: '' }), new Api.PageBlockList({ items: ['milk', 'eggs'].map(text => new Api.PageListItemText({ text: plain(text) })) }));
    expect(failure(() => locateRichQuote(block, 7, '- milk\n- eggs', undefined))).toBe(twoWays);
    expect(locateRichQuote(block, 7, '```\n- milk\n- eggs\n```', undefined).quote.offset).toBe(0);
    expect(locateRichQuote(block, 7, 'milk eggs', undefined).quote.offset).toBe('- milk\n- eggs\n'.length);
  });

  it('takes the one place a copy with Markdown fits, and asks for its words alone where several fit', () => {
    const bold = (text: string | Api.TypeRichText) => new Api.TextBold({ text: typeof text === 'string' ? plain(text) : text });
    const formatted = 'with the formatting it shows, and its Markdown does not tell which one it was copied from';
    // A copy may leave out a style around its words, or close bold that goes on: bold over both words holds the bold it states.
    const faster = rich(paragraph(concat(bold('Faster sync'), plain(' today'))), paragraph(concat(plain('Faster '), bold('sync'), plain(' now'))));
    for (const copy of ['Faster **sync**', '**sync**']) expect(failure(() => locateRichQuote(faster, 7, copy, undefined))).toContain(formatted);
    expect(at(locateRichQuote(faster, 7, '**Faster sync**', undefined))).toMatchObject({ offset: 0, text: 'Faster sync' });
    expect(at(locateRichQuote(faster, 7, '**Faster**', undefined))).toMatchObject({ offset: 0, text: 'Faster' });
    expect(locateRichQuote(faster, 7, '**sync** today', undefined).quote.offset).toBe('Faster '.length);
    // Formatting the copy states that one place lacks, a formula among other words, and an item in a quote block.
    const underlined = rich(paragraph(concat(new Api.TextUnderline({ text: bold('sync') }), plain(' x'))), paragraph(concat(plain('y '), bold('sync'))));
    expect(failure(() => locateRichQuote(underlined, 7, '**sync**', undefined))).toBe(several(2, 2));
    expect(locateRichQuote(underlined, 7, '__**sync**__', undefined).quote.offset).toBe(0);
    expect(locateRichQuote(rich(paragraph(concat(new Api.TextMath({ source: 'x' }), plain(' '), new Api.TextMath({ source: 'y' })))), 7, '$y$', undefined).quote.offset).toBe(2);
    const items = rich(new Api.PageBlockList({ items: [new Api.PageListItemText({ text: plain('Install') })] }),
      new Api.PageBlockBlockquoteBlocks({ blocks: [new Api.PageBlockList({ items: [new Api.PageListItemText({ text: plain('Install') })] })], caption: new Api.TextEmpty() }));
    expect(failure(() => locateRichQuote(items, 7, '- Install', undefined))).toBe(several(2, 2));
    expect(locateRichQuote(items, 7, '> - Install', undefined).quote.offset).toBe('Install\n'.length);
    const nested = rich(paragraph(plain('Install')), items.blocks[1]!);
    expect(locateRichQuote(nested, 7, '- Install', undefined).quote.offset).toBe('Install\n'.length);
    // A text the copy places after its first must stand so too.
    expect(failure(() => locateRichQuote(rich(paragraph(bold('x')), paragraph(plain('y'))), 7, '**x**\n\n- y', undefined))).toContain('Its words stand there, but tg_get_message shows them');
    // A text or a line the copy starts after its first character starts one in the message; one the message starts the copy may not.
    const split = rich(paragraph(concat(bold('a'), plain(' b'))), paragraph(plain('c')), paragraph(concat(bold('a'), plain(' b c'))));
    expect(locateRichQuote(split, 7, '**a** b\n\nc', undefined).quote.offset).toBe(0);
    expect(locateRichQuote(split, 7, '**a** b\nc', undefined).quote.offset).toBe(0);
    expect(failure(() => locateRichQuote(split, 7, '**a** b c', undefined))).toBe(`${several(2, 2)} Of them, number 1 runs across texts, as from one item of a list into the next.`);
    const broken = rich(paragraph(concat(bold('a'), plain(' b\nc'))), paragraph(concat(bold('a'), plain(' b c'))));
    expect(locateRichQuote(broken, 7, '**a** b\nc', undefined).quote.offset).toBe(0);
    // Custom emoji side by side, also with spaces in the target.
    const emoji = () => new Api.TextCustomEmoji({ documentId: bigInt(1), alt: '😀' });
    const smiles = rich(paragraph(concat(emoji(), emoji())), paragraph(concat(plain('x '), emoji())));
    for (const copy of ['![😀](tg://emoji?id=1)', '![😀]( tg://emoji?id=1 )']) expect(failure(() => locateRichQuote(smiles, 7, copy, undefined))).toBe(several(3, 3));
    // Where the words stand in a caption or a credit, the order they are counted in is told: a reading shows those first.
    const order = ' They are counted in the order of the texts, where a caption or a credit follows the other texts of its block.';
    const credit = rich(new Api.PageBlockBlockquoteBlocks({ blocks: [paragraph(concat(bold('Ann'), plain(' said')))], caption: bold('Ann') }));
    expect(renderRich(readRich(credit)!.doc, true)).toBe('::: quote | **Ann**\n**Ann** said\n:::');
    expect(failure(() => locateRichQuote(credit, 7, '**Ann**', undefined))).toBe(several(2, 2) + order);
    expect(failure(() => locateRichQuote(credit, 7, 'Ann', undefined))).toBe(`INVALID_ARGUMENT: The quote stands 2 times in message 7. Add "quote_occurrence" (1 to 2) to pick one, or quote more words.${order}`);
    expect(locateRichQuote(credit, 7, 'Ann', 2).quote.offset).toBe('Ann said\n'.length);
    const sea = () => caption(bold('Sea'));
    const collage = rich(new Api.PageBlockCollage({ items: [new Api.PageBlockPhoto({ photoId: bigInt(1), caption: sea() })], caption: sea() }));
    expect(failure(() => locateRichQuote(collage, 7, '**Sea**', undefined))).toBe(several(2, 2) + order);
    const pulled = rich(new Api.PageBlockPullquote({ text: concat(bold('Bob'), plain(' said')), caption: bold('Bob') }));
    expect(failure(() => locateRichQuote(pulled, 7, 'Bob', undefined))).toContain(order);
    const page = rich(new Api.PageBlockEmbed({ caption: caption(plain('Sea')) }), paragraph(plain('Sea')));
    expect(failure(() => locateRichQuote(page, 7, 'Sea', undefined))).toBe('INVALID_ARGUMENT: The quote stands 2 times in message 7. Add "quote_occurrence" (1 to 2) to pick one, or quote more words.');
    const post = rich(new Api.PageBlockEmbedPost({ url: 'https://example.org', webpageId: bigInt.zero, authorPhotoId: bigInt.zero, author: 'x', date: 0,
      blocks: [paragraph(plain('Sea'))], caption: caption(plain('Sea')) }));
    expect(failure(() => locateRichQuote(post, 7, 'Sea', undefined))).toContain(order);
    // The places that run across texts are named, the first five of many.
    const pairs = rich(...Array.from({ length: 7 }, () => new Api.PageBlockList({ items: ['a', 'b'].map(text => new Api.PageListItemText({ text: plain(text) })) })), paragraph(plain('a b')));
    expect(failure(() => locateRichQuote(pairs, 7, 'a b', undefined))).toBe('INVALID_ARGUMENT: The quote stands 8 times in message 7. Add "quote_occurrence" (1 to 8) to pick one, or quote more words. '
      + 'Of them, numbers 1, 2, 3, 4, 5 and 2 more run across texts, as from one item of a list into the next.');
    // Also where a place runs out of a credit into the next text.
    expect(failure(() => locateRichQuote(rich(new Api.PageBlockBlockquote({ text: plain('Wise'), caption: plain('Ann') }), paragraph(plain('said hi')), paragraph(plain('Ann said'))), 7, 'Ann said', undefined)))
      .toBe(`INVALID_ARGUMENT: The quote stands 2 times in message 7. Add "quote_occurrence" (1 to 2) to pick one, or quote more words. Of them, number 1 runs across texts, as from one item of a list into the next.${order}`);
    // A request picks one of the first 10,000 places.
    expect(failure(() => locateRichQuote(rich(paragraph(plain('a '.repeat(10_001)))), 7, 'a', undefined))).toBe('INVALID_ARGUMENT: The quote stands 10001 times in message 7. Add "quote_occurrence" (1 to 10000) to pick one, or quote more words.');
    // Also where a place runs into a caption or a credit.
    expect(failure(() => locateRichQuote(rich(new Api.PageBlockBlockquote({ text: plain('Wise words'), caption: plain('Ann') }), paragraph(plain('Some words Ann wrote'))), 7, 'words Ann', undefined)))
      .toBe(`INVALID_ARGUMENT: The quote stands 2 times in message 7. Add "quote_occurrence" (1 to 2) to pick one, or quote more words. Of them, number 1 runs across texts, as from one item of a list into the next.${order}`);
    // A caption and a credit of a photo, and a table caption, come first both ways.
    const photo = rich(new Api.PageBlockPhoto({ photoId: bigInt(1), caption: caption(plain('Sea'), plain('Bob')) }), paragraph(plain('Sea')));
    expect(failure(() => locateRichQuote(photo, 7, 'Sea', undefined))).toBe('INVALID_ARGUMENT: The quote stands 2 times in message 7. Add "quote_occurrence" (1 to 2) to pick one, or quote more words.');
    const table = rich(new Api.PageBlockTable({ title: plain('Sea'), rows: [new Api.PageTableRow({ cells: [new Api.PageTableCell({ text: plain('Sea') })] })] }));
    expect(failure(() => locateRichQuote(table, 7, 'Sea', undefined))).toBe('INVALID_ARGUMENT: The quote stands 2 times in message 7. Add "quote_occurrence" (1 to 2) to pick one, or quote more words.');
    // A copy of one character at the end of the message.
    const last = rich(paragraph(concat(new Api.TextBold({ text: new Api.TextItalic({ text: plain('b') }) }), plain(' x'))), paragraph(concat(plain('y '), bold('b'))));
    expect(failure(() => locateRichQuote(last, 7, '**b**', undefined))).toBe(several(2, 2));
    expect(locateRichQuote(last, 7, '***b***', undefined).quote.offset).toBe(0);
    // A long quote in a message of the same words over and over, where it stands in thousands of places, is found at once; so is a
    // copy of many lines of a quote block of many lines.
    const same = rich(paragraph(new Api.TextBold({ text: new Api.TextItalic({ text: plain('a '.repeat(16000).trim()) }) })));
    const lines = rich(new Api.PageBlockBlockquote({ text: plain(Array.from({ length: 15000 }, () => 'x').join('\n')), caption: new Api.TextEmpty() }));
    const started = performance.now();
    expect(failure(() => locateRichQuote(same, 7, `***${'a '.repeat(4000).trim()}***`, undefined))).toBe(several(12001, 12001));
    expect(failure(() => locateRichQuote(same, 7, `**${'a '.repeat(2000).trim()}** ${'a '.repeat(2000).trim()}`, undefined))).toBe(several(12001, 12001));
    expect(failure(() => locateRichQuote(lines, 7, Array.from({ length: 2000 }, () => '> x').join('\n'), undefined))).toBe(several(13001, 13001));
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('places the items, headings and lines of quote blocks and code a copy marks', () => {
    const bold = (text: string) => new Api.TextBold({ text: plain(text) });
    const item = (text: Api.TypeRichText | string) => new Api.PageListItemText({ text: typeof text === 'string' ? plain(text) : text });
    const quote = (...blocks: Api.TypePageBlock[]) => new Api.PageBlockBlockquoteBlocks({ blocks, caption: new Api.TextEmpty() });
    // A line that goes on an item, a heading or a numbered item is no start of one.
    const steps = rich(new Api.PageBlockList({ items: [item('Step one\nInstall'), item('Install')] }));
    expect(locateRichQuote(steps, 7, '- Install', undefined).quote.offset).toBe('Step one\nInstall\n'.length);
    const headings = rich(new Api.PageBlockHeading2({ text: plain('Title\nConfigure') }), new Api.PageBlockHeading2({ text: plain('Configure') }));
    expect(locateRichQuote(headings, 7, '## Configure', undefined).quote.offset).toBe('Title\nConfigure\n'.length);
    const numbered = rich(new Api.PageBlockOrderedList({ items: [new Api.PageListOrderedItemText({ num: '1', text: plain('First\nSecond') }), new Api.PageListOrderedItemText({ num: '2', text: plain('Second') })] }));
    expect(failure(() => locateRichQuote(numbered, 7, '1. Second', undefined))).toContain('Its words stand there, but tg_get_message shows them');
    expect(locateRichQuote(numbered, 7, '2. Second', undefined).quote.offset).toBe('First\nSecond\n'.length);
    // A copy with the fences of a code block is all of one: a line of a code block is copied without them.
    const fenced = (...blocks: Api.TypePageBlock[]) => rich(paragraph(plain('b')), new Api.PageBlockPreformatted({ text: plain('a\nb\nc'), language: '' }), ...blocks);
    expect(failure(() => locateRichQuote(fenced(), 7, '```\nb\n```', undefined))).toContain('Its words stand there, but tg_get_message shows them');
    expect(locateRichQuote(fenced(new Api.PageBlockPreformatted({ text: plain('b'), language: '' })), 7, '```\nb\n```', undefined).quote.offset).toBe('b\na\nb\nc\n'.length);
    // Words copied without the marks of their block fit there as well: in a quote block with a credit, an item nested by its indentation
    // alone, and a line that goes on an item.
    const credited = rich(new Api.PageBlockBlockquote({ text: concat(bold('Wise'), plain(' words')), caption: plain('Ann') }), paragraph(concat(plain('Some '), bold('Wise'), plain(' words'))));
    expect(failure(() => locateRichQuote(credited, 7, '**Wise** words', undefined))).toBe(several(2, 2));
    const indented = rich(new Api.PageBlockList({ items: [new Api.PageListItemBlocks({ blocks: [paragraph(plain('outer')), new Api.PageBlockList({ items: [item('inner')] })] }), item('inner')] }));
    expect(renderRich(readRich(indented)!.doc, true)).toBe('- outer\n\n  - inner\n- inner');
    expect(failure(() => locateRichQuote(indented, 7, '  - inner', undefined))).toBe(several(2, 2));
    const going = rich(new Api.PageBlockList({ items: [item(concat(plain('Step one\n'), bold('Install'), plain(' now')))] }), paragraph(concat(plain('Then '), bold('Install'), plain(' now'))));
    expect(failure(() => locateRichQuote(going, 7, '**Install** now', undefined))).toBe(several(2, 2));
    // A line copied with "> " is a line of words or code in a quote block, at any depth of the blocks in it: a line that goes on an
    // item, a nested item, the body of a details block, a line of code, and the first line of an item, shown with its marker.
    const lines = (...blocks: Api.TypePageBlock[]) => rich(quote(...blocks), quote(paragraph(plain('Install'))));
    for (const message of [lines(new Api.PageBlockList({ items: [item('Step one\nInstall')] })), lines(new Api.PageBlockPreformatted({ text: plain('a\nInstall'), language: '' })),
      lines(new Api.PageBlockPreformatted({ text: plain('Install'), language: '' })), lines(new Api.PageBlockList({ items: [item('Install')] })),
      rich(new Api.PageBlockBlockquoteBlocks({ blocks: [paragraph(plain('Install'))], caption: plain('Ann') }), quote(paragraph(plain('Install'))))]) {
      expect(failure(() => locateRichQuote(message, 7, '> Install', undefined))).toBe(several(2, 2));
    }
    expect(locateRichQuote(lines(new Api.PageBlockList({ items: [item('Step one\nInstall')] })), 7, 'Install', 1).quote.offset).toBe('Step one\n'.length);
    // Not a paragraph outside a quote block, nor a line that goes on an item copied as an item of its own.
    expect(locateRichQuote(rich(quote(new Api.PageBlockList({ items: [item('Step one\nInstall')] })), paragraph(plain('Install now'))), 7, '> Install', undefined).quote.offset).toBe('Step one\n'.length);
    expect(failure(() => locateRichQuote(rich(quote(new Api.PageBlockList({ items: [item('Step one\nInstall')] }))), 7, '> - Install', undefined))).toContain('Its words stand there, but tg_get_message shows them');
    const deeper = rich(quote(new Api.PageBlockList({ items: [new Api.PageListItemBlocks({ blocks: [paragraph(plain('Step')), new Api.PageBlockList({ items: [item('Install')] })] })] })), quote(new Api.PageBlockList({ items: [item('Install')] })));
    expect(failure(() => locateRichQuote(deeper, 7, '>   - Install', undefined))).toBe(several(2, 2));
    const details = rich(quote(new Api.PageBlockDetails({ open: true, title: plain('More'), blocks: [paragraph(plain('Install now'))] })), quote(paragraph(plain('Install now'))));
    expect(failure(() => locateRichQuote(details, 7, '> Install now', undefined))).toBe(several(2, 2));
    // The start of a block in a quote block, copied without its closing lines, at any depth; and a block closed inside one left open.
    expect(locateRichQuote(details, 7, '> ::: details | More\n> Install now', undefined).quote).toMatchObject({ offset: 0, text: 'More\nInstall now' });
    const opened = rich(quote(new Api.PageBlockDetails({ open: true, title: plain('A'), blocks: [new Api.PageBlockDetails({ open: true, title: plain('B'), blocks: [paragraph(plain('Install'))] })] })), paragraph(plain('Install')));
    expect(locateRichQuote(opened, 7, '> ::: details open | A\n> ::: details open | B\n> Install', undefined).quote).toMatchObject({ offset: 0, text: 'A\nB\nInstall' });
    const open = (title: string, ...blocks: Api.TypePageBlock[]) => new Api.PageBlockDetails({ blocks, title: plain(title), open: true });
    const inner = rich(open('A', open('B', paragraph(plain('x'))), paragraph(plain('y'))), paragraph(plain('y')));
    expect(locateRichQuote(inner, 7, '::: details open | A\n::: details open | B\nx\n:::\ny', undefined).quote).toMatchObject({ offset: 0, text: 'A\nB\nx\ny' });
    // A quote block in an item is one too.
    const inItem = rich(new Api.PageBlockList({ items: [new Api.PageListItemBlocks({ blocks: [paragraph(plain('Step')), quote(paragraph(plain('Install')))] })] }), paragraph(plain('Install')));
    expect(locateRichQuote(inItem, 7, '> Install', undefined).quote.offset).toBe('Step\n'.length);
    // A heading in a quote block is shown with its marks; a line that goes on one is no heading of its own.
    const headed = rich(quote(new Api.PageBlockHeading2({ text: plain('Install') })), quote(paragraph(plain('Install'))));
    expect(failure(() => locateRichQuote(headed, 7, '> Install', undefined))).toBe(several(2, 2));
    expect(locateRichQuote(headed, 7, '> ## Install', undefined).quote.offset).toBe(0);
    const titled = rich(quote(new Api.PageBlockHeading2({ text: plain('Title\nConfigure') })), quote(new Api.PageBlockHeading2({ text: plain('Configure') })));
    expect(locateRichQuote(titled, 7, '> ## Configure', undefined).quote.offset).toBe('Title\nConfigure\n'.length);
    expect(failure(() => locateRichQuote(titled, 7, '> Configure', undefined))).toBe(several(2, 2));
    // Code is compared as its characters, whatever formatting the message holds inside it, and stands only where the message holds code.
    const fixed = rich(paragraph(concat(plain('Run '), new Api.TextFixed({ text: bold('npm i') }), plain(' first'))), paragraph(concat(plain('Or '), new Api.TextFixed({ text: plain('npm i') }), plain(' later'))));
    for (const copy of ['`npm i`', '``npm i``']) expect(failure(() => locateRichQuote(fixed, 7, copy, undefined))).toBe(several(2, 2));
    expect(locateRichQuote(fixed, 7, '`npm i` later', undefined).quote.offset).toBe('Run npm i first\nOr '.length);
    expect(failure(() => locateRichQuote(fixed, 7, '**`npm i`**', undefined))).toContain('Its words stand there, but tg_get_message shows them with other formatting');
    expect(locateRichQuote(rich(paragraph(plain('Run npm i')), paragraph(new Api.TextFixed({ text: plain('npm i') }))), 7, '`npm i`', undefined).quote.offset).toBe('Run npm i\n'.length);
    // The marks of an item, a numbered item and a quote line may be words amid a line, copied with the words after them.
    const note = (before: Api.TypeRichText, ...blocks: Api.TypePageBlock[]) => rich(paragraph(concat(before, bold('Note'))), ...blocks);
    expect(failure(() => locateRichQuote(note(plain('Read this - '), new Api.PageBlockList({ items: [item(bold('Note'))] })), 7, '- **Note**', undefined))).toBe(several(2, 2));
    expect(failure(() => locateRichQuote(note(plain('Step 1. '), new Api.PageBlockOrderedList({ items: [new Api.PageListOrderedItemText({ num: '1', text: bold('Note') })] })), 7, '1. **Note**', undefined))).toBe(several(2, 2));
    expect(failure(() => locateRichQuote(note(plain('a > '), quote(paragraph(bold('Note')))), 7, '> **Note**', undefined))).toBe(several(2, 2));
    expect(locateRichQuote(note(plain('Step 1. ')), 7, '1.  **Note**', undefined)).toMatchObject({ quote: { offset: 'Step '.length, text: '1. Note' },
      notes: ['The quote was read as the Markdown tg_get_message shows: "1." before its words stands in the message and is quoted, and its other markers are no part of the quoted words.'] });
    // Marked words that split a character are told so.
    expect(failure(() => locateRichQuote(rich(paragraph(concat(plain('Step 1. '), bold('x\u0301 y')))), 7, '1. **x**', undefined))).toContain('splits a character');
    // Not at the start of a text or a line, where a reading shows them escaped.
    const listed = (before: string) => rich(paragraph(concat(plain(before), bold('x'))), new Api.PageBlockList({ items: [item(bold('x'))] }));
    expect(renderRich(readRich(listed('- '))!.doc, true)).toBe('\\- **x**\n\n- **x**');
    expect(locateRichQuote(listed('- '), 7, '- **x**', undefined).quote.offset).toBe('- x\n'.length);
    expect(locateRichQuote(listed('a\n- '), 7, '- **x**', undefined).quote.offset).toBe('a\n- x\n'.length);
    // Not where they are words of another text, formatted, or other marks.
    expect(failure(() => locateRichQuote(rich(paragraph(plain('Step 1.')), paragraph(bold('Note'))), 7, '1. **Note**', undefined))).toContain('Its words stand there, but tg_get_message shows them');
    expect(failure(() => locateRichQuote(note(concat(plain('Step '), bold('1. '))), 7, '1. **Note**', undefined))).toContain('Its words stand there, but tg_get_message shows them');
    expect(failure(() => locateRichQuote(note(plain('Step 2. ')), 7, '1. **Note**', undefined))).toContain('Its words stand there, but tg_get_message shows them');
    const levels = rich(new Api.PageBlockHeading1({ text: plain('Configure') }), new Api.PageBlockHeading2({ text: plain('Configure') }));
    expect(locateRichQuote(levels, 7, '# Configure', undefined).quote.offset).toBe(0);
    const eleven = rich(new Api.PageBlockOrderedList({ items: Array.from({ length: 11 }, (_, index) => new Api.PageListOrderedItemText({ num: String(index + 1), text: plain(index % 10 === 0 ? 'Install' : `x${index}`) })) }));
    expect(locateRichQuote(eleven, 7, '1. Install', undefined).quote.offset).toBe(0);
    expect(locateRichQuote(eleven, 7, '11. Install', undefined).quote.offset).toBeGreaterThan(0);
  });

  it('reads a copy cut out of nested lists, code blocks and ::: blocks as the reading writes them', () => {
    const bold = (text: string) => new Api.TextBold({ text: plain(text) });
    const item = (text: Api.TypeRichText | string) => new Api.PageListItemText({ text: typeof text === 'string' ? plain(text) : text });
    const holding = (...blocks: Api.TypePageBlock[]) => new Api.PageListItemBlocks({ blocks });
    const numbered = (...items: Array<Api.TypePageListOrderedItem>) => new Api.PageBlockOrderedList({ items });
    const at = (num: string, text: Api.TypeRichText | string) => new Api.PageListOrderedItemText({ num, text: typeof text === 'string' ? plain(text) : text });
    const holds = (num: string, ...blocks: Api.TypePageBlock[]) => new Api.PageListOrderedItemBlocks({ num, blocks });
    // Items of a nested list copied with their indentation stay items of one list.
    const steps = numbered(at('1', 'Zero'), holds('2', paragraph(plain('Second')), new Api.PageBlockList({ items: [item(bold('a')), item('b')] })));
    const decoy = new Api.PageBlockList({ items: [holding(paragraph(bold('a')), new Api.PageBlockList({ items: [item('b')] }))] });
    expect(renderRich(readRich(rich(steps, paragraph(plain('sep')), decoy))!.doc, true)).toBe('1. Zero\n2. Second\n\n   - **a**\n   - b\n\nsep\n\n- **a**\n\n  - b');
    expect(locateRichQuote(rich(steps), 7, '\n   - **a**\n   - b\n', undefined).quote).toMatchObject({ offset: 'Zero\nSecond\n'.length, text: 'a\nb' });
    expect(failure(() => locateRichQuote(rich(steps, paragraph(plain('sep')), decoy), 7, '   - **a**\n   - b', undefined))).toBe(`${several(2, 2)} Of them, numbers 1 and 2 run across texts, as from one item of a list into the next.`);
    // A line indented less than the first keeps its words, and one indented more stays nested.
    expect(locateRichQuote(rich(steps, paragraph(plain('sep'))), 7, '   - b\n\nsep', undefined).quote.text).toBe('b\nsep');
    expect(locateRichQuote(rich(new Api.PageBlockList({ items: [item(bold('a')), item('b')] }), paragraph(plain('sep')), decoy), 7, '- **a**\n\n  - b', undefined).quote.offset).toBe('a\nb\nsep\n'.length);
    const deep = new Api.PageBlockOrderedList({ items: [holds('1', paragraph(plain('One')), new Api.PageBlockOrderedList({ items: [holds('1', paragraph(plain('Two')), new Api.PageBlockList({ items: [item(bold('a')), item('b')] }))] }))] });
    expect(renderRich(readRich(rich(deep))!.doc, true)).toBe('1. One\n\n   1. Two\n\n      - **a**\n      - b');
    expect(locateRichQuote(rich(deep), 7, '\n      - **a**\n      - b', undefined).quote.offset).toBe('One\nTwo\n'.length);
    const children = numbered(at('1', 'Zero'), holds('2', paragraph(plain('Second')), numbered(at('1', bold('a')), at('2', 'b'))));
    expect(locateRichQuote(rich(children), 7, '   1. **a**\n   2. b', undefined).quote.offset).toBe('Zero\nSecond\n'.length);
    // A copy from a nested numbered list into its parent states the number of the first item it copies of each.
    const outer = numbered(holds('1', paragraph(plain('outer')), numbered(at('1', 'inner a'), at('2', bold('inner b')))), at('2', 'outer2'));
    expect(locateRichQuote(rich(outer), 7, '   2. **inner b**\n2. outer2', undefined).quote).toMatchObject({ offset: 'outer\ninner a\n'.length, text: 'inner b\nouter2' });
    expect(failure(() => locateRichQuote(rich(outer, paragraph(plain('sep')), numbered(at('1', 'x'), at('2', bold('inner b')), at('3', 'outer2'))), 7, '   2. **inner b**\n2. outer2', undefined)))
      .toContain(several(2, 2));
    expect(failure(() => locateRichQuote(rich(outer), 7, '   1. **inner b**\n2. outer2', undefined))).toContain('Its words stand there, but tg_get_message shows them');
    // A ::: line that closes a block opened before the copy is left out, and a block the copy opens, also in an item, is closed.
    const details = rich(new Api.PageBlockDetails({ open: true, title: plain('More'), blocks: [paragraph(plain('Hidden'))] }), paragraph(plain('Next one')), paragraph(plain('Hidden Next one')));
    expect(locateRichQuote(details, 7, 'Hidden\n:::\n\nNext one', undefined).quote.offset).toBe('More\n'.length);
    const listed = rich(new Api.PageBlockList({ items: [holding(new Api.PageBlockDetails({ open: true, title: plain('More'), blocks: [paragraph(plain('Hidden'))] }))] }), paragraph(plain('More Hidden')));
    expect(renderRich(readRich(listed)!.doc, true)).toBe('- ::: details open | More\n  Hidden\n  :::\n\nMore Hidden');
    expect(locateRichQuote(listed, 7, '- ::: details open | More\n  Hidden', undefined).quote.offset).toBe(0);
    expect(locateRichQuote(rich(new Api.PageBlockBlockquoteBlocks({ blocks: [listed.blocks[0]!], caption: new Api.TextEmpty() }), paragraph(plain('More Hidden'))), 7, '> - ::: details open | More\n>   Hidden', undefined).quote.offset).toBe(0);
    // A code block opened with its language, or with words right after its fence, is closed at the end of the copy, and starts where a
    // text starts. A first fence right after words closes one opened before the copy; another fence without a language is not read.
    const code = (text: string, language = 'ts') => new Api.PageBlockPreformatted({ text: plain(text), language });
    const program = rich(paragraph(plain('const x = 1;')), code('x\nconst x = 1;'), code('const x = 1;\nrun(x);'));
    expect(locateRichQuote(program, 7, '```ts\nconst x = 1;', undefined).quote.offset).toBe('const x = 1;\nx\nconst x = 1;\n'.length);
    expect(locateRichQuote(rich(new Api.PageBlockBlockquoteBlocks({ blocks: [code('const x = 1;\nrun(x);')], caption: new Api.TextEmpty() })), 7, '> ```ts\n> const x = 1;', undefined).quote.offset).toBe(0);
    expect(locateRichQuote(program, 7, '```\nconst x = 1;', undefined).quote.offset).toBe('const x = 1;\nx\nconst x = 1;\n'.length);
    expect(locateRichQuote(program, 7, 'run(x);\n```', undefined).quote.offset).toBe('const x = 1;\nx\nconst x = 1;\nconst x = 1;\n'.length);
    expect(locateRichQuote(program, 7, '= 1;\nrun(x);\n```', undefined).quote.offset).toBe('const x = 1;\nx\nconst x = 1;\nconst x '.length);
    expect(locateRichQuote(rich(new Api.PageBlockBlockquoteBlocks({ blocks: [code('const x = 1;\nrun(x);')], caption: new Api.TextEmpty() })), 7, '> run(x);\n> ```', undefined).quote.offset).toBe('const x = 1;\n'.length);
    for (const copy of ['```\n\nconst x = 1;', '```\n- x', '- x\n```', '::: details | A\n```', 'x\n\n```']) expect(failure(() => locateRichQuote(program, 7, copy, undefined))).toContain('::: lines, code fences,');
    // A fence followed by an item may close a code block that ends an item, so it is not read even beside code that starts so.
    expect(failure(() => locateRichQuote(rich(code('- x\ny')), 7, '```\n- x', undefined))).toContain('::: lines, code fences,');
    // A code block that is an item of a list, after an item of words, opens on the line of its marker.
    const tight = rich(new Api.PageBlockList({ items: [item('a'), holding(code('run', ''))] }), paragraph(plain('a run')));
    expect(renderRich(readRich(tight)!.doc, true)).toBe('- a\n- ```\n  run\n  ```\n\na run');
    expect(locateRichQuote(tight, 7, '- a\n- ```\n  run\n  ```', undefined).quote.offset).toBe(0);
    // A copy that closes a code block ends where it ends.
    const ends = rich(code('x\nsync\na\nb', ''), code('sync\na', ''), paragraph(plain('after')));
    expect(locateRichQuote(ends, 7, '```\nsync\na\n```', undefined).quote.offset).toBe('x\nsync\na\nb\n'.length);
    expect(locateRichQuote(rich(code('sync\na\nb', ''), code('sync\na', '')), 7, '```\nsync\na\n```', undefined).quote.offset).toBe('sync\na\nb\n'.length);
    expect(locateRichQuote(ends, 7, 'sync\na\n```', undefined).quote.offset).toBe('x\nsync\na\nb\n'.length);
    expect(failure(() => locateRichQuote(ends, 7, 'sync\na', undefined))).toContain('stands 2 times');
    // A copy that goes on after the fence may end amid a text.
    expect(locateRichQuote(rich(code('sync\na', ''), paragraph(plain('b c'))), 7, '```\nsync\na\n```\n\nb', undefined).quote.text).toBe('sync\na\nb');
    // A fence with its language right after words opens a code block.
    expect(locateRichQuote(program, 7, 'run(x);\n```ts', undefined).quote.offset).toBe('const x = 1;\nx\nconst x = 1;\nconst x = 1;\n'.length);
  });

  it('reads the link targets, lines and credits a reading shows', () => {
    const link = (text: string, url: string) => new Api.TextUrl({ text: plain(text), url, webpageId: bigInt.zero });
    // A reading shows web addresses in their standard form: Telegram may store them otherwise.
    const linked = rich(paragraph(concat(plain('See '), link('docs', 'https://example.org'), plain(' now.'))), paragraph(concat(plain('Read '), link('docs', 'https://example.org/'), plain(' too.'))),
      paragraph(concat(link('Path', 'https://EXAMPLE.org/Path'), plain(' and '), link('путь', 'https://example.org/путь'), plain(' and '), link('рф', 'https://пример.рф'))));
    const reading = renderRich(readRich(linked)!.doc, true).split('\n\n');
    expect(reading).toEqual(['See [docs](https://example.org/) now.', 'Read [docs](https://example.org/) too.',
      '[Path](https://example.org/Path) and [путь](https://example.org/%D0%BF%D1%83%D1%82%D1%8C) and [рф](https://xn--e1afmkfd.xn--p1ai/)']);
    expect(failure(() => locateRichQuote(linked, 7, '[docs](https://example.org/)', undefined))).toBe(several(2, 2));
    expect(locateRichQuote(linked, 7, reading[0]!, undefined).quote.offset).toBe(0);
    expect(locateRichQuote(linked, 7, '[docs](https://example.org) too', undefined).quote.offset).toBe('See docs now.\nRead '.length);
    expect(locateRichQuote(linked, 7, reading[2]!, undefined).quote.text).toBe('Path and путь and рф');
    // A link to an address, a phone or a user is shown in the JSON of its text, and its Markdown reads back as a link of that kind.
    const kinds = rich(paragraph(concat(link('mail', 'mailto:a@example.org'), plain(', '), link('call', 'tel:+15550100'), plain(', '), link('Ann', 'tg://user?id=42'))));
    expect(renderRich(readRich(kinds)!.doc, true)).toContain('"text":"[mail](mailto:a@example.org), [call](tel:+15550100), [Ann](tg://user?id=42)"');
    expect(locateRichQuote(kinds, 7, '[mail](mailto:a@example.org), [call](tel:+15550100), [Ann](tg://user?id=42)', undefined).quote.text).toBe('mail, call, Ann');
    // As the Markdown reads them, also with more after the ID of a user.
    const more = rich(paragraph(concat(link('Ann', 'tg://user?id=42&x=1'), plain(' and '), link('Bob', 'tg://user?id=042'))));
    expect(locateRichQuote(more, 7, '[Ann](tg://user?id=42&x=1) and', undefined).quote.text).toBe('Ann and');
    expect(failure(() => locateRichQuote(more, 7, 'and [Bob](tg://user?id=42)', undefined))).toContain('Its words stand there, but tg_get_message shows them');
    expect(failure(() => locateRichQuote(kinds, 7, '[mail](mailto:b@example.org)', undefined))).toContain('Its words stand there, but tg_get_message shows them with other formatting');
    // A line of a quote block that a reading shows with its own marker.
    const lines = rich(new Api.PageBlockBlockquote({ text: plain('line one\nline two'), caption: new Api.TextEmpty() }), paragraph(plain('line two')));
    expect(renderRich(readRich(lines)!.doc, true)).toBe('> line one\n> line two\n\nline two');
    expect(locateRichQuote(lines, 7, '> line two', undefined).quote.offset).toBe('line one\n'.length);
    // Lines of a quote block copied together stand where its lines start so, not in an item that goes on a line.
    const quoted = rich(new Api.PageBlockList({ items: [new Api.PageListItemText({ text: plain('line zero\nline one\nline two') })] }), new Api.PageBlockBlockquote({ text: plain('line one\nline two'), caption: new Api.TextEmpty() }));
    expect(locateRichQuote(quoted, 7, '> line one\n> line two', undefined).quote.offset).toBe('line zero\nline one\nline two\n'.length);
    // A line the copy puts in a quote block stands in one.
    expect(failure(() => locateRichQuote(rich(new Api.PageBlockBlockquote({ text: plain('a'), caption: new Api.TextEmpty() }), paragraph(plain('b'))), 7, '> a\n> b', undefined))).toContain('Its words stand there, but tg_get_message shows them');
    // A reading shows a credit on the ::: line before the words; copied so without that line, the words are told where it stands.
    const credited = rich(new Api.PageBlockBlockquote({ text: plain('Wise words'), caption: plain('Ann') }));
    expect(failure(() => locateRichQuote(credited, 7, 'Ann\n\nWise words', undefined))).toBe('INVALID_ARGUMENT: The quote is not a part of the texts of message 7. '
      + 'Quote its words without the Markdown tg_get_message shows them in: no style markers (such as ** _ ~ ^ == ||), backslashes before characters, link targets, list markers, heading marks, ::: lines, code fences, table bars or labels in brackets, and a formula as its source. '
      + 'A credit that a ::: line shows before the words of a quote stands after them in the message.');
    expect(failure(() => locateRichQuote(credited, 7, 'wise words', undefined))).toBe('INVALID_ARGUMENT: The quote is not a part of the texts of message 7. It differs from the text in upper and lower case.');
    // Markdown that holds no words is no copy of any.
    expect(failure(() => locateRichQuote(credited, 7, '---', undefined))).toContain('Quote its words without the Markdown tg_get_message shows them in');
    // The start of a block copied without its closing line; cut short, it holds other words.
    expect(locateRichQuote(credited, 7, '::: quote | Ann\nWise words', undefined).quote.text).toBe('Wise words\nAnn');
    expect(failure(() => locateRichQuote(credited, 7, '::: quote | Ann\nWise', undefined))).toContain('A credit that a ::: line shows before the words of a quote stands after them in the message.');
    // A case difference is told alone.
    expect(failure(() => locateRichQuote(credited, 7, 'Wise WORDS Ann', undefined))).toBe('INVALID_ARGUMENT: The quote is not a part of the texts of message 7. It differs from the text in upper and lower case.');
    // Words that hold no credit are not told of credits: not a credit of blank space, nor one that only starts a word of the copy.
    const plainly = 'INVALID_ARGUMENT: The quote is not a part of the texts of message 7. '
      + 'Quote its words without the Markdown tg_get_message shows them in: no style markers (such as ** _ ~ ^ == ||), backslashes before characters, link targets, list markers, heading marks, ::: lines, code fences, table bars or labels in brackets, and a formula as its source.';
    expect(failure(() => locateRichQuote(credited, 7, 'Wiser words', undefined))).toBe(plainly);
    expect(failure(() => locateRichQuote(credited, 7, 'Annual report', undefined))).toBe(plainly);
    expect(failure(() => locateRichQuote(credited, 7, 'MacAnn says', undefined))).toBe(plainly);
    expect(failure(() => locateRichQuote(rich(new Api.PageBlockBlockquote({ text: plain('Wise words'), caption: plain(' ') })), 7, 'Wiser, words', undefined))).toBe(plainly);
    expect(failure(() => locateRichQuote(credited, 7, 'Wise talk, Ann', undefined))).toContain('A credit that a ::: line shows');
  });

  it('takes the words at an approved place, without reading them as Markdown again', () => {
    const twice = rich(paragraph(plain('same')), paragraph(plain('same')));
    expect(locateRichQuote(twice, 7, 'same', undefined, 5).quote.offset).toBe(5);
    expect(failure(() => locateRichQuote(twice, 7, 'same', undefined, 2))).toContain('The quote splits a character of message 7');
    const urgent = rich(paragraph(plain('He wrote *urgent* in the subject.')), paragraph(concat(plain('This is '), new Api.TextItalic({ text: plain('urgent') }))));
    expect(locateRichQuote(urgent, 7, '*urgent*', undefined, 9)).toMatchObject({ notes: [], quote: { offset: 9 } });
    const text = { className: 'Message', message: 'one two one', entities: [] } as unknown as Parameters<typeof locateQuote>[0];
    expect(locateQuote(text, 7, 'one', undefined, 8).quote.offset).toBe(8);
    expect(failure(() => locateQuote(text, 7, 'one', undefined, 4))).toContain('The quote splits a character of message 7');
  });

  it('reads no Markdown in a message whose texts a reading shows another way', () => {
    // A malformed embedded post, its blocks under another name: a reading shows them, though a quote counts none of them.
    const odd = { className: 'PageBlockEmbedPost', items: [paragraph(plain('Inner'))], caption: caption(plain('Post')) } as unknown as Api.TypePageBlock;
    const sync = paragraph(new Api.TextBold({ text: plain('sync') }));
    expect(failure(() => locateRichQuote(rich(odd, sync), 7, '**sync**', undefined))).toContain('Quote its words without the Markdown tg_get_message shows them in');
    // Also when that block comes last, after the texts both walk the same way.
    expect(failure(() => locateRichQuote(rich(sync, odd), 7, '**sync**', undefined))).toContain('Quote its words without the Markdown tg_get_message shows them in');
    expect(locateRichQuote(rich(odd, sync), 7, 'Post sync', undefined).quote.pieces).toEqual([[{ t: 'text', v: 'Post' }], [{ t: 'b', c: [{ t: 'text', v: 'sync' }] }]]);
    // Its escapes are still no part of the words.
    const escaped = rich(odd, paragraph(plain('a*b [c]')));
    expect(locateRichQuote(escaped, 7, 'a\\*b \\[c\\]', undefined)).toMatchObject({ quote: { text: 'a*b [c]' }, notes: ['The quote was read as the Markdown tg_get_message shows: its markers are no part of the quoted words.'] });
    // Words that stand with the backslash as well read two ways.
    const both = rich(odd, paragraph(plain('a*b')), paragraph(plain('a\\*b')));
    expect(failure(() => locateRichQuote(both, 7, 'a\\*b', undefined))).toContain('The quote reads two ways in message 7');
    // Code shows the words without escapes, and they stand there too.
    const coded = rich(odd, paragraph(plain('a*b')), paragraph(new Api.TextFixed({ text: plain('a*b') })));
    expect(failure(() => locateRichQuote(coded, 7, 'a\\*b', undefined))).toBe(several(2, 2));
  });

  it('shows the author and the title of related articles, and counts them where a reading shows them', () => {
    const dated = rich(new Api.PageBlockAuthorDate({ author: plain('Ann'), publishedDate: 0 }), paragraph(concat(plain('Ann said '), new Api.TextBold({ text: plain('hi') }))),
      new Api.PageBlockRelatedArticles({ title: plain('More'), articles: [] }));
    expect(renderRich(readRich(dated)!.doc, true)).toBe('[authordate] Ann\n\nAnn said **hi**\n\n[relatedarticles] More');
    expect(locateRichQuote(dated, 7, 'Ann said **hi**', undefined).quote.offset).toBe(4);
    expect(failure(() => locateRichQuote(dated, 7, 'Ann', undefined))).toBe('INVALID_ARGUMENT: The quote stands 2 times in message 7. Add "quote_occurrence" (1 to 2) to pick one, or quote more words.');
    expect(locateRichQuote(dated, 7, 'Ann', 2).quote.offset).toBe(4);
    expect(locateRichQuote(dated, 7, 'More', undefined).quote.offset).toBe('Ann\nAnn said hi\n'.length);
  });

  it('refuses a message nested deeper than the gateway reads', () => {
    let deep: Api.TypeRichText = plain('core');
    for (let level = 0; level < 70; level++) deep = new Api.TextBold({ text: deep });
    expect(failure(() => locateRichQuote(rich(paragraph(deep)), 7, 'core', undefined))).toContain('nests its blocks or styles deeper than the gateway reads');
    // Also when the quote covers another text of it.
    expect(failure(() => locateRichQuote(rich(paragraph(plain('other')), paragraph(deep)), 7, 'other', undefined))).toContain('nests its blocks or styles deeper than the gateway reads');
    let blocks: Api.TypePageBlock = paragraph(plain('core'));
    for (let level = 0; level < 70; level++) blocks = new Api.PageBlockBlockquoteBlocks({ blocks: [blocks], caption: new Api.TextEmpty() });
    expect(failure(() => locateRichQuote(rich(blocks), 7, 'core', undefined))).toContain('nests its blocks or styles deeper than the gateway reads');
  });

  it('goes out as Telegram takes it, is counted, placed, shown and compared after delivery', () => {
    const source = { message: '', richMessage: message };
    const located = locateQuote(source, 7, 'notes Faster sync', undefined);
    expect(located.quote).toMatchObject({ text: 'notes\nFaster sync', offset: 8, entities: [], source_sha256: sourceDigest(source) });
    const pieces = located.quote.rich!;
    expect(pieces.map(quoteRichText)).toEqual([plain('notes'), concat(plain('Faster '), new Api.TextBold({ text: plain('sync') }))]);
    // The words of the pieces count, not the line between them.
    expect(richQuoteLength(pieces)).toBe(16);
    expect(richQuoteLength([[{ t: 'text', v: '😀ab' }], [{ t: 'math', src: 'x' }]])).toBe(4);
    expect(quoteTooLong(located.quote, 16)).toBeNull();
    expect(quoteTooLong(located.quote, 15)).toBe('The quote is 16 characters; this account quotes up to 15 (Telegram configuration, quote_length_max).');
    expect(quotePlace(source, 7, located.quote)).toEqual({ from: 9, total: 88 });
    expect(quoteShown(located.quote, () => 'unused')).toEqual({ described: '2 texts of the rich message in its Markdown, an empty line between texts', body: 'notes\n\nFaster **sync**' });
    const header = (extra: Record<string, unknown>) => new Api.MessageReplyHeader({ replyToMsgId: 7, quote: true, quoteOffset: 8, quoteRich: pieces.map(quoteRichText), ...extra });
    expect(quoteDifferences(located.quote, header({}), [])).toEqual([]);
    expect(readQuotePieces(header({}).quoteRich)).toEqual(pieces);
    // Texts Telegram returns split are compared as one.
    expect(readQuotePieces([concat(plain('Fast'), plain('er'))])).toEqual([[{ t: 'text', v: 'Faster' }]]);
    // A style around nothing shows nothing.
    expect(readQuotePieces([concat(plain('Fast'), new Api.TextBold({ text: new Api.TextEmpty() }), plain('er')), new Api.TextItalic({ text: new Api.TextBold({ text: new Api.TextEmpty() }) })]))
      .toEqual([[{ t: 'text', v: 'Faster' }], []]);
    expect(quoteDifferences(located.quote, header({ quoteOffset: 9 }), [])).toEqual(['quote_offset']);
    expect(quoteDifferences(located.quote, header({ quoteRich: [plain('notes'), plain('Faster sync')] }), [])).toEqual(['quote_formatting']);
    expect(quoteDifferences(located.quote, header({ quoteRich: [plain('notes')] }), [])).toEqual(['quote']);
    expect(quoteDifferences(located.quote, header({ quote: false }), [])).toEqual(['quote']);
  });

  it('binds the texts of the message: an edit of any of them gives another digest, a file does not', () => {
    const base = richQuoteDigest(message);
    expect(richQuoteDigest(rich(...message.blocks))).toBe(base);
    expect(richQuoteDigest(rich(...message.blocks, paragraph(plain('added'))))).not.toBe(base);
    expect(richQuoteDigest(rich(...message.blocks.slice(1)))).not.toBe(base);
    expect(richQuoteDigest({})).toBe(richQuoteDigest({ className: 'Other' }));
    expect(richQuoteDigest({})).not.toBe(base);
    // The formatting of the words is bound, and a message without texts is not one the gateway could not read.
    expect(richQuoteDigest(rich(paragraph(new Api.TextBold({ text: plain('sync') }))))).not.toBe(richQuoteDigest(rich(paragraph(new Api.TextItalic({ text: plain('sync') })))));
    expect(richQuoteDigest(rich(new Api.PageBlockDivider()))).not.toBe(richQuoteDigest({}));
  });
});
