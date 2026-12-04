import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { describe, expect, it } from 'vitest';
import { locateQuote, nested, quoteDifferences, quoteHint, quoteTooLong, sourceDigest } from '../sendQuote.js';

const failure = (run: () => unknown): string => {
  try { run(); } catch (err) { return `${(err as { code?: string }).code}: ${(err as Error).message}`; }
  throw new Error('expected an error');
};
const point = (...codes: number[]): string => String.fromCodePoint(...codes);
const ranges = (located: ReturnType<typeof locateQuote>) => located.quote.entities.map(span => [span.type, span.offset, span.length]);

describe('a quote located in its source', () => {
  it('finds every place, also where two places overlap, and counts as Telegram does', () => {
    const source = { message: 'aaa bbb aaaa', entities: [] };
    expect(failure(() => locateQuote(source, 7, 'aa', undefined))).toContain('The quote stands 5 times in message 7. Add "quote_occurrence" (1 to 5) to pick one, or quote more words.');
    expect(locateQuote(source, 7, 'aa', 4).quote).toMatchObject({ text: 'aa', offset: 9 });
    expect(failure(() => locateQuote(source, 7, 'aa', 6))).toContain('The quote stands 5 times in message 7; "quote_occurrence":6 names none of them.');
    expect(locateQuote(source, 7, 'bbb', undefined)).toMatchObject({ quote: { text: 'bbb', offset: 4, entities: [] }, from: 5, total: 12, notes: [] });
    expect(locateQuote(source, 7, 'bbb', 1).quote.offset).toBe(4);
    // A caption is the text of a message with a file; a message without either has nothing to quote.
    expect(failure(() => locateQuote({ message: null }, 7, 'x', undefined))).toContain('Message 7 has no text to quote.');
    expect(failure(() => locateQuote({}, 7, 'x', undefined))).toContain('Message 7 has no text to quote.');
    // The words of a rich message are quoted from its texts (richQuote.test.ts); one the gateway cannot read is not quoted.
    expect(failure(() => locateQuote({ message: 'one two', richMessage: {} }, 7, 'one', undefined))).toContain('Message 7 holds a rich message this build cannot read, so it cannot be quoted. Omit "quote".');
    expect(locateQuote({ message: 'one two', richMessage: null }, 7, 'one', undefined).quote.text).toBe('one');
  });

  it('counts places and lengths in characters as a reader sees them, and offsets in the units Telegram uses', () => {
    const face = point(0x1f600);
    const located = locateQuote({ message: `${face}${face} then ${face}${face}${face}` }, 7, `${face}${face}${face}`, undefined);
    expect(located).toMatchObject({ quote: { offset: 10 }, from: 9, total: 11 });
    // The longest quote is counted in characters, not in units: three faces are three.
    expect(quoteTooLong(located.quote, 3)).toBeNull();
    expect(quoteTooLong(located.quote, 2)).toBe('The quote is 3 characters; this account quotes up to 2 (Telegram configuration, quote_length_max).');
  });

  it('takes characters whole: a place inside an emoji or a letter with its marks is no place', () => {
    const thumb = point(0x1f44d);
    const toned = point(0x1f44d, 0x1f3fd);
    const text = `Great ${toned} work, ${thumb} from me too.`;
    // The plain thumb stands once: the one inside the toned thumb is a part of another character.
    expect(locateQuote({ message: text }, 7, thumb, undefined).quote).toMatchObject({ text: thumb, offset: text.lastIndexOf(thumb) });
    expect(failure(() => locateQuote({ message: text }, 7, thumb, 2))).toContain('stands once in message 7');
    expect(locateQuote({ message: text }, 7, toned, undefined).quote.offset).toBe(6);
    // Neither the start nor the end of a quote may fall inside a character.
    const accented = `cafe${point(0x301)} noir`;
    expect(failure(() => locateQuote({ message: accented }, 7, 'cafe', undefined))).toContain('The quote splits a character of message 7');
    expect(failure(() => locateQuote({ message: accented }, 7, `${point(0x301)} noir`, undefined))).toContain('The quote splits a character of message 7');
    expect(locateQuote({ message: accented }, 7, `cafe${point(0x301)}`, undefined).quote.offset).toBe(0);
  });

  it('finds words copied from the read tools, which leave out what a reader cannot see', () => {
    const joiner = point(0x200d);
    const coder = point(0x1f469) + joiner + point(0x1f4bb);
    const post = `Deploy by ${coder} tomorrow, please.`;
    // The read tools show the two parts of the emoji without the joiner between them.
    const copied = locateQuote({ message: post }, 7, `by ${point(0x1f469, 0x1f4bb)} tomorrow`, undefined);
    expect(copied.quote).toMatchObject({ text: `by ${coder} tomorrow`, offset: 7 });
    expect(locateQuote({ message: post }, 7, `by ${coder} tomorrow`, undefined).quote).toEqual(copied.quote);
    // One part of the joined emoji is still no character of its own.
    expect(failure(() => locateQuote({ message: post }, 7, point(0x1f4bb), undefined))).toContain('The quote splits a character of message 7');
    // A zero-width non-joiner inside a word, as Persian writes it: the word as shown is found, and so is its first part, which then ends after the invisible mark.
    const persian = `${point(0x645, 0x646)} ${point(0x645, 0x6cc, 0x200c, 0x62e, 0x648, 0x627, 0x647, 0x645)} ${point(0x628, 0x631, 0x648, 0x645)}`;
    expect(locateQuote({ message: persian }, 7, point(0x645, 0x6cc, 0x62e, 0x648, 0x627, 0x647, 0x645), undefined).quote).toMatchObject({ text: point(0x645, 0x6cc, 0x200c, 0x62e, 0x648, 0x627, 0x647, 0x645), offset: 3 });
    expect(locateQuote({ message: persian }, 7, point(0x645, 0x6cc), undefined).quote).toMatchObject({ text: point(0x645, 0x6cc, 0x200c), offset: 3 });
    // A soft hyphen and a zero-width space inside the words.
    expect(locateQuote({ message: `co${point(0xad)}operate now` }, 7, 'cooperate', undefined).quote.text).toBe(`co${point(0xad)}operate`);
    expect(locateQuote({ message: `Vote${point(0x200b)} now` }, 7, 'Vote now', undefined).quote.text).toBe(`Vote${point(0x200b)} now`);
    // A quote of nothing a reader can see is no quote.
    expect(failure(() => locateQuote({ message: `Vote${point(0x200b)} now` }, 7, point(0x200b), undefined))).toContain('request_json.quote is the words to quote, not blank space.');
    expect(failure(() => locateQuote({ message: 'One Two' }, 7, 'one', undefined))).toContain('It differs from the text in upper and lower case.');
    expect(failure(() => locateQuote({ message: 'One\nTwo' }, 7, 'One Two', undefined))).toContain('It differs from the text in spaces or line breaks.');
    expect(failure(() => locateQuote({ message: 'One Two' }, 7, 'Three', undefined))).toContain('The quote is not a part of the text of message 7. Quote the words exactly as tg_get_message shows them.');
  });

  it('keeps the styles of a quote, cut to it, and leaves out every other range', () => {
    const text = 'one two three four';
    const entities = [
      new Api.MessageEntityBold({ offset: 0, length: 7 }), new Api.MessageEntityItalic({ offset: 8, length: 10 }), new Api.MessageEntitySpoiler({ offset: 4, length: 3 }),
      new Api.MessageEntityCode({ offset: 8, length: 5 }), new Api.MessageEntityUrl({ offset: 14, length: 4 }), new Api.MessageEntityStrike({ offset: 0, length: 3 }),
    ];
    const located = locateQuote({ message: text, entities }, 7, 'two three', undefined);
    expect(located.quote.offset).toBe(4);
    expect(ranges(located)).toEqual([['italic', 4, 5], ['bold', 0, 3], ['spoiler', 0, 3]].sort((a, b) => (a[1] as number) - (b[1] as number) || String(a[0]).localeCompare(String(b[0]))));
    expect(located.notes).toEqual(['The quoted words carry formatting a quote does not keep, such as a link, a mention, a date, code or a quote block: Telegram keeps bold, italic, underline, strikethrough, spoilers and custom emoji there.']);
    // A web address Telegram marked by itself is no formatting of the author: quoting it needs no note.
    expect(locateQuote({ message: text, entities }, 7, 'four', undefined)).toMatchObject({ notes: [], quote: { entities: [{ type: 'italic', offset: 0, length: 4 }] } });
    // A range of a kind this build does not know is left out like a link, not refused.
    const unknown = new Api.MessageEntityUnknown({ offset: 0, length: 3 });
    expect(locateQuote({ message: text, entities: [unknown] }, 7, 'one', undefined)).toMatchObject({ quote: { entities: [] }, notes: [expect.stringContaining('does not keep')] });
  });

  it('keeps each of the six styles and none of the others', () => {
    const text = 'abcdefghij';
    const each: Array<[Api.TypeMessageEntity, string | null]> = [
      [new Api.MessageEntityBold({ offset: 0, length: 10 }), 'bold'], [new Api.MessageEntityItalic({ offset: 0, length: 10 }), 'italic'],
      [new Api.MessageEntityUnderline({ offset: 0, length: 10 }), 'underline'], [new Api.MessageEntityStrike({ offset: 0, length: 10 }), 'strike'],
      [new Api.MessageEntitySpoiler({ offset: 0, length: 10 }), 'spoiler'], [new Api.MessageEntityCustomEmoji({ offset: 2, length: 1, documentId: bigInt(77) }), 'custom_emoji'],
      [new Api.MessageEntityCode({ offset: 0, length: 10 }), null], [new Api.MessageEntityPre({ offset: 0, length: 10, language: 'ts' }), null],
      [new Api.MessageEntityTextUrl({ offset: 0, length: 10, url: 'https://example.org/' }), null], [new Api.MessageEntityBlockquote({ offset: 0, length: 10 }), null],
      [new Api.MessageEntityMentionName({ offset: 0, length: 10, userId: bigInt(42) }), null],
    ];
    for (const [entity, kept] of each) {
      const located = locateQuote({ message: text, entities: [entity] }, 7, 'cdefg', undefined);
      expect(located.quote.entities.map(span => span.type), entity.className).toEqual(kept ? [kept] : []);
      expect(located.notes.length, entity.className).toBe(kept ? 0 : 1);
    }
  });

  it('leaves out a range that only touches the quote, cuts one at both edges, and keeps a custom emoji whole or not at all', () => {
    const text = 'one two three';
    const touching = [new Api.MessageEntityBold({ offset: 0, length: 4 }), new Api.MessageEntityItalic({ offset: 7, length: 6 })];
    expect(locateQuote({ message: text, entities: touching }, 7, 'two', undefined)).toMatchObject({ quote: { offset: 4, entities: [] }, notes: [] });
    expect(ranges(locateQuote({ message: text, entities: [new Api.MessageEntityBold({ offset: 0, length: 13 })] }, 7, 'two', undefined))).toEqual([['bold', 0, 3]]);
    expect(ranges(locateQuote({ message: text, entities: [new Api.MessageEntityBold({ offset: 5, length: 4 })] }, 7, 'two three', undefined))).toEqual([['bold', 1, 4]]);
    // A custom emoji that the quote would cut is left out, with the note.
    const emoji = new Api.MessageEntityCustomEmoji({ offset: 2, length: 3, documentId: bigInt(77) });
    expect(locateQuote({ message: text, entities: [emoji] }, 7, 'two', undefined)).toMatchObject({ quote: { entities: [] }, notes: [expect.stringContaining('does not keep')] });
    expect(ranges(locateQuote({ message: text, entities: [emoji] }, 7, 'one two', undefined))).toEqual([['custom_emoji', 2, 3]]);
  });

  it('makes one range of a style that the source wrote twice or in pieces, and leaves out a range that splits a character', () => {
    const text = `ab${point(0x1f600)}cd one two`;
    // Bold inside bold, and bold in two pieces that meet.
    const doubled = [new Api.MessageEntityBold({ offset: 7, length: 7 }), new Api.MessageEntityBold({ offset: 7, length: 3 }), new Api.MessageEntityItalic({ offset: 7, length: 3 }), new Api.MessageEntityItalic({ offset: 10, length: 4 })];
    expect(ranges(locateQuote({ message: text, entities: doubled }, 7, 'one two', undefined))).toEqual([['bold', 0, 7], ['italic', 0, 7]]);
    // A range that ends between the two units of an emoji would send half a character.
    const broken = locateQuote({ message: text, entities: [new Api.MessageEntityBold({ offset: 1, length: 2 })] }, 7, `ab${point(0x1f600)}cd`, undefined);
    expect(broken.quote.entities).toEqual([]);
    expect(broken.notes).toHaveLength(1);
  });

  it('says whether ranges sit inside each other', () => {
    const span = (type: 'bold' | 'italic', offset: number, length: number) => ({ type, offset, length });
    expect(nested([span('bold', 0, 5), span('italic', 3, 5)])).toBe(false);
    expect(nested([span('bold', 0, 8), span('italic', 3, 5)])).toBe(true);
    expect(nested([span('bold', 0, 3), span('italic', 3, 5)])).toBe(true);
    expect(nested([span('italic', 0, 5), span('bold', 0, 5)])).toBe(true);
    expect(nested([])).toBe(true);
    // The crossing ranges of a source reach the plan as they are: one range per style.
    const crossing = locateQuote({ message: 'abcdefghij', entities: [new Api.MessageEntityBold({ offset: 0, length: 5 }), new Api.MessageEntityItalic({ offset: 3, length: 5 })] }, 7, 'abcdefghij', undefined);
    expect(ranges(crossing)).toEqual([['bold', 0, 5], ['italic', 3, 5]]);
    expect(nested(crossing.quote.entities)).toBe(false);
  });

  it('gives another digest for any change of the source text or formatting, and the same for the same source', () => {
    const bold = new Api.MessageEntityBold({ offset: 0, length: 3 });
    const base = sourceDigest({ message: 'one two', entities: [bold, new Api.MessageEntityItalic({ offset: 4, length: 3 })] });
    expect(sourceDigest({ message: 'one two', entities: [new Api.MessageEntityItalic({ offset: 4, length: 3 }), new Api.MessageEntityBold({ offset: 0, length: 3 })] })).toBe(base);
    const others = [{ message: 'one two.', entities: [bold] }, { message: 'one two', entities: [bold] }, { message: 'one two', entities: [] }, { message: 'one two', entities: [new Api.MessageEntityBold({ offset: 0, length: 4 })] }];
    expect(new Set([base, ...others.map(sourceDigest)]).size).toBe(5);
    expect(sourceDigest({ message: 'one two' })).toBe(sourceDigest({ message: 'one two', entities: null }));
  });

  it('compares a delivered quote in its words, its place and the words each style covers', () => {
    const quote = { text: 'two three', offset: 4, entities: [{ type: 'bold' as const, offset: 0, length: 9 }, { type: 'italic' as const, offset: 0, length: 3 }], source_sha256: 'x' };
    const approved = [new Api.MessageEntityBold({ offset: 0, length: 9 }), new Api.MessageEntityItalic({ offset: 0, length: 3 })];
    const header = (extra: Record<string, unknown>) => new Api.MessageReplyHeader({ replyToMsgId: 7, quote: true, quoteText: 'two three', quoteOffset: 4, quoteEntities: approved, ...extra });
    expect(quoteDifferences(quote, header({}), approved)).toEqual([]);
    // The order of the ranges does not count, nor how Telegram cuts one style into ranges.
    expect(quoteDifferences(quote, header({ quoteEntities: [...approved].reverse() }), approved)).toEqual([]);
    expect(quoteDifferences(quote, header({ quoteEntities: [new Api.MessageEntityItalic({ offset: 0, length: 3 }), new Api.MessageEntityBold({ offset: 0, length: 4 }), new Api.MessageEntityBold({ offset: 4, length: 5 })] }), approved)).toEqual([]);
    expect(quoteDifferences(quote, header({ quoteEntities: [new Api.MessageEntityBold({ offset: 0, length: 8 }), approved[1]!] }), approved)).toEqual(['quote_formatting']);
    expect(quoteDifferences(quote, header({ quoteOffset: 0 }), approved)).toEqual(['quote_offset']);
    expect(quoteDifferences(quote, header({ quoteEntities: [] }), approved)).toEqual(['quote_formatting']);
    expect(quoteDifferences(quote, header({ quoteOffset: 0, quoteEntities: undefined }), approved)).toEqual(['quote_offset', 'quote_formatting']);
    expect(quoteDifferences(quote, header({ quoteText: 'two' }), approved)).toEqual(['quote']);
    expect(quoteDifferences(quote, header({ quote: false }), approved)).toEqual(['quote']);
    expect(quoteDifferences(quote, undefined, approved)).toEqual(['quote']);
    // A quote at the very start comes back without an offset.
    expect(quoteDifferences({ ...quote, offset: 0 }, header({ quoteOffset: undefined }), approved)).toEqual([]);
    expect(quoteDifferences(undefined, header({}), [])).toEqual(['quote']);
    expect(quoteDifferences(undefined, new Api.MessageReplyHeader({ replyToMsgId: 7 }), [])).toEqual([]);
    expect(quoteHint('QUOTE_TEXT_INVALID')).toContain('Telegram does not find the quoted words in the answered message');
    expect(quoteHint('CHAT_WRITE_FORBIDDEN')).toBeUndefined();
  });
});
