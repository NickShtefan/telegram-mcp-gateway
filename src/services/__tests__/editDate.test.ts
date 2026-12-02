import { describe, expect, it } from 'vitest';
import { shownEditDate } from '../editDate.js';
import { sameRevision } from '../linkEdit.js';

describe('edits Telegram makes on its own', () => {
  it('does not count an edit Telegram hides', () => {
    expect(shownEditDate({ editDate: 9, editHide: true })).toBeNull();
    expect(shownEditDate({ editDate: 9, editHide: false })).toBe(9);
    expect(shownEditDate({})).toBeNull();
  });

  it('matches a revision only by a revision', () => {
    const open = { revision: 'now', unopened: { revision: 'before' } };
    expect(sameRevision('now', open)).toBe(true);
    expect(sameRevision('before', open)).toBe(true);
    expect(sameRevision('other', open)).toBe(false);
    // A payload without a revision matches nothing, also when the comments of the post are closed.
    expect(sameRevision(undefined as unknown as string, { revision: 'now', unopened: null })).toBe(false);
    expect(sameRevision(undefined as unknown as string, open)).toBe(false);
  });
});
