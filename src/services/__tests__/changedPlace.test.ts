import { describe, expect, it } from 'vitest';
import { changedPlace } from '../contentEdit.js';

/** Applies a place the way op=replace_range does: the occurrence-th equal place of "find" at grapheme boundaries. */
function apply(before: string, place: { find: string; replacement: string; occurrence: number }): string {
  let seen = 0;
  for (let at = before.indexOf(place.find); at >= 0; at = before.indexOf(place.find, at + 1)) {
    if (++seen === place.occurrence) return before.slice(0, at) + place.replacement + before.slice(at + place.find.length);
  }
  throw new Error('no such occurrence');
}

describe('changedPlace', () => {
  it('finds the whole words that changed, and nothing for the same text', () => {
    expect(changedPlace('Read teh notes.', 'Read the notes.')).toEqual({ find: 'teh', replacement: 'the', occurrence: 1 });
    expect(changedPlace('Same text.', 'Same text.')).toBeNull();
    expect(changedPlace('', 'New text.')).toBeNull();
  });

  it('counts which of the equal places changed', () => {
    const place = changedPlace('teh one, teh two', 'teh one, the two');
    expect(place).toEqual({ find: 'teh', replacement: 'the', occurrence: 2 });
    expect(apply('teh one, teh two', place!)).toBe('teh one, the two');
  });

  it('reads words added or removed as a change of the word next to them', () => {
    for (const [before, after] of [
      ['a b', 'a x b'],
      ['one two three', 'one three'],
      ['Hello', 'Hello world'],
      ['Hello world', 'world'],
      ['a  b', 'a c b'],
      ['Line one\nLine two', 'Line one\nLine 2'],
      ['Price: 10 €', 'Price: 12 €'],
      ['Emoji 👍🏽 here', 'Emoji 👍🏿 here'],
    ]) {
      const place = changedPlace(before!, after!);
      expect(place, `${before} -> ${after}`).not.toBeNull();
      expect(apply(before!, place!), `${before} -> ${after}`).toBe(after);
    }
  });
});
