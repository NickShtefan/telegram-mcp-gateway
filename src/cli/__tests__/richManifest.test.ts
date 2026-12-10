import { describe, expect, it } from 'vitest';
import { GatewayError } from '../../core/errors.js';
import { docFormat, localRef, planDocument } from '../richManifest.js';

const ids: Record<string, string> = { 'charts/a.png': 'as_aaaaaaaaaaaa', './charts/b.png': 'as_bbbbbbbbbbbb', 'clip one.mp4': 'as_cccccccccccc', 'c.png': 'as_dddddddddddd' };
const named = (ref: string): string => ids[ref] ?? `as_${'0'.repeat(12)}`;
const problem = (run: () => unknown): string => {
  try { run(); } catch (err) { if (err instanceof GatewayError) return err.message; throw err; }
  throw new Error('no error');
};

describe('the file manifest of a rich document', () => {
  it('names the files of a Markdown document by their IDs and leaves everything else as written', () => {
    const text = [
      '# Report', '', 'The chart below shows charts/a.png in words.', '', '![Growth](charts/a.png "Source: team")', '',
      '- item', '  ![Nested](./charts/b.png)', '', '> ![Quoted](charts/a.png)', '', '- [ ] ![Listed](c.png)', '1. ![Numbered](charts/a.png)', '', '```', '![In code](charts/a.png)', '```', '',
      '::: collage | Both', '![](charts/a.png)', '![](https://example.org/c.png)', ':::', '', '![Staged](as_0123456789ab)', '',
      '::: json', '{"type":"media","media":"c.png","caption":"JSON"}', ':::',
    ].join('\n');
    const plan = planDocument(text, 'markdown');
    expect(plan.refs).toEqual(['charts/a.png', './charts/b.png', 'c.png']);
    const out = plan.render(named);
    expect(out).toContain('![Growth](as_aaaaaaaaaaaa "Source: team")');
    expect(out).toContain('  ![Nested](as_bbbbbbbbbbbb)');
    expect(out).toContain('> ![Quoted](as_aaaaaaaaaaaa)');
    expect(out).toContain('- [ ] ![Listed](as_dddddddddddd)\n1. ![Numbered](as_aaaaaaaaaaaa)');
    // A path in code, in words or already an ID or a URL stays as written.
    expect(out).toContain('```\n![In code](charts/a.png)\n```');
    expect(out).toContain('shows charts/a.png in words.');
    expect(out).toContain('![](https://example.org/c.png)');
    expect(out).toContain('![Staged](as_0123456789ab)');
    expect(out).toContain('::: json\n{"type":"media","media":"as_dddddddddddd","caption":"JSON"}\n:::');
    expect(out.split('\n')).toHaveLength(text.split('\n').length);
  });

  it('takes a file removed from the document out of the manifest, with nothing kept from an earlier run', () => {
    const before = planDocument('![One](charts/a.png)\n\n![Two](./charts/b.png)', 'markdown');
    expect(before.refs).toEqual(['charts/a.png', './charts/b.png']);
    const after = planDocument('![Two](./charts/b.png)', 'markdown');
    expect(after.refs).toEqual(['./charts/b.png']);
    expect(after.render(named)).toBe('![Two](as_bbbbbbbbbbbb)');
  });

  it('names the files of an HTML document in src, as written with or without quotes and with character references', () => {
    const text = '<h1>Report</h1>\n<figure><img src="charts/a.png"><figcaption>Growth</figcaption></figure>\n'
      + "<video src='clip one.mp4'></video>\n<tg-document src=c.png></tg-document>\n<p><img src=\"tg://emoji?id=5\" alt=\"🙂\"> and <code>&lt;img src=\"charts/a.png\"&gt;</code></p>\n"
      + '<img src="https://example.org/x.png">\n<audio src="charts/a&amp;b.ogg"></audio>';
    const plan = planDocument(text, 'html');
    expect(plan.refs).toEqual(['charts/a.png', 'clip one.mp4', 'c.png', 'charts/a&b.ogg']);
    const out = plan.render(ref => named(ref === 'charts/a&b.ogg' ? 'c.png' : ref));
    expect(out).toContain('<img src="as_aaaaaaaaaaaa">');
    expect(out).toContain("<video src='as_cccccccccccc'></video>");
    expect(out).toContain('<tg-document src=as_dddddddddddd></tg-document>');
    expect(out).toContain('<audio src="as_dddddddddddd"></audio>');
    // A custom emoji, a URL and a tag written as words stay as they were.
    expect(out).toContain('<img src="tg://emoji?id=5" alt="🙂">');
    expect(out).toContain('<code>&lt;img src="charts/a.png"&gt;</code>');
    expect(out).toContain('<img src="https://example.org/x.png">');
  });

  it('names the files of JSON blocks in "media", in an array or under "blocks"', () => {
    const blocks = [{ type: 'paragraph', text: 'charts/a.png' }, { type: 'media', media: 'charts/a.png' },
      { type: 'collage', items: [{ type: 'media', media: './charts/b.png' }, { type: 'media', media: 'as_0123456789ab' }] }];
    const plan = planDocument(JSON.stringify(blocks), 'json');
    expect(plan.refs).toEqual(['charts/a.png', './charts/b.png']);
    expect(JSON.parse(plan.render(named))).toEqual([{ type: 'paragraph', text: 'charts/a.png' }, { type: 'media', media: 'as_aaaaaaaaaaaa' },
      { type: 'collage', items: [{ type: 'media', media: 'as_bbbbbbbbbbbb' }, { type: 'media', media: 'as_0123456789ab' }] }]);
    expect(JSON.parse(planDocument(JSON.stringify({ blocks }), 'json').render(named)).blocks[1].media).toBe('as_aaaaaaaaaaaa');
    expect(problem(() => planDocument('{"type":"media"}', 'json'))).toBe('The JSON document is an array of blocks, or an object with "blocks", as request_json rich.blocks takes them.');
    expect(problem(() => planDocument('[', 'json'))).toContain('The JSON document does not parse');
  });

  it('names a mistake of the document as the gateway does', () => {
    expect(problem(() => planDocument('Inline ![x](charts/a.png) image', 'markdown'))).toContain('Markup error at line 1');
    expect(problem(() => planDocument('<p><img src="charts/a.png"></p>', 'html'))).toMatch(/Markup error at line 1/);
  });

  it('knows a document by its extension and a file of this machine by its path', () => {
    expect([docFormat('post.md'), docFormat('post.HTML'), docFormat('post.htm'), docFormat('blocks.json'), docFormat('notes.txt')]).toEqual(['markdown', 'html', 'html', 'json', 'markdown']);
    expect(['charts/a.png', './a.png', '../a.png', '/data/a.png', 'C:\\data\\a.png', 'a b.png'].every(localRef)).toBe(true);
    expect(['as_0123456789ab', 'https://example.org/a.png', 'http://x/a.png', 'tg://emoji?id=5', 'file:///etc/passwd', 'data:image/png;base64,AA', ''].some(localRef)).toBe(false);
  });
});
