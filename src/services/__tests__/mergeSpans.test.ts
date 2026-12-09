import { describe, expect, it } from 'vitest';
import { mergeSpans } from '../contentEdit.js';
import type { Span } from '../postEntities.js';

describe('mergeSpans', () => {
  it('keeps each range once and joins overlapping ranges of one decorative style, leaving its inputs alone', () => {
    const base: Span[] = [{ type: 'bold', offset: 0, length: 4 }, { type: 'text_url', offset: 5, length: 3, url: 'https://a.example' }];
    const extra: Span[] = [{ type: 'bold', offset: 2, length: 4 }, { type: 'text_url', offset: 5, length: 3, url: 'https://a.example' }, { type: 'bold', offset: 9, length: 2 }];
    const copies = JSON.stringify([base, extra]);
    expect(mergeSpans(base, extra)).toEqual([
      { type: 'bold', offset: 0, length: 6 }, { type: 'text_url', offset: 5, length: 3, url: 'https://a.example' }, { type: 'bold', offset: 9, length: 2 },
    ]);
    expect(JSON.stringify([base, extra])).toBe(copies);
  });

  it('leaves ranges that only meet as two, and never joins code, quotes or links', () => {
    expect(mergeSpans([{ type: 'bold', offset: 0, length: 3 }], [{ type: 'bold', offset: 3, length: 2 }]))
      .toEqual([{ type: 'bold', offset: 0, length: 3 }, { type: 'bold', offset: 3, length: 2 }]);
    expect(mergeSpans([{ type: 'code', offset: 0, length: 4 }], [{ type: 'code', offset: 2, length: 4 }]))
      .toEqual([{ type: 'code', offset: 0, length: 4 }, { type: 'code', offset: 2, length: 4 }]);
  });
});
