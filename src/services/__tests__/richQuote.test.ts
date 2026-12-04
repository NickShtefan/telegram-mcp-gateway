import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { describe, expect, it } from 'vitest';
import { quoteRichText } from '../richMessage.js';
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
    // Equal places are picked by number.
    const twice = rich(paragraph(plain('same')), paragraph(plain('same')));
    expect(failure(() => locateRichQuote(twice, 7, 'same', undefined))).toContain('The quote stands 2 times in message 7.');
    expect(locateRichQuote(twice, 7, 'same', 2).quote.offset).toBe(5);
    expect(failure(() => locateRichQuote(twice, 7, 'same', 3))).toBe('INVALID_ARGUMENT: The quote stands 2 times in message 7; "quote_occurrence":3 names none of them.');
  });

  it('finds words copied with the Markdown of a reading: its styles, links, code, list markers, formulas and quote blocks', () => {
    const copied = locateRichQuote(message, 7, '**sync** and [docs](https://example.org) with `npm i`.\n\n- one', undefined);
    expect(copied.quote.pieces).toEqual([[{ t: 'b', c: [{ t: 'text', v: 'sync' }] }, { t: 'text', v: ' and docs with npm i.' }], [{ t: 'text', v: 'one' }]]);
    expect(copied.notes).toContain('The quote was read as the Markdown of the message: its markers are no part of the quoted words.');
    for (const formula of ['$E=mc^2$', '$$E=mc^2$$']) expect(locateRichQuote(message, 7, formula, undefined).quote.pieces).toEqual([[{ t: 'math', src: 'E=mc^2' }]]);
    // A reading shows the credit of a quote block first; a quote counts it after the words, and so does the Markdown read back.
    expect(locateRichQuote(message, 7, '::: quote | Ann\nWise words\n:::', undefined).quote.pieces).toEqual([[{ t: 'text', v: 'Wise words' }], [{ t: 'text', v: 'Ann' }]]);
    // Words found as written are taken as written.
    expect(locateRichQuote(rich(paragraph(plain('a **literal** b'))), 7, 'a **literal** b', undefined)).toMatchObject({ notes: [], quote: { pieces: [[{ t: 'text', v: 'a **literal** b' }]] } });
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
