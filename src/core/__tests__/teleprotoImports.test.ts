import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('../..', import.meta.url));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

describe('teleproto load order', () => {
  // Some teleproto subpath modules (network, extensions) throw when they are the first part of the library to load.
  // A file that loads one at run time loads the library root before it, so no import order can load one first.
  it('loads the library root before any subpath module in every source file', () => {
    const offenders: string[] = [];
    let subpaths = 0;
    for (const file of sources(src)) {
      const imports = [...readFileSync(file, 'utf8').matchAll(/^import (?!type )[^;]*?from '(teleproto(?:\/[^']*)?)';/gm)].map(match => match[1]!);
      const firstSubpath = imports.findIndex(name => name !== 'teleproto');
      if (firstSubpath === -1) continue;
      subpaths++;
      if (!imports.slice(0, firstSubpath).includes('teleproto')) offenders.push(relative(src, file));
    }
    expect(subpaths).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});
