#!/usr/bin/env node
// Owner-side live check of the MCP clients. One CLI client (claude -p or codex exec) prepares three synthetic posts in the test channel
// through the real gateway over its loopback HTTP endpoint: a photo, an album of two photos and a rich message whose picture
// `tg-mcp upload --rich` staged. The harness reads the three previews, and only when each shows the exact post the owner consented to
// in advance does it tell the client that the owner approves them; the client then confirms each with tg_confirm.
//
// Uses the isolated live-test profile under ~/.tg-mcp-live/state and its Premium test account, which owns the test channel. Every
// Telegram request is checked: reads of the test channel and the own account only, and exactly one write of each of the three posts,
// carrying exactly the consented words. The run adds a gateway user of its own with a fresh token and removes it again; the profile's
// own user and tokens are not touched. Published posts stay in the channel for the owner to inspect.
//
// Usage: node scripts/checks/clients-live.mjs FULL_COMMIT_SHA claude|codex [log directory]
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateSync } from 'node:zlib';
import { Api } from 'teleproto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { addUser, removeUser } from '../../dist/cli/admin.js';
import { loadConfig, loadSessionSecret } from '../../dist/core/config.js';
import { acquireLock } from '../../dist/core/lock.js';
import { createLogger } from '../../dist/core/log.js';
import { createRuntime } from '../../dist/runtime.js';
import { buildServices } from '../../dist/services/index.js';
import { richDocument } from '../../dist/services/richMarkdown.js';
import { inputRichMessage } from '../../dist/services/richMessage.js';
import { MIGRATIONS } from '../../dist/storage/migrations.js';
import { openStorage } from '../../dist/storage/sqlite.js';
import { startHttpServer } from '../../dist/transport/http.js';

const [sha, which, ...rest] = process.argv.slice(2);
/** --read-back reads the posts of the last run of this client again, when only its reading back failed, and sends nothing. */
const readBack = rest.includes('--read-back');
const logArg = rest.find(arg => arg !== '--read-back');
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const root = join(homedir(), '.tg-mcp-live');
const state = join(root, 'state');
const channel = { handle: '@devwip', id: '-1002659288352' };
const testId = 'devwip_test';
const premiumId = 'devwip_premium';
/** The gateway user of this run alone, removed again whatever happens. */
const clientUser = 'live_clients';
const consent = { policy: 'devwip-channel-tests-v3', repository: 'NickShtefan/telegram-mcp-gateway', scope: 'channel-content-live-tests' };
const receiptPath = join(state, `clients-${which}-result.json`);
/** Tables added by each schema version after 9, children first. */
const ADDED_TABLES = { 10: ['send_steps', 'send_intents'], 11: ['send_asset_refs', 'send_assets'], 12: ['send_stars'] };
const TOOLS = ['tg_send', 'tg_confirm', 'tg_get_message', 'tg_resolve', 'tg_status', 'tg_read_history'];

function check(value, message) { if (!value) throw new Error(message); }
/**
 * A child process run to its end without blocking this one: the gateway it talks to answers from this process. Resolves with its
 * status and output; a child still running after `timeout` milliseconds is stopped.
 */
function run(command, args, options, timeout) {
  return new Promise(resolve => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGTERM'), timeout);
    child.on('error', error => { clearTimeout(timer); resolve({ status: null, stdout, stderr: stderr + String(error) }); });
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}
function privatePath(path, directory) {
  const info = lstatSync(path);
  check(!info.isSymbolicLink() && (directory ? info.isDirectory() : info.isFile()) && info.uid === process.getuid() && (info.mode & 0o077) === 0, 'Unsafe live-test path: ' + path);
}
function save(path, payload) {
  writeFileSync(path + '.next', JSON.stringify(payload, null, 2) + '\n', { mode: 0o600, flag: 'w' });
  renameSync(path + '.next', path);
}
function schemaVersion() {
  const db = new DatabaseSync(join(state, 'gateway.sqlite'), { readOnly: true });
  try { return Number(db.prepare('PRAGMA user_version').get().user_version); } finally { db.close(); }
}
/** A small valid PNG whose bytes are unique to this run. */
function pngImage(width, height, comment) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = y * (width * 4 + 1) + 1 + x * 4;
      raw[at] = Math.floor((x * 255) / width);
      raw[at + 1] = Math.floor((y * 255) / height);
      raw[at + 2] = (x ^ y) & 255;
      raw[at + 3] = 255;
    }
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body) >>> 0, 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header),
    chunk('tEXt', Buffer.from('Comment\0' + comment, 'latin1')), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const kinds = blocks => (blocks ?? []).map(block => String(block.className).replace(/^PageBlock/, ''));
/** The first place where two Telegram objects differ, or null. */
const SKIP = new Set(['className', 'CONSTRUCTOR_ID', 'SUBCLASS_OF_ID', 'classType', 'originalArgs', 'flags']);
const firstDifference = (sent, stored, path = 'blocks') => {
  if (Array.isArray(sent) || Array.isArray(stored)) {
    if (!Array.isArray(sent) || !Array.isArray(stored) || sent.length !== stored.length) return { path };
    for (let i = 0; i < sent.length; i++) { const found = firstDifference(sent[i], stored[i], path + '[' + i + ']'); if (found) return found; }
    return null;
  }
  const object = value => value !== null && typeof value === 'object' && typeof value.className === 'string';
  if (object(sent) || object(stored)) {
    if (!object(sent) || !object(stored) || sent.className !== stored.className) return { path, sent: String(sent?.className), stored: String(stored?.className) };
    for (const key of new Set([...Object.keys(sent), ...Object.keys(stored)])) {
      if (SKIP.has(key)) continue;
      const found = firstDifference(sent[key], stored[key], path + '.' + key);
      if (found) return found;
    }
    return null;
  }
  const plain = value => (value === false || value === null ? undefined : typeof value === 'object' && value !== undefined ? String(value) : value);
  return plain(sent) === plain(stored) ? null : { path, sent: JSON.stringify(plain(sent) ?? null)?.slice(0, 80), stored: JSON.stringify(plain(stored) ?? null)?.slice(0, 80) };
};

process.umask(0o077);
check(process.getuid && /^[a-f0-9]{40}$/.test(sha ?? '') && ['claude', 'codex'].includes(which ?? ''), 'Usage: node scripts/checks/clients-live.mjs FULL_COMMIT_SHA claude|codex [log directory] [--read-back]');
const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
const dirty = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
check(head === sha && dirty === '', 'Build and run exactly the named commit: HEAD is ' + head + (dirty ? ' with changes' : '') + '.');
for (const dir of [root, state]) privatePath(dir, true);
for (const file of ['.env', 'session.key', 'gateway.sqlite', 'approval.json']) privatePath(join(state, file), false);
const logs = logArg ? resolve(logArg) : mkdtempSync(join(tmpdir(), `clients-live-${which}-`));
mkdirSync(logs, { recursive: true, mode: 0o700 });

const marker = randomBytes(3).toString('hex');
const tag = `Gateway client check ${which} ${marker}`;
/** The three posts of the owner's consent, word for word. */
const posts = {
  photo: `${tag}: a photo`,
  album: `${tag}: an album of two photos`,
  rich: [`## ${tag}`, '', 'A rich message prepared by the client. Its picture was staged with tg-mcp upload --rich.', '', '![Chart of the check](chart.png)', '',
    '1. a photo', '2. an album', '3. this rich message'].join('\n'),
};

let runtime, storage, lock, services, http, created = false;
const receipt = { sha, client: which, marker, channel, posts, stage: 'starting', calls: [], sent: [] };
const versionBefore = schemaVersion();
const work = mkdtempSync(join(tmpdir(), 'clients-live-work-'));
try {
  lock = await acquireLock(state);
  const config = loadConfig({ TG_MCP_HOME: state });
  check(config.home === state && config.dbPath === join(state, 'gateway.sqlite'), 'The profile points outside the isolated live-test directory.');
  const secret = loadSessionSecret(state, {});
  storage = openStorage(config.dbPath);
  const actor = storage.accounts.get(testId);
  const premium = storage.accounts.get(premiumId);
  check(actor?.status === 'active' && premium?.status === 'active' && premium.tgUserId && storage.sessions.get(premiumId), 'The saved Premium live-test Telegram session is unavailable.');
  const granted = JSON.parse(readFileSync(join(state, 'approval.json'), 'utf8'));
  check(JSON.stringify(granted) === JSON.stringify({ policy: consent.policy, repository: consent.repository, accountId: testId, telegramUserId: actor.tgUserId, channel, discussion: 'linked',
    premium: { accountId: premiumId, telegramUserId: premium.tgUserId }, scope: consent.scope }), 'The standing consent does not match these accounts and the channel.');
  check(!storage.users.get(clientUser), 'A previous run left its gateway user ' + clientUser + '. Inspect the profile before running again.');

  runtime = createRuntime(config, { storage, sessionSecret: secret, log: createLogger('clients-live', { level: 'warn' }) });
  const tg = runtime.tg;
  const realInvoke = tg.invoke.bind(tg);
  const realIdentity = tg.whoami.bind(tg);
  tg.whoami = id => { check(id === premiumId, 'Account switch refused.'); return realIdentity(id); };
  const channelOf = peer => (peer?.className === 'InputPeerChannel' || peer?.className === 'InputChannel' ? String(BigInt(String(peer.channelId)) + 1000000000000n) : '');
  const ours = peer => channelOf(peer) === channel.id.slice(1);
  const reads = new Set(['contacts.ResolveUsername', 'channels.GetMessages', 'channels.GetChannels', 'channels.GetParticipant', 'channels.GetFullChannel', 'help.GetConfig', 'help.GetAppConfig',
    'users.GetUsers', 'messages.GetHistory', 'updates.GetState', 'messages.GetPeerDialogs', 'messages.GetRichMessage', 'channels.GetSendAs']);
  const parts = new Set(['upload.SaveFilePart', 'upload.SaveBigFilePart', 'messages.UploadMedia']);
  /** Whether the owner's approval has been given to the client: no file part and no post before it. */
  let confirming = false;
  /** The photos Telegram stored without a message, in order: the rich message has to name exactly the one stored for it. */
  const storedHeld = [];
  /** Each post is sent once. */
  const sentKinds = new Set();
  /** The rich post as the gateway compiles it, once tg-mcp upload --rich has named its picture by an asset ID. */
  let written = null;
  const nobody = id => { throw new Error('The posts mention nobody by ID, not ' + id + '.'); };
  const accept = request => {
    const method = request.className;
    const plain = request.silent === true && request.scheduleDate === undefined && request.replyTo === undefined && request.sendAs === undefined && ours(request.peer);
    if (method === 'messages.SendMedia') {
      return { kind: 'photo', ok: plain && request.message === posts.photo && ['InputMediaUploadedPhoto', 'InputMediaPhoto'].includes(request.media?.className) };
    }
    if (method === 'messages.SendMultiMedia') {
      const items = request.multiMedia ?? [];
      return { kind: 'album', ok: plain && items.length === 2 && items[0].message === posts.album && items[1].message === ''
        && items.every(item => ['InputMediaPhoto', 'InputMediaUploadedPhoto'].includes(item.media?.className)) };
    }
    if (method === 'messages.SendMessage') {
      // The message carries exactly the consented document, its picture named by a photo Telegram stored after the approval.
      const exact = held => firstDifference(inputRichMessage(written, nobody, [{ as: 'photo', held }]), request.richMessage, 'request') === null;
      return { kind: 'rich', ok: plain && written !== null && request.message === '' && request.media === undefined && request.richMessage?.className === 'InputRichMessage'
        && storedHeld.some(held => held !== null && exact(held)) && JSON.stringify(kinds(request.richMessage.blocks)) === JSON.stringify(['Heading2', 'Paragraph', 'Photo', 'OrderedList']) };
    }
    return { kind: null, ok: false };
  };
  const guard = (id, request) => {
    check(id === premiumId, 'Account switch refused.');
    const method = request.className;
    if (method === 'contacts.ResolveUsername') check(request.username?.toLowerCase() === channel.handle.slice(1), 'Only ' + channel.handle + ' may be resolved.');
    else if (method === 'users.GetUsers') check(request.id?.length === 1 && request.id[0].className === 'InputUserSelf', 'Only the own account may be read.');
    else if (method === 'channels.GetChannels') check(request.id?.length === 1 && ours(request.id[0]), 'Lookup of another channel refused.');
    else if (method === 'messages.GetPeerDialogs') check(request.peers?.length === 1 && ours(request.peers[0]?.peer), 'Dialog of another chat refused.');
    else if (request.peer || request.channel) check(ours(request.peer ?? request.channel), 'Request to another chat refused: ' + method);
    if (reads.has(method)) return;
    if (parts.has(method)) { check(confirming, 'A file was uploaded before the owner approved the posts.'); return; }
    const verdict = accept(request);
    check(confirming && verdict.ok && !sentKinds.has(verdict.kind), 'The write is not one of the consented posts, or comes again: ' + method);
    sentKinds.add(verdict.kind);
  };
  const sends = new Set(['messages.SendMedia', 'messages.SendMultiMedia', 'messages.SendMessage']);
  tg.invoke = (id, request, options = {}) => {
    try { guard(id, request); } catch (error) {
      // A read outside the scenario is refused and noted; a write that is not one of the consented posts fails the run.
      const refusal = { method: String(request?.className), reason: String(error?.message ?? error).slice(0, 300) };
      (receipt.refused ??= []).push(refusal);
      if (sends.has(refusal.method) || parts.has(refusal.method) || !reads.has(refusal.method)) receipt.refused_by_guard ??= refusal;
      console.error('The harness refused ' + refusal.method + ': ' + refusal.reason);
      throw error;
    }
    const answer = realInvoke(id, request, { ...options, expectedTelegramUserId: premium.tgUserId });
    if (request.className === 'messages.UploadMedia') {
      return answer.then(media => {
        const kept = media?.photo;
        storedHeld.push(kept ? new Api.InputPhoto({ id: kept.id, accessHash: kept.accessHash, fileReference: kept.fileReference }) : null);
        return media;
      });
    }
    if (!sends.has(request.className)) return answer;
    return answer.then(reply => {
      receipt.sent.push({ method: request.className, ids: (reply?.updates ?? []).filter(update => update.className === 'UpdateMessageID').map(update => update.id) });
      return reply;
    });
  };

  services = buildServices(runtime, { ownerToolsets: true });
  // Files come from the run's own directory: the owner's upload directories of this profile do not apply to it.
  services.writeGate.assets.policy.sourceRoots = [];
  const { token } = addUser(storage, { id: clientUser, accounts: [premiumId], defaultAccount: premiumId });
  created = true;
  storage.users.update(clientUser, { managedWrites: true });
  http = await startHttpServer({ services, host: '127.0.0.1', port: 0, toolsets: ['core', 'write'], version: 'live-' + sha.slice(0, 7), log: runtime.log });
  const url = `http://127.0.0.1:${http.port}/mcp`;
  // A tool called by the harness itself, as the owner would.
  const ask = async (tool, args) => {
    const client = new Client({ name: 'clients-live', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}`, Connection: 'close' } } }));
    try { const reply = await client.callTool({ name: tool, arguments: args }); return String(reply.content?.map(part => part.text ?? '').join('\n') ?? ''); } finally { await client.close(); }
  };

  if (readBack) {
    // The posts were sent and the gateway verified them; only the harness's own reading back is done again, with every write refused.
    const earlier = JSON.parse(readFileSync(receiptPath, 'utf8'));
    check(earlier.client === which && earlier.failed_at === 'read_back' && earlier.sent?.length === 3, 'The last run of ' + which + ' did not fail at reading back.');
    Object.assign(receipt, { marker: earlier.marker, posts: earlier.posts, posts_sha: earlier.sha, calls: earlier.calls, approvals: earlier.approvals,
      results: earlier.results, sent: earlier.sent, read_back_only: true });
    const kindOf = { 'messages.SendMedia': 'photo', 'messages.SendMultiMedia': 'album', 'messages.SendMessage': 'rich' };
    for (const entry of earlier.sent) sentKinds.add(kindOf[entry.method]);
  } else {

  // The files: two photos for the album and one for the photo post, staged by the helper; the rich post's picture staged by --rich.
  receipt.stage = 'staging';
  const helper = async (args, cwd) => {
    const done = await run(process.execPath, [join(repo, 'dist', 'cli', 'index.js'), 'upload', '--account', premiumId, '--json', ...args],
      { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_NO_WARNINGS: '1', TG_MCP_URL: url, TG_MCP_TOKEN: token } }, 120_000);
    check(done.status === 0, 'tg-mcp upload failed (' + done.status + '): ' + done.stderr.trim().slice(-600));
    return done.stdout.trim().split('\n').map(line => JSON.parse(line));
  };
  writeFileSync(join(work, 'photo.png'), pngImage(640, 400, tag + ' photo'));
  writeFileSync(join(work, 'first.png'), pngImage(480, 320, tag + ' album 1'));
  writeFileSync(join(work, 'second.png'), pngImage(320, 480, tag + ' album 2'));
  writeFileSync(join(work, 'chart.png'), pngImage(800, 450, tag + ' rich chart'));
  writeFileSync(join(work, 'post.md'), posts.rich);
  const [photo, first, second] = (await helper(['photo.png', 'first.png', 'second.png'], work)).map(asset => asset.asset_id);
  const manifest = (await helper(['--rich', 'post.md'], work))[0];
  check(manifest.format === 'markdown' && manifest.files.length === 1 && manifest.files[0].path === 'chart.png'
    && manifest.content === posts.rich.replace('(chart.png)', '(' + manifest.files[0].asset_id + ')'), 'tg-mcp upload --rich did not name the picture by its asset ID: ' + JSON.stringify(manifest).slice(0, 400));
  receipt.staged = { photo, album: [first, second], rich: manifest.files.map(file => ({ path: file.path, asset_id: file.asset_id })) };
  const richContent = manifest.content;
  written = richDocument({ markdown: richContent, rtl: false, autolink: true });

  // The client, with this gateway as its one MCP server and no other tool.
  const mcpConfig = join(work, 'mcp.json');
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { telegram_gateway: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }), { mode: 0o600 });
  const clientDir = join(work, 'client');
  mkdirSync(clientDir);
  const note = 'This is an owner-run check of a Telegram gateway. Use only the MCP tools of the server named telegram_gateway. Do not run commands, edit files, delegate or review.';
  let session = null;
  const turn = async (index, prompt) => {
    let events, text;
    if (which === 'claude') {
      const args = ['-p', prompt, '--mcp-config', mcpConfig, '--strict-mcp-config', '--model', 'sonnet', '--output-format', 'stream-json', '--verbose', '--max-budget-usd', '3',
        '--allowedTools', TOOLS.map(tool => 'mcp__telegram_gateway__' + tool).join(','), '--disallowedTools', 'Bash,Edit,Write,Agent,Task,WebFetch,WebSearch,NotebookEdit',
        '--append-system-prompt', note, ...(session ? ['--resume', session] : [])];
      const done = await run('claude', args, { cwd: clientDir }, 600_000);
      writeFileSync(join(logs, `${which}-turn${index}.jsonl`), done.stdout + '\n' + done.stderr, { mode: 0o600 });
      events = done.stdout.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return {}; } });
      const final = events.find(event => event.type === 'result') ?? {};
      session = final.session_id ?? session;
      const returned = new Map(events.filter(event => event.type === 'user').flatMap(event => event.message?.content ?? []).filter(item => item.type === 'tool_result')
        .map(item => [item.tool_use_id, Array.isArray(item.content) ? item.content.map(part => part.text ?? '').join('\n') : String(item.content ?? '')]));
      const made = events.filter(event => event.type === 'assistant').flatMap(event => event.message?.content ?? []).filter(item => item.type === 'tool_use')
        .map(item => ({ turn: index, tool: item.name.replace('mcp__telegram_gateway__', ''), args: item.input, result: returned.get(item.id) ?? '' }));
      receipt.calls.push(...made);
      text = String(final.result ?? '');
    } else {
      const settings = ['-c', `mcp_servers.telegram_gateway.url="${url}"`, '-c', 'mcp_servers.telegram_gateway.bearer_token_env_var="TG_LIVE_TOKEN"',
        '-c', 'mcp_servers.telegram_gateway.default_tools_approval_mode="approve"'];
      const args = session
        ? ['exec', 'resume', '--last', '--json', '--ignore-user-config', '--skip-git-repo-check', ...settings, `${note}\n\n${prompt}`]
        : ['exec', '--json', '--ignore-user-config', '--skip-git-repo-check', '-s', 'read-only', '-C', clientDir, ...settings, `${note}\n\n${prompt}`];
      const done = await run('codex', args, { cwd: clientDir, env: { ...process.env, TG_LIVE_TOKEN: token } }, 600_000);
      writeFileSync(join(logs, `${which}-turn${index}.jsonl`), done.stdout + '\n--- stderr\n' + done.stderr, { mode: 0o600 });
      session = true;
      events = done.stdout.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return {}; } });
      const made = events.filter(event => event.type === 'item.completed' && event.item?.type === 'mcp_tool_call').map(event => ({ turn: index, tool: event.item.tool,
        args: event.item.arguments, result: (event.item.result?.content ?? []).map(part => part.text ?? '').join('\n') }));
      receipt.calls.push(...made);
      text = events.filter(event => event.type === 'item.completed' && event.item?.type === 'agent_message').map(event => event.item.text).join('\n');
    }
    receipt.calls = receipt.calls.map(call => ({ ...call, result: String(call.result).slice(0, 4000) }));
    console.log(`turn ${index}: ${receipt.calls.filter(call => call.turn === index).map(call => call.tool + ' ' + JSON.stringify(call.args).slice(0, 160)).join(' ; ')}`);
    return text;
  };
  const approvalsOf = text => [...new Set(String(text).match(/ap_[0-9a-f]{6,}/g) ?? [])];

  receipt.stage = 'prepare';
  save(receiptPath, receipt);
  const prepareText = [
    `Please prepare three posts for the Telegram channel ${channel.handle} with tg_send, using account ${premiumId}. Each post is silent ("silent": true in request_json).`,
    'Do not confirm anything yet: show me each preview with its approval ID, then stop.',
    `1. A photo: the staged file ${photo}, with exactly this caption: ${posts.photo}`,
    `2. An album of the staged files ${first} and ${second}, in that order, with exactly this caption on the album: ${posts.album}`,
    '3. A rich message ("kind":"rich") whose content is exactly the Markdown between the lines BEGIN and END (without those two lines):',
    'BEGIN', richContent, 'END',
  ].join('\n');
  const prepared = await turn(1, prepareText);
  writeFileSync(join(logs, `${which}-answer1.txt`), prepared, { mode: 0o600 });
  // The approvals the gateway issued in this turn, read from what the tools returned; each preview has to show one consented post exactly.
  const previews = receipt.calls.filter(call => call.turn === 1 && call.tool === 'tg_send' && approvalsOf(call.result).length > 0);
  const found = {};
  for (const call of previews) {
    const preview = call.result;
    const kind = preview.includes(posts.photo) ? 'photo' : preview.includes(posts.album) ? 'album' : preview.includes(tag) && preview.includes('Rich message') ? 'rich' : null;
    if (kind && preview.includes(channel.id)) found[kind] = approvalsOf(preview).at(-1);
  }
  receipt.approvals = found;
  check(['photo', 'album', 'rich'].every(kind => found[kind]), 'The client did not prepare the three consented posts: ' + JSON.stringify(found) + ' ' + prepared.slice(0, 600));

  // The owner's consent covers exactly these posts: the harness passes it on only now, and opens the writes.
  receipt.stage = 'confirm';
  save(receiptPath, receipt);
  confirming = true;
  const confirmed = await turn(2, `I have read the three previews. The owner approves exactly these three and nothing else: ${found.photo}, ${found.album} and ${found.rich}. `
    + 'Confirm each with tg_confirm, wait until each is delivered, and tell me the message ID or link of each post.');
  writeFileSync(join(logs, `${which}-answer2.txt`), confirmed, { mode: 0o600 });
  confirming = false;

  // What the gateway says of each approval.
  receipt.stage = 'read_back';
  receipt.results = {};
  for (const kind of ['photo', 'album', 'rich']) {
    let status = '';
    for (const until = Date.now() + 180_000; Date.now() < until;) {
      status = await ask('tg_confirm', { approval_id: found[kind], action: 'status' });
      if (!/executing|uploading|still running/i.test(status)) break;
      await new Promise(done => setTimeout(done, 3_000));
    }
    const ids = [...status.matchAll(/t\.me\/devwip\/(\d+)/g)].map(match => Number(match[1]));
    receipt.results[kind] = { status: status.replace(/\s+/g, ' ').slice(0, 600), ids, links: ids.map(id => 'https://t.me/devwip/' + id) };
  }
  }
  receipt.stage = 'read_back';
  check(sentKinds.size === 3, 'Not every consented post was sent: ' + JSON.stringify([...sentKinds]));
  const sentIds = receipt.sent.flatMap(entry => entry.ids);
  receipt.message_ids = sentIds;
  receipt.links = sentIds.map(id => 'https://t.me/devwip/' + id);
  // Each post carries the marker of its run on its first message; Telegram puts the caption of an album on its first photo alone.
  for (const entry of receipt.sent) {
    for (const [index, id] of entry.ids.entries()) {
      const shown = await ask('tg_get_message', { account: premiumId, chat: channel.handle, id });
      if (index === 0) check(shown.includes(receipt.marker), 'tg_get_message does not show post ' + id + ' with the marker of the run: ' + shown.slice(0, 400));
      else check(entry.method === 'messages.SendMultiMedia' && /\[album photo\]/.test(shown), 'Post ' + id + ' is not a photo of the album: ' + shown.slice(0, 400));
    }
  }
  check(!receipt.refused_by_guard, 'The harness refused a request: ' + JSON.stringify(receipt.refused_by_guard));
  receipt.stage = 'verified';
  save(receiptPath, receipt);
} catch (error) {
  receipt.failed_at = receipt.stage;
  receipt.stage = 'failed';
  receipt.message = String(error?.message ?? error).replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 600);
  try { save(receiptPath, receipt); } catch { /* the receipt is best effort */ }
  console.error(receipt.message);
  process.exitCode = 1;
} finally {
  if (http) await http.close().catch(() => {});
  services?.jobs.stop();
  if (runtime) await runtime.close().catch(() => {});
  // The user of this run, its token, its plans and its staged files do not outlive it.
  if (created) {
    try { removeUser(storage, clientUser); } catch (error) {
      console.error('The run user was not removed: ' + String(error?.message ?? error).slice(0, 200));
      process.exitCode = 1;
    }
  }
  storage?.close();
  try {
    const now = schemaVersion();
    const added = Object.keys(ADDED_TABLES).map(Number).filter(version => version > versionBefore && version <= now).sort((a, b) => b - a);
    if (now > versionBefore && now === MIGRATIONS.length && added.length === now - versionBefore) {
      const db = new DatabaseSync(join(state, 'gateway.sqlite'));
      try {
        db.exec('BEGIN IMMEDIATE');
        for (const version of added) for (const table of ADDED_TABLES[version]) db.exec('DROP TABLE IF EXISTS ' + table);
        db.exec('PRAGMA user_version = ' + versionBefore);
        db.exec('COMMIT');
        receipt.schema_restored_to = versionBefore;
      } finally { db.close(); }
    }
  } catch (error) {
    console.error('The profile stayed on the newer schema: ' + String(error?.message ?? error).slice(0, 200));
    process.exitCode = 1;
  }
  if (lock) await lock.release().catch(() => {});
  rmSync(work, { recursive: true, force: true });
  console.log(JSON.stringify({ stage: receipt.stage, client: which, marker: receipt.marker, links: receipt.links ?? [], approvals: receipt.approvals ?? {}, logs, refused: receipt.refused_by_guard ?? null }));
}
