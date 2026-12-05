import { describe, expect, it } from 'vitest';
import { changeOptions, keptSpans, wholeTextEdits, type ContentArgs } from '../contentEdit.js';
import type { Span } from '../postEntities.js';

const bold = (offset: number, length: number): Span => ({ type: 'bold', offset, length });
const link = (offset: number, length: number): Span => ({ type: 'text_url', offset, length, url: 'https://example.org/' });
const italic = (offset: number, length: number): Span => ({ type: 'italic', offset, length });
const code = (offset: number, length: number): Span => ({ type: 'code', offset, length });

/** Applies an edit to the text the way op=replace_range does: the occurrence-th equal place of "find" at grapheme boundaries. */
function apply(before: string, edit: ContentArgs): string {
  if (edit.op === 'replace_content') return edit.replacement!;
  const points = new Set([...new Intl.Segmenter().segment(before)].map(s => s.index).concat(before.length));
  let seen = 0;
  for (let at = before.indexOf(edit.find!); at >= 0; at = before.indexOf(edit.find!, at + 1)) {
    if (!points.has(at) || !points.has(at + edit.find!.length)) continue;
    if (++seen === edit.occurrence) return before.slice(0, at) + edit.replacement + before.slice(at + edit.find!.length);
  }
  throw new Error('no such occurrence');
}

describe('keptSpans', () => {
  it('keeps each span on its words, and words added beside a span outside it', () => {
    // Words added after a link at the end of the post stay out of the link.
    expect(keptSpans('Read at our site', 'Read at our site\n\nP.S. thanks', [link(8, 8)])).toEqual([link(8, 8)]);
    // Words added in front of a bold title move it, and do not join it.
    expect(keptSpans('Title\nbody', 'Update: Title\nbody', [bold(0, 5)])).toEqual([bold(8, 5)]);
    // Words added in front of a link inside a sentence stay out of it.
    expect(keptSpans('Read the docs now', 'Read all the docs now', [link(5, 8)])).toEqual([link(9, 8)]);
    // Letters that continue a word of the span join it; punctuation does not.
    expect(keptSpans('Our site', 'Our sites', [link(4, 4)])).toEqual([link(4, 5)]);
    expect(keptSpans('Our site', 'Our site.', [link(4, 4)])).toEqual([link(4, 4)]);
  });

  it('resizes a span that holds the change, drops one whose words are gone, and gives up where a span is cut', () => {
    expect(keptSpans('Check teh.', 'Check the.', [bold(6, 3)])).toEqual([bold(6, 3)]);
    expect(keptSpans('Check teh.', 'Check thee.', [bold(6, 3)])).toEqual([bold(6, 4)]);
    expect(keptSpans('Hello world', 'Hello', [bold(0, 5)])).toEqual([bold(0, 5)]);
    expect(keptSpans('Hello bold world', 'Hello world', [bold(6, 4)])).toEqual([]);
    expect(keptSpans('Hello bold world', 'Hello bald world', [bold(0, 8)])).toEqual([bold(0, 8)]);
    expect(keptSpans('Hello bold world', 'Hello brave new world', [bold(0, 8)])).toBeNull();
    expect(keptSpans('Hi @ann there', 'Hi @anna there', [{ type: 'mention_name', offset: 3, length: 4, user_id: '42' }])).toBeNull();
  });
});

describe('keptSpans word by word', () => {
  it('reads words added or changed whole, so letters a new word shares with a span do not draw the span over it', () => {
    expect(keptSpans('Title\nbody', 'Today: Title\nbody', [bold(0, 5)])).toEqual([bold(7, 5)]);
    expect(keptSpans('Read docs', 'Read detailed docs', [bold(5, 4)])).toEqual([bold(14, 4)]);
    expect(keptSpans('Hi there', 'Hi the there', [bold(3, 5)])).toEqual([bold(7, 5)]);
    expect(keptSpans('Our site', 'Our sites and more', [link(4, 4)])).toEqual([link(4, 5)]);
  });

  it('pairs a changed word with the like new word, or the first in its place, and leaves the words added next to it outside', () => {
    expect(keptSpans('Hello world', 'Hello word, friends', [bold(6, 5)])).toEqual([bold(6, 4)]);
    expect(keptSpans('Read dosc', 'Read (docs)', [bold(5, 4)])).toEqual([bold(6, 4)]);
    // A span whose words are all replaced by other words goes with them.
    expect(keptSpans('Read docs', 'Read (guide)', [bold(5, 4)])).toEqual([]);
    expect(keptSpans('Fixture post', 'Legacy wording', [link(0, 7)])).toEqual([]);
    expect(keptSpans('Hello world', 'Hello there, friend', [bold(0, 11)])).toEqual([bold(0, 11)]);
    expect(keptSpans('Titel body', 'New Title body', [bold(0, 5)])).toEqual([bold(4, 5)]);
    // Words that change inside a span stay in it.
    expect(keptSpans('old title', 'New fancy title', [bold(0, 9)])).toEqual([bold(0, 15)]);
  });

  it('keeps a combining mark with the letter it finishes, and drops whitespace at the edges of a span', () => {
    expect(keptSpans('cafe', 'cafe\u0301 au lait', [bold(0, 4)])).toEqual([bold(0, 5)]);
    expect(keptSpans('a bold word', 'a bold \nword', [bold(2, 9)])).toEqual([bold(2, 10)]);
    expect(keptSpans('a bold word', 'a bold\n', [bold(2, 9)])).toEqual([bold(2, 4)]);
  });

  it('takes a repeated word away from the place that leaves the formatting', () => {
    expect(keptSpans('Hi there there', 'Hi there', [bold(9, 5)])).toEqual([bold(3, 5)]);
    expect(keptSpans('Hi there there', 'Hi there', [bold(3, 5)])).toEqual([bold(3, 5)]);
  });
});

describe('keptSpans with several changes and other scripts', () => {
  it('shortens a span whose last words are taken away, also beside another change', () => {
    expect(keptSpans('Registration closes on Friday at noon.', 'Registration closes at noon.', [bold(0, 29)])).toEqual([bold(0, 19)]);
    expect(keptSpans('Registration closes on Friday at noon. Plese share.', 'Registration closes at noon. Please share.', [bold(0, 29)])).toEqual([bold(0, 19)]);
    expect(keptSpans('See the release notes today. Thanks', 'See the release today. Thanks!', [link(4, 17)])).toEqual([link(4, 11)]);
    expect(keptSpans('Big news here and there', 'news here and there', [bold(0, 13)])).toEqual([bold(0, 9)]);
  });

  it('leaves outside a span the letters that replace others next to it and an emoji written against it', () => {
    expect(keptSpans('Raised 100k so far', 'Raised 100m so far', [bold(7, 3)])).toEqual([bold(7, 3)]);
    expect(keptSpans('Telegram', 'Telexram', [bold(0, 4)])).toEqual([bold(0, 4)]);
    expect(keptSpans('Important: read', '\u26a0\ufe0fImportant: read', [bold(0, 9)])).toEqual([bold(2, 9)]);
    expect(keptSpans('Sale now', '1\ufe0f\u20e3Sale now', [bold(0, 4)])).toEqual([bold(3, 4)]);
    expect(keptSpans('Sale now', 'Sale\u2757\ufe0f now', [bold(0, 4)])).toEqual([bold(0, 4)]);
  });

  it('gives letters added between two spans of one word to the first', () => {
    expect(keptSpans('abcdef', 'abcxdef', [italic(0, 3), bold(3, 3)])).toEqual([italic(0, 4), bold(4, 3)]);
  });

  it('reads each character of a script without spaces as a word of its own', () => {
    expect(keptSpans('\u6211\u4eec\u53d1\u5e03\u4e86\u65b0\u7248\u672c\u3002\u6b22\u8fce', '\u6211\u4eec\u5f88\u9ad8\u5174\u53d1\u5e03\u4e86\u65b0\u7248\u672c\u3002\u6b22\u8fce',
      [bold(5, 3), italic(9, 2)])).toEqual([bold(8, 3), italic(12, 2)]);
    // Characters added next to a span stay outside it: there is no word for them to continue.
    expect(keptSpans('\u65b0\u7248\u672c', '\u65b0\u7248\u672c\u53d1\u5e03', [bold(0, 3)])).toEqual([bold(0, 3)]);
    const clause = '\u6211'.repeat(130) + '\u529f\u80fd';
    expect(keptSpans(clause, clause.slice(0, -1) + '\u7528', [bold(17, 3)])).toEqual([bold(17, 3)]);
  });

  it('drops a span none of whose letters is left, whatever spaces or signs stay', () => {
    expect(keptSpans('Read the release notes today', 'Read the patch log today', [link(9, 13)])).toEqual([]);
    expect(keptSpans('Big Sale! today', 'Big Offer! today', [bold(4, 5)])).toEqual([]);
    expect(keptSpans('Big Sale! today', 'Big Sales! today', [bold(4, 5)])).toEqual([bold(4, 6)]);
  });

  it('cuts code at its end without the space after it, and keeps the other spans', () => {
    expect(keptSpans('Run ls -la now. Done', 'Run ls now. Done', [code(4, 6), bold(16, 4)])).toEqual([code(4, 2), bold(12, 4)]);
    expect(keptSpans('a b c', 'a c', [code(0, 3)])).toEqual([code(0, 1)]);
  });

  it('lets a span after one that cannot take the added letters take them', () => {
    expect(keptSpans('abc!def', 'abc!xdef', [italic(0, 4), bold(4, 3)])).toEqual([italic(0, 4), bold(4, 4)]);
  });

  it('compares long texts with changes far apart word by word, and gives up on a span a change too long to compare touches', () => {
    const chars = Array.from({ length: 2100 }, (_, i) => String.fromCodePoint(0x4e00 + ((i * 37) % 2000)) + (i % 40 === 39 ? '\u3002' : '')).join('');
    const changed = chars.slice(0, 50) + '\u597d' + chars.slice(51, chars.length - 50) + '\u597d' + chars.slice(chars.length - 49);
    const half = Math.floor(chars.length / 2);
    expect(keptSpans(chars, changed, [bold(10, 5), italic(half, 6), link(chars.length - 20, 4)])).toEqual([bold(10, 5), italic(half, 6), link(chars.length - 20, 4)]);
    const words = Array.from({ length: 1600 }, (_, i) => `w${i}`).join(' ');
    const rewritten = Array.from({ length: 1600 }, (_, i) => `v${i}`).join(' ');
    expect(keptSpans(words + ' end', rewritten + ' end', [bold(words.length + 1, 3), italic(0, 2)])).toBeNull();
  });

  it('compares a word split by an apostrophe, a space or a hyphen, or two words joined, letter by letter', () => {
    expect(keptSpans('Title. We dont stop', 'Title. We don' + "'" + 't stop', [bold(0, 5), link(10, 4)])).toEqual([bold(0, 5), link(10, 5)]);
    expect(keptSpans('Read theend.', 'Read the end.', [bold(5, 6)])).toEqual([bold(5, 7)]);
    expect(keptSpans('Clickhere to join', 'Click here to join', [link(0, 9)])).toEqual([link(0, 10)]);
    expect(keptSpans('A wellknown fact', 'A well-known fact', [bold(2, 9)])).toEqual([bold(2, 10)]);
    expect(keptSpans('foobar', 'foo bar', [italic(0, 3), bold(3, 3)])).toEqual([italic(0, 3), bold(4, 3)]);
    expect(keptSpans('foo bar', 'foobar', [italic(0, 3), bold(4, 3)])).toEqual([italic(0, 3), bold(3, 3)]);
    // Two words joined where the comparison of words matched the other space, and next to another change.
    expect(keptSpans('Click here to join', 'Clickhere to join!', [link(6, 4)])).toEqual([link(5, 4)]);
    expect(keptSpans('We are here now', 'Weare here now!', [bold(3, 3)])).toEqual([bold(2, 3)]);
    // Only letters that stayed the same make a run one change of spaces and signs: shared spaces and signs do not.
    expect(keptSpans('Buy apple juice', 'Buy a pear juice', [bold(4, 5)])).toEqual([]);
    expect(keptSpans('Visit the site', 'Visit thesis', [link(10, 4)])).toEqual([]);
    // A word that grew or shrank keeps its span when the sign after it changes too.
    expect(keptSpans('Read the docs.\nBye', 'Read the doc: Bye', [bold(9, 4)])).toEqual([bold(9, 3)]);
    expect(keptSpans('Sale ends Friday.\nHurry', 'Sale ends Fridays! Hurry', [bold(10, 6)])).toEqual([bold(10, 7)]);
  });

  it('grows a span with a word that begins with its own, and keeps a number changed into another', () => {
    expect(keptSpans('We run daily', 'We running daily', [bold(3, 3)])).toEqual([bold(3, 7)]);
    expect(keptSpans('Our web page', 'Our website page', [link(4, 3)])).toEqual([link(4, 7)]);
    expect(keptSpans('We run fast now', 'We running faster now', [bold(3, 8)])).toEqual([bold(3, 14)]);
    // A word of one or two letters begins too many others: a new word that begins with it is another word.
    expect(keptSpans('x a y', 'x and y', [bold(2, 1)])).toEqual([]);
    expect(keptSpans('See it', 'See items', [link(4, 2)])).toEqual([]);
    expect(keptSpans('Read the docs', "Read don't docs", [italic(5, 3)])).toEqual([]);
    expect(keptSpans('Price: $100 today', 'Price: $90 today', [bold(7, 4)])).toEqual([bold(7, 3)]);
    expect(keptSpans('Due March 3 ok', 'Due April 5 ok', [bold(4, 7)])).toEqual([bold(4, 7)]);
    // A sign replaced by others is no number: the span goes.
    expect(keptSpans('Price !!! now', 'Price ??? now', [bold(6, 3)])).toEqual([]);
  });

  it('takes a repeated word away from the place that keeps the formatting, also beside another change', () => {
    expect(keptSpans('Hi all. Read docs docs', 'Hello all. Read docs', [bold(13, 4)])).toEqual([bold(16, 4)]);
    // A repeated word never moves past another change: the span goes with its word rather than onto other letters.
    expect(keptSpans('Big news news here', 'Big news! here.', [bold(9, 4)])).toEqual([]);
    expect(keptSpans('Read docs docs now', 'Read docs: now.', [link(10, 4)])).toEqual([]);
    expect(keptSpans('the the cat sat', 'the cat slept', [bold(4, 3)])).toEqual([bold(0, 3)]);
    expect(keptSpans('see docs here', 'see docs docs there', [link(4, 4)])).toEqual([link(4, 4)]);
  });

  it('keeps the plain edit for formatting the gateway would not write, such as ranges that cross', () => {
    expect(keptSpans('Go go go go now', 'Go go go now', [bold(0, 5), italic(3, 5)])).toBeNull();
    // Nested ranges are fine: the inner one goes with its word, the outer one stays.
    expect(keptSpans('Read the docs now', 'Read the guide now', [link(5, 8), bold(9, 4)])).toEqual([link(5, 9)]);
  });

  it('keeps a span that holds a long word changed whole, and gives up on one that holds part of it', () => {
    const word = 'a'.repeat(60) + 'b'.repeat(60);
    const changed = 'a'.repeat(60) + 'c'.repeat(60);
    expect(keptSpans(`Hash: ${word} ok`, `Hash: ${changed} ok`, [bold(0, 129)])).toEqual([bold(0, 129)]);
    expect(keptSpans(`Hash: ${word} ok`, `Hash: ${changed} ok`, [bold(0, 4)])).toEqual([bold(0, 4)]);
    expect(keptSpans(`Hash: ${word} ok`, `Hash: ${changed} ok`, [bold(6, 60)])).toBeNull();
  });

  it('compares words exactly up to 1,500 tokens added or taken away, and past that gives up on a span between changes', () => {
    const text = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');
    // Each word replaced is one token taken away and one added; the spaces stay.
    const mid = text('a', 375).length + 1;
    const moved = text('c', 375).length + 1;
    expect(keptSpans(`${text('a', 375)} MID ${text('b', 375)}`, `${text('c', 375)} MID ${text('d', 375)}`, [bold(mid, 3)])).toEqual([bold(moved, 3)]);
    expect(keptSpans(`${text('a', 375)} MID ${text('b', 376)}`, `${text('c', 375)} MID ${text('d', 376)}`, [bold(mid, 3)])).toBeNull();
  });

  it('offers only changes that give the new text, without parts that overlap', () => {
    const pieces = ['a', 'b', 'ab', ' ', '  ', '.', '!', 'x', 'news', "'", '-'];
    let seed = 7;
    const next = (k: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % k;
    };
    let checked = 0;
    for (let round = 0; round < 4000; round++) {
      const parts = Array.from({ length: 2 + next(10) }, () => pieces[next(pieces.length)]!);
      const before = parts.join('');
      for (let edit = 1 + next(3); edit > 0; edit--) {
        const at = next(parts.length + 1);
        const kind = next(3);
        if (kind === 0) parts.splice(at, 0, pieces[next(pieces.length)]!);
        else if (kind === 1) parts.splice(at, 1 + next(3));
        else parts.splice(at, 1, pieces[next(pieces.length)]!);
      }
      const after = parts.join('');
      for (const option of changeOptions(before, after)) {
        const sorted = [...option].sort((x, y) => x.start - y.start || x.end - y.end);
        let text = '';
        let at = 0;
        for (const hunk of sorted) {
          expect(hunk.start, JSON.stringify({ before, after, option })).toBeGreaterThanOrEqual(at);
          text += before.slice(at, hunk.start) + hunk.inserted;
          at = hunk.end;
        }
        expect(text + before.slice(at), JSON.stringify({ before, after, option })).toBe(after);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(4000);
  });

  it('stays fast on long repetitive texts with many spans', () => {
    const words = Array.from({ length: 1000 }, (_, i) => (i % 2 ? 'a' : 'b')).join(' ');
    const spans = Array.from({ length: 100 }, (_, i) => bold(i * 40, 1));
    const started = Date.now();
    keptSpans(words, words.replace('a b a', 'a b c a') + ' end', spans);
    wholeTextEdits(words, 'x ' + words + words.slice(0, 2000), spans);
    const many = Array.from({ length: 400 }, (_, i) => bold(i * 4, 1));
    keptSpans('a '.repeat(2000), 'a '.repeat(1999), many);
    keptSpans('\u6211'.repeat(4000), '\u6211'.repeat(3999), many);
    // Ranges that cross each other are found before any comparison.
    keptSpans('a '.repeat(2000).trim(), 'a '.repeat(1999).trim(), [...many, italic(1, 3)]);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('wholeTextEdits', () => {
  it('finds the words that changed first, then smaller places, and each leaves the new text', () => {
    expect(wholeTextEdits('Read teh notes.', 'Read the notes.', [])[0]).toEqual({ op: 'replace_range', find: 'teh', replacement: 'the', occurrence: 1 });
    expect(wholeTextEdits('teh one, teh two', 'teh one, the two', [])[0]).toEqual({ op: 'replace_range', find: 'teh', replacement: 'the', occurrence: 2 });
    expect(wholeTextEdits('Same text.', 'Same text.', [])).toEqual([]);
    expect(wholeTextEdits('', 'New text.', [])).toEqual([]);
    for (const [before, after] of [
      ['a b', 'a x b'],
      ['one two three', 'one three'],
      ['Hello', 'Hello world'],
      ['Hello world', 'world'],
      ['a  b', 'a c b'],
      ['Line one\nLine two', 'Line one\nLine 2'],
      ['Price: 10 €', 'Price: 12 €'],
      ['Emoji 👍🏽 here', 'Emoji 👍🏿 here'],
      ['Check teh.', 'Check the.'],
      ['\u0301ab \u0301ab', '\u0301ab \u0301ac'],
      ['cafe au lait', 'cafe\u0301 au lait'],
      ['Title\nbody', 'Today: Title\nbody'],
      ['Read docs', 'Read detailed docs'],
      ['Hi there', 'Hi the there'],
      ['Hello world', 'Hello word, friends'],
      ['Hi there there', 'Hi there'],
      ['one two three four', 'one 2 three 4'],
    ]) {
      const edits = wholeTextEdits(before!, after!, []);
      expect(edits.length, `${before} -> ${after}`).toBeGreaterThan(0);
      for (const edit of edits) expect(apply(before!, edit), `${before} -> ${after}: ${JSON.stringify(edit)}`).toBe(after);
    }
  });

  it('offers the whole text with the formatting kept where no place can keep it', () => {
    const edits = wholeTextEdits('Read at our site', 'Read at our site\n\nP.S. thanks', [link(8, 8)]);
    expect(edits.at(-1)).toEqual({ op: 'replace_content', replacement: 'Read at our site\n\nP.S. thanks', entities_json: JSON.stringify([link(8, 8)]) });
  });
});
