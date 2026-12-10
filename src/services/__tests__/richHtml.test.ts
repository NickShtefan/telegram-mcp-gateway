import { describe, expect, it } from 'vitest';
import { GatewayError } from '../../core/errors.js';
import { parseRichHtml } from '../richHtml.js';
import { parseRichMarkdown, renderRich, richDocument } from '../richMarkdown.js';
import { MAX_BLOCK_NESTING, plainText, stableJson, type Block, type Inline } from '../richMessage.js';
import { MAX_INLINE_NESTING } from '../sendMarkup.js';

const html = (source: string): Block[] => parseRichHtml(source).blocks;
const problem = (source: string): string => {
  try { parseRichHtml(source); } catch (err) { if (err instanceof GatewayError) return err.message; throw err; }
  throw new Error('no error');
};
const same = (source: string, markdown: string): void => expect(stableJson(html(source))).toBe(stableJson(parseRichMarkdown(markdown)));

/** Every block of the grammar in Telegram's rich HTML, laid out as a model writes it. */
const DOCUMENT = `
<h1>Release 1.2</h1>
<p>Intro with <b>bold</b>, <mark>marked</mark>, H<sub>2</sub>O, x<sup>2</sup>, <tg-math>E=mc^2</tg-math> and <a href="#notes">the notes</a>.<br>
   Second line, @someone and #tag, mail <a href="mailto:a@example.org">us</a>, <a href="tel:+15550100">call</a>.</p>
<h2>Changes</h2>
<ul>
  <li><input type="checkbox" checked> Faster sync</li>
  <li><input type="checkbox">Dark theme
    <ul><li>nested item</li></ul>
  </li>
  <li>plain</li>
</ul>
<ol start="3"><li>third</li><li>fourth</li></ol>
<blockquote expandable><p>A quoted <strong>line</strong></p><p>second paragraph</p></blockquote>
<blockquote>Quoted words.<cite>Ann Lee</cite></blockquote>
<details open><summary>More</summary>Hidden text.</details>
<aside>Big words.<cite>Credit</cite></aside>
<pre><code class="language-ts">const x = 1;</code></pre>
<tg-math-block>\\int_0^1 x\\,dx</tg-math-block>
<hr/>
<a name="notes"></a>
<table><tr><th>Platform</th><th align="right">Size</th></tr><tr><td>macOS</td><td align="right">41 MB</td></tr></table>
<table bordered striped>
  <caption>Sizes</caption>
  <thead><tr><th>A</th><th>B</th></tr></thead>
  <tbody><tr><td>1</td><td>2</td></tr></tbody>
</table>
<table><tr><td colspan="2">wide</td></tr><tr><td>a</td><td>b</td></tr></table>
<figure><img src="as_000000000001"/><figcaption>Chart<cite>Source</cite></figcaption></figure>
<tg-collage><img src="as_000000000001"><video src="as_000000000002"></video><figcaption>Two</figcaption></tg-collage>
<tg-map lat="41.9" long="12.5" zoom="14"/>
<footer>Fine print.</footer>
`;

/** The same message in rich Markdown. */
const MARKDOWN = [
  '# Release 1.2',
  '',
  'Intro with **bold**, ==marked==, H~2~O, x^2^, $E=mc^2$ and [the notes](#notes).',
  'Second line, @someone and #tag, mail [us](mailto:a@example.org), [call](tel:+15550100).',
  '',
  '## Changes',
  '',
  '- [x] Faster sync',
  '- [ ] Dark theme',
  '  - nested item',
  '- plain',
  '',
  '3. third',
  '4. fourth',
  '',
  '> [!collapsed]',
  '> A quoted **line**',
  '>',
  '> second paragraph',
  '',
  '::: quote | Ann Lee',
  'Quoted words.',
  ':::',
  '',
  '::: details open | More',
  'Hidden text.',
  ':::',
  '',
  '::: pullquote | Credit',
  'Big words.',
  ':::',
  '',
  '```ts',
  'const x = 1;',
  '```',
  '',
  '$$',
  '\\int_0^1 x\\,dx',
  '$$',
  '',
  '---',
  '',
  '{#notes}',
  '',
  '| Platform | Size |',
  '|:--|--:|',
  '| macOS | 41 MB |',
  '',
  '::: table bordered striped | Sizes',
  '| A | B |',
  '|---|---|',
  '| 1 | 2 |',
  ':::',
  '',
  '::: json',
  '{"type":"table","rows":[[{"text":"wide","colspan":2}],["a","b"]]}',
  ':::',
  '',
  '![Chart](as_000000000001 "Source")',
  '',
  '::: collage | Two',
  '![](as_000000000001)',
  '![](as_000000000002)',
  ':::',
  '',
  '::: json',
  '{"type":"map","lat":41.9,"lon":12.5,"zoom":14}',
  ':::',
  '',
  '::: footer',
  'Fine print.',
  ':::',
].join('\n');

describe('rich HTML', () => {
  it('reads every block of the grammar as the Markdown that says the same', () => {
    same(DOCUMENT, MARKDOWN);
    const blocks = html(DOCUMENT);
    expect(blocks.map(block => block.t)).toEqual(['heading', 'paragraph', 'heading', 'list', 'list', 'quote', 'quote', 'details', 'pullquote', 'code', 'math', 'divider',
      'anchor', 'table', 'table', 'table', 'file', 'gallery', 'map', 'footer']);
    // The preview of HTML is the gateway's Markdown, and it reads back as the same blocks.
    const doc = richDocument({ parsed: blocks });
    expect(stableJson(parseRichMarkdown(renderRich(doc)))).toBe(stableJson(blocks));
  });

  it('reads the tags of Telegram rich HTML with their other names', () => {
    same('<p><strong>a</strong> <em>b</em> <ins>c</ins> <del>d</del> <strike>e</strike> <s>f</s> <tg-spoiler>g</tg-spoiler> <span class="tg-spoiler">h</span> <code>i</code></p>',
      '**a** *b* __c__ ~~d~~ ~~e~~ ~~f~~ ||g|| ||h|| `i`');
    same('<p><a href="https://example.org/x?a=1&amp;b=2">site</a> <a href="tg://user?id=42">Ann</a> <tg-emoji emoji-id="77">🙂</tg-emoji> <img src="tg://emoji?id=78" alt="😀"> <tg-time unix="1790000000" format="wDT">soon</tg-time></p>',
      '[site](https://example.org/x?a=1&b=2) [Ann](tg://user?id=42) ![🙂](tg://emoji?id=77) ![😀](tg://emoji?id=78) ![soon](tg://time?unix=1790000000&format=wDT)');
    same('<h3>Three</h3><h6>Six</h6>', '### Three\n\n###### Six');
    same('<p>One <a name="here">place</a> and <a name="there"></a>another</p>', 'One [place]{#here} and {#there}another');
    same('<ol type="a" start="2"><li>b</li></ol><ol type="I"><li>one</li></ol>',
      '::: json\n[{"type":"list","ordered":"a","start":2,"items":["b"]},{"type":"list","ordered":"I","items":["one"]}]\n:::');
    same('<figure><video src="as_000000000003" as="animation" tg-spoiler></video><figcaption>Loop</figcaption></figure><audio src="as_000000000004" as="voice"/><tg-document src="as_000000000005"></tg-document>',
      '::: json\n[{"type":"media","media":"as_000000000003","as":"animation","spoiler":true,"caption":"Loop"},{"type":"media","media":"as_000000000004","as":"voice"},{"type":"media","media":"as_000000000005","as":"document"}]\n:::');
    same('<tg-slideshow><figure><img src="as_000000000001"><figcaption>One</figcaption></figure><video src="as_000000000002"/><figcaption>Slides<cite>Me</cite></figcaption></tg-slideshow>',
      '::: json\n{"type":"slideshow","items":[{"type":"media","media":"as_000000000001","caption":"One"},{"type":"media","media":"as_000000000002"}],"caption":"Slides","credit":"Me"}\n:::');
    same('<figure><tg-map lat="-33.86" lon="151.21" zoom="0" width="640" height="34"/><figcaption>Sydney</figcaption></figure>',
      '::: json\n{"type":"map","lat":-33.86,"lon":151.21,"zoom":0,"width":640,"height":34,"caption":"Sydney"}\n:::');
    same('<table compact><tr><td rowspan="2" valign="bottom" align="center">x</td><td></td></tr></table>',
      '::: json\n{"type":"table","compact":true,"rows":[[{"text":"x","rowspan":2,"valign":"bottom","align":"center"},""]]}\n:::');
    same('<details><summary>Closed</summary><ul><li>inside</li></ul></details>', '::: details | Closed\n- inside\n:::');
    same('<pre>plain</pre><pre><code class="language-py">x = 1</code></pre>', '```\nplain\n```\n\n```py\nx = 1\n```');
  });

  it('collapses whitespace as HTML does, keeps a no-break space and breaks lines only at <br>', () => {
    same('\n  <p>\n    Hello\n    <b>big</b>\n    world  \n  </p>\n', 'Hello **big** world');
    // A space or line break at the edge of a style, link, custom emoji or date stands between words, outside it: rich Markdown says no
    // more, and the preview shows exactly what is sent.
    same('<p>Hello <u> big </u> world</p>', 'Hello __big__ world');
    same('<p><b>Note: </b>text</p>', '**Note:** text');
    same('<p>Hello<b> world</b>, <b>a</b><i> b</i>, x<sup> 2</sup></p>', 'Hello **world**, **a** *b*, x ^2^');
    same('<p><b>Title\n</b>text <mark>hot </mark>stuff <tg-spoiler>a </tg-spoiler>b <u><b> x </b></u> y</p>', '**Title** text ==hot== stuff ||a|| b __**x**__ y');
    same('<p><b>a<br></b>b <a href="https://example.org"> site </a> c</p>', '**a**\nb [site](https://example.org) c');
    // A space that shows nothing does not keep a line break inside: the break still moves out.
    same('<p>x<b><br>a</b> c <i> <br>d</i></p>', 'x\n**a** c\n*d*');
    same('<ul><li><b>Size: </b>smaller</li></ul>', '- **Size:** smaller');
    // So does a no-break or other Unicode space, kept as written.
    same('<p><b>Note:&nbsp;</b>text <i>x&#x2003;</i>y</p>', '**Note:**\u00a0text *x*\u2003y');
    same('<p>a<i>&nbsp;b</i> c<u>&#x2003;d</u></p>', 'a\u00a0*b* c\u2003__d__');
    // A <br> at the start or end of a block's text shows nothing, as at the end of a block in a browser.
    same('<p>Line one<br>\nLine two<br>\n</p><blockquote>Quote<br><cite>Ann</cite></blockquote><ul><li>a<br></li></ul><h2><br>Title</h2><p>a</p><br>text',
      'Line one\nLine two\n\n::: quote | Ann\nQuote\n:::\n\n- a\n\n## Title\n\na\n\ntext');
    // The glyph of a custom emoji is an attribute: the spaces around it are not words of the message.
    same('<p>a<img src="tg://emoji?id=1" alt=" x ">b</p>', 'a![x](tg://emoji?id=1)b');
    same('<p>\n <tg-emoji emoji-id="123">\n 👍\n </tg-emoji>\n Great\n</p>', '![👍](tg://emoji?id=123) Great');
    same('<p>Starts <tg-time unix="1790000000" format="t"> noon </tg-time> sharp</p>', 'Starts ![noon](tg://time?unix=1790000000&format=t) sharp');
    // Code keeps its spaces.
    same('<p>a<code> x </code>b</p>', 'a` x `b');
    // A style inside the same style adds nothing.
    same('<p><s><del>x</del></s> <tg-spoiler><span class="tg-spoiler">y</span></tg-spoiler> <b><i><b>z</b></i></b></p>', '~~x~~ ||y|| **_z_**');
    // Spaces in a subscript or superscript are written \  in Markdown.
    same('<p><sub>subscript text</sub> and <sup>a <b>b c</b></sup> <sub>a&nbsp;b</sub></p>', '~subscript\\ text~ and ^a\\ **b\\ c**^ ~a\\\u00a0b~');
    same('<p>a&nbsp;&nbsp;b</p>', `a${'\u00a0'.repeat(2)}b`);
    same('<p>one <br>\n   two<br/>three</p>', 'one\ntwo\nthree');
    // A formula is a word of its own: spaces around it stay.
    same('<p>x <tg-math>a</tg-math> y</p>', 'x $a$ y');
    // A style holding only a space takes the space between words: it is shown once, and none at the end.
    const words = (source: string): string => plainText((html(source)[0] as { text: Inline[] }).text);
    expect(words('<p>x <i> </i> y</p>')).toBe('x y');
    expect(words('<p>a <b> </b></p>')).toBe('a');
    // A custom emoji outside a tag starts a paragraph, as text does.
    same('<img src="tg://emoji?id=78" alt="😀"> hi <img src="TG://emoji?id=79" alt="🙂">', '![😀](tg://emoji?id=78) hi ![🙂](tg://emoji?id=79)');
    // Text outside a block tag is a paragraph; between blocks, whitespace is layout.
    same('Loose <i>words</i>\n<h2>Next</h2>\n  tail', 'Loose *words*\n\n## Next\n\ntail');
    // Spaces and <br> between blocks are layout, as whitespace is.
    same('<p>a</p><br>\n<p>b</p>&nbsp;<h1>C</h1><a name="x"></a><br>', 'a\n\nb\n\n# C\n\n{#x}');
    same('<blockquote>\n  <p>one</p>\n  two\n</blockquote>', '> one\n>\n> two');
  });

  it('keeps the text of <pre> as written, without the line break after its start and before its end', () => {
    expect(html('<pre><code class="language-python">\n  if x:\n      y()\n</code></pre>')).toEqual([{ t: 'code', text: '  if x:\n      y()', language: 'python' }]);
    expect(html('<pre>\n<code>a &lt; b</code>\n</pre>')).toEqual([{ t: 'code', text: 'a < b', language: '' }]);
    expect(html('<pre>\n\nkeep\n\n</pre>')).toEqual([{ t: 'code', text: '\nkeep\n', language: '' }]);
  });

  it('decodes the references Telegram rich HTML takes', () => {
    expect(html('<p>&lt;&gt;&amp;&quot;&apos;&hellip;&mdash;&ndash;&lsquo;&rsquo;&ldquo;&rdquo; &#128512;&#x41; AT&amp;T &amp c</p>')).toEqual([{ t: 'paragraph', text: [{ t: 'text',
      v: `<>&"'${[0x2026, 0x2014, 0x2013, 0x2018, 0x2019, 0x201c, 0x201d].map(code => String.fromCodePoint(code)).join('')} \u{1F600}A AT&T &amp c` }] }]);
    expect(problem('<p>a &copy; b</p>')).toBe('Markup error at line 1, column 6: Unknown reference &copy;. Named ones: &lt; &gt; &amp; &quot; &apos; &nbsp; &hellip; &mdash; &ndash; &lsquo; &rsquo; &ldquo; &rdquo;; any character as &#NNNN; or &#xHHHH;.');
    expect(problem('<p>\n x &#xD800;</p>')).toContain('line 2, column 4: Invalid character reference &#xD800;.');
    expect(html('<p>&#X42;</p>')).toEqual([{ t: 'paragraph', text: [{ t: 'text', v: 'B' }] }]);
    expect(problem('<p>&#12345678; &#x1234567;</p>')).toContain('Invalid character reference &#12345678;.');
    expect(problem('<p>&#x1234567;</p>')).toContain('Invalid character reference &#x1234567;.');
    // A reference inside an attribute is named where it stands.
    expect(problem('<p>\n<a href="https://x.org/&foo;">y</a></p>')).toContain('line 2, column 24: Unknown reference &foo;.');
    // Names of the properties every object has are not references, nor tags.
    expect(problem('<p>a &constructor; b</p>')).toContain('Unknown reference &constructor;.');
    expect(problem('<constructor>x</constructor>')).toContain('Unsupported tag <constructor>. A literal "<" is written as &lt;; the tags of rich HTML are');
  });

  it('makes anchors of empty anchors between blocks, and keeps an anchor with words in its text', () => {
    expect(html('<a name="top"></a>\n<a name="start"> </a><p>x</p>')).toEqual([{ t: 'anchor', name: 'top' }, { t: 'anchor', name: 'start' }, { t: 'paragraph', text: [{ t: 'text', v: 'x' }] }]);
    expect(html('<a name="top"></a> words')).toEqual([{ t: 'paragraph', text: [{ t: 'anchor', name: 'top', c: [] }, { t: 'text', v: 'words' }] }]);
    same('<a name="top">Title</a>', '[Title]{#top}');
  });

  it('lists the tag of each file of <img>, <video> and <audio>, with what it may show', () => {
    const { blocks, tags } = parseRichHtml('<img src="as_000000000001"><video src="as_000000000002"/><audio src="as_000000000003"/><video src="as_000000000004" as="video"/><tg-document src="as_000000000005"/>');
    expect([...tags.entries()].map(([block, tag]) => [block.media, tag])).toEqual([
      ['as_000000000001', { tag: 'img', kinds: ['photo'] }], ['as_000000000002', { tag: 'video', kinds: ['video', 'animation'] }], ['as_000000000003', { tag: 'audio', kinds: ['audio', 'voice'] }],
      ['as_000000000004', { tag: 'video', kinds: ['video', 'animation'] }]]);
    expect(blocks.map(block => (block as { as: string | null }).as)).toEqual([null, null, null, 'video', 'document']);
  });

  it('names the line and column of a mistake in the markup', () => {
    expect(problem('<p>one</p>\n<p>two <b>three</p>')).toBe('Markup error at line 2, column 16: Unexpected </p>: <b> is still open.');
    expect(problem('<p>a</p>\n  <p>never')).toBe('Markup error at line 2, column 3: <p> is never closed.');
    expect(problem('<p>1 < 2</p>')).toBe('Markup error at line 1, column 6: A literal "<" is written as &lt;.');
    expect(problem('</p>')).toBe('Markup error at line 1, column 1: Unexpected </p>.');
    expect(problem('<p>a</p x>')).toBe('Markup error at line 1, column 5: Unexpected </p>.');
    expect(problem('<p>a</p/>')).toBe('Markup error at line 1, column 5: Unexpected </p>.');
    // A value out of bounds is named where its tag starts.
    expect(problem('<p>x</p>\n <ol start="-1"><li>a</li></ol>')).toBe('Markup error at line 2, column 2: <ol start> is a whole number from 0 to 999999999.');
    expect(problem('<p>x</p>\n<tg-map lat="91" long="0"/>')).toBe('Markup error at line 2, column 1: <tg-map lat> is a number of degrees from -90 to 90.');
    expect(problem('<br></br>')).toContain('<br> has no end tag.');
    expect(problem('<p/>')).toContain('<p/> does not close itself: write <p>...</p>.');
    expect(problem('<!-- note --><p>x</p>')).toContain('Comments (<!-- -->) are not part of a message.');
    expect(problem('<!DOCTYPE html><p>x</p>')).toContain('Declarations such as <!DOCTYPE>');
    expect(problem('<div>x</div>')).toContain('Unsupported tag <div>. A literal "<" is written as &lt;; the tags of rich HTML are p, h1-h6,');
    expect(problem('<p onclick="x">y</p>')).toContain('<p> takes no attributes, not "onclick".');
    expect(problem('<a href="https://example.org" href="https://example.org">y</a>')).toContain('<a> names "href" twice.');
    expect(problem('<td colspan=2 =>x</td>')).toContain('The attributes of <td> are malformed');
    expect(problem('<p><a href="x>y</a></p>')).toBe('Markup error at line 1, column 4: This tag does not end: close the quotes of its attributes and end it with ">". A literal "<" is written as &lt;.');
    // What the preview cannot show exactly, and no rule below names, is refused where its block starts.
    expect(problem('<p>x</p>\n<details><summary><code>`></code>a</summary><p>b</p></details>')).toBe('Markup error at line 2, column 1: The preview, written in rich Markdown, cannot show '
      + 'this block exactly as it would be sent, so it is not prepared. Most often two styles, or a style and a sign, touch so that their marks run together: put a space between them, '
      + 'or write it in other words.');
    // Loose text is named where its words start, not at the layout before them.
    expect(problem('<p>x</p>\n\n   word <u>a</u>b')).toContain('line 3, column 9: <u> stands inside a word');
  });

  it('counts a list down and numbers an item on its own, as Telegram keeps them', () => {
    const items = (block: Block) => (block as Extract<Block, { t: 'list' }>).items.map(({ value, type }) => ({ ...(value !== undefined ? { value } : {}), ...(type ? { type } : {}) }));
    // Without a start a list counting down ends at 1.
    const [down] = html('<ol reversed><li>c</li><li>b</li><li>a</li></ol>');
    expect(down).toMatchObject({ t: 'list', ordered: '1', start: 3, reversed: true });
    expect(items(down!)).toEqual([{}, {}, {}]);
    // An item with a value takes it, and the items after it count on from it, down here.
    const [jump] = html('<ol reversed start="10"><li>x</li><li value="4">y</li><li>z</li></ol>');
    expect(jump).toMatchObject({ start: 10, reversed: true });
    expect(items(jump!)).toEqual([{}, { value: 4 }, {}]);
    // A value the item counts to anyway is no value of its own; a first value is the start.
    expect(html('<ol start="2"><li value="2">x</li><li value="3">y</li></ol>')).toEqual(html('<ol start="2"><li>x</li><li>y</li></ol>'));
    expect(html('<ol><li value="5">x</li><li>y</li></ol>')).toEqual(html('<ol start="5"><li>x</li><li>y</li></ol>'));
    // The list is numbered as its first item is, and an item numbered otherwise names its numbering.
    const [mixed] = html('<ol type="a"><li type="1">x</li><li>y</li><li type="a">z</li></ol>');
    expect(mixed).toMatchObject({ ordered: '1', start: 1 });
    expect(items(mixed!)).toEqual([{}, { type: 'a' }, { type: 'a' }]);
    expect(html('<ol type="i"><li type="i">x</li></ol>')).toEqual(html('<ol type="i"><li>x</li></ol>'));
    expect(problem('<ul><li value="2">x</li></ul>')).toContain('An item of a bulleted list has no number: <li value> and <li type> number an item of an <ol>.');
    expect(problem('<ol><li value="x">x</li></ol>')).toContain('<li value> is a whole number from 0 to 999999999.');
    expect(problem('<ol><li value="-1">x</li></ol>')).toContain('<li value> is a whole number from 0 to 999999999.');
    expect(problem('<ol><li type="b">x</li></ol>')).toContain('<li type> is 1, a, A, i or I.');
    expect(problem('<ol reversed start="0"><li>x</li><li>y</li></ol>')).toContain('<ol>: item 2 would count to -1, and digits count from 0. Raise "start", or give the list fewer items.');
    expect(problem('<ol reversed type="a" start="1"><li>x</li><li>y</li></ol>')).toContain('item 2 would count to 0, and letters and Roman numerals count from 1.');
    expect(problem('<ol type="I"><li value="4000">x</li></ol>')).toContain('Roman numerals go up to 3999, and this list would count to 4000. Lower start, or number it with type="1".');
  });

  it('refuses what Telegram rich HTML has and this build does not write, saying what to write', () => {
    expect(problem('<p>See <tg-reference name="n">note</tg-reference></p>')).toContain('References (<tg-reference>) are not written by this build. Link to an anchor instead');
    expect(problem('<tg-button-row><tg-button type="callback_data" data="x">x</tg-button></tg-button-row>')).toContain('<tg-button type="callback_data"> is a button of bots');
    expect(problem('<tg-thinking>hm</tg-thinking>')).toContain('belongs to the drafts of bots');
    expect(problem('<img src="http://example.org/photo.jpg"/>')).toContain('src: the gateway downloads a file only over https');
    expect(problem('<img src="https://t.me/devwip/5"/>')).toContain('"kind":"forward" with "as":"copy"');
    expect(problem('<video src="tg://video?id=5"></video>')).toContain('files already in Telegram are not reused by this build');
    expect(problem('<audio src="clip.ogg"></audio>')).toContain('src: expected an asset ID such as as_1a2b3c4d5e6f, printed by tg-mcp upload, or an https URL of the file.');
    expect(problem('<img/>')).toContain('<img> needs src: "as_...", the ID tg-mcp upload printed for the staged file, or the https URL of the file.');
    expect(problem('<figure><img src="tg://emoji?id=5" alt="🙂"></figure>')).toContain('A custom emoji (<img src="tg://emoji?id=..." alt="🙂">) stands in a text, such as a <p>');
    // The rules of links are those of rich Markdown, with their advice in HTML.
    expect(problem('<p><a href="#">x</a></p>')).toContain('A link to an anchor is <a href="#name">label</a>, with a name of 1 to 64');
    expect(problem('<p><a href="mailto:bad">x</a></p>')).toContain('An e-mail link is <a href="mailto:name@example.org">label</a>.');
    expect(problem('<p>\n <a href="tel:abc">x</a></p>')).toBe('Markup error at line 2, column 2: A phone link is <a href="tel:+15550100">label</a>.');
  });

  it('refuses a tag where it cannot stand', () => {
    expect(problem('<p>text <img src="as_000000000001"> more</p>')).toContain('A file of a rich message is a block of its own: <img> cannot stand inside <p>.');
    expect(problem('<p><tg-map lat="1" long="2"/></p>')).toContain('A file or map of a rich message is a block of its own: <tg-map> cannot stand inside <p>.');
    expect(problem('<p>a<ul><li>b</li></ul></p>')).toContain('<ul> is a block: it cannot stand inside <p>. Close the <p> before it.');
    expect(problem('<h2>a <blockquote>b</blockquote></h2>')).toContain('<blockquote> is a block: it cannot stand inside <h2>.');
    expect(problem('<li>x</li>')).toContain('<li> stands inside <ul> or <ol>.');
    expect(problem('<td>x</td>')).toContain('<td> stands inside a <tr>.');
    expect(problem('<cite>x</cite>')).toContain('<cite> stands inside <blockquote>, <aside> or <figcaption>.');
    expect(problem('<p>a <cite>x</cite></p>')).toContain('<cite> names the credit inside <blockquote>, <aside> or <figcaption>, once.');
    expect(problem('<blockquote>a<cite>x</cite><cite>y</cite></blockquote>')).toContain('<blockquote> names its credit in one <cite>.');
    expect(problem('<p><input type="checkbox"> x</p>')).toContain('<input type="checkbox"> stands first in an <li>.');
    expect(problem('<ul><li>a <input type="checkbox"></li></ul>')).toContain('<input type="checkbox"> stands first in an <li>.');
    expect(problem('<summary>x</summary>')).toContain('<summary> stands inside a <details>, first.');
  });

  it('checks lists, quotes, details, code and formulas', () => {
    expect(problem('<ul>\n  text\n</ul>')).toContain('line 1, column 5: A list holds <li> items only; text goes inside one.');
    expect(problem('<ul><p>x</p></ul>')).toContain('A list holds <li> items only; <p> goes inside one.');
    expect(problem('<ol></ol>')).toContain('<ol> holds at least one <li>.');
    expect(problem('<ol type="x"><li>a</li></ol>')).toContain('<ol type> is 1, a, A, i or I.');
    expect(problem('<ol start="-1"><li>a</li></ol>')).toContain('<ol start> is a whole number from 0 to 999999999.');
    for (const start of ['1e3', '', ' 5', '0x10']) expect(problem(`<ol start="${start}"><li>a</li></ol>`)).toContain('<ol start> is a whole number from 0 to 999999999.');
    expect(problem('<ol type="a" start="0"><li>a</li></ol>')).toContain('<ol start> is a whole number from 1 to 999999999.');
    expect(problem('<ol type="i" start="3999"><li>a</li><li>b</li></ol>')).toContain('<ol>: Roman numerals go up to 3999, and this list would count to 4000. Lower start, or number it with type="1".');
    // Words on both sides of a <cite> stay apart.
    same('<blockquote>one<cite>A</cite>two</blockquote><figure><img src="as_000000000001"><figcaption>Photo by <cite>Ann</cite> in Rome</figcaption></figure>',
      '::: quote | A\none two\n:::\n\n![Photo by in Rome](as_000000000001 "Ann")');
    expect(problem('<ul start="2"><li>a</li></ul>')).toContain('<ul> takes no attributes, not "start".');
    expect(problem('<ul><li><input type="radio">a</li></ul>')).toContain('An <input> of a list item is type="checkbox"');
    expect(html('<ul><li><input type="checkbox"></li><li></li></ul>')).toEqual([{ t: 'list', ordered: null, start: 1, items: [{ blocks: [], checked: false }, { blocks: [] }] }]);
    expect(problem('<details>text<summary>x</summary></details>')).toContain('<details> starts with <summary>Title</summary>.');
    expect(problem('<details><p>x</p><summary>y</summary></details>')).toContain('<details> starts with <summary>Title</summary>.');
    expect(problem('<details><summary> </summary>x</details>')).toContain('<summary> holds no words.');
    expect(problem('<aside><p>x</p></aside>')).toContain('<p> is a block: it cannot stand inside <aside>.');
    expect(problem('<h1> <b> </b> </h1>')).toContain('<h1> holds no words.');
    expect(problem('<p></p>')).toContain('<p> holds no words.');
    expect(problem('<b> </b><br>')).toContain('These tags hold no words, and a paragraph needs some.');
    expect(problem('<pre><b>x</b></pre>')).toContain('<pre> holds code as text, without tags such as <b>: a literal "<" is written as &lt;.');
    expect(problem('<pre><code class="lang-ts">x</code></pre>')).toContain('The class of <code> in <pre> is language-x');
    expect(problem('<pre language="py">x</pre>')).toContain('<pre> takes no attributes, not "language".');
    expect(problem('<p><code>a<b>b</b></code></p>')).toContain('<code> holds plain text: a literal "<" in it is written &lt;, and <b> goes around the <code>, not inside it.');
    expect(problem('<p><code><a href="https://example.org">x</a></code></p>')).toContain('and <a> goes around the <code>, not inside it.');
    // Code inside code is code once, as a style inside the same style.
    same('<p><code><code>x</code></code></p>', '`x`');
    // An unknown tag in code is most likely a "<" of the code.
    expect(problem('<pre><code class="language-java">List<String> xs</code></pre>')).toBe('Markup error at line 1, column 38: In code a literal "<" is written as &lt;: here <String> reads as a tag.');
    expect(problem('<p><code>Map<K, V></code></p>')).toContain('In code a literal "<" is written as &lt;: here <K> reads as a tag.');
    expect(problem('<p>Map<K, V></p>')).toContain('Unsupported tag <k>. A literal "<" is written as &lt;;');
    same('<p><code>a<br>b</code> <a href="https://example.org"><code>x</code></a></p>', '`a\nb` [`x`](https://example.org)');
    same('<p><tg-math> a^2 </tg-math> <tg-math>a\\$b</tg-math></p>', '$a^2$ $a\\$b$');
    expect(problem('<p><tg-math>a$b</tg-math></p>')).toContain('A formula inside a text writes a dollar sign as \\$, as LaTeX does');
    expect(problem('<p><code class="language-ts">x</code></p>')).toContain('class="language-..." belongs to a <code> directly inside <pre>.');
    expect(problem('<tg-math-block> </tg-math-block>')).toContain('<tg-math-block> is empty');
    expect(problem('<p><tg-math></tg-math></p>')).toContain('<tg-math> is empty');
    expect(problem('<p><tg-math>a<b>b</b></tg-math></p>')).toContain('<tg-math> holds the source of a formula as text, without tags such as <b>: a literal "<" is written as &lt;.');
  });

  it('checks inline tags', () => {
    expect(problem('<p><span>x</span></p>')).toContain('<span> is taken only as <span class="tg-spoiler">.');
    expect(problem('<p><a>x</a></p>')).toContain('<a> needs href, or name for an anchor.');
    expect(problem('<p>x</p><a></a>')).toBe('Markup error at line 1, column 9: <a> needs href, or name for an anchor.');
    // A link, a date and a custom emoji need words inside, as their Markdown needs a label.
    expect(problem('<p>Visit <a href="https://x.org"></a> now</p>')).toBe('Markup error at line 1, column 10: A link needs words inside <a>: they are what people tap.');
    expect(problem('<p><a href="https://x.org"> &nbsp;</a></p>')).toContain('A link needs words inside <a>');
    // A formula is not words of a label, a custom emoji is.
    expect(problem('<p><a href="https://x.org"><b><tg-math>x</tg-math></b></a></p>')).toContain('A link needs words inside <a>');
    same('<p><a href="https://x.org"><tg-emoji emoji-id="5">🙂</tg-emoji></a> <a href="https://x.org">a <tg-math>x</tg-math></a></p>', '[![🙂](tg://emoji?id=5)](https://x.org) [a $x$](https://x.org)');
    expect(problem('<p>at <tg-time unix="1700000000"> </tg-time> ok</p>')).toBe('Markup error at line 1, column 7: <tg-time> needs words inside, shown where the date cannot be: '
      + '<tg-time unix="..." format="w">Friday</tg-time>.');
    expect(problem('<p><tg-emoji emoji-id="5"><b> </b></tg-emoji></p>')).toBe('Markup error at line 1, column 4: A custom emoji needs its fallback glyph inside: <tg-emoji emoji-id="...">🙂</tg-emoji>.');
    expect(problem('<p><img src="tg://emoji?id=5" alt="&nbsp;"></p>')).toContain('A custom emoji needs its fallback glyph as alt');
    // An emoji ID that is not a number is named as such, wherever the emoji stands.
    for (const id of ['0', 'abc']) expect(problem(`<p>x</p><img src="tg://emoji?id=${id}" alt="x">`)).toBe('Markup error at line 1, column 9: The ID of a custom emoji is its decimal number: <img src="tg://emoji?id=5368324170671202286" alt="🙂">.');
    expect(problem('<p><a href="#x" name="y">x</a></p>')).toContain('An <a> is a link (href) or an anchor (name), not both.');
    expect(problem('<p><a name="a b">x</a></p>')).toContain('The name of an anchor is 1 to 64 letters');
    expect(problem('<p><a href="javascript:alert(1)">x</a></p>')).toContain('A link needs an absolute http, https or tg URL');
    expect(problem('<p><a href="tg://emoji?id=5">x</a></p>')).toContain('A custom emoji is <tg-emoji emoji-id="...">');
    expect(problem('<p><a href="tg://time?unix=5">x</a></p>')).toContain('A date is <tg-time unix="..." format="...">label</tg-time>, not a link.');
    expect(problem('<p><tg-emoji emoji-id="x">🙂</tg-emoji></p>')).toContain('<tg-emoji> needs emoji-id');
    expect(problem('<p><tg-emoji emoji-id="5"></tg-emoji></p>')).toContain('A custom emoji needs its fallback glyph inside');
    expect(problem('<p><img src="tg://emoji?id=5"></p>')).toContain('A custom emoji needs its fallback glyph as alt');
    expect(problem('<p><img src="tg://emoji?id=5" alt="🙂" tg-spoiler></p>')).toContain('tg-spoiler hides a file');
    expect(problem('<p><tg-time unix="soon">x</tg-time></p>')).toContain('<tg-time> needs unix, a date in Unix seconds.');
    expect(problem('<p><tg-time unix="5" format="rr">x</tg-time></p>')).toContain('date format accepts each of r, w, d, D, t, T once.');
  });

  it('refuses what rich Markdown, in which the preview is written, cannot say, with what to write instead', () => {
    // Italic, underline and a highlight do not touch a letter or digit outside them; bold, strikethrough, code, spoilers, sub and sup may.
    expect(problem('<p>a<i>b</i>c</p>')).toBe('Markup error at line 1, column 5: <i> stands inside a word here, beside "a": the preview, written in rich Markdown, cannot show italic, '
      + 'underline or a highlight within a word. Put a space between, or take the whole word into the <i>.');
    expect(problem('<p>Привет<em>мир</em></p>')).toContain('column 10: <em> stands inside a word here, beside "т"');
    expect(problem('<p><b>a<u>b</u>c</b></p>')).toContain('column 8: <u> stands inside a word here, beside "a"');
    expect(problem('<p><ins>a</ins>1</p>')).toContain('<ins> stands inside a word here, beside "1"');
    expect(problem('<p><mark>e</mark>s</p>')).toContain('<mark> stands inside a word here, beside "s"');
    expect(problem('<p>x<mark>e</mark></p>')).toContain('<mark> stands inside a word here, beside "x"');
    expect(problem('<p><i>a_b</i>c</p>')).toContain('<i> stands inside a word here, beside "c"');
    same('<p>x<b>y</b>z <s>a</s>1 <code>c</code>d <tg-spoiler>e</tg-spoiler>f H<sub>2</sub>O x<sup>2</sup> <i>a</i>, <b>a</b><i>b</i></p>', 'x**y**z ~~a~~1 `c`d ||e||f H~2~O x^2^ *a*, **a**_b_');
    // A subscript holds one line, and code or a formula in it holds no spaces.
    expect(problem('<p><sub>a<br>b</sub></p>')).toBe('Markup error at line 1, column 4: <sub> holds one line: close it before the <br>.');
    same('<p><sub>a<br></sub>b</p>', '~a~\nb');
    expect(problem('<p>x<sub><code>a b</code></sub></p>')).toBe('Markup error at line 1, column 10: Code inside <sub> holds no spaces, which the preview cannot show there: write it without them, or outside the <sub>.');
    expect(problem('<p><sup><tg-math>a b</tg-math></sup></p>')).toContain('column 9: A formula inside <sup> holds no spaces, which the preview cannot show there: write it without them, or outside the <sup>.');
    same('<p>x<sup><tg-math>n+1</tg-math></sup> y<sub><code>i</code></sub></p>', 'x^$n+1$^ y~`i`~');
    // Marks that would run together: ~ of a subscript with ~~ of a strikethrough or a "~", ^ of a superscript after a "^".
    for (const [source, column] of [['<s>a</s><sub>b</sub>', 12], ['<sub>a</sub><s>b</s>', 4], ['<s><sub>a</sub>b</s>', 7], ['<s>b<sub>a</sub></s>', 8], ['<sub><s>a</s></sub>', 4], ['<sub>x<s>a</s></sub>', 4], ['<sub><s>a</s>x</sub>', 4], ['~<sub>a</sub>', 5]] as const) {
      expect(problem(`<p>${source}</p>`)).toBe(`Markup error at line 1, column ${column}: <sub> stands right beside a strikethrough or a "~" here: rich Markdown writes both with ~, `
        + 'so the preview cannot show them together. Put a space or other words between them.');
    }
    same('<p><s>a</s> <sub>b</sub> <sub>a</sub>~ <s>a</s><sup>b</sup></p>', '~~a~~ ~b~ ~a~\\~ ~~a~~^b^');
    expect(problem('<p>x^<sup>a</sup></p>')).toBe('Markup error at line 1, column 6: <sup> stands right after a "^" here: rich Markdown writes a superscript with ^, so the preview cannot show it. Put a space between them.');
    // A formula does not stand right before a digit, where $ would not end it.
    expect(problem('<p>Sum <tg-math>x</tg-math>1</p>')).toBe('Markup error at line 1, column 8: A formula (<tg-math>) does not stand right before a digit: rich Markdown, in which the preview is written, '
      + 'would not end it there. Put a space between them.');
    same('<p><tg-math>x</tg-math> 1, <tg-math>y</tg-math>.</p>', '$x$ 1, $y$.');
  });

  it('checks files, figures, galleries and maps', () => {
    expect(problem('<img src="as_000000000001" alt="A chart">')).toContain('alt names the glyph of a custom emoji');
    expect(problem('<video src="as_000000000001">fallback</video>')).toContain('<video> holds nothing: its caption goes in <figcaption>');
    expect(problem('<video src="as_000000000001" as="photo"/>')).toContain('<video as> is "video" or "animation".');
    expect(problem('<audio src="as_000000000001" as="video"/>')).toContain('<audio as> is "audio" or "voice".');
    expect(problem('<img src="as_000000000001" as="photo">')).toContain('<img> takes the attributes src, alt, tg-spoiler, not "as".');
    expect(problem('<audio src="as_000000000001" tg-spoiler/>')).toContain('<audio> takes the attributes src, as, not "tg-spoiler".');
    expect(problem('<figure><img src="as_000000000001"><img src="as_000000000002"></figure>')).toContain('A <figure> holds one file or map');
    expect(problem('<figure>words<figcaption>x</figcaption></figure>')).toContain('A <figure> holds one file or map');
    expect(problem('<figure><img src="as_000000000001"><figcaption>a</figcaption><figcaption>b</figcaption></figure>')).toContain('A <figure> holds one file or map');
    expect(problem('<tg-collage></tg-collage>')).toContain('<tg-collage> holds at least one file.');
    expect(problem('<tg-collage><audio src="as_000000000001"/></tg-collage>')).toContain('A <tg-collage> holds photos, videos and GIFs');
    expect(problem('<tg-slideshow><figure><tg-map lat="1" long="2"/></figure></tg-slideshow>')).toContain('A <tg-slideshow> holds photos, videos and GIFs');
    expect(problem('<tg-collage>x<img src="as_000000000001"></tg-collage>')).toContain('A <tg-collage> holds photos, videos and GIFs');
    expect(problem('<tg-collage><img src="as_000000000001"><figcaption>a</figcaption><figcaption>b</figcaption></tg-collage>')).toContain('A <tg-collage> holds photos');
    expect(problem('<tg-map lat="91" long="0"/>')).toContain('<tg-map lat> is a number of degrees from -90 to 90.');
    expect(problem('<tg-map lat="1" lon="181"/>')).toContain('<tg-map lon> is a number of degrees from -180 to 180.');
    expect(problem('<tg-map lat="1" long="x"/>')).toContain('<tg-map long> is a number of degrees from -180 to 180.');
    expect(problem('<tg-map lat="1" long="2" lon="2"/>')).toContain('<tg-map> takes long or lon, not both.');
    expect(problem('<tg-map lat="1" long="2" zoom="25"/>')).toContain('<tg-map zoom> is a whole number from 0 to 24.');
    expect(problem('<tg-map lat="1" long="2" zoom="1.5"/>')).toContain('<tg-map zoom> is a whole number from 0 to 24.');
    expect(problem('<tg-map lat="1" long="2" width="5000" height="5001"/>')).toContain('<tg-map>: width and height are 10000 pixels together at most.');
    expect(problem('<tg-map lat="1" long="2" width="2001" height="100"/>')).toContain('<tg-map>: the longer side of a map is at most 20 times the shorter one.');
    expect(problem('<tg-map>x</tg-map>')).toContain('<tg-map> holds nothing');
    expect(html('<tg-map lat="1" long="2"></tg-map>')).toEqual([{ t: 'map', lat: 1, lon: 2, zoom: 15, width: 800, height: 400, caption: [], credit: [] }]);
  });

  it('checks tables', () => {
    // Rows of <tfoot> close the table, as a browser shows them.
    same('<table><thead><tr><th>H</th></tr></thead><tfoot><tr><td>Total</td></tr></tfoot><tbody><tr><td>row</td></tr></tbody></table>',
      '::: json\n{"type":"table","rows":[[{"text":"H","header":true}],["row"],["Total"]]}\n:::');
    expect(problem('<table></table>')).toContain('<table> holds at least one <tr>.');
    expect(problem('<table><tr></tr></table>')).toContain('<tr> holds at least one <th> or <td>.');
    expect(problem('<table>x<tr><td>a</td></tr></table>')).toContain('A <table> holds one <caption> and <tr> rows');
    expect(problem('<table><tr><p>a</p></tr></table>')).toContain('A <table> holds one <caption> and <tr> rows');
    expect(problem('<table><tbody><td>a</td></tbody></table>')).toContain('A <table> holds one <caption> and <tr> rows');
    expect(problem('<table><caption>a</caption><caption>b</caption><tr><td>a</td></tr></table>')).toContain('A <table> holds one <caption>');
    expect(problem('<table><tr><td align="justify">a</td></tr></table>')).toContain('<td align> is "left", "center", "right".');
    expect(problem('<table><tr><th valign="baseline">a</th></tr></table>')).toContain('<th valign> is "top", "middle", "bottom".');
    expect(problem('<table><tr><td colspan="0">a</td></tr></table>')).toContain('<td colspan> is a whole number from 1 to 1000.');
    expect(problem('<table><tr><td rowspan="1001">a</td></tr></table>')).toContain('<td rowspan> is a whole number from 1 to 1000.');
    expect(problem('<table><tr><td><p>a</p></td></tr></table>')).toContain('<p> is a block: it cannot stand inside <td>.');
  });

  it('refuses nesting deeper than a rich message may, at the place where it goes too deep', () => {
    const quotes = (depth: number): string => `${'<blockquote>'.repeat(depth)}x${'</blockquote>'.repeat(depth)}`;
    expect(() => html(quotes(MAX_BLOCK_NESTING - 1))).not.toThrow();
    expect(problem(quotes(MAX_BLOCK_NESTING))).toContain(`Blocks are nested more than ${MAX_BLOCK_NESTING} levels deep here.`);
    const styles = (depth: number): string => `<p>${'<b>'.repeat(depth)}x${'</b>'.repeat(depth)}</p>`;
    expect(() => html(styles(MAX_INLINE_NESTING))).not.toThrow();
    expect(problem(styles(MAX_INLINE_NESTING + 1))).toBe(`Markup error at line 1, column ${4 + 3 * MAX_INLINE_NESTING}: Links and marks are nested more than ${MAX_INLINE_NESTING} levels deep here.`);
    const tags = MAX_BLOCK_NESTING + MAX_INLINE_NESTING;
    expect(problem(`${'<b>'.repeat(tags + 1)}x`)).toBe(`Markup error at line 1, column ${1 + 3 * tags}: Tags are nested more than ${tags} levels deep here.`);
  });

  it('reads the longest inputs in time that grows with their length', () => {
    const paragraphs = '<p>Some <b>words</b> and <a href="https://example.org">a link</a>.</p>\n'.repeat(1500);
    const started = performance.now();
    expect(html(paragraphs)).toHaveLength(1500);
    expect(problem(`<p>${'<'.repeat(5000)}`)).toContain('A literal "<" is written as &lt;.');
    expect(problem(`<p ${'a="b" '.repeat(5000)}`)).toContain('A literal "<" is written as &lt;.');
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('takes the subset of the example of Telegram rich HTML that this build writes', () => {
    const blocks = html(`<a name="chapter-0"></a>
<b>bold text</b>, <strong>bold text</strong>
<i>italic text</i>, <em>italic text</em>
<u>underlined text</u>, <ins>underlined text</ins>
<s>strikethrough text</s>, <strike>strikethrough text</strike>, <del>strikethrough text</del>
<code>inline fixed-width code</code>
<mark>marked text</mark>
<sub>subscript text</sub>
<sup>superscript text</sup>
<tg-spoiler>spoiler</tg-spoiler>

<a href="https://t.me/">inline URL</a>
<a href="mailto:user@example.com">inline e-mail</a>
<a href="tel:+123456789">inline phone number</a>
<a href="tg://user?id=123456789">inline mention of a user</a>
<a href="#chapter-1">in-document link</a>
<a name="chapter-1"></a>
<tg-time unix="1647531900" format="wDT">22:45 tomorrow</tg-time>
<tg-math>x^2 + y^2</tg-math>

#hashtag $USD +12345678901, card: 4242 4242 4242 4242, https://t.me t.me a@t.me /command @username

all the text above was on the same line

<h1>Heading 1</h1>
<a name="chapter-2"></a>
<p>Paragraph text</p>
<pre>pre-formatted fixed-width code block</pre>
<pre><code class="language-python">  print('pre-formatted fixed-width code block written in the Python programming language')</code></pre>
<footer>Footer text</footer>
<hr/>
<ul><li>unordered list item</li></ul>
<ol><li>ordered list item</li></ol>
<ul>
<li><input type="checkbox" checked>Checked checkbox</li>
<li><input type="checkbox">Unchecked checkbox</li>
</ul>
<blockquote>Block quotation started<br>Block quotation continued<br>The last line of the block quotation<cite>The Author</cite></blockquote>
<blockquote expandable>Expandable block quotation started<br>The last line of the expandable block quotation<cite>The Author</cite></blockquote>
<aside>Pull quote<cite>The Author</cite></aside>
<tg-map lat="41.9" long="12.5" zoom="14"/>
<table bordered striped compact><caption>Table caption</caption>
<tr><td colspan="2" rowspan="2" align="left">Value</td><td align="center">Value2</td><td align="right">Value3</td></tr>
<tr><td valign="top">Value4</td><td valign="middle">Value5</td><td valign="bottom">Value6</td></tr>
<tr><td>Value7</td></tr></table>
<details><summary>Title</summary>Content</details>
<details open><summary>Title</summary>Content</details>
<tg-math-block>E = mc^2</tg-math-block>`);
    expect(blocks.map(block => block.t)).toEqual(['paragraph', 'heading', 'anchor', 'paragraph', 'code', 'code', 'footer', 'divider', 'list', 'list', 'list', 'quote', 'quote',
      'pullquote', 'map', 'table', 'details', 'details', 'math']);
    // All the text before the heading is one paragraph, as the example says.
    expect(JSON.stringify(blocks[0])).toContain('all the text above was on the same line');
    expect(blocks[12]).toMatchObject({ t: 'quote', collapsed: true, credit: [{ t: 'text', v: 'The Author' }],
      blocks: [{ t: 'paragraph', text: [{ t: 'text', v: 'Expandable block quotation started\nThe last line of the expandable block quotation' }] }] });
    expect(blocks[5]).toEqual({ t: 'code', text: "  print('pre-formatted fixed-width code block written in the Python programming language')", language: 'python' });
  });
});
