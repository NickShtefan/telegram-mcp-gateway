/** Cutting the body of a preview into pages. */

export function bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

export interface PagePiece {
  text: string;
  /** The page ended at a line break that is not part of `text`; otherwise the next page continues the same line. */
  breakAfter: boolean;
}

/**
 * Cut a text into pages without losing a character: joining the pieces, with one line break after
 * every piece marked `breakAfter`, gives the text back exactly. A page ends at a line break when it can.
 */
export function paginate(body: string, firstBudget: number, budget: number): PagePiece[] {
  const pieces: PagePiece[] = [];
  let rest = body;
  for (;;) {
    const room = pieces.length === 0 ? firstBudget : budget;
    if (bytes(rest) <= room) { pieces.push({ text: rest, breakAfter: false }); return pieces; }
    let prefix = '';
    let used = 0;
    for (const ch of rest) {
      const size = bytes(ch);
      if (used + size > room) break;
      prefix += ch;
      used += size;
    }
    // Always make progress, even when one character exceeds a tiny budget.
    if (prefix === '') prefix = String.fromCodePoint(rest.codePointAt(0)!);
    if (rest[prefix.length] === '\n') {
      // The page is full exactly at the end of a line.
      pieces.push({ text: prefix, breakAfter: true });
      rest = rest.slice(prefix.length + 1);
      continue;
    }
    const lineBreak = prefix.lastIndexOf('\n');
    if (lineBreak > 0) {
      pieces.push({ text: rest.slice(0, lineBreak), breakAfter: true });
      rest = rest.slice(lineBreak + 1);
    } else {
      pieces.push({ text: prefix, breakAfter: false });
      rest = rest.slice(prefix.length);
    }
  }
}
