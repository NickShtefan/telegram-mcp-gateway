import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestGateway, type TestGateway } from '../../__tests__/helpers/gateway.js';
import { png } from '../../__tests__/helpers/mediaFiles.js';
import { main } from '../../cli/main.js';
import { runUpload } from '../../cli/upload.js';
import { createLogger } from '../../core/log.js';
import { startHttpServer, type RunningHttpServer } from '../http.js';

const silent = createLogger('test', { level: 'silent' });
let gw: TestGateway;
let http: RunningHttpServer;
let base: string;
let work: string;

beforeEach(async () => {
  gw = makeTestGateway({ now: () => Date.UTC(2026, 11, 10, 12, 0, 0) });
  http = await startHttpServer({ services: gw.services, host: '127.0.0.1', port: 0, toolsets: ['core', 'write'], version: 'test', log: silent });
  base = `http://127.0.0.1:${http.port}`;
  work = mkdtempSync(join(tmpdir(), 'tgmcp-rich-'));
  mkdirSync(join(work, 'post', 'charts'), { recursive: true });
  writeFileSync(join(work, 'post', 'charts', 'a.png'), png(640, 480));
  writeFileSync(join(work, 'post', 'charts', 'b.png'), png(320, 240));
});

afterEach(async () => {
  await http.close();
  gw.cleanup();
  rmSync(work, { recursive: true, force: true });
});

const run = async (rich: string, extra: { json?: boolean; files?: string[]; format?: string } = {}) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runUpload({ files: extra.files ?? [], rich, format: extra.format, json: extra.json, cwd: work,
    env: { TG_MCP_TOKEN: gw.tokens.user_a, TG_MCP_URL: base + '/mcp' }, io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) } as never });
  return { code, out, err: err.join('\n') };
};
const write = (name: string, text: string) => writeFileSync(join(work, 'post', name), text);
const assetIds = (text: string) => [...text.matchAll(/as_[0-9a-f]{12}/g)].map(found => found[0]);

describe('tg-mcp upload --rich', () => {
  it('stages the files a document names by paths relative to it and prints it with their asset IDs', async () => {
    write('report.md', '# Report\n\n![Growth](charts/a.png "Source: team")\n\nText.\n\n![Again](./charts/a.png)\n\n![Small](charts/b.png)\n\n```\n![Code](charts/b.png)\n```');
    const done = await run('post/report.md');
    expect(done.code, done.err).toBe(0);
    const [a, again, b] = assetIds(done.out[0]!);
    // One file named twice, by two spellings, is staged once.
    expect(again).toBe(a);
    expect(b).not.toBe(a);
    expect(done.out[0]).toBe(`# Report\n\n![Growth](${a} "Source: team")\n\nText.\n\n![Again](${a})\n\n![Small](${b})\n\n\`\`\`\n![Code](charts/b.png)\n\`\`\``);
    expect(done.err).toMatch(new RegExp(`^charts/a\\.png -> ${a}  png 640x480 .* a\\.png  sha256 [0-9a-f]{12}\\n\\./charts/a\\.png -> ${a} .*\\ncharts/b\\.png -> ${b}  png 320x240 `));

    // Run again: the same bytes are not sent again, and the document comes out the same.
    const json = await run('post/report.md', { json: true });
    expect(json.code, json.err).toBe(0);
    const reply = JSON.parse(json.out[0]!) as { format: string; content: string; files: Array<Record<string, unknown>> };
    expect(reply.format).toBe('markdown');
    expect(reply.content).toBe(done.out[0]);
    expect(reply.files.map(file => [file.path, file.asset_id, file.reused])).toEqual([['charts/a.png', a, true], ['./charts/a.png', a, true], ['charts/b.png', b, true]]);
  });

  it('takes a picture out of the manifest once the document no longer names it', async () => {
    write('report.html', '<h1>Report</h1><figure><img src="charts/a.png"><figcaption>One</figcaption></figure><img src="charts/b.png">');
    const both = await run('post/report.html');
    expect(both.code, both.err).toBe(0);
    expect(assetIds(both.out[0]!)).toHaveLength(2);
    write('report.html', '<h1>Report</h1><img src="charts/b.png">');
    const one = await run('post/report.html');
    expect(one.code, one.err).toBe(0);
    expect(one.out[0]).toBe(`<h1>Report</h1><img src="${assetIds(both.out[0]!)[1]}">`);
    expect(one.err.split('\n')).toHaveLength(1);
  });

  it('takes JSON blocks, and a document that names no file is printed as it is', async () => {
    write('blocks.json', JSON.stringify({ blocks: [{ type: 'heading', level: 1, text: 'Report' }, { type: 'media', media: 'charts/a.png', caption: 'Growth' }] }));
    const done = await run('post/blocks.json', { json: true });
    expect(done.code, done.err).toBe(0);
    const reply = JSON.parse(done.out[0]!) as { format: string; content: string };
    expect(reply.format).toBe('json');
    expect(JSON.parse(reply.content).blocks[1].media).toMatch(/^as_[0-9a-f]{12}$/);
    write('plain.md', '# Only words');
    const plain = await run('post/plain.md');
    expect(plain.out).toEqual(['# Only words']);
    expect(plain.err).toBe('note: the document names no file of this machine; it is printed as it is.');
  });

  it('refuses a missing file, a file outside the owner directories or one that looks like credentials, and prints nothing', async () => {
    write('missing.md', '![Lost](charts/missing.png)');
    const missing = await run('post/missing.md');
    expect(missing.code).toBe(1);
    expect(missing.out).toEqual([]);
    expect(missing.err).toBe('error: charts/missing.png: no such file.');
    const outside = mkdtempSync(join(tmpdir(), 'tgmcp-outside-'));
    try {
      writeFileSync(join(outside, 'x.png'), png(10, 10));
      write('outside.md', `![Far](${join(outside, 'x.png')})`);
      const far = await run('post/outside.md');
      expect(far.code).toBe(1);
      expect(far.err).toContain('outside the directories uploads may come from');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    write('.env', 'TOKEN=1');
    write('leak.md', '![Key](.env)');
    expect((await run('post/leak.md')).err).toBe('error: .env: this looks like credentials, keys or gateway state, which are never uploaded.');
    // The document itself is read under the same rules.
    write('secrets.md', '# Words');
    expect((await run('post/secrets.md')).err).toBe('error: post/secrets.md: this looks like credentials, keys or gateway state, which are never uploaded.');
    write('wrong.md', 'Inline ![x](charts/a.png) is no file');
    expect((await run('post/wrong.md')).err).toContain('Markup error at line 1');
    const staging = join(gw.home, 'staging');
    expect(existsSync(staging) ? readdirSync(staging).filter(name => name.startsWith('as_')) : []).toEqual([]);
  });

  it('checks every file before it stages any, so a refusal leaves nothing staged', async () => {
    write('later.md', '![A](charts/a.png)\n\n![B](charts/b.png)\n\n![Lost](charts/missing.png)');
    const later = await run('post/later.md');
    expect(later.code).toBe(1);
    expect(later.err).toBe('error: charts/missing.png: no such file.');
    const staging = join(gw.home, 'staging');
    expect(existsSync(staging) ? readdirSync(staging).filter(name => name.startsWith('as_')) : []).toEqual([]);
    // A "media" outside the blocks of a JSON document is not read at all.
    write('notes.json', JSON.stringify({ blocks: [{ type: 'media', media: 'charts/a.png' }], notes: { type: 'media', media: 'charts/missing.png' } }));
    const json = await run('post/notes.json', { json: true });
    expect(json.code, json.err).toBe(0);
    expect((JSON.parse(json.out[0]!) as { files: Array<{ path: string }> }).files.map(file => file.path)).toEqual(['charts/a.png']);
  });

  it('stages a file named by two spellings once, by what the file is', async () => {
    // On a file system that ignores case, A.PNG is the same file as a.png.
    const caseless = existsSync(join(work, 'post', 'charts', 'A.PNG'));
    write('twice.md', '![One](charts/a.png)\n\n![Two](charts/../charts/a.png)' + (caseless ? '\n\n![Three](charts/A.PNG)' : ''));
    const done = await run('post/twice.md', { json: true });
    expect(done.code, done.err).toBe(0);
    const reply = JSON.parse(done.out[0]!) as { files: Array<{ path: string; asset_id: string }> };
    expect(new Set(reply.files.map(file => file.asset_id)).size).toBe(1);
    expect(reply.files).toHaveLength(caseless ? 3 : 2);
  });

  it('runs from the command line with --rich', async () => {
    gw.services.writeGate.assets.policy.sourceRoots = [work];
    write('cli.md', '# From the shell\n\n![Chart](charts/a.png)');
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(['upload', '--rich', join(work, 'post', 'cli.md'), '--json'], { io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) } as never,
      env: { TG_MCP_TOKEN: gw.tokens.user_a, TG_MCP_URL: base + '/mcp' } } as never);
    expect(code, err.join('\n')).toBe(0);
    expect((JSON.parse(out[0]!) as { content: string }).content).toMatch(/^# From the shell\n\n!\[Chart\]\(as_[0-9a-f]{12}\)$/);
  });

  it('takes the document alone, and --format only with it', async () => {
    write('report.md', '# R');
    expect((await run('post/report.md', { files: ['post/charts/a.png'] })).err).toContain('--rich takes the document alone');
    expect((await run('post/report.md', { format: 'docx' })).err).toBe('error: --format is one of: markdown, html, json.');
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(['upload', '--format', 'html', 'post/charts/a.png'], { io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) } as never,
      env: { TG_MCP_TOKEN: gw.tokens.user_a, TG_MCP_URL: base + '/mcp' } } as never);
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('--format says how the document of --rich is written.');
  });
});
