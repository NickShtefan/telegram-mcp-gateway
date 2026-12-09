import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { describe, expect, it } from 'vitest';
import { GatewayError } from '../../core/errors.js';
import { parseRichHtml } from '../richHtml.js';
import { blockJson, renderRich, richDocument } from '../richMarkdown.js';
import { inputRichMessage, readRich, richDifferences, richStats, richTexts, type Block, type ButtonPiece, type Inline, type RichDoc } from '../richMessage.js';
import { compileMarkup } from '../sendMarkup.js';

const words = (v: string): Inline => ({ t: 'text', v });
const button = (kind: ButtonPiece['kind'], value: string, label: string, style: ButtonPiece['style'] = null): ButtonPiece => ({ t: 'button', kind, value, style, c: [words(label)] });
const anyUser = (id: string): Api.TypeInputUser => new Api.InputUser({ userId: bigInt(id), accessHash: bigInt(7) });
const problem = (run: () => unknown): string => {
  try { run(); } catch (err) { if (err instanceof GatewayError) return err.message; throw err; }
  throw new Error('no error');
};
const markdown = (source: string): Block[] => richDocument({ markdown: source }).blocks;
const json = (...blocks: unknown[]): Block[] => richDocument({ blocks }).blocks;
const html = (source: string): Block[] => parseRichHtml(source).blocks;
/** What Telegram keeps of the blocks of a document: a profile named by the ID of its user, a web address in its standard form. */
function stored<T>(node: T): T {
  if (Array.isArray(node)) return node.map(stored) as T;
  if (!node || typeof node !== 'object' || !('className' in node)) return node;
  const copy = Object.create(Object.getPrototypeOf(node)) as Record<string, unknown>;
  for (const [key, value] of Object.entries(node)) copy[key] = key === 'className' ? value : stored(value);
  if (copy.className === 'InlineButtonTypeUrl' && /^https?:/.test(copy.url as string)) copy.url = new URL(copy.url as string).href;
  if (copy.className === 'InputInlineButtonTypeUserProfile') return new Api.InlineButtonTypeUserProfile({ userId: (copy.userId as Api.InputUser).userId }) as T;
  return copy as T;
}
const readBack = (doc: RichDoc): RichDoc => readRich(new Api.RichMessage({ blocks: stored(inputRichMessage(doc, anyUser).blocks), photos: [], documents: [] }))!.doc;

const ROW = [
  '::: buttons center',
  '[Open the site](https://example.org){button primary}',
  '[Copy the code](copy:SPRING 25){button success}',
  '[Write to me](tg://user?id=42){button}',
  ':::',
].join('\n');

describe('buttons of a rich message', () => {
  it('reads a row of buttons and a button inside a text from Markdown, and writes them back as they were written', () => {
    const blocks = markdown(`${ROW}\n\nTap [here](https://example.org/a){button danger} to start.`);
    expect(blocks).toEqual([
      { t: 'buttons', align: 'center', buttons: [button('url', 'https://example.org', 'Open the site', 'primary'), button('copy', 'SPRING 25', 'Copy the code', 'success'),
        button('user', '42', 'Write to me')] },
      { t: 'paragraph', text: [words('Tap '), button('url', 'https://example.org/a', 'here', 'danger'), words(' to start.')] },
    ]);
    const doc = richDocument({ markdown: `${ROW}\n\nTap [here](https://example.org/a){button danger} to start.` });
    expect(renderRich(doc)).toBe(`${ROW}\n\nTap [here](https://example.org/a){button danger} to start.`);
    // A row as wide as the message names no side; a style is written in any case and kept in lower case.
    expect(markdown('::: buttons\n[A](https://a.org){button PRIMARY} [B](tg://resolve?domain=x){Button}\n:::')).toEqual([{ t: 'buttons', align: null,
      buttons: [button('url', 'https://a.org', 'A', 'primary'), button('url', 'tg://resolve?domain=x', 'B')] }]);
    expect(markdown('::: buttons | right\n[A](https://a.org){button}\n:::')).toMatchObject([{ t: 'buttons', align: 'right' }]);
    // A label keeps custom emoji, and copied words keep their spaces and markers.
    expect(markdown('[![🙂](tg://emoji?id=5) Go](copy: a\\)b ){button}')).toEqual([{ t: 'paragraph', text: [{ t: 'button', kind: 'copy', value: ' a)b ', style: null,
      c: [{ t: 'emoji', id: '5', alt: '🙂' }, words(' Go')] }] }]);
    expect(renderRich(richDocument({ markdown: '[![🙂](tg://emoji?id=5) Go](copy: a\\)b ){button}' }))).toBe('[![🙂](tg://emoji?id=5) Go](copy: a\\)b ){button}');
  });

  it('refuses what Telegram does not take or does not keep on a button, saying what it takes', () => {
    expect(problem(() => markdown('[a](https://a.org){button link}'))).toContain('The style "link" is for the callback buttons of bots');
    expect(problem(() => markdown('[a](https://a.org){button blue}'))).toContain('The style of a button is primary, danger or success, or none, not "blue"');
    expect(problem(() => markdown('[a](ftp://a.org){button}'))).toContain('a button opens an http, https or tg:// address');
    expect(problem(() => markdown('[a](mailto:a@b.org){button}'))).toContain('a button opens an http, https or tg:// address');
    expect(problem(() => markdown('[a](#top){button}'))).toContain('a button opens an http, https or tg:// address');
    expect(problem(() => markdown('[a](tg://user?id=x){button}'))).toContain('needs the decimal ID of the user');
    expect(problem(() => markdown('[a](copy:){button}'))).toContain('A button copies 1 to 256 characters, not 0');
    expect(problem(() => markdown(`[a](copy:${'😀'.repeat(257)}){button}`))).toContain('not 257');
    expect(markdown(`[a](copy:${'😀'.repeat(256)}){button}`)).toHaveLength(1);
    expect(problem(() => markdown('[**a**](https://a.org){button}'))).toContain('A button label holds words and custom emoji only');
    expect(problem(() => markdown('[![x](tg://time?unix=1790000000&format=d)](https://a.org){button}'))).toContain('A button label holds words and custom emoji only');
    expect(problem(() => markdown('[ ](https://a.org){button}'))).toContain('A button needs a label');
    expect(problem(() => markdown('**[a](https://a.org){button}**'))).toContain('A button stands in the text itself, not inside bold');
    expect(problem(() => markdown('[x [a](https://a.org){button}](https://b.org)'))).toContain('A button stands in the text itself');
    expect(problem(() => markdown('::: buttons\nwords\n:::'))).toContain('::: buttons holds buttons only');
    expect(problem(() => markdown('::: buttons\n:::'))).toContain('::: buttons holds buttons only');
    expect(problem(() => markdown('::: buttons top\n[a](https://a.org){button}\n:::'))).toContain('::: buttons takes left, center or right');
    const nine = Array.from({ length: 9 }, (_, index) => `[${index}](https://a.org/${index}){button}`).join('\n');
    expect(problem(() => markdown(`::: buttons\n${nine}\n:::`))).toContain('::: buttons holds 1 to 8 buttons, as Telegram shows them in a row, not 9');
    // Words that would read as a button are escaped, and a target the preview cannot write on one line is written as JSON.
    expect(renderRich(richDocument({ markdown: '[a](https://a.org)\\{button} \\{Button primary}' }))).toBe('[a](https://a.org)\\{button} \\{Button primary}');
    expect(renderRich(richDocument({ blocks: [{ type: 'buttons', buttons: [{ text: 'a', copy_text: 'line 1\nline 2' }] }] })))
      .toBe('::: json\n{"type":"buttons","buttons":[{"text":"a","copy_text":"line 1\\nline 2"}]}\n:::');
    expect(renderRich(richDocument({ blocks: [{ type: 'buttons', buttons: [{ text: 'a', copy_text: 'x\\y)z]{button}' }, { text: 'b', url: 'https://a.org/(x)' }] }] })))
      .toBe('::: buttons\n[a](copy:x\\\\y\\)z]{button}){button}\n[b](https://a.org/\\(x\\)){button}\n:::');
    // A classic message cannot hold one: Telegram drops the buttons a user account puts under it.
    expect(problem(() => compileMarkup('[a](https://a.org){button}', 'markdown'))).toContain('Buttons stand only in a rich message');
  });

  it('takes rows as JSON blocks and writes them back so', () => {
    const row = { type: 'buttons', align: 'left', buttons: [{ text: 'Open', url: 'https://example.org', style: 'primary' }, { text: 'Copy', copy_text: 'SPRING 25' },
      { text: '**Me**', url: 'tg://user?id=42' }] };
    expect(problem(() => json(row))).toContain('A button label holds words and custom emoji only');
    const fixed = { ...row, buttons: [row.buttons[0], row.buttons[1], { text: 'Me', url: 'tg://user?id=42' }] };
    const blocks = json(fixed);
    expect(blocks).toEqual([{ t: 'buttons', align: 'left', buttons: [button('url', 'https://example.org', 'Open', 'primary'), button('copy', 'SPRING 25', 'Copy'), button('user', '42', 'Me')] }]);
    expect(blockJson(blocks[0]!)).toEqual(fixed);
    expect(problem(() => json({ type: 'buttons', buttons: [{ text: 'a', url: 'https://a.org', copy_text: 'x' }] }))).toContain('has "url" or "copy_text", one of them');
    expect(problem(() => json({ type: 'buttons', buttons: [{ text: 'a' }] }))).toContain('has "url" or "copy_text", one of them');
    // Each names its kind: an address is no text to copy, and the words copied are taken as they are.
    expect(problem(() => json({ type: 'buttons', buttons: [{ text: 'a', url: 'copy:x' }] }))).toContain('a button opens an http, https or tg:// address');
    expect(json({ type: 'buttons', buttons: [{ text: 'a', copy_text: 'copy:x' }] })).toEqual([{ t: 'buttons', align: null, buttons: [button('copy', 'copy:x', 'a')] }]);
    expect(problem(() => json({ type: 'buttons', buttons: [] }))).toContain('holds 1 to 8 buttons');
    expect(problem(() => json({ type: 'buttons', align: 'top', buttons: [{ text: 'a', url: 'https://a.org' }] }))).toContain('align is "left", "center" or "right"');
    expect(problem(() => json({ type: 'buttons', buttons: [{ text: 'a', url: 'https://a.org', callback_data: 'x' }] }))).toContain('callback_data');
  });

  it('takes buttons in the rich HTML of Telegram', () => {
    expect(html('<tg-button-row align="center"><tg-button type="url" url="https://example.org" style="primary">Open the site</tg-button>\n'
      + '<tg-button type="copy_text" text="SPRING 25" style="success"> Copy  the code </tg-button><tg-button type="url" url="tg://user?id=42">Write to me</tg-button></tg-button-row>'
      + '<p>Tap <tg-button type="url" url="https://example.org/a" style="danger">here</tg-button> to start.</p>'))
      .toEqual(markdown(`${ROW}\n\nTap [here](https://example.org/a){button danger} to start.`));
    expect(html('<tg-button-row><tg-button type="url" url="https://a.org"><tg-emoji emoji-id="5">🙂</tg-emoji></tg-button></tg-button-row>'))
      .toEqual([{ t: 'buttons', align: null, buttons: [{ t: 'button', kind: 'url', value: 'https://a.org', style: null, c: [{ t: 'emoji', id: '5', alt: '🙂' }] }] }]);
    const refused = (source: string) => problem(() => html(source));
    expect(refused('<p><b><tg-button type="url" url="https://a.org">a</tg-button></b></p>')).toContain('A button stands in the text itself');
    expect(refused('<p><a href="https://b.org">x <tg-button type="url" url="https://a.org">a</tg-button></a></p>')).toContain('A button stands in the text itself');
    expect(refused('<p><tg-button type="url" url="https://a.org"><b>a</b></tg-button></p>')).toContain('A button label holds words and custom emoji only');
    expect(refused('<p><tg-button type="callback_data" data="x">a</tg-button></p>')).toContain('is a button of bots');
    expect(refused('<p><tg-button url="https://a.org">a</tg-button></p>')).toContain('<tg-button> takes type="url" with url, or type="copy_text" with text');
    expect(refused('<p><tg-button type="url" text="x" url="https://a.org">a</tg-button></p>')).toContain('<tg-button type="url"> takes url and style, not text');
    expect(refused('<p><tg-button type="copy_text">a</tg-button></p>')).toContain('<tg-button type="copy_text"> needs text');
    expect(refused('<p><tg-button type="url" url="copy:x">a</tg-button></p>')).toContain('a button opens an http, https or tg:// address, the profile of a user (tg://user?id=...), or copies a text (type="copy_text")');
    expect(refused('<p><tg-button type="url" url="https://a.org" style="link">a</tg-button></p>')).toContain('The style "link" is for the callback buttons of bots');
    expect(refused('<tg-button-row align="top"><tg-button type="url" url="https://a.org">a</tg-button></tg-button-row>')).toContain('<tg-button-row> takes align');
    expect(refused('<tg-button-row>words</tg-button-row>')).toContain('<tg-button-row> holds <tg-button> tags only');
    expect(refused('<tg-button-row></tg-button-row>')).toContain('<tg-button-row> holds 1 to 8 buttons');
    expect(refused('<p><tg-button-row><tg-button type="url" url="https://a.org">a</tg-button></tg-button-row></p>')).toContain('<tg-button-row> is a block');
  });

  it('sends buttons as Telegram takes them from a user account, and reads them back the same', () => {
    const doc = richDocument({ markdown: `${ROW}\n\nTap [here](https://example.org){button danger} to start.` });
    const wire = inputRichMessage(doc, anyUser);
    const row = wire.blocks[0] as Api.PageBlockButtonRow;
    expect(row).toBeInstanceOf(Api.PageBlockButtonRow);
    expect([row.alignLeft, row.alignCenter, row.alignRight]).toEqual([undefined, true, undefined]);
    expect(row.buttons.map(item => item.type.className)).toEqual(['InlineButtonTypeUrl', 'InlineButtonTypeCopy', 'InputInlineButtonTypeUserProfile']);
    expect(row.buttons.map(item => item.style)).toEqual([new Api.RichButtonStyle({ bgPrimary: true }), new Api.RichButtonStyle({ bgSuccess: true }), undefined]);
    expect(((row.buttons[2]!.type as Api.InputInlineButtonTypeUserProfile).userId as Api.InputUser).userId.toString()).toBe('42');
    const inline = ((wire.blocks[1] as Api.PageBlockParagraph).text as Api.TextConcat).texts[1] as Api.TextButton;
    expect(inline).toBeInstanceOf(Api.TextButton);
    expect(inline.style).toEqual(new Api.RichButtonStyle({ bgDanger: true }));
    // Telegram stores https://example.org as https://example.org/ and names the profile by the ID: the same message.
    expect(richDifferences(doc, readBack(doc))).toEqual([]);
    expect(renderRich(readBack(doc), true)).toBe(`${ROW.replace('https://example.org', 'https://example.org/')}\n\nTap [here](https://example.org/){button danger} to start.`);
    // A style or a target that came back otherwise is a difference.
    const other = richDocument({ markdown: ROW.replace('{button primary}', '{button}') });
    expect(richDifferences(other, readBack(doc))).toEqual(['rich_content']);
    // A user a button names is one the account must know; the words a button copies count as text of the message.
    expect([...richStats(doc.blocks).users]).toEqual(['42']);
    expect(richTexts(doc.blocks)).toEqual(expect.arrayContaining(['SPRING 25', 'Copy the code']));
  });

  it('shows the buttons of bots by what they do, and a message holding one as read only', () => {
    const raw = new Api.RichMessage({ photos: [], documents: [], blocks: [
      new Api.PageBlockButtonRow({ alignRight: true, buttons: [
        new Api.PageButton({ text: new Api.TextPlain({ text: 'Pay' }), type: new Api.InlineButtonTypeCallback({ data: Buffer.from('x') }), style: new Api.RichButtonStyle({ link: true }) }),
        new Api.PageButton({ text: new Api.TextPlain({ text: 'Profile' }), type: new Api.InlineButtonTypeUserProfile({ userId: bigInt(42) }) }),
      ] }),
      new Api.PageBlockParagraph({ text: new Api.TextConcat({ texts: [new Api.TextPlain({ text: 'Open ' }),
        new Api.TextButton({ text: new Api.TextPlain({ text: 'app' }), type: new Api.InlineButtonTypeWebView({ url: 'https://app.example.org' }) })] }) }),
    ] });
    const read = readRich(raw)!.doc;
    expect(read.blocks[0]).toEqual({ t: 'buttons', align: 'right', buttons: [button('other', 'callback', 'Pay', 'link'), button('user', '42', 'Profile')] });
    expect(renderRich(read, true)).toBe('::: buttons right\n[callback button: Pay]\n[Profile](tg://user?id=42){button}\n:::\n\nOpen [web app button: app]');
    // What a bot's button sends to its bot is not shown, nor sent again.
    expect(JSON.stringify(read)).not.toContain('"x"');
    expect(problem(() => inputRichMessage(read, anyUser))).toContain('does not send a callback button');
  });
});
