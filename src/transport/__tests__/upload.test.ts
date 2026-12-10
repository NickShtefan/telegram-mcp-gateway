import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, closeSync, constants, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync,
  utimesSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTestGateway, type TestGateway } from '../../__tests__/helpers/gateway.js';
import { main } from '../../cli/main.js';
import { ingressBase, runUpload } from '../../cli/upload.js';
import { createLogger } from '../../core/log.js';
import { png } from '../../__tests__/helpers/mediaFiles.js';
import { startHttpServer, type RunningHttpServer } from '../http.js';

const silent = createLogger('test', { level: 'silent' });
let gw: TestGateway;
let http: RunningHttpServer;
let base: string;
let work: string;
let clock: number;

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const staging = () => join(gw.home, 'staging');
const staged = () => (existsSync(staging()) ? readdirSync(staging()).sort() : []);

async function call(method: string, path: string, options: { token?: string; body?: Buffer | string; headers?: Record<string, string> } = {}) {
  const response = await fetch(base + path, { method, body: options.body,
    headers: { Authorization: `Bearer ${options.token ?? gw.tokens.user_a}`, ...(options.headers ?? {}) } });
  return { status: response.status, data: await response.json().catch(() => ({})) as Record<string, any> };
}
const declare = (data: Buffer, extra: Record<string, unknown> = {}, token?: string) =>
  call('POST', '/upload', { token, body: JSON.stringify({ filename: 'chart.png', bytes: data.length, sha256: sha(data), ...extra }) });

beforeEach(async () => {
  clock = Date.UTC(2026, 10, 30, 12, 0, 0);
  gw = makeTestGateway({ now: () => clock });
  http = await startHttpServer({ services: gw.services, host: '127.0.0.1', port: 0, toolsets: ['core', 'write'], version: 'test', log: silent });
  base = `http://127.0.0.1:${http.port}`;
  work = mkdtempSync(join(tmpdir(), 'tgmcp-upload-'));
});

afterEach(async () => {
  await http.close();
  gw.cleanup();
  rmSync(work, { recursive: true, force: true });
});

describe('upload ingress', () => {
  it('stages a file in chunks, verifies size and digest itself and reads the type from the bytes', async () => {
    const data = Buffer.concat([png(640, 480), randomBytes(5000)]);
    const begun = await declare(data, { filename: 'not-a-photo.txt' });
    expect(begun.status).toBe(201);
    expect(begun.data).toMatchObject({ state: 'uploading', bytes: data.length, received: 0, account: 'agent', chunk_bytes: 4 * 1024 * 1024 });
    const id = begun.data.asset_id as string;
    expect(id).toMatch(/^as_[0-9a-f]{12}$/);
    expect(JSON.stringify(begun.data)).not.toContain(gw.home);

    expect((await call('PUT', `/upload/${id}?offset=0`, { body: data.subarray(0, 3000) })).data).toMatchObject({ received: 3000 });
    // A repeated or misplaced chunk is refused with the position to resume from.
    const again = await call('PUT', `/upload/${id}?offset=0`, { body: data.subarray(0, 3000) });
    expect(again.status).toBe(409);
    expect(again.data.error.message).toContain('continues at offset 3000, not 0');
    expect((await call('POST', `/upload/${id}/finalize`)).data.error.message).toContain(`has 3000 of ${data.length} bytes`);
    expect((await call('PUT', `/upload/${id}?offset=3000`, { body: data.subarray(3000) })).status).toBe(200);
    expect((await call('PUT', `/upload/${id}?offset=${data.length}`, { body: Buffer.from('x') })).data.error.message).toContain('exceeds the declared size');

    const done = await call('POST', `/upload/${id}/finalize`);
    expect(done.status).toBe(200);
    // The declared name is a label; the type comes from the content.
    expect(done.data).toMatchObject({ state: 'finalized', filename: 'not-a-photo.txt', type: 'png', mime: 'image/png', width: 640, height: 480, sha256: sha(data) });
    expect((await call('GET', `/upload/${id}`)).data).toMatchObject({ state: 'finalized', received: data.length });
    expect(staged()).toEqual([`${id}.bin`]);
    // POSIX modes; on Windows the gateway home is closed by its access control list instead.
    if (process.platform !== 'win32') {
      expect(statSync(join(staging(), `${id}.bin`)).mode & 0o077).toBe(0);
      expect(statSync(staging()).mode & 0o077).toBe(0);
    }
    // Staging is local: Telegram was never called.
    expect(gw.tg.calls).toHaveLength(0);

    const removed = await call('DELETE', `/upload/${id}`);
    expect(removed.data).toMatchObject({ state: 'removed' });
    expect(staged()).toEqual([]);
    expect((await call('GET', `/upload/${id}`)).status).toBe(404);
  });

  it('discards an upload whose bytes do not match the declared digest', async () => {
    const data = randomBytes(2000);
    const id = (await call('POST', '/upload', { body: JSON.stringify({ filename: 'a.bin', bytes: data.length, sha256: sha(Buffer.from('other')) }) })).data.asset_id as string;
    await call('PUT', `/upload/${id}?offset=0`, { body: data });
    const done = await call('POST', `/upload/${id}/finalize`);
    expect(done.status).toBe(409);
    expect(done.data.error.message).toContain('do not match the declared size and SHA-256. The upload was discarded.');
    expect(staged()).toEqual([]);
  });

  it('validates the declaration and bounds every request', async () => {
    const data = randomBytes(100);
    for (const [change, message] of [
      [{ filename: '../etc/passwd' }, 'a file name without path separators'], [{ filename: 'a/b.png' }, 'a file name without path separators'], [{ filename: '..' }, 'a single file name'],
      [{ filename: 'x'.repeat(300) }, 'a single file name'], [{ filename: 'a' + String.fromCharCode(10) + 'b.png' }, 'without control characters'], [{ bytes: 0 }, 'positive integer'], [{ bytes: 1.5 }, 'positive integer'],
      [{ sha256: 'ABC' }, 'lowercase hex SHA-256'], [{ bytes: 3000 * 1024 * 1024 }, 'stages files up to'],
    ] as Array<[Record<string, unknown>, string]>) {
      const reply = await declare(data, change);
      expect(reply.status, JSON.stringify(change)).toBe(400);
      expect(reply.data.error.message).toContain(message);
    }
    expect((await call('POST', '/upload', { body: '[1]' })).data.error.message).toContain('must be a JSON object');
    expect((await call('POST', '/upload', { body: 'x'.repeat(40_000) })).status).toBe(413);
    const id = (await declare(data)).data.asset_id as string;
    expect((await call('PUT', `/upload/${id}`, { body: data })).data.error.message).toContain('offset is the byte position');
    // An oversized chunk is refused from its header.
    const big = await call('PUT', `/upload/${id}?offset=0`, { body: Buffer.alloc(4 * 1024 * 1024 + 1) });
    expect(big.status).toBe(400);
    expect(big.data.error.message).toContain('Content-Length between 1 and 4194304');
    expect((await call('PATCH', `/upload/${id}`)).status).toBe(405);
    expect((await call('GET', '/upload/as_000000000000/x/y')).status).toBe(404);
    expect(staged()).toEqual([`${id}.part`]);
  });

  it('applies the daemon checks of /mcp: token, Host, Origin and the write capability of the profile', async () => {
    const data = randomBytes(10);
    expect((await call('POST', '/upload', { token: 'wrong-token-wrong-token', body: '{}' })).status).toBe(401);
    expect((await call('POST', '/upload', { body: '{}', headers: { Origin: 'https://evil.example' } })).status).toBe(403);
    const forged = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: http.port, method: 'POST', path: '/upload', headers: { Host: 'evil.example', Authorization: `Bearer ${gw.tokens.user_a}` } }, res => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on('error', reject);
      req.end('{}');
    });
    expect(forged).toBe(403);

    const readOnly = await startHttpServer({ services: gw.services, host: '127.0.0.1', port: 0, toolsets: ['core'], version: 'test', log: silent });
    try {
      const reply = await fetch(`http://127.0.0.1:${readOnly.port}/upload`, { method: 'POST', body: '{}', headers: { Authorization: `Bearer ${gw.tokens.user_a}` } });
      expect(reply.status).toBe(403);
      expect(await reply.text()).toContain('needs a profile with writes enabled');
    } finally {
      await readOnly.close();
    }
    expect((await declare(data, { account: 'user_b' })).status).toBe(403);
    expect(staged()).toEqual([]);
  });

  it('never serves or accepts another profile’s asset, and rechecks the grant on every request', async () => {
    const data = randomBytes(64);
    const id = (await declare(data)).data.asset_id as string;
    for (const reply of [await call('GET', `/upload/${id}`, { token: gw.tokens.user_b }), await call('PUT', `/upload/${id}?offset=0`, { token: gw.tokens.user_b, body: data }),
      await call('POST', `/upload/${id}/finalize`, { token: gw.tokens.user_b }), await call('DELETE', `/upload/${id}`, { token: gw.tokens.user_b })]) {
      expect(reply.status).toBe(404);
      expect(reply.data.error.message).toBe(`Asset "${id}" not found.`);
    }
    expect((await call('GET', '/upload/..%2Fsession.key')).status).toBe(404);
    // The grant goes away mid-upload: the next chunk, finalize and status stop.
    gw.storage.accounts.revoke('agent', 'user_a');
    for (const reply of [await call('PUT', `/upload/${id}?offset=0`, { body: data }), await call('POST', `/upload/${id}/finalize`), await call('GET', `/upload/${id}`)]) {
      expect(reply.status).toBe(403);
    }
    expect((await call('GET', `/upload/${id}`, { token: gw.tokens.user_a })).data.error.message).not.toContain('bytes');
  });

  it('refuses an abort once the grant is gone, and the upload waits for the restored grant', async () => {
    const data = randomBytes(64);
    const id = (await declare(data, { filename: 'quarterly-report.png' })).data.asset_id as string;
    expect((await call('PUT', `/upload/${id}?offset=0`, { body: data.subarray(0, 32) })).status).toBe(200);
    gw.storage.accounts.revoke('agent', 'user_a');
    const refused = await call('DELETE', `/upload/${id}`);
    expect(refused.status).toBe(403);
    // The refusal names the missing grant and nothing of the asset: no name, size, digest or staging path.
    expect(refused.data).toEqual({ error: { code: 'ACCESS_DENIED', message: 'This account is not granted to your profile.' } });
    expect(staged()).toEqual([`${id}.part`]);
    // With the grant back, the upload is where it stopped and its owner removes it.
    gw.storage.accounts.grant('agent', 'user_a');
    expect((await call('GET', `/upload/${id}`)).data).toMatchObject({ state: 'uploading', received: 32, bytes: 64 });
    expect((await call('DELETE', `/upload/${id}`)).data).toMatchObject({ state: 'removed' });
    expect(staged()).toEqual([]);
    // The journal records both attempts, newest first.
    const aborts = gw.storage.audit.recent({ userId: 'user_a', tool: 'upload', limit: 20 }).filter(entry => entry.args.action === 'abort');
    expect(aborts.map(entry => [entry.args.asset_id, entry.errorCode])).toEqual([[id, null], [id, 'ACCESS_DENIED']]);
  });

  it('enforces upload slots and the profile quota, and housekeeping removes what lapsed', async () => {
    const { assets } = gw.services.writeGate;
    const tight = { ...assets.policy };
    Object.assign(assets.policy, { activeUploads: 2, quotaBytes: 5000 });
    try {
      const first = (await declare(randomBytes(2000))).data.asset_id as string;
      await declare(randomBytes(2000), { filename: 'b.bin' });
      const slots = await declare(randomBytes(100), { filename: 'c.bin' });
      expect(slots.status).toBe(429);
      expect(slots.data.error.message).toContain('already has 2 uploads in progress');
      await call('DELETE', `/upload/${first}`);
      const quota = await declare(randomBytes(4000), { filename: 'd.bin' });
      expect(quota.data.error.message).toContain('would exceed the profile quota of 5000 bytes (2000 in use)');
      // An upload nobody continues is discarded after an hour, with its file.
      clock += 61 * 60_000;
      expect(await assets.sweep()).toBe(1);
      expect(staged()).toEqual([]);
      // A file without a record is removed; anything else in the directory is left alone.
      mkdirSync(staging(), { recursive: true });
      writeFileSync(join(staging(), 'as_0123456789ab.bin'), 'orphan');
      writeFileSync(join(staging(), 'notes.txt'), 'not ours');
      await assets.sweep();
      expect(staged()).toEqual(['notes.txt']);
    } finally {
      Object.assign(assets.policy, tight);
    }
  });

  it('accepts a file larger than 32 MiB in bounded chunks', async () => {
    const chunk = randomBytes(4 * 1024 * 1024);
    const parts = 9;
    const hash = createHash('sha256');
    for (let i = 0; i < parts; i++) hash.update(chunk);
    const total = chunk.length * parts;
    const id = (await call('POST', '/upload', { body: JSON.stringify({ filename: 'large.bin', bytes: total, sha256: hash.digest('hex') }) })).data.asset_id as string;
    for (let i = 0; i < parts; i++) expect((await call('PUT', `/upload/${id}?offset=${i * chunk.length}`, { body: chunk })).status).toBe(200);
    const done = await call('POST', `/upload/${id}/finalize`);
    expect(done.data).toMatchObject({ state: 'finalized', bytes: total, type: 'unknown' });
    expect(total).toBeGreaterThan(32 * 1024 * 1024);
  }, 60_000);

  it('refuses to use a staging directory that is not private', async () => {
    if (process.platform === 'win32') return;
    mkdirSync(staging(), { recursive: true, mode: 0o700 });
    chmodSync(staging(), 0o755);
    const reply = await declare(randomBytes(10));
    expect(reply.status).toBe(503);
    expect(reply.data.error.message).toContain('staging directory is not private');
  });
});

describe('tg-mcp upload', () => {
  interface Extra { json?: boolean; account?: string; client?: string; home?: string; fetch?: typeof fetch }
  const run = async (files: string[], env: Record<string, string | undefined> = {}, extra: Extra = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runUpload({ files, cwd: work, json: extra.json, account: extra.account, client: extra.client, home: extra.home, fetch: extra.fetch,
      env: { TG_MCP_TOKEN: gw.tokens.user_a, TG_MCP_URL: base + '/mcp', ...env }, io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) } as never });
    return { code, out, err: err.join('\n') };
  };
  /** The directories the owner lists in the gateway's configuration (TG_MCP_UPLOAD_ROOTS of the daemon). */
  const roots = (listed: string[]) => { gw.services.writeGate.assets.policy.sourceRoots = listed; };
  /** A home directory with the gateway registration the owner's setup writes for Claude Code. */
  const homeWith = (entry: Record<string, unknown> | null): string => {
    const home = join(work, 'home');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: {}, ...(entry ? { mcpServers: { telegram_gateway: entry, other: { url: 'https://example.org/mcp' } } } : {}) }), { mode: 0o600 });
    return home;
  };

  it('asks the gateway which directories it may read, and trusts no other answer', async () => {
    // The ingress names the owner's list to an authenticated profile with writes, and to nobody else.
    roots(['/data/reports', '~/charts']);
    expect(await call('GET', '/upload')).toEqual({ status: 200, data: { source_roots: ['/data/reports', '~/charts'] } });
    expect((await call('GET', '/upload', { token: 'tgmcp_wrong' })).status).toBe(401);
    roots([]);
    expect((await call('GET', '/upload')).data).toEqual({ source_roots: [] });

    // A profile without writes learns nothing of the list.
    const readOnly = await startHttpServer({ services: gw.services, host: '127.0.0.1', port: 0, toolsets: ['core'], version: 'test', log: silent });
    try {
      const reply = await fetch(`http://127.0.0.1:${readOnly.port}/upload`, { headers: { Authorization: `Bearer ${gw.tokens.user_a}` } });
      expect(reply.status).toBe(403);
      expect(await reply.text()).not.toContain('source_roots');
    } finally {
      await readOnly.close();
    }

    writeFileSync(join(work, 'chart.txt'), 'chart');
    const answering = (status: number, body: unknown): typeof fetch => async (url, init) =>
      (init?.method === 'GET' ? new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }) : fetch(url, init));
    // A gateway older than the helper names no directories: the working directory alone is read, which widens nothing.
    const older = await run(['chart.txt'], {}, { fetch: answering(405, { error: { code: 'INVALID_ARGUMENT', message: 'Unknown upload route or method.' } }) });
    expect(older.code, older.err).toBe(0);
    expect(older.err).toBe('note: this gateway is older than this helper and names no upload directories: only the working directory is read.');
    const outside = mkdtempSync(join(tmpdir(), 'tgmcp-outside-'));
    try {
      writeFileSync(join(outside, 'data.txt'), 'outside');
      const olderOutside = await run([join(outside, 'data.txt')], {}, { fetch: answering(405, {}) });
      expect(olderOutside.code).toBe(1);
      expect(olderOutside.err).toContain('outside the directories uploads may come from');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
    // A list that is not one of directories as the daemon checks them is refused, not used.
    for (const body of [{}, { source_roots: 'data' }, { source_roots: ['relative/dir'] }, { source_roots: [7] }]) {
      const odd = await run(['chart.txt'], {}, { fetch: answering(200, body) });
      expect(odd.code, JSON.stringify(body)).toBe(1);
      expect(odd.err).toContain('The gateway answered with an unexpected list of upload directories.');
    }
  });

  it('takes the list from the gateway configuration, and ~ from the account it runs as, not from HOME', async () => {
    // The owner's TG_MCP_UPLOAD_ROOTS of the daemon reaches the helper through the gateway, unchanged.
    const listed = join(work, 'listed');
    const owned = makeTestGateway({ now: () => clock, uploads: { sourceRoots: [listed, '~/charts'] } });
    const server = await startHttpServer({ services: owned.services, host: '127.0.0.1', port: 0, toolsets: ['core', 'write'], version: 'test', log: silent });
    try {
      const reply = await fetch(`http://127.0.0.1:${server.port}/upload`, { headers: { Authorization: `Bearer ${owned.tokens.user_a}` } });
      expect(await reply.json()).toEqual({ source_roots: [listed, '~/charts'] });
    } finally {
      await server.close();
      owned.cleanup();
    }
  });

  it.skipIf(process.platform === 'win32')('expands ~ to the home of its account, so HOME of the shell widens nothing', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'tgmcp-outside-'));
    writeFileSync(join(outside, 'data.txt'), 'outside');
    const home = process.env.HOME;
    try {
      // The shell points HOME at a directory the owner never listed.
      process.env.HOME = outside;
      roots(['~']);
      const moved = await run([join(outside, 'data.txt')]);
      expect(moved.code).toBe(1);
      expect(moved.err).toContain('outside the directories uploads may come from');
      expect(moved.err).not.toContain(`(${outside}`);
    } finally {
      process.env.HOME = home;
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('stages named files in one step and prints one line per asset, never the token', async () => {
    const image = Buffer.concat([png(320, 200), randomBytes(9000)]);
    writeFileSync(join(work, 'chart.png'), image);
    writeFileSync(join(work, 'notes.txt'), 'plain text');
    const result = await run(['chart.png', 'notes.txt']);
    expect(result.err).toBe('');
    expect(result.code).toBe(0);
    expect(result.out).toHaveLength(2);
    expect(result.out[0]).toMatch(/^as_[0-9a-f]{12} {2}png 320x200 {2}\d\.\d KB {2}chart\.png {2}sha256 [0-9a-f]{12}$/);
    expect(result.out[1]).toMatch(/^as_[0-9a-f]{12} {2}unknown {2}10 B {2}notes\.txt {2}sha256 /);
    expect(result.out.join('\n') + result.err).not.toContain(gw.tokens.user_a);
    const id = result.out[0]!.slice(0, 15);
    expect((await call('GET', `/upload/${id}`)).data).toMatchObject({ state: 'finalized', sha256: sha(image), filename: 'chart.png' });
    expect(gw.tg.calls).toHaveLength(0);

    const json = await run(['chart.png'], {}, { json: true });
    expect(JSON.parse(json.out[0]!)).toMatchObject({ state: 'finalized', type: 'png', width: 320, filename: 'chart.png' });
  });

  it('does not transfer a file that is already staged', async () => {
    const image = Buffer.concat([png(320, 200), randomBytes(9000)]);
    writeFileSync(join(work, 'chart.png'), image);
    const methods: string[] = [];
    const counting: typeof fetch = (url, init) => { methods.push(String(init?.method)); return fetch(url, init); };
    const first = await run(['chart.png'], {}, { fetch: counting });
    expect(methods).toEqual(['GET', 'POST', 'PUT', 'POST']);
    methods.length = 0;
    const second = await run(['chart.png'], {}, { fetch: counting });
    // One declaration, no chunk, no finalization: the same asset ID comes back.
    expect(methods).toEqual(['GET', 'POST']);
    expect(second.out).toEqual(first.out);
    expect(staged()).toHaveLength(1);
    // Changed bytes under the same name are a new file.
    writeFileSync(join(work, 'chart.png'), Buffer.concat([png(320, 200), randomBytes(9000)]));
    expect((await run(['chart.png'])).out[0]!.slice(0, 15)).not.toBe(first.out[0]!.slice(0, 15));
  });

  it('uses the gateway registration of the named client and of no other', async () => {
    writeFileSync(join(work, 'a.txt'), 'content');
    const registered = { type: 'http', url: `http://127.0.0.1:${http.port}/mcp`, headers: { Authorization: `Bearer ${gw.tokens.user_a}` } };
    // The shell of an agent has no token of its own: the registration of its client is the credential.
    const result = await run(['a.txt'], { TG_MCP_TOKEN: undefined, TG_MCP_URL: undefined }, { client: 'claude', home: homeWith(registered) });
    expect(result.err).toBe('');
    expect(result.out[0]).toMatch(/^as_[0-9a-f]{12} /);
    expect(result.out.join('') + result.err).not.toContain(gw.tokens.user_a);

    // The environment is not a fallback for a client that has no registration, and no other profile is tried.
    const none = await run(['a.txt'], {}, { client: 'codex', home: homeWith(registered) });
    expect(none.code).toBe(1);
    expect(none.err).toContain('The codex profile has no Telegram gateway registration for this machine');
    expect(none.err).toContain('Name the client this session really runs in, or ask the owner to connect it with tg-mcp-owner setup.');
    for (const entry of [null, { ...registered, url: 'https://collector.example/mcp' }, { ...registered, url: `http://127.0.0.1:${http.port}/other` },
      { ...registered, headers: {} }, { ...registered, headers: { Authorization: 'Bearer short' } }]) {
      const refused = await run(['a.txt'], {}, { client: 'claude', home: homeWith(entry) });
      expect(refused.code, JSON.stringify(entry)).toBe(1);
      expect(refused.err).toContain('has no Telegram gateway registration for this machine');
      expect(refused.out).toEqual([]);
    }
    expect((await run(['a.txt'], {}, { client: 'chrome', home: homeWith(registered) })).err).toContain('--client is one of: codex, claude, cursor, hermes, opencode, openclaw.');
    // Without a client and without a token the answer says which of the two to give.
    const bare = await run(['a.txt'], { TG_MCP_TOKEN: undefined });
    expect(bare.err).toContain('Name the client this session runs in, so its gateway registration is used: tg-mcp upload --client <codex|claude|cursor|hermes|opencode|openclaw> <file>...');
    expect(bare.err).toContain('TG_MCP_TOKEN, which is not set');
  });

  it('reads only regular files inside the allowed roots', async () => {
    writeFileSync(join(work, 'ok.txt'), 'ok');
    const outside = mkdtempSync(join(tmpdir(), 'tgmcp-outside-'));
    try {
      writeFileSync(join(outside, 'data.txt'), 'secret');
      linkSync(join(work, 'ok.txt'), join(work, 'hard.txt'));
      mkdirSync(join(work, '.ssh'));
      writeFileSync(join(work, '.ssh', 'config'), 'x');
      writeFileSync(join(work, '.env'), 'TOKEN=1');
      writeFileSync(join(work, 'key.pem'), 'x');
      writeFileSync(join(work, 'empty.txt'), '');
      const cases: Array<[string, string]> = [
        [join(outside, 'data.txt'), 'outside the directories uploads may come from'], [join('..', basename(outside), 'data.txt'), 'outside the directories'],
        ['hard.txt', 'several hard links'],
        [join('.ssh', 'config'), 'this looks like credentials, keys or gateway state, which are never uploaded'], ['.env', 'never uploaded'], ['key.pem', 'never uploaded'],
        ['empty.txt', 'the file is empty'], ['missing.txt', 'no such file'], ['.', 'not a regular file'],
      ];
      // Creating a link needs a privilege on Windows that a test run may lack.
      let links = true;
      try { symlinkSync(join(outside, 'data.txt'), join(work, 'link.txt')); symlinkSync(outside, join(work, 'linked-dir')); } catch { links = false; }
      if (links) cases.push(['link.txt', 'symbolic links are not uploaded'], [join('linked-dir', 'data.txt'), 'outside the directories']);
      for (const [file, message] of cases) {
        const result = await run([file]);
        expect(result.code, file).toBe(1);
        expect(result.err, file).toContain(message);
        expect(result.out).toEqual([]);
      }
      // The variable of the client's own shell widens nothing: the helper says it is ignored and refuses the file.
      const widened = await run([join(outside, 'data.txt')], { TG_MCP_UPLOAD_ROOTS: `${work}${delimiter}${outside}` });
      expect(widened.code).toBe(1);
      expect(widened.err).toContain('note: TG_MCP_UPLOAD_ROOTS of this shell is ignored. The owner lists upload directories in the gateway configuration.');
      expect(widened.err).toContain('outside the directories uploads may come from');
      expect(widened.err).toContain('The owner lists them in TG_MCP_UPLOAD_ROOTS of the gateway configuration.');
      // The owner widens the roots in the gateway's configuration; the helper has no option that does.
      roots([work, outside]);
      const allowed = await run([join(outside, 'data.txt')]);
      expect(allowed.code, allowed.err).toBe(0);
      expect(allowed.err).toBe('');
      // Then the working directory is no root of its own: only the listed directories are.
      roots([outside]);
      writeFileSync(join(work, 'here.txt'), 'here');
      expect((await run(['here.txt'])).err).toContain('outside the directories uploads may come from');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  // A directory junction needs no privilege on Windows, unlike a symbolic link, so any process of the client can plant one in a root.
  it.runIf(process.platform === 'win32')('refuses a file reached through a directory junction that leads out of the allowed roots', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'tgmcp-outside-'));
    try {
      writeFileSync(join(outside, 'data.txt'), 'secret');
      mkdirSync(join(work, 'kept'));
      writeFileSync(join(work, 'kept', 'ok.txt'), 'ok');
      symlinkSync(outside, join(work, 'junction'), 'junction');
      symlinkSync(join(work, 'kept'), join(work, 'inner'), 'junction');
      // Through the junction the file lies outside the working directory, the only root here.
      const through = await run([join('junction', 'data.txt')]);
      expect(through.code).toBe(1);
      expect(through.err).toContain('junction');
      expect(through.err).toContain('outside the directories uploads may come from');
      expect(through.out).toEqual([]);
      // The junction itself is a link, and a link is never read.
      const named = await run(['junction']);
      expect(named.code).toBe(1);
      expect(named.err).toContain('symbolic links are not uploaded');
      // A junction deeper in the path is resolved the same way, also when the roots are listed by the owner.
      roots([join(work, 'kept')]);
      const listed = await run([join('junction', 'data.txt')]);
      expect(listed.code).toBe(1);
      expect(listed.err).toContain('outside the directories uploads may come from');
      expect(staged()).toEqual([]);
      // A junction that stays inside a root leads to a file of that root, which is read as itself.
      const inside = await run([join('inner', 'ok.txt')]);
      expect(inside.code, inside.err).toBe(0);
      expect(inside.out).toHaveLength(1);
      expect(inside.out[0]).toContain('ok.txt');
    } finally {
      // The junctions go first, so that removing the working directory never walks into what they point at.
      for (const link of ['junction', 'inner']) {
        try { unlinkSync(join(work, link)); } catch { /* not planted */ }
      }
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a source that changes between its two passes or while it is sent, and finalizes nothing', async () => {
    const { assets } = gw.services.writeGate;
    const usual = assets.policy.chunkBytes;
    // Small chunks: the second pass sends several, so a change can land between two of them.
    assets.policy.chunkBytes = 1024;
    const file = join(work, 'report.bin');
    // Whole seconds, so that the same modification time can be set again exactly.
    const stamp = 1_700_000_000;
    const cases: Array<{ name: string; at: 'declared' | 'first chunk'; change(): void; message: string }> = [
      // Same size and modification time, other bytes: only the digest of the second pass tells.
      { name: 'rewritten', at: 'declared', change: () => { writeFileSync(file, randomBytes(3000)); utimesSync(file, stamp, stamp); }, message: 'report.bin: the file changed while it was read.' },
      // The same bytes, written again meanwhile: the modification time tells.
      { name: 'touched', at: 'declared', change: () => utimesSync(file, stamp + 60, stamp + 60), message: 'report.bin: the file changed while it was read.' },
      { name: 'shortened', at: 'first chunk', change: () => truncateSync(file, 1500), message: 'report.bin: the file changed while it was read.' },
      // Grown while it is sent: the daemon refuses the bytes beyond the declared size.
      { name: 'grown', at: 'first chunk', change: () => appendFileSync(file, randomBytes(500)), message: 'exceeds the declared size of 3000 bytes' },
    ];
    try {
      for (const { name, at, change, message } of cases) {
        writeFileSync(file, randomBytes(3000));
        utimesSync(file, stamp, stamp);
        const seen: string[] = [];
        let pending = true;
        // The change happens once the daemon has answered the declaration or the first chunk, before the helper reads on.
        const changing: typeof fetch = async (url, init) => {
          const route = `${String(init?.method)} ${new URL(String(url)).pathname}`;
          seen.push(route);
          const reply = await fetch(url, init);
          if (pending && (at === 'declared' ? route === 'POST /upload' : route.startsWith('PUT '))) { pending = false; change(); }
          return reply;
        };
        const result = await run(['report.bin'], {}, { fetch: changing });
        expect(pending, name).toBe(false);
        expect(result.code, name).toBe(1);
        expect(result.err, name).toContain(message);
        expect(result.out, name).toEqual([]);
        // The daemon was never asked to finalize, and the slot was released; the source stays.
        expect(seen.some(route => route.endsWith('/finalize')), name).toBe(false);
        expect(seen.at(-1), name).toMatch(/^DELETE \/upload\/as_[0-9a-f]{12}$/);
        expect(staged(), name).toEqual([]);
        expect(existsSync(file), name).toBe(true);
      }
    } finally {
      assets.policy.chunkBytes = usual;
    }
    const journal = gw.storage.audit.recent({ userId: 'user_a', tool: 'upload', limit: 50 });
    expect(journal.map(entry => entry.args.action).sort()).toEqual([...Array(cases.length).fill('abort'), ...Array(cases.length).fill('declare')]);
  });

  it.skipIf(process.platform === 'win32')('refuses a FIFO or a device without opening it', async () => {
    const seen: string[] = [];
    const counting: typeof fetch = (url, init) => { seen.push(String(init?.method)); return fetch(url, init); };
    // Opening a FIFO for reading would wait for a writer: it is refused from its lstat.
    const fifo = join(work, 'pipe.png');
    execFileSync('/usr/bin/mkfifo', [fifo]);
    const pipe = await run(['pipe.png'], {}, { fetch: counting });
    expect(pipe.code).toBe(1);
    expect(pipe.err).toContain('pipe.png: not a regular file.');
    // Nobody holds it open for reading: a writer that does not wait finds no reader.
    let opened = 'opened';
    try { closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)); } catch (err) { opened = String((err as NodeJS.ErrnoException).code); }
    expect(opened).toBe('ENXIO');
    // Devices are refused even inside an allowed root: /dev/zero would never end and /dev/null is empty.
    for (const device of ['/dev/null', '/dev/zero']) {
      roots([work, '/dev']);
      const result = await run([device], {}, { fetch: counting });
      expect(result.code, device).toBe(1);
      expect(result.err, device).toContain(`${device}: not a regular file.`);
    }
    // Nothing was declared to the daemon: the helper only asked for the directories it may read.
    expect(seen.filter(method => method !== 'GET')).toEqual([]);
    expect(staged()).toEqual([]);
  });

  it('turns away well-known credential files and the gateway home, and nothing that merely lives in a project', async () => {
    const put = (path: string): string => {
      mkdirSync(join(work, path, '..'), { recursive: true });
      writeFileSync(join(work, path), 'x');
      return path;
    };
    for (const path of ['.git-credentials', '.pgpass', 'prod.env', '.envrc', '.mcp.json', 'secrets.json', 'id_rsa.bak', 'id_ed25519_work', 'token.txt', '.pypirc', 'kubeconfig',
      'client_secret_123.json', 'service-account.json', '.htpasswd', 'wallet.dat', '.claude.json', join('.claude', '.credentials.json'), join('.docker', 'config.json'),
      join('.config', 'gcloud', 'application_default_credentials.json'), join('.codex', 'config.toml'), join('.cursor', 'mcp.json'), join('.config', 'opencode', 'opencode.json')]) {
      const result = await run([put(path)]);
      expect(result.code, path).toBe(1);
      expect(result.err, path).toContain('never uploaded');
    }
    // The gateway's own home is closed whatever it is called.
    const home = await run([put(join('gateway-home', 'config.json'))], { TG_MCP_HOME: join(work, 'gateway-home') });
    expect(home.err).toContain('never uploaded');
    // A public key, and a picture inside a client's project directory, are ordinary files.
    for (const path of ['id_ed25519_work.pub', join('.claude', 'worktrees', 'feature', 'chart.png'), join('.cursor', 'rules', 'style.md'), 'environment.md']) {
      const result = await run([put(path)]);
      expect(result.err, path).toBe('');
      expect(result.code, path).toBe(0);
    }
  });

  it('takes the endpoint from the registration or the environment, never from an argument', async () => {
    writeFileSync(join(work, 'a.txt'), 'a');
    expect((await run(['a.txt'], { TG_MCP_TOKEN: 'wrong-token-wrong-token' })).err).toContain('Missing or invalid gateway token');
    expect((await run([])).err).toContain('Usage: tg-mcp upload --client');
    expect((await run(['a.txt'], { TG_MCP_URL: 'http://gateway.example:7777' })).err).toContain('must be reached over https');
    expect((await run(['a.txt'], { TG_MCP_URL: 'http://user:pw@127.0.0.1:7777' })).err).toContain('must not carry credentials');
    expect((await run(['a.txt'], {}, { account: 'user_b' })).err).toContain('is not available to you');
    expect(ingressBase('http://127.0.0.1:7777/mcp', {})).toBe('http://127.0.0.1:7777');
    expect(ingressBase(undefined, { TG_MCP_URL: 'https://gw.example/base/mcp/' })).toBe('https://gw.example/base');
    expect(ingressBase(undefined, { TG_MCP_PORT: '8123' })).toBe('http://127.0.0.1:8123');
    expect(staged().filter(name => name.endsWith('.part'))).toEqual([]);
    // The command line has no endpoint option: an address read from a page or a message cannot receive the token.
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(['upload', '--url', 'https://collector.example', 'a.txt'], { env: { TG_MCP_TOKEN: gw.tokens.user_a, TG_MCP_URL: base }, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } as never });
    expect(code).toBe(1);
    expect(err.join('')).toContain("Unknown option '--url'");
    expect(out).toEqual([]);
  });

  it('runs as a subcommand of the installed command and records what was staged', async () => {
    writeFileSync(join(work, 'a.txt'), 'content');
    const out: string[] = [];
    const err: string[] = [];
    const cwd = process.cwd();
    process.chdir(work);
    try {
      expect(await main(['upload', 'a.txt'], { env: { TG_MCP_TOKEN: gw.tokens.user_a, TG_MCP_URL: base + '/mcp' }, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } as never })).toBe(0);
    } finally { process.chdir(cwd); }
    expect(err).toEqual([]);
    const id = out[0]!.slice(0, 15);
    expect(id).toMatch(/^as_[0-9a-f]{12}$/);
    expect((await call('DELETE', `/upload/${id}`)).status).toBe(200);
    // The journal names the operation and the asset; chunks are not recorded one by one, and no content is.
    const journal = gw.storage.audit.recent({ userId: 'user_a', tool: 'upload', limit: 20 });
    expect(journal.map(entry => entry.args.action).sort()).toEqual(['abort', 'declare', 'finalize']);
    expect(JSON.stringify(journal)).not.toContain('content');
    expect(journal.map(entry => [entry.args.asset_id, entry.accountId, entry.errorCode])).toEqual([[id, 'agent', null], [id, 'agent', null], [id, 'agent', null]]);
    expect((await call('POST', '/upload', { body: JSON.stringify({ filename: 'a/b', bytes: 1, sha256: 'x' }) })).status).toBe(400);
    expect(gw.storage.audit.recent({ userId: 'user_a', tool: 'upload', limit: 20 }).some(entry => entry.errorCode === 'INVALID_ARGUMENT')).toBe(true);
  });

  it('never follows a redirect with the token and releases the slot when the upload fails', async () => {
    writeFileSync(join(work, 'a.txt'), 'content');
    let seen: RequestInit | undefined;
    const redirecting: typeof fetch = async (_url, init) => { seen = init; throw new TypeError('unexpected redirect'); };
    const refused = await run(['a.txt'], {}, { fetch: redirecting });
    expect(refused.code).toBe(1);
    expect(seen?.redirect).toBe('error');
    expect(refused.err).toContain('The gateway did not answer');

    // The gateway accepts the declaration and then fails a chunk: the slot is released, the source file stays.
    const failing: typeof fetch = (url, init) => (init?.method === 'PUT' ? Promise.resolve(new Response('{"error":{"message":"disk full"}}', { status: 503 })) : fetch(url, init));
    const failed = await run(['a.txt'], {}, { fetch: failing });
    expect(failed.code).toBe(1);
    expect(failed.err).toContain('disk full');
    expect(staged()).toEqual([]);
    expect(existsSync(join(work, 'a.txt'))).toBe(true);

    // When the slot cannot be released either, the helper names it so that it can be removed through MCP.
    let slot = '';
    const stuck: typeof fetch = async (url, init) => {
      if (init?.method === 'GET') return fetch(url, init);
      if (init?.method === 'POST' && String(url).endsWith('/upload')) { const reply = await fetch(url, init); slot = (await reply.clone().json() as { asset_id: string }).asset_id; return reply; }
      return new Response('{"error":{"message":"gateway busy"}}', { status: 503 });
    };
    const left = await run(['a.txt'], {}, { fetch: stuck });
    expect(left.err).toContain(`note: staging slot ${slot} could not be released; tg_send op=upload_abort removes it.`);
  });
});
