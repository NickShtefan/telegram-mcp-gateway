import { describe, expect, it } from 'vitest';
import { keptSpans, wholeTextEdits, type ContentArgs } from '../contentEdit.js';
import type { Span } from '../postEntities.js';

const bold = (offset: number, length: number): Span => ({ type: 'bold', offset, length });
const link = (offset: number, length: number): Span => ({ type: 'text_url', offset, length, url: 'https://example.org/' });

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
