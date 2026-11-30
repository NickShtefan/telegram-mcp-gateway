import { describe, expect, it } from 'vitest';
import { checkSpans, type Span } from '../postEntities.js';
import { compileMarkup, normalizeCompiled, renderHtml } from '../sendMarkup.js';
import { MAX_TEXT_CONTENT } from '../sendPayload.js';

const md = (source: string) => compileMarkup(source, 'markdown');
const html = (source: string) => compileMarkup(source, 'html');
const span = (type: string, offset: number, length: number, extra: Partial<Span> = {}): Span => ({ type, offset, length, ...extra });
const failure = (run: () => unknown): string => {
  try { run(); } catch (err) { return (err as Error).message; }
  throw new Error('expected a markup error');
};

describe('Markdown for classic messages', () => {
  it('compiles inline styles to literal text and UTF-16 ranges', () => {
    expect(md('**bold** *italic* _also italic_ __underline__ ~~strike~~ ||spoiler|| `code`')).toEqual({
      text: 'bold italic also italic underline strike spoiler code',
      spans: [span('bold', 0, 4), span('italic', 5, 6), span('italic', 12, 11), span('underline', 24, 9), span('strike', 34, 6),
        span('spoiler', 41, 7), span('code', 49, 4)],
    });
  });

  it('nests styles, including triple markers and a run that closes two levels', () => {
    expect(md('***both***')).toEqual({ text: 'both', spans: [span('bold', 0, 4), span('italic', 0, 4)] });
    expect(md('**a *b***')).toEqual({ text: 'a b', spans: [span('bold', 0, 3), span('italic', 2, 1)] });
    expect(md('**bold with [a link](https://example.org/x) inside**')).toEqual({
      text: 'bold with a link inside', spans: [span('bold', 0, 23), span('text_url', 10, 6, { url: 'https://example.org/x' })],
    });
    for (const result of [md('***both***'), md('**a *b***')]) expect(() => checkSpans(result.text, result.spans)).not.toThrow();
  });

  it('leaves identifiers, arithmetic and unmatched markers as literal text', () => {
    for (const source of ['snake_case_name and my__dunder__name', '5*6 and 7*8', '**bold **tail', 'a || b', 'costs ~5 EUR', '**never closed', '2 * 3 * 4', '*', '****']) {
      expect(md(source)).toEqual({ text: source, spans: [] });
    }
    expect(md('\\*not italic\\* and \\[not a link\\](x)')).toEqual({ text: '*not italic* and [not a link](x)', spans: [] });
  });

  it('never throws anything but a positioned markup error', () => {
    // A used-up closer once acted as an opener and crashed on ordinary sentences.
    for (const source of ['**Sale!**: 50% off everything*', '*Really?*, he asked*', '**Важно!**, цены от 100 руб.*', 'Price: **100$**/month* and more', '**(a)**-b*']) {
      expect(() => md(source)).not.toThrow();
      expect(md(source).text).toContain('*');
    }
    let seed = 20261130;
    const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const alphabet = ['*', '**', '_', '__', '~~', '||', '`', '[', ']', '(', ')', '!', '>', '\n', ' ', 'a', 'Я', '🎉', '\\', 'https://x.io/a_b', '```', '.', '<', '&'];
    for (let round = 0; round < 3000; round++) {
      const source = Array.from({ length: 1 + Math.floor(next() * 24) }, () => alphabet[Math.floor(next() * alphabet.length)]).join('');
      let compiled;
      try { compiled = md(source); } catch (err) { expect((err as { code?: string }).code, source).toBe('INVALID_ARGUMENT'); continue; }
      // Whatever compiles is properly nested, and its canonical HTML compiles back to the same result.
      expect(() => checkSpans(compiled.text, compiled.spans), source).not.toThrow();
      expect(html(renderHtml(compiled.text, compiled.spans)), source).toEqual({ text: compiled.text, spans: compiled.spans });
    }
  });

  it('stays fast on hostile input of the largest accepted size', () => {
    for (const unit of ['[', '`', '``a', 'a*', '_a_ ', '**a', '[a](', '![', '~~a~~', '[[a]', '*a _b ', '<b>', '`a` ', '**`a`** ', '<b>a</b>']) {
      const source = unit.repeat(Math.ceil(MAX_TEXT_CONTENT / unit.length)).slice(0, MAX_TEXT_CONTENT);
      for (const compile of [md, html]) {
        const started = Date.now();
        try { compile(source); } catch { /* a markup error is a fine answer */ }
        // A quadratic scan took 10 to 50 seconds here; the bound leaves room for a loaded test machine.
        expect(Date.now() - started, unit).toBeLessThan(5000);
      }
    }
  });

  it('keeps addresses and paths intact and still closes markup around them', () => {
    for (const source of ['See https://example.com/path/__init__.py', 'https://example.com/_foo_/bar', 'www.example.com/a_b_c', 'example.org/__x__/y',
      'src/services/__tests__/send.test.ts', 'https://en.wikipedia.org/wiki/Foo_(bar)']) {
      expect(md(source)).toEqual({ text: source, spans: [] });
    }
    expect(md('**https://example.com/a_b**')).toEqual({ text: 'https://example.com/a_b', spans: [span('bold', 0, 23)] });
    expect(md('*see https://example.com/x_y.* and _that_')).toEqual({ text: 'see https://example.com/x_y. and that', spans: [span('italic', 0, 28), span('italic', 33, 4)] });
  });

  it('limits styles to the text around code and refuses a link around code', () => {
    expect(md('**Run `npm test` now**')).toEqual({ text: 'Run npm test now', spans: [span('bold', 0, 3), span('code', 4, 8), span('bold', 13, 3)],
      notes: ['Bold, italic and similar styles do not apply inside code, so they were limited to the text around it.'] });
    expect(html('<code>a <b>b</b></code>')).toMatchObject({ text: 'a b', spans: [span('code', 0, 3)] });
    expect(md('> quote with `code`').spans.map(s => s.type)).toEqual(['blockquote', 'code']);
    expect(failure(() => md('[`cmd`](https://example.org)'))).toContain('cannot contain code');
    expect(failure(() => md('[](https://example.org)'))).toContain('line 1, column 1: A link needs a visible label between the brackets.');
    expect(failure(() => html('<a href="https://example.org/x"> </a>'))).toContain('A link needs a visible label (https://example.org/x).');
    expect(failure(() => html('<tg-emoji emoji-id="5"></tg-emoji>'))).toContain('needs its fallback glyph');
  });

  it('keeps every line break of the source', () => {
    const source = 'First line\nsecond line\n\n\nafter two empty lines\n- a dash item\n# a hash line';
    expect(md(source).text).toBe(source);
  });

  it('counts ranges in UTF-16 units after emoji and Cyrillic text', () => {
    const result = md('Привет 👩‍💻 **мир** и ||🎉||');
    expect(result.text).toBe('Привет 👩‍💻 мир и 🎉');
    expect(result.spans).toEqual([span('bold', 13, 3), span('spoiler', 19, 2)]);
    expect(result.text.slice(13, 16)).toBe('мир');
  });

  it('turns fenced code into a preformatted range with its language', () => {
    expect(md('Run:\n```python\nprint("**x**")\n```\ndone')).toEqual({
      text: 'Run:\nprint("**x**")\ndone', spans: [span('pre', 5, 14, { language: 'python' })],
    });
    expect(md('```\na\n\nb\n```').spans).toEqual([span('pre', 0, 4, { language: '' })]);
    expect(failure(() => md('text\n```js\nnever closed'))).toContain('Markup error at line 2, column 1: This code fence is never closed');
    // The first word after the fence is the language; the rest of that line is ignored.
    expect(md('```shell script\nls -la\n```')).toEqual({ text: 'ls -la', spans: [span('pre', 0, 6, { language: 'shell' })] });
    // Indentation inside code is content, not padding.
    expect(md('Example:\n```python\n    def foo():\n        return 1\n```')).toEqual({
      text: 'Example:\n    def foo():\n        return 1', spans: [span('pre', 9, 31, { language: 'python' })] });
    expect(md('x `  padded`')).toEqual({ text: 'x   padded', spans: [span('code', 2, 8)] });
    expect(md('**a **b** c**')).toEqual({ text: 'a b c', spans: [span('bold', 0, 5)] });
  });

  it('builds quotes from > lines and an expandable quote from the collapsed marker', () => {
    expect(md('Intro\n> quoted **bold**\n> second\nafter')).toEqual({
      text: 'Intro\nquoted bold\nsecond\nafter', spans: [span('blockquote', 6, 18, { collapsed: false }), span('bold', 13, 4)],
    });
    expect(md('> [!collapsed]\n> hidden part').spans).toEqual([span('blockquote', 0, 11, { collapsed: true })]);
    expect(md('\\> not a quote')).toEqual({ text: '> not a quote', spans: [] });
  });

  it('maps tg links to mentions, custom emoji and dates', () => {
    expect(md('[Ann](tg://user?id=42) ![👍](tg://emoji?id=5368324170671202286) ![soon](tg://time?unix=1790000000&format=wDT)')).toEqual({
      text: 'Ann 👍 soon',
      spans: [span('mention_name', 0, 3, { user_id: '42' }), span('custom_emoji', 4, 2, { document_id: '5368324170671202286' }),
        span('formatted_date', 7, 4, { date: 1790000000, flags: ['dayOfWeek', 'longDate', 'longTime'] })],
    });
    expect(md('[open](tg://resolve?domain=example)').spans).toEqual([span('text_url', 0, 4, { url: 'tg://resolve?domain=example' })]);
  });

  it('reports the position of a bad link or an image', () => {
    expect(failure(() => md('ok\nsee [here](javascript:alert(1))'))).toContain('line 2, column 5: A link needs an absolute http, https or tg URL');
    expect(failure(() => md('![chart](https://example.org/a.png)'))).toContain('Images are not part of a text message');
    expect(failure(() => md('[x](tg://emoji?id=1)'))).toContain('Write a custom emoji as ![glyph]');
    expect(failure(() => md('![x](tg://time?unix=1&format=zz)'))).toContain('date format accepts each of r, w, d, D, t, T once');
  });
});

describe('HTML for classic messages', () => {
  it('compiles the allowed tags', () => {
    expect(html('<b>bold</b> <i>it</i> <u>un</u> <s>st</s> <tg-spoiler>sp</tg-spoiler> <code>c</code> <a href="https://example.org/?a=1&amp;b=2">link</a>')).toEqual({
      text: 'bold it un st sp c link',
      spans: [span('bold', 0, 4), span('italic', 5, 2), span('underline', 8, 2), span('strike', 11, 2), span('spoiler', 14, 2), span('code', 17, 1),
        span('text_url', 19, 4, { url: 'https://example.org/?a=1&b=2' })],
    });
    expect(html('<strong>a</strong><em>b</em><ins>c</ins><del>d</del><span class="tg-spoiler">e</span>').spans.map(s => s.type))
      .toEqual(['bold', 'italic', 'underline', 'strike', 'spoiler']);
  });

  it('handles pre with a language, quotes, emoji, dates, entities and br', () => {
    expect(html('<pre><code class="language-ts">a &lt; b</code></pre>')).toEqual({ text: 'a < b', spans: [span('pre', 0, 5, { language: 'ts' })] });
    expect(html('<pre>plain</pre>').spans).toEqual([span('pre', 0, 5, { language: '' })]);
    expect(html('<blockquote expandable>long</blockquote>').spans).toEqual([span('blockquote', 0, 4, { collapsed: true })]);
    expect(html('<tg-emoji emoji-id="77">🙂</tg-emoji><br><tg-time unix="1790000000" format="r">soon</tg-time> &#128512; &#x41;')).toEqual({
      text: '🙂\nsoon 😀 A',
      spans: [span('custom_emoji', 0, 2, { document_id: '77' }), span('formatted_date', 3, 4, { date: 1790000000, flags: ['relative'] })],
    });
  });

  it('refuses unknown tags, attributes, bad nesting and a bare less-than sign', () => {
    expect(failure(() => html('<script>x</script>'))).toContain('Unsupported tag <script>');
    expect(failure(() => html('<b onclick="x">y</b>'))).toContain('Unexpected attribute "onclick"');
    expect(failure(() => html('<b><i>x</b></i>'))).toContain('Unexpected </b>: <i> is still open');
    expect(failure(() => html('a\n<b>never closed'))).toContain('line 2, column 1: <b> is never closed');
    expect(failure(() => html('1 < 2'))).toContain('A literal "<" must be written as &lt;');
    expect(failure(() => html('<a>x</a>'))).toContain('<a> needs href');
    expect(failure(() => html('R&D; team'))).toContain('Unknown entity &D;');
    expect(failure(() => html('<img src="https://example.org/a.png">'))).toContain('Unsupported tag <img>');
  });
});

describe('normalization and canonical rendering', () => {
  it('drops edge whitespace of the message and of formatted ranges, as Telegram does', () => {
    expect(md('  **bold** tail  \n')).toEqual({ text: 'bold tail', spans: [span('bold', 0, 4)] });
    expect(html('<b> bold </b>tail<i> </i>')).toEqual({ text: 'bold tail', spans: [span('bold', 0, 4)] });
    // A word-edge double underscore is underline, as in Telegram's own Markdown.
    expect(md('__init__')).toEqual({ text: 'init', spans: [span('underline', 0, 4)] });
    expect(normalizeCompiled({ text: '\n\nhello world', spans: [span('italic', 2, 6)] })).toEqual({ text: 'hello world', spans: [span('italic', 0, 5)] });
  });

  it('renders text and ranges as HTML that compiles back to the same result', () => {
    const cases = [
      md('**a *b*** [c](https://example.org/?q=1&r=<2>) `d<e>` ||f||\n> [!collapsed]\n> quote __u__\n```sql\nSELECT 1 < 2;\n```'),
      md('[Ann](tg://user?id=42) ![👍](tg://emoji?id=9) ![t](tg://time?unix=1790000000&format=dt) 1 < 2 & 3'),
      html('<pre>x &amp; y</pre> tail <blockquote>q</blockquote>'),
    ];
    for (const compiled of cases) {
      const rendered = renderHtml(compiled.text, compiled.spans);
      expect(html(rendered)).toEqual(compiled);
    }
    expect(renderHtml('a < b', [])).toBe('a &lt; b');
    expect(renderHtml('ab', [span('bold', 0, 2), span('italic', 0, 1)])).toBe('<b><i>a</i>b</b>');
    // For equal ranges a quote is outermost and code innermost.
    expect(renderHtml('q', [span('code', 0, 1), span('blockquote', 0, 1, { collapsed: false })])).toBe('<blockquote><code>q</code></blockquote>');
  });
});
