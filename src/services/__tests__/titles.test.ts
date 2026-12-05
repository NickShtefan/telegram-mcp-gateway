import { describe, expect, it } from 'vitest';
import { titleHasWords, titleKey } from '../dialogs.js';
import { chatTitleOf } from '../links.js';

const words = (title: string, wanted: string) => titleHasWords(titleKey(title), titleKey(wanted));

describe('titles of chats', () => {
  it('matches a title without regard to case, width, accents and runs of spaces', () => {
    expect(titleKey('  Cyprus   MARKETPLACE ')).toBe('cyprus marketplace');
    expect(titleKey('Ёлки')).toBe(titleKey('елки'));
    expect(titleKey('İstanbul')).toBe(titleKey('istanbul'));
    expect(titleKey('Café')).toBe('cafe');
    expect(titleKey('ＡＢＣ')).toBe('abc');
  });

  it('finds a part of a title only as whole words', () => {
    expect(words('Cyprus Marketplace', 'marketplace')).toBe(true);
    expect(words('Cyprus Marketplace', 'Marketpl')).toBe(false);
    expect(words('Family chat', 'family')).toBe(true);
    expect(words('Memes', 'mem')).toBe(false);
    expect(words('Channel 120', 'Channel 12')).toBe(false);
    expect(words('Барахолка Кипр', 'кипр')).toBe(true);
    expect(words('Барахолка Кипра', 'кипр')).toBe(false);
    // A word next to an emoji or punctuation stands whole; a match may be found again further on.
    expect(words('Deals 🔥 Limassol', 'limassol')).toBe(true);
    expect(words('Dev-ops (Limassol)', 'limassol')).toBe(true);
    expect(words('marketplaces and marketplace', 'marketplace')).toBe(true);
    // Fewer than three characters match only a whole title.
    expect(words('My team', 'my')).toBe(false);
  });

  it('finds words in scripts written without spaces, two characters at least', () => {
    expect(words('東京大学の友達', '東京')).toBe(true);
    expect(words('東京大学の友達', '東')).toBe(false);
    expect(words('ตลาดนัดภูเก็ต', 'ภูเก็ต')).toBe(true);
  });

  it('marks do not part words: a match does not end inside a word of Devanagari', () => {
    // नमस्ते: न म स ् त े; the virama and vowel sign are marks, dropped from both sides alike.
    expect(words('नमस्ते दोस्त', 'नमस्ते')).toBe(true);
    expect(words('नमस्ते', 'नम')).toBe(false);
  });

  it('takes a title of letters, digits or symbols such as emoji, but not a reference', () => {
    expect(chatTitleOf('🔥🔥')).toBe('🔥🔥');
    expect(chatTitleOf('Cyprus Marketplace')).toBe('Cyprus Marketplace');
    for (const reference of ['@durov', '-1001234', '12345', 'https://t.me/durov', 't.me/durov', 'tg://resolve?domain=durov', '...', '']) {
      expect(chatTitleOf(reference), reference).toBeNull();
    }
  });
});
