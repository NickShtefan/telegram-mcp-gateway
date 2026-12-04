import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { describe, expect, it } from 'vitest';
import { readingParts, renderRich } from '../richMarkdown.js';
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

  it('counts the places where the reading shows the Markdown a quote copied: the same formatting, in the same kind of block', () => {
    const bold = (text: string) => new Api.TextBold({ text: plain(text) });
    // The reading shows **sync** twice: the plain word of the heading is no place of it.
    const twice = rich(new Api.PageBlockHeading2({ text: plain('Sync notes: sync') }), paragraph(concat(plain('Faster '), bold('sync'))), paragraph(concat(plain('More '), bold('sync'), plain(' here'))));
    expect(failure(() => locateRichQuote(twice, 7, '**sync**', undefined))).toContain('The quote stands 2 times in message 7.');
    expect(locateRichQuote(twice, 7, '**sync**', 1).quote.offset).toBe('Sync notes: sync\nFaster '.length);
    expect(locateRichQuote(twice, 7, '**sync**', 2).quote.offset).toBe('Sync notes: sync\nFaster sync\nMore '.length);
    expect(failure(() => locateRichQuote(twice, 7, '**sync**', 3))).toContain('The quote stands 2 times in message 7; "quote_occurrence":3 names none of them.');
    // Words alone are found wherever they stand.
    expect(failure(() => locateRichQuote(twice, 7, 'sync', undefined))).toContain('The quote stands 3 times in message 7.');
    // The number of an item, its checkbox and the level of a heading are part of what the Markdown copied.
    const item = (text: string, num: string, checked?: boolean) => new Api.PageListOrderedItemText({ num, text: plain(text), ...(checked === undefined ? {} : { checkbox: true, checked }) });
    const steps = rich(new Api.PageBlockOrderedList({ items: ['Install', 'Run', 'Test', 'Ship', 'Wait', 'Read', 'Install'].map((text, index) => item(text, String(index + 1))) }),
      new Api.PageBlockList({ items: [new Api.PageListItemText({ text: plain('Ship it'), checkbox: true, checked: false })] }),
      new Api.PageBlockList({ items: [new Api.PageListItemText({ text: plain('Configure') })] }));
    expect(at(locateRichQuote(steps, 7, '7. Install', undefined))).toMatchObject({ offset: 'Install\nRun\nTest\nShip\nWait\nRead\n'.length });
    expect(locateRichQuote(steps, 7, '1. Install', undefined).quote.offset).toBe(0);
    const elsewhere = 'Its words stand there, but tg_get_message shows them with other formatting or in another block: quote the words alone, without Markdown.';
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

  it('counts the places the reading shows as copied, block by block, and every place that fits where it shows the copy nowhere', () => {
    const bold = (text: string) => new Api.TextBold({ text: plain(text) });
    // Bold over both words holds the bold the copy states, but a reading shows it otherwise: the place shown so is the one meant.
    const faster = rich(paragraph(concat(bold('Faster sync'), plain(' today'))), paragraph(concat(plain('Faster '), bold('sync'), plain(' now'))));
    expect(at(locateRichQuote(faster, 7, 'Faster **sync**', undefined))).toMatchObject({ offset: 'Faster sync today\n'.length, text: 'Faster sync' });
    expect(at(locateRichQuote(faster, 7, '**Faster sync**', undefined))).toMatchObject({ offset: 0 });
    // Bold that goes on before the words, or after them, is shown with its markers elsewhere.
    expect(locateRichQuote(faster, 7, '**sync**', undefined).quote.offset).toBe('Faster sync today\nFaster '.length);
    const longer = rich(paragraph(concat(bold('sync faster'), plain(' x'))), paragraph(concat(bold('sync'), plain(' faster x'))));
    expect(locateRichQuote(longer, 7, '**sync**', undefined).quote.offset).toBe('sync faster x\n'.length);
    // Bold words apart, or a formula beside another, are shown so.
    const apart = rich(paragraph(concat(bold('a'), plain(' '), bold('b'))), paragraph(bold('a b')));
    expect(locateRichQuote(apart, 7, '**b**', undefined).quote.offset).toBe(2);
    const formulas = rich(paragraph(concat(new Api.TextMath({ source: 'x' }), plain(' '), new Api.TextMath({ source: 'y' }))));
    expect(locateRichQuote(formulas, 7, '$y$', undefined).quote.offset).toBe(2);
    // Bold over a line break is shown as one; the next text shows its own.
    const lines = rich(paragraph(bold('x\nsync')), paragraph(bold('x ')), paragraph(bold('sync')), paragraph(concat(plain('y '), bold('sync'))));
    expect(renderRich(readRich(lines)!.doc, true)).toContain('**x\nsync**');
    expect(failure(() => locateRichQuote(lines, 7, '**sync**', undefined))).toContain('The quote stands 2 times in message 7.');
    expect(locateRichQuote(lines, 7, '**sync**', 1).quote.offset).toBe('x\nsync\nx \n'.length);
    // Bold that ends with the space after the words is shown in JSON, where the copy is not written so: every place that fits counts.
    const spaced = rich(paragraph(concat(bold('sync '), plain('now'))), paragraph(bold('sync now')));
    expect(failure(() => locateRichQuote(spaced, 7, '**sync**', undefined))).toContain('The quote stands 2 times in message 7.');
    // Custom emoji side by side are each shown whole.
    const emoji = () => new Api.TextCustomEmoji({ documentId: bigInt(1), alt: '😀' });
    const smiles = rich(paragraph(concat(emoji(), emoji())), paragraph(concat(plain('x '), emoji())));
    expect(failure(() => locateRichQuote(smiles, 7, '![😀](tg://emoji?id=1)', undefined))).toContain('The quote stands 3 times in message 7.');
    expect(failure(() => locateRichQuote(smiles, 7, '![😀]( tg://emoji?id=1 )', undefined))).toContain('The quote stands 3 times in message 7.');
    // Without a place shown exactly so, the places with at least the formatting stated are counted.
    expect(locateRichQuote(faster, 7, '**sync** today', undefined).quote.offset).toBe('Faster '.length);
    // An item in a quote block is shown as "> - Install", which holds "- Install" as well.
    const items = rich(new Api.PageBlockList({ items: [new Api.PageListItemText({ text: plain('Install') })] }),
      new Api.PageBlockBlockquoteBlocks({ blocks: [new Api.PageBlockList({ items: [new Api.PageListItemText({ text: plain('Install') })] })], caption: new Api.TextEmpty() }));
    expect(failure(() => locateRichQuote(items, 7, '- Install', undefined))).toContain('The quote stands 2 times in message 7.');
    expect(locateRichQuote(items, 7, '> - Install', undefined).quote.offset).toBe('Install\n'.length);
    // Without a place shown so, an item copied without the quote marker of its block is that item.
    const nested = rich(paragraph(plain('Install')), new Api.PageBlockBlockquoteBlocks({ blocks: [new Api.PageBlockList({ items: [new Api.PageListItemText({ text: plain('Install') })] })], caption: new Api.TextEmpty() }));
    expect(locateRichQuote(nested, 7, '- Install', undefined).quote.offset).toBe('Install\n'.length);
    // A text the copy places after its first must stand so too.
    expect(failure(() => locateRichQuote(rich(paragraph(bold('x')), paragraph(plain('y'))), 7, '**x**\n\n- y', undefined))).toContain('Its words stand there, but tg_get_message shows them');
    // Words without a marker are shown so in an item as well.
    const opened = rich(new Api.PageBlockList({ items: [new Api.PageListItemText({ text: concat(bold('Go'), plain(' on')) })] }), paragraph(concat(bold('Go'), plain(' on'))));
    expect(failure(() => locateRichQuote(opened, 7, '**Go** on', undefined))).toContain('The quote stands 2 times in message 7.');
    // Texts that start where the copy starts them.
    const split = rich(paragraph(concat(bold('a'), plain(' b'))), paragraph(plain('c')), paragraph(concat(bold('a'), plain(' b c'))));
    expect(locateRichQuote(split, 7, '**a** b\n\nc', undefined).quote.offset).toBe(0);
    expect(locateRichQuote(split, 7, '**a** b c', undefined).quote.offset).toBe('a b\nc\n'.length);
    // The reading tells a line break from a space.
    const splits = rich(...split.blocks, paragraph(concat(bold('a'), plain(' b c'))));
    expect(locateRichQuote(splits, 7, '**a** b\n\nc', undefined).quote.offset).toBe(0);
    // A copy of one character, shown exactly so at the end of the message.
    const last = rich(paragraph(concat(new Api.TextBold({ text: new Api.TextItalic({ text: plain('b') }) }), plain(' x'))), paragraph(concat(plain('y '), bold('b'))));
    expect(locateRichQuote(last, 7, '**b**', undefined).quote.offset).toBe('b x\ny '.length);
    // A long quote in a message of the same words over and over, where it stands in thousands of places, is found at once.
    const same = rich(paragraph(new Api.TextBold({ text: new Api.TextItalic({ text: plain('a '.repeat(16000).trim()) }) })));
    const started = performance.now();
    expect(failure(() => locateRichQuote(same, 7, `***${'a '.repeat(4000).trim()}***`, undefined))).toContain('The quote stands 12001 times in message 7.');
    expect(failure(() => locateRichQuote(same, 7, `**${'a '.repeat(2000).trim()}** ${'a '.repeat(2000).trim()}`, undefined))).toContain('The quote stands 12001 times in message 7.');
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('counts every place a reading shows as copied, in a block without markers too, and no line that goes on a text as its start', () => {
    const bold = (text: string) => new Api.TextBold({ text: plain(text) });
    const item = (text: Api.TypeRichText) => new Api.PageListItemText({ text });
    const wise = paragraph(concat(plain('Some '), bold('Wise'), plain(' words')));
    // The words of a quote block with a credit, a table cell a reading shows as JSON, and an item nested by its indentation alone.
    const credited = rich(new Api.PageBlockBlockquote({ text: concat(bold('Wise'), plain(' words')), caption: plain('Ann') }), wise);
    expect(renderRich(readRich(credited)!.doc, true)).toBe('::: quote | Ann\n**Wise** words\n:::\n\nSome **Wise** words');
    expect(failure(() => locateRichQuote(credited, 7, '**Wise** words', undefined))).toContain('The quote stands 2 times in message 7.');
    const nested = rich(new Api.PageBlockList({ items: [new Api.PageListItemBlocks({ blocks: [paragraph(plain('outer')), new Api.PageBlockList({ items: [item(plain('inner'))] })] }), item(plain('inner'))] }));
    expect(renderRich(readRich(nested)!.doc, true)).toBe('- outer\n\n  - inner\n- inner');
    expect(failure(() => locateRichQuote(nested, 7, '  - inner', undefined))).toContain('The quote stands 2 times in message 7.');
    // A line that goes on an item is shown with its words as well.
    const going = rich(new Api.PageBlockList({ items: [item(concat(plain('Step one\n'), bold('Install'), plain(' now')))] }), paragraph(concat(plain('Then '), bold('Install'), plain(' now'))));
    expect(failure(() => locateRichQuote(going, 7, '**Install** now', undefined))).toContain('The quote stands 2 times in message 7.');
    // Such a line is no item, heading or numbered item of its own.
    const steps = rich(new Api.PageBlockList({ items: [item(plain('Step one\nInstall')), item(plain('Install'))] }));
    expect(locateRichQuote(steps, 7, '- Install', undefined).quote.offset).toBe('Step one\nInstall\n'.length);
    const headings = rich(new Api.PageBlockHeading2({ text: plain('Title\nConfigure') }), new Api.PageBlockHeading2({ text: plain('Configure') }));
    expect(locateRichQuote(headings, 7, '## Configure', undefined).quote.offset).toBe('Title\nConfigure\n'.length);
    const numbered = rich(new Api.PageBlockOrderedList({ items: [new Api.PageListOrderedItemText({ num: '1', text: plain('First\nSecond') }), new Api.PageListOrderedItemText({ num: '2', text: plain('Second') })] }));
    expect(failure(() => locateRichQuote(numbered, 7, '1. Second', undefined))).toContain('Its words stand there, but tg_get_message shows them');
    expect(locateRichQuote(numbered, 7, '2. Second', undefined).quote.offset).toBe('First\nSecond\n'.length);
    // A line of a code block is one, with its fences.
    expect(locateRichQuote(rich(paragraph(plain('b')), new Api.PageBlockPreformatted({ text: plain('a\nb\nc'), language: '' })), 7, '```\nb\n```', undefined).quote.offset).toBe(4);
  });

  it('lets the reading tell how many times it shows a copy, and refuses a copy whose places it cannot tell apart', () => {
    const bold = (text: string | Api.TypeRichText) => new Api.TextBold({ text: typeof text === 'string' ? plain(text) : text });
    const item = (text: string) => new Api.PageListItemText({ text: plain(text) });
    const quote = (...blocks: Api.TypePageBlock[]) => new Api.PageBlockBlockquoteBlocks({ blocks, caption: new Api.TextEmpty() });
    const twice = 'The quote stands 2 times in message 7.';
    // A line copied with "> " is a line of a quote block at any depth of the blocks in it: a line that goes on an item, a nested
    // item, the body of a details block and a line of code.
    const going = rich(quote(new Api.PageBlockList({ items: [item('Step one\nInstall')] })), paragraph(plain('x')), quote(paragraph(plain('Install'))));
    expect(renderRich(readRich(going)!.doc, true)).toBe('> - Step one\n>   Install\n\nx\n\n> Install');
    for (const copy of ['> Install', '>   Install']) expect(failure(() => locateRichQuote(going, 7, copy, undefined))).toContain(twice);
    expect(locateRichQuote(going, 7, '> Install', 1).quote.offset).toBe('Step one\n'.length);
    expect(locateRichQuote(rich(going.blocks[0]!, paragraph(plain('Install now'))), 7, '> Install', undefined).quote.offset).toBe('Step one\n'.length);
    const nested = rich(quote(new Api.PageBlockList({ items: [new Api.PageListItemBlocks({ blocks: [paragraph(plain('Step')), new Api.PageBlockList({ items: [item('Install')] })] })] })),
      quote(new Api.PageBlockList({ items: [item('Install')] })));
    expect(failure(() => locateRichQuote(nested, 7, '>   - Install', undefined))).toContain(twice);
    const details = rich(quote(new Api.PageBlockDetails({ open: true, title: plain('More'), blocks: [paragraph(plain('Install now'))] })), quote(paragraph(plain('Install now'))));
    expect(failure(() => locateRichQuote(details, 7, '> Install now', undefined))).toContain(twice);
    // The start of a block in a quote block, copied without its closing line.
    expect(locateRichQuote(details, 7, '> ::: details | More\n> Install now', undefined).quote).toMatchObject({ offset: 0, text: 'More\nInstall now' });
    const code = rich(quote(new Api.PageBlockPreformatted({ text: plain('a\nInstall'), language: '' })), quote(paragraph(plain('Install'))));
    expect(failure(() => locateRichQuote(code, 7, '> Install', undefined))).toContain(twice);
    const opening = rich(quote(new Api.PageBlockPreformatted({ text: plain('Install'), language: '' })), quote(paragraph(plain('Install'))));
    expect(failure(() => locateRichQuote(opening, 7, '> Install', undefined))).toContain(twice);
    // A quote block in an item is one too.
    const inItem = rich(new Api.PageBlockList({ items: [new Api.PageListItemBlocks({ blocks: [paragraph(plain('Step')), quote(paragraph(plain('Install')))] })] }), paragraph(plain('Install')));
    expect(locateRichQuote(inItem, 7, '> Install', undefined).quote.offset).toBe('Step\n'.length);
    // The first line of an item in a quote block is shown with its marker, the words of a quote block with a credit without "> ".
    expect(locateRichQuote(rich(quote(new Api.PageBlockList({ items: [item('Install')] })), quote(paragraph(plain('Install')))), 7, '> Install', undefined).quote.offset).toBe('Install\n'.length);
    const creditedQuote = rich(new Api.PageBlockBlockquoteBlocks({ blocks: [paragraph(plain('Install'))], caption: plain('Ann') }), quote(paragraph(plain('Install'))));
    expect(locateRichQuote(creditedQuote, 7, '> Install', undefined).quote.offset).toBe('Install\nAnn\n'.length);
    // Blocks in a quote block copied without their closing lines.
    const opened = rich(quote(new Api.PageBlockDetails({ open: true, title: plain('A'), blocks: [new Api.PageBlockDetails({ open: true, title: plain('B'), blocks: [paragraph(plain('Install'))] })] })), paragraph(plain('Install')));
    expect(locateRichQuote(opened, 7, '> ::: details open | A\n> ::: details open | B\n> Install', undefined).quote).toMatchObject({ offset: 0, text: 'A\nB\nInstall' });
    // A heading in a quote block is shown with its marks.
    const headed = rich(quote(new Api.PageBlockHeading2({ text: plain('Install') })), quote(paragraph(plain('Install'))));
    expect(locateRichQuote(headed, 7, '> Install', undefined).quote.offset).toBe('Install\n'.length);
    expect(locateRichQuote(headed, 7, '> ## Install', undefined).quote.offset).toBe(0);
    // A line that goes on a heading in a quote block is no heading of its own.
    const titled = rich(quote(new Api.PageBlockHeading2({ text: plain('Title\nConfigure') })), quote(new Api.PageBlockHeading2({ text: plain('Configure') })));
    expect(locateRichQuote(titled, 7, '> ## Configure', undefined).quote.offset).toBe('Title\nConfigure\n'.length);
    expect(failure(() => locateRichQuote(titled, 7, '> Configure', undefined))).toContain('Its words stand there, but tg_get_message shows them');
    // A style the copy leaves out around its words, inner styles of code, links side by side to one address and bold over spaces
    // between bold words: the reading shows the copy in both places.
    const U = 'https://a.example/';
    const underlined = rich(paragraph(concat(new Api.TextUnderline({ text: bold('sync') }), plain(' x'))), paragraph(concat(plain('y '), bold('sync'))));
    const linked = rich(paragraph(concat(plain('Read '), new Api.TextUrl({ text: bold('sync'), url: U, webpageId: bigInt.zero }), plain(' now'))), paragraph(concat(plain('Fast '), bold('sync'), plain(' now'))));
    const inner = rich(paragraph(bold(concat(plain('Release '), new Api.TextItalic({ text: plain('v2') }), plain(' today')))), paragraph(concat(plain('See '), new Api.TextItalic({ text: plain('v2') }), plain(' notes'))));
    const fixed = rich(paragraph(concat(plain('Run '), new Api.TextFixed({ text: bold('npm i') }), plain(' first'))), paragraph(concat(plain('Or '), new Api.TextFixed({ text: plain('npm i') }), plain(' later'))));
    // Code written another way than the reading shows it is the same code, whatever formatting the message holds inside it.
    expect(failure(() => locateRichQuote(fixed, 7, '``npm i``', undefined))).toContain(twice);
    // Code stands only where the message holds code.
    expect(locateRichQuote(rich(paragraph(plain('Run npm i')), paragraph(new Api.TextFixed({ text: plain('npm i') }))), 7, '`npm i`', undefined).quote.offset).toBe('Run npm i\n'.length);
    const link = (text: string) => new Api.TextUrl({ text: plain(text), url: U, webpageId: bigInt.zero });
    const sides = rich(paragraph(concat(link('docs'), link('more'), plain(' x'))), paragraph(concat(plain('See '), link('more'))));
    const date = (text: string) => new Api.TextDate({ text: plain(text), date: 100 } as ConstructorParameters<typeof Api.TextDate>[0]);
    const dates = rich(paragraph(concat(date('Mon'), date('Tue'), plain(' x'))), paragraph(concat(plain('See '), date('Tue'))));
    const spaces = rich(paragraph(concat(bold('a '), plain(' '), bold('b'))), paragraph(concat(plain('c '), bold('b'))));
    for (const [message, copy] of [[underlined, '**sync**'], [linked, '**sync**'], [inner, '*v2*'], [fixed, '`npm i`'], [sides, `[more](${U})`], [dates, '![Tue](tg://time?unix=100)'], [spaces, '**b**']] as const) {
      expect(failure(() => locateRichQuote(message, 7, copy, undefined))).toContain(twice);
    }
    // A block where the reading does not show the copy holds none of its places.
    const three = rich(...underlined.blocks, paragraph(bold('sync now')));
    expect(failure(() => locateRichQuote(three, 7, '**sync**', undefined))).toContain(twice);
    expect(locateRichQuote(three, 7, '**sync**', 2).quote.offset).toBe('sync x\ny '.length);
    // The reading may write a style otherwise than the copy, beside another style or in JSON: the place is where it shows the copy.
    const italic = (text: string) => new Api.TextItalic({ text: plain(text) });
    const otherwise = rich(paragraph(concat(new Api.TextUnderline({ text: italic('sync') }), plain(' x'))), paragraph(concat(bold('y'), italic('sync'))));
    expect(renderRich(readRich(otherwise)!.doc, true)).toBe('__*sync*__ x\n\n**y**_sync_');
    expect(locateRichQuote(otherwise, 7, '*sync*', undefined).quote.offset).toBe(0);
    // quote_occurrence counts the places in the order the reading shows them.
    const ordered = rich(...otherwise.blocks.slice(0, 1), paragraph(concat(plain('a '), italic('sync'))), ...otherwise.blocks.slice(1));
    expect(locateRichQuote(ordered, 7, '*sync*', 1).quote.offset).toBe(0);
    expect(locateRichQuote(ordered, 7, '*sync*', 2).quote.offset).toBe('sync x\na '.length);
    const cell = (text: Api.TypeRichText) => new Api.PageBlockTable({ title: new Api.TextEmpty(), rows: [new Api.PageTableRow({ cells: [new Api.PageTableCell({ text }), new Api.PageTableCell({ text: plain('x') })] })] });
    const pressed = rich(paragraph(concat(plain('Press '), new Api.TextUrl({ text: bold('"Go"'), url: U, webpageId: bigInt.zero }), plain(' now'))), cell(bold('"Go"')));
    expect(locateRichQuote(pressed, 7, '**"Go"**', undefined).quote.offset).toBe('Press '.length);
    const said = rich(paragraph(concat(bold('say "hi"'), plain(' x'))), paragraph(concat(bold('say "hi"'), plain(' '))));
    expect(locateRichQuote(said, 7, '**say \\"hi\\"**', undefined).quote.offset).toBe('say "hi" x\n'.length);
    // Links side by side to one address are shown apart, also in one block with another such link.
    const E = 'https://e.org/a_(b)';
    const linkTo = (text: string) => new Api.TextUrl({ text: plain(text), url: E, webpageId: bigInt.zero });
    expect(locateRichQuote(rich(paragraph(concat(linkTo('docs'), linkTo('more'), plain(' x'))), paragraph(concat(linkTo('more'), plain(' ')))), 7, '[more](https://e.org/a_\\(b\\))', undefined).quote.offset).toBe(4);
    expect(failure(() => locateRichQuote(rich(paragraph(concat(linkTo('docs'), linkTo('more'), plain(' and '), linkTo('more')))), 7, '[more](https://e.org/a_\\(b\\))', undefined))).toContain(twice);
    // In one block, bold that goes on past the words shows other words, and bold over the spaces between bold words ends there.
    const items = rich(new Api.PageBlockList({ items: [new Api.PageListItemText({ text: bold('i30') }), new Api.PageListItemText({ text: bold('i3') })] }));
    expect(locateRichQuote(items, 7, '**i3**', undefined).quote.offset).toBe('i30\n'.length);
    expect(locateRichQuote(rich(paragraph(concat(bold('a '), plain(' '), bold('b'), plain(' c b')))), 7, '**b**', undefined).quote.offset).toBe('a  '.length);
    // A block that shows the copy fewer or more times than places there may show it, or in a credit beside its words, is no help.
    const unclear = 'INVALID_ARGUMENT: The places where tg_get_message shows the quote in message 7 cannot be told from the other places of its words. Quote the words alone, without Markdown, and pick the place with "quote_occurrence".';
    const marked = rich(new Api.PageBlockList({ items: [new Api.PageListItemText({ text: bold('x') }), new Api.PageListItemText({ text: new Api.TextUnderline({ text: bold('x') }) })] }));
    expect(failure(() => locateRichQuote(marked, 7, '- **x**', undefined))).toBe(unclear);
    const credit = rich(new Api.PageBlockBlockquoteBlocks({ blocks: [paragraph(concat(bold('Ann'), plain(' said')))], caption: bold('Ann') }));
    expect(renderRich(readRich(credit)!.doc, true)).toBe('::: quote | **Ann**\n**Ann** said\n:::');
    expect(failure(() => locateRichQuote(credit, 7, '**Ann**', undefined))).toBe(unclear);
    expect(failure(() => locateRichQuote(credit, 7, 'Ann', undefined))).toContain(twice);
    // The parts of a reading are its blocks.
    expect(readingParts(readRich(credit)!.doc)).toEqual(['::: quote | **Ann**\n**Ann** said\n:::']);
    expect(readingParts(readRich(three)!.doc).join('\n\n')).toBe(renderRich(readRich(three)!.doc, true));
    // A copy that starts or ends amid a run of one marker or of digits is no copy of that run, and a copy that starts with the marker of
    // a block starts a line.
    const starred = rich(paragraph(concat(plain('a '), bold('sync'))), paragraph(concat(plain('b '), italic('sync'))));
    expect(locateRichQuote(starred, 7, '*sync*', undefined).quote.offset).toBe('a sync\nb '.length);
    const crossed = rich(paragraph(concat(plain('a '), new Api.TextStrike({ text: plain('x') }))), paragraph(concat(plain('b '), new Api.TextSubscript({ text: plain('x') }))));
    expect(locateRichQuote(crossed, 7, '~x~', undefined).quote.offset).toBe('a x\nb '.length);
    const note = (before: Api.TypeRichText, block: Api.TypePageBlock) => rich(paragraph(concat(before, bold('Note'))), block);
    expect(locateRichQuote(note(plain('Read this - '), new Api.PageBlockList({ items: [new Api.PageListItemText({ text: bold('Note') })] })), 7, '- **Note**', undefined).quote.offset).toBe('Read this - Note\n'.length);
    expect(locateRichQuote(note(plain('Step 1. '), new Api.PageBlockOrderedList({ items: [new Api.PageListOrderedItemText({ num: '1', text: bold('Note') })] })), 7, '1. **Note**', undefined).quote.offset).toBe('Step 1. Note\n'.length);
    expect(locateRichQuote(note(plain('a > '), quote(paragraph(bold('Note')))), 7, '> **Note**', undefined).quote.offset).toBe('a > Note\n'.length);
    const tabled = rich(cell(concat(plain('- '), bold('x'))), new Api.PageBlockList({ items: [new Api.PageListItemText({ text: bold('x') })] }));
    expect(locateRichQuote(tabled, 7, '- **x**', undefined).quote.offset).toBe('- x\nx\n'.length);
    const levels = rich(new Api.PageBlockHeading1({ text: plain('Configure') }), new Api.PageBlockHeading2({ text: plain('Configure') }));
    expect(locateRichQuote(levels, 7, '# Configure', undefined).quote.offset).toBe(0);
    const eleven = rich(new Api.PageBlockOrderedList({ items: Array.from({ length: 11 }, (_, index) => new Api.PageListOrderedItemText({ num: String(index + 1), text: plain(index % 10 === 0 ? 'Install' : `x${index}`) })) }));
    expect(locateRichQuote(eleven, 7, '1. Install', undefined).quote.offset).toBe(0);
    expect(locateRichQuote(eleven, 7, '11. Install', undefined).quote.offset).toBeGreaterThan(0);
    // Italic around bold words shows the bold copy there too.
    const both = rich(paragraph(concat(new Api.TextItalic({ text: bold('sync') }), plain(' x'))), paragraph(concat(plain('y '), bold('sync'))));
    expect(renderRich(readRich(both)!.doc, true)).toBe('_**sync**_ x\n\ny **sync**');
    expect(failure(() => locateRichQuote(both, 7, '**sync**', undefined))).toContain(twice);
  });

  it('reads the link targets, lines and credits a reading shows', () => {
    const link = (text: string, url: string) => new Api.TextUrl({ text: plain(text), url, webpageId: bigInt.zero });
    // A reading shows web addresses in their standard form: Telegram may store them otherwise.
    const linked = rich(paragraph(concat(plain('See '), link('docs', 'https://example.org'), plain(' now.'))), paragraph(concat(plain('Read '), link('docs', 'https://example.org/'), plain(' too.'))),
      paragraph(concat(link('Path', 'https://EXAMPLE.org/Path'), plain(' and '), link('путь', 'https://example.org/путь'), plain(' and '), link('рф', 'https://пример.рф'))));
    const reading = renderRich(readRich(linked)!.doc, true).split('\n\n');
    expect(reading).toEqual(['See [docs](https://example.org/) now.', 'Read [docs](https://example.org/) too.',
      '[Path](https://example.org/Path) and [путь](https://example.org/%D0%BF%D1%83%D1%82%D1%8C) and [рф](https://xn--e1afmkfd.xn--p1ai/)']);
    expect(failure(() => locateRichQuote(linked, 7, '[docs](https://example.org/)', undefined))).toContain('The quote stands 2 times in message 7.');
    expect(locateRichQuote(linked, 7, reading[0]!, undefined).quote.offset).toBe(0);
    expect(locateRichQuote(linked, 7, '[docs](https://example.org)', 2).quote.offset).toBe('See docs now.\nRead '.length);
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
      + 'Quote its words without the Markdown tg_get_message shows them in: no style markers (such as ** _ ~ ^ == ||), backslashes before characters, link targets, list markers, heading marks, table bars or labels in brackets, and a formula as its source. '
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
      + 'Quote its words without the Markdown tg_get_message shows them in: no style markers (such as ** _ ~ ^ == ||), backslashes before characters, link targets, list markers, heading marks, table bars or labels in brackets, and a formula as its source.';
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
    const dated = rich(new Api.PageBlockAuthorDate({ author: plain('Ann'), publishedDate: 0 }), paragraph(new Api.TextBold({ text: plain('sync') })));
    expect(failure(() => locateRichQuote(dated, 7, '**sync**', undefined))).toContain('Quote its words without the Markdown tg_get_message shows them in');
    // Also when that text comes last, after the texts both walk the same way.
    const signed = rich(paragraph(new Api.TextBold({ text: plain('sync') })), new Api.PageBlockAuthorDate({ author: plain('Ann'), publishedDate: 0 }));
    expect(failure(() => locateRichQuote(signed, 7, '**sync**', undefined))).toContain('Quote its words without the Markdown tg_get_message shows them in');
    expect(locateRichQuote(dated, 7, 'Ann sync', undefined).quote.pieces).toEqual([[{ t: 'text', v: 'Ann' }], [{ t: 'b', c: [{ t: 'text', v: 'sync' }] }]]);
    // Its escapes are still no part of the words.
    const escaped = rich(new Api.PageBlockAuthorDate({ author: plain('Ann'), publishedDate: 0 }), paragraph(plain('a*b [c]')));
    expect(locateRichQuote(escaped, 7, 'a\\*b \\[c\\]', undefined)).toMatchObject({ quote: { text: 'a*b [c]' }, notes: ['The quote was read as the Markdown tg_get_message shows: its markers are no part of the quoted words.'] });
    // Words that stand with the backslash as well read two ways.
    const both = rich(new Api.PageBlockAuthorDate({ author: plain('Ann'), publishedDate: 0 }), paragraph(plain('a*b')), paragraph(plain('a\\*b')));
    expect(failure(() => locateRichQuote(both, 7, 'a\\*b', undefined))).toContain('The quote reads two ways in message 7');
    // Such a reading does not count the places: code shows the words without escapes, and they stand there too.
    const coded = rich(new Api.PageBlockAuthorDate({ author: plain('Ann'), publishedDate: 0 }), paragraph(plain('a*b')), paragraph(new Api.TextFixed({ text: plain('a*b') })));
    expect(failure(() => locateRichQuote(coded, 7, 'a\\*b', undefined))).toContain('The quote stands 2 times in message 7.');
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
