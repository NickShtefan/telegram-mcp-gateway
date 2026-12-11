#!/usr/bin/env node
// Owner-side live check of the MCP clients. One CLI client (claude -p or codex exec) prepares three synthetic posts in the test channel
// through the real gateway over its loopback HTTP endpoint: a photo, an album of two photos and a rich message whose picture
// `tg-mcp upload --rich` staged. The harness reads the three approved plans from the gateway's store, and only when each is exactly a
// post the owner consented to in advance does it tell the client that the owner approves them; the client then confirms each.
//
// Uses the isolated live-test profile under ~/.tg-mcp-live/state and its Premium test account, which owns the test channel. Every
// Telegram request is checked: reads of the test channel and the own account only, no file part before the approval, the bytes of
// each uploaded file, and exactly one send of each of the three posts with exactly the consented words, files and options. The client
// gets the gateway as its only MCP server, the gateway tools of the current step as its only tools, and no shell, file or web tool;
// a call of anything else fails the run. The run adds a gateway user of its own with a fresh token and removes it again, with its
// plans and staged files, also when the run is stopped or the gateway exits on a hung call. Published posts stay in the channel.
//
// Usage: node scripts/checks/clients-live.mjs FULL_COMMIT_SHA claude|codex [--logs DIR] [--prepare-only | --read-back | --cleanup]
//   --prepare-only  the client prepares the three posts and the plans are checked; the approval is never passed on, nothing is sent.
//   --read-back     reads the posts of this client's last run again, when only that reading failed; sends nothing.
//   --cleanup       removes what a run that was killed left: its gateway user, its staged files, and the newer schema.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateSync } from 'node:zlib';
import { Api } from 'teleproto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const USAGE = 'Usage: node scripts/checks/clients-live.mjs FULL_COMMIT_SHA claude|codex [--logs DIR] [--prepare-only | --read-back | --cleanup]';
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const root = join(homedir(), '.tg-mcp-live');
const state = join(root, 'state');
const channel = { handle: '@devwip', id: '-1002659288352' };
const testId = 'devwip_test';
const premiumId = 'devwip_premium';
/** The gateway user of this run alone, removed again whatever happens. */
const clientUser = 'live_clients';
const consent = { policy: 'devwip-channel-tests-v3', repository: 'NickShtefan/telegram-mcp-gateway', scope: 'channel-content-live-tests' };
/** Tables added by each schema version after 9, children first. */
const ADDED_TABLES = { 10: ['send_steps', 'send_intents'], 11: ['send_asset_refs', 'send_assets'], 12: ['send_stars'] };
/** The gateway tools the client has in each step: it prepares in the first and confirms in the second. */
const TURN_TOOLS = { 1: ['tg_send', 'tg_status', 'tg_resolve'], 2: ['tg_confirm', 'tg_status', 'tg_get_message'] };
/** Features of codex that give it tools beyond the MCP server: none of them is on in the run. */
const CODEX_OFF = ['shell_tool', 'unified_exec', 'apps', 'plugins', 'memories', 'multi_agent', 'browser_use', 'browser_use_external', 'computer_use', 'image_generation',
  'in_app_browser', 'hooks', 'view_image', 'skill_search', 'tool_suggest', 'remote_plugin', 'worktrees', 'sleep_tool', 'goals'];
/** The most output a client may write in one step before it is stopped. */
const OUTPUT_MAX = 16 * 1024 * 1024;
/** Final states of a plan. */
const SETTLED = new Set(['not_sent', 'acknowledged_unverified', 'verified', 'scheduled_verified', 'partial', 'unknown', 'rejected', 'expired', 'cancelled']);

function check(value, message) { if (!value) throw new Error(message); }
/** A short JSON excerpt of any value, also of none. */
const excerpt = (value, size) => String(JSON.stringify(value) ?? '').slice(0, size);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
/** JSON with the keys of every object in order: a plan read back from the store may order its keys otherwise. */
const canonical = value => JSON.stringify(value, (key, inner) => (inner && typeof inner === 'object' && !Array.isArray(inner)
  ? Object.fromEntries(Object.keys(inner).sort().map(name => [name, inner[name]])) : inner));
const empty = value => value === undefined || value === null || value === false || (Array.isArray(value) && value.length === 0);
/** Fields of a Telegram object that describe it rather than carry a value. */
const META = key => key === 'originalArgs' || key === 'className' || key === 'CONSTRUCTOR_ID' || key === 'SUBCLASS_OF_ID' || key === 'classType' || key.startsWith('flags');
/** Every field of a Telegram request outside `allowed` is unset: no entities, spoiler, timer, effect, schedule, reply or other option. */
const only = (object, allowed) => object !== null && typeof object === 'object'
  && Object.keys(object).every(key => META(key) || allowed.includes(key) || typeof object[key] === 'function' || empty(object[key]));

// ---------- arguments ----------
const [sha, which, ...rest] = process.argv.slice(2);
const options = { logs: null, mode: 'publish' };
for (let index = 0; index < rest.length; index++) {
  const arg = rest[index];
  if (arg === '--logs' && options.logs === null && rest[index + 1] !== undefined && !rest[index + 1].startsWith('-')) { options.logs = rest[++index]; continue; }
  const mode = { '--prepare-only': 'prepare', '--read-back': 'read_back', '--cleanup': 'cleanup' }[arg];
  check(mode && options.mode === 'publish', USAGE + '\nNot understood: ' + arg);
  options.mode = mode;
}
check(process.getuid && /^[a-f0-9]{40}$/.test(sha ?? '') && ['claude', 'codex'].includes(which ?? ''), USAGE);
/** A publishing run and its read-back share one receipt; a run that only prepares, or cleans, writes its own and leaves that one alone. */
const receiptOf = mode => join(state, `clients-${which}-${{ publish: 'result', read_back: 'result', prepare: 'prepare', cleanup: 'cleanup' }[mode]}.json`);
const receiptPath = receiptOf(options.mode);

// ---------- children ----------
const children = new Set();
function killGroup(child, signal) { try { process.kill(-child.pid, signal); } catch { /* the group is gone */ } }
/**
 * A child process run to its end without blocking this one: the gateway it talks to answers from this process. It runs in a process
 * group of its own, so a timeout, too much output or the end of the run stops it and everything it started.
 */
function run(command, args, spawnOptions, timeout) {
  return new Promise(done => {
    const child = spawn(command, args, { ...spawnOptions, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let stdout = '';
    let stderr = '';
    let size = 0;
    let stopped = null;
    let settled = false;
    const stop = reason => {
      if (stopped) return;
      stopped = reason;
      killGroup(child, 'SIGTERM');
      setTimeout(() => killGroup(child, 'SIGKILL'), 5_000);
    };
    const take = into => chunk => {
      size += chunk.length;
      if (size > OUTPUT_MAX) return stop('too much output');
      if (into === 'out') stdout += chunk; else stderr += chunk;
    };
    child.stdout.setEncoding('utf8').on('data', take('out'));
    child.stderr.setEncoding('utf8').on('data', take('err'));
    const timer = setTimeout(() => stop('timeout'), timeout);
    const finish = status => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      children.delete(child);
      killGroup(child, 'SIGKILL');
      done({ status, stdout, stderr, stopped });
    };
    child.on('error', error => { stderr += String(error); finish(null); });
    // The streams normally close right after the exit; a process the child left behind holding them does not keep the run waiting.
    child.on('exit', status => setTimeout(() => finish(status), 2_000));
    child.on('close', status => finish(status));
  });
}

// ---------- files of the profile ----------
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
/** Puts the profile back on the schema it had before the run: the tables the candidate added are dropped. Returns the version, or null. */
function restoreSchema(before) {
  const now = schemaVersion();
  const added = Object.keys(ADDED_TABLES).map(Number).filter(version => version > before && version <= now).sort((a, b) => b - a);
  if (!(now > before && now === MIGRATIONS.length && added.length === now - before)) return now === before ? before : null;
  const db = new DatabaseSync(join(state, 'gateway.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
    for (const version of added) for (const table of ADDED_TABLES[version]) db.exec('DROP TABLE IF EXISTS ' + table);
    db.exec('PRAGMA user_version = ' + before);
    db.exec('COMMIT');
    return before;
  } finally { db.close(); }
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

// ---------- the run ----------
process.umask(0o077);
const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
const dirty = spawnSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).stdout.trim();
check(head === sha && dirty === '', 'Run exactly the named commit with nothing changed or added: HEAD is ' + head + (dirty ? ' with changes' : '') + '.');
for (const dir of [root, state]) privatePath(dir, true);
for (const file of ['.env', 'session.key', 'gateway.sqlite', 'approval.json']) privatePath(join(state, file), false);
const logs = options.logs ? resolve(options.logs) : mkdtempSync(join(tmpdir(), `clients-live-${which}-`));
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

let runtime, storage, lock, services, http, created = false, cleaned = false;
const receipt = { sha, client: which, mode: options.mode, started_at: new Date().toISOString(), marker, channel, posts, stage: 'starting', calls: [], outside: [], sent: [] };
const work = mkdtempSync(join(tmpdir(), 'clients-live-work-'));
// The build has to be the named commit: it is made again here before any of it is loaded, so dist is never older than the source.
const build = spawnSync('npm', ['run', 'build'], { cwd: repo, encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
check(build.status === 0, 'The build failed: ' + String(build.stderr ?? '').slice(-600));
const dist = path => import(new URL('../../dist/' + path, import.meta.url).href);
const { addUser, removeUser } = await dist('cli/admin.js');
const { loadConfig, loadSessionSecret } = await dist('core/config.js');
const { acquireLock } = await dist('core/lock.js');
const { createLogger } = await dist('core/log.js');
const { createRuntime } = await dist('runtime.js');
const { buildServices } = await dist('services/index.js');
const { richDocument } = await dist('services/richMarkdown.js');
const { inputRichMessage } = await dist('services/richMessage.js');
const { MIGRATIONS } = await dist('storage/migrations.js');
const { openStorage } = await dist('storage/sqlite.js');
const { startHttpServer } = await dist('transport/http.js');
const versionBefore = schemaVersion();
receipt.schema_before = versionBefore;

/** What a run leaves is removed at once, also when the gateway exits on a hung call or the run is stopped by a signal. */
function cleanupNow() {
  if (cleaned) return;
  cleaned = true;
  for (const child of children) killGroup(child, 'SIGKILL');
  if (created && storage) {
    try { if (storage.users.get(clientUser)) removeUser(storage, clientUser); created = false; receipt.user_removed = true; } catch (error) {
      receipt.user_removed = false;
      console.error('The run user was not removed: ' + String(error?.message ?? error).slice(0, 200));
    }
  }
  try { storage?.close(); } catch { /* closed already */ }
  storage = null;
  try { receipt.schema_restored_to = restoreSchema(versionBefore); } catch (error) {
    receipt.schema_restored_to = null;
    console.error('The profile stayed on the newer schema: ' + String(error?.message ?? error).slice(0, 200));
  }
  rmSync(work, { recursive: true, force: true });
  receipt.work_removed = !existsSync(work);
}
const stopNow = (code, reason) => {
  receipt.failed_at ??= receipt.stage;
  receipt.stage = 'failed';
  receipt.message ??= reason;
  cleanupNow();
  try { save(receiptPath, receipt); } catch { /* the receipt is best effort */ }
  console.error(reason + '. Staged files the run left are removed by the next gateway process that sweeps the profile.');
  process.exit(code);
};
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stopNow(130, 'Stopped by ' + signal));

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
  const read = path => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null);
  const earlier = read(receiptOf('publish'));

  if (options.mode === 'cleanup') {
    // Nothing reaches Telegram: the user of a killed run goes with its plans, its staged files are swept, and the schema goes back.
    created = Boolean(storage.users.get(clientUser));
    receipt.found_user = created;
    runtime = createRuntime(config, { storage, sessionSecret: secret, log: createLogger('clients-live', { level: 'warn' }) });
    services = buildServices(runtime, { ownerToolsets: true });
    if (created) { removeUser(storage, clientUser); created = false; receipt.user_removed = true; }
    receipt.swept = await services.writeGate.assets.sweep();
    services.jobs.stop();
    await runtime.close();
    // The schema the profile had before the killed run, as the newest receipt of this client that recorded it says.
    const killed = [earlier, read(receiptOf('prepare'))].filter(entry => Number.isSafeInteger(entry?.schema_before)).sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))[0];
    const before = Number(killed?.schema_before);
    if (Number.isSafeInteger(before)) receipt.schema_restored_to = restoreSchema(before);
    receipt.stage = 'cleaned';
  } else {
    check(!storage.users.get(clientUser), 'A previous run left its gateway user ' + clientUser + '. Remove what it left with --cleanup.');

    runtime = createRuntime(config, { storage, sessionSecret: secret, log: createLogger('clients-live', { level: 'warn' }),
      exit: code => stopNow(code === 0 ? 1 : code, 'The gateway stopped on a hung or broken Telegram connection') });
    const tg = runtime.tg;
    const realInvoke = tg.invoke.bind(tg);
    const realIdentity = tg.whoami.bind(tg);
    tg.whoami = id => { check(id === premiumId, 'Account switch refused.'); return realIdentity(id); };
    // Downloads use the client directly: none is part of this check.
    tg.withClient = () => Promise.reject(new Error('The harness refuses direct use of the Telegram client.'));
    const channelOf = peer => (peer?.className === 'InputPeerChannel' || peer?.className === 'InputChannel' ? String(BigInt(String(peer.channelId)) + 1000000000000n) : '');
    const ours = peer => channelOf(peer) === channel.id.slice(1);
    const reads = new Set(['contacts.ResolveUsername', 'channels.GetMessages', 'channels.GetChannels', 'channels.GetParticipant', 'channels.GetFullChannel', 'help.GetConfig', 'help.GetAppConfig',
      'users.GetUsers', 'messages.GetHistory', 'updates.GetState', 'messages.GetPeerDialogs', 'messages.GetRichMessage', 'channels.GetSendAs']);
    const parts = new Set(['upload.SaveFilePart', 'messages.UploadMedia']);
    /** Whether the owner's approval has been passed on to the client: no file part and no post before it, and none after the plans settle. */
    let confirming = false;
    /** The files of the run by the digest of their bytes. */
    const named = new Map();
    /** The parts sent of each upload, by file ID, and the file each upload turned out to be. */
    const uploads = new Map();
    const uploadName = fileId => {
      const pieces = uploads.get(String(fileId));
      if (!pieces) return null;
      const ordered = [...pieces.entries()].sort((a, b) => a[0] - b[0]);
      if (ordered.some(([part], index) => part !== index)) return null;
      return named.get(sha256(Buffer.concat(ordered.map(([, bytes]) => Buffer.from(bytes))))) ?? null;
    };
    /** The photos Telegram stored without a message, by photo ID, with the file each was made of. */
    const stored = new Map();
    /** Each post is tried once. */
    const tried = new Set();
    /** The rich post as the gateway compiles it, once tg-mcp upload --rich has named its picture by an asset ID. */
    let written = null;
    const nobody = id => { throw new Error('The posts mention nobody by ID, not ' + id + '.'); };
    const photoOf = media => {
      if (media?.className === 'InputMediaUploadedPhoto' && only(media, ['file'])) return uploadName(media.file?.id);
      if (media?.className === 'InputMediaPhoto' && only(media, ['id'])) return stored.get(String(media.id?.id))?.name ?? null;
      return null;
    };
    const accept = request => {
      const method = request.className;
      const to = request.silent === true && ours(request.peer);
      if (method === 'messages.SendMedia') {
        return { kind: 'photo', ok: to && only(request, ['peer', 'media', 'message', 'randomId', 'silent']) && request.message === posts.photo && photoOf(request.media) === 'photo.png' };
      }
      if (method === 'messages.SendMultiMedia') {
        const items = request.multiMedia ?? [];
        return { kind: 'album', ok: to && only(request, ['peer', 'multiMedia', 'silent']) && items.length === 2
          && items.every(item => item.className === 'InputSingleMedia' && only(item, ['media', 'randomId', 'message']))
          && items[0].message === posts.album && items[1].message === '' && photoOf(items[0].media) === 'first.png' && photoOf(items[1].media) === 'second.png' };
      }
      if (method === 'messages.SendMessage') {
        // The message carries exactly the consented document, its picture named by the photo Telegram stored of chart.png.
        const chart = [...stored.values()].filter(entry => entry.name === 'chart.png').map(entry => entry.held);
        return { kind: 'rich', ok: to && only(request, ['peer', 'message', 'randomId', 'silent', 'richMessage']) && written !== null && request.message === ''
          && request.richMessage?.className === 'InputRichMessage' && chart.length === 1
          && firstDifference(inputRichMessage(written, nobody, [{ as: 'photo', held: chart[0] }]), request.richMessage, 'request') === null
          && JSON.stringify(kinds(request.richMessage.blocks)) === JSON.stringify(['Heading2', 'Paragraph', 'Photo', 'OrderedList']) };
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
      if (parts.has(method)) {
        check(confirming, 'A file was uploaded before the owner approved the posts.');
        if (method === 'upload.SaveFilePart') {
          const pieces = uploads.get(String(request.fileId)) ?? new Map();
          check(!pieces.has(request.filePart) && pieces.size < 64, 'A part was sent again or the file is larger than any of the run.');
          pieces.set(request.filePart, Buffer.from(request.bytes));
          uploads.set(String(request.fileId), pieces);
        } else check(only(request, ['peer', 'media']) && ['photo.png', 'first.png', 'second.png', 'chart.png'].includes(photoOf(request.media)), 'Telegram may store only a photo of the run.');
        return;
      }
      const verdict = accept(request);
      check(confirming && verdict.ok && !tried.has(verdict.kind), 'The write is not one of the consented posts, or comes again: ' + method);
      tried.add(verdict.kind);
    };
    const sends = new Set(['messages.SendMedia', 'messages.SendMultiMedia', 'messages.SendMessage']);
    tg.invoke = (id, request, callOptions = {}) => {
      try { guard(id, request); } catch (error) {
        // A read outside the scenario is refused and noted; anything else that is refused fails the run.
        const refusal = { method: String(request?.className), reason: String(error?.message ?? error).slice(0, 300) };
        receipt.refused = [...(receipt.refused ?? []), refusal];
        if (!reads.has(refusal.method)) receipt.refused_by_guard ??= refusal;
        console.error('The harness refused ' + refusal.method + ': ' + refusal.reason);
        throw error;
      }
      const answer = realInvoke(id, request, { ...callOptions, expectedTelegramUserId: premium.tgUserId });
      if (request.className === 'messages.UploadMedia') {
        const name = photoOf(request.media);
        return answer.then(media => {
          const kept = media?.photo;
          if (kept?.className === 'Photo') stored.set(String(kept.id), { name, held: new Api.InputPhoto({ id: kept.id, accessHash: kept.accessHash, fileReference: kept.fileReference }) });
          return media;
        });
      }
      if (!sends.has(request.className)) return answer;
      return answer.then(reply => {
        receipt.sent.push({ method: request.className, ids: (reply?.updates ?? []).filter(update => update.className === 'UpdateMessageID').map(update => update.id).sort((a, b) => a - b) });
        return reply;
      });
    };

    services = buildServices(runtime, { ownerToolsets: true });
    const sendStore = services.writeGate.sendStore;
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

    if (options.mode === 'read_back') {
      // The posts were sent and the gateway verified each of them; only the harness's own reading back is done again, with every write refused.
      check(earlier?.client === which && earlier.mode === 'publish' && earlier.stage === 'failed' && earlier.failed_at === 'read_back' && !earlier.refused_by_guard
        && Array.isArray(earlier.sent) && earlier.sent.length === 3 && earlier.delivered === true,
        'The last run of ' + which + ' did not deliver and verify its three posts before only its reading back failed.');
      Object.assign(receipt, { marker: earlier.marker, posts: earlier.posts, posts_sha: earlier.sha, calls: earlier.calls, outside: earlier.outside, approvals: earlier.approvals,
        plans: earlier.plans, staged: earlier.staged, sent: earlier.sent, refused: earlier.refused, delivered: true });
    } else {
      // ---------- staging ----------
      receipt.stage = 'staging';
      const files = { 'photo.png': pngImage(640, 400, tag + ' photo'), 'first.png': pngImage(480, 320, tag + ' album 1'), 'second.png': pngImage(320, 480, tag + ' album 2'),
        'chart.png': pngImage(800, 450, tag + ' rich chart') };
      for (const [name, bytes] of Object.entries(files)) { writeFileSync(join(work, name), bytes); named.set(sha256(bytes), name); }
      const digest = Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, sha256(bytes)]));
      writeFileSync(join(work, 'post.md'), posts.rich);
      const helper = async (args, lines) => {
        const done = await run(process.execPath, [join(repo, 'dist', 'cli', 'index.js'), 'upload', '--account', premiumId, '--json', ...args],
          { cwd: work, env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_NO_WARNINGS: '1', TG_MCP_URL: url, TG_MCP_TOKEN: token } }, 120_000);
        check(done.status === 0, 'tg-mcp upload failed (' + done.status + (done.stopped ? ', ' + done.stopped : '') + '): ' + done.stderr.trim().slice(-600));
        const out = done.stdout.trim().split('\n').map(line => JSON.parse(line));
        check(out.length === lines, 'tg-mcp upload printed ' + out.length + ' lines, not ' + lines + '.');
        return out;
      };
      const staged = await helper(['photo.png', 'first.png', 'second.png'], 3);
      check(staged.every(asset => /^as_[0-9a-f]{12}$/.test(asset.asset_id ?? '')), 'tg-mcp upload printed no asset IDs: ' + excerpt(staged, 300));
      const [photo, first, second] = staged.map(asset => asset.asset_id);
      const manifest = (await helper(['--rich', 'post.md'], 1))[0];
      check(manifest.format === 'markdown' && manifest.files?.length === 1 && manifest.files[0].path === 'chart.png' && /^as_[0-9a-f]{12}$/.test(manifest.files[0].asset_id ?? '')
        && manifest.content === posts.rich.replace('(chart.png)', '(' + manifest.files[0].asset_id + ')'), 'tg-mcp upload --rich did not name the picture by its asset ID: ' + excerpt(manifest, 400));
      receipt.staged = { photo, album: [first, second], rich: manifest.files.map(file => ({ path: file.path, asset_id: file.asset_id })) };
      const richContent = manifest.content;
      written = richDocument({ markdown: richContent, rtl: false, autolink: true });

      // ---------- the client ----------
      const mcpConfig = join(work, 'mcp.json');
      writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { telegram_gateway: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }), { mode: 0o600 });
      const clientDir = join(work, 'client');
      mkdirSync(clientDir);
      const env = Object.fromEntries(['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG'].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
      const note = 'This is an owner-run check of a Telegram gateway. Use only the MCP tools of the server named telegram_gateway.';
      let session = null;
      const turn = async (index, prompt) => {
        const allowed = TURN_TOOLS[index];
        let events, text;
        const outside = [];
        if (which === 'claude') {
          const args = ['-p', prompt, '--mcp-config', mcpConfig, '--strict-mcp-config', '--tools', '', '--restricted', '--disable-slash-commands', '--permission-mode', 'default',
            '--model', 'sonnet', '--output-format', 'stream-json', '--verbose', '--max-budget-usd', '3',
            '--allowedTools', allowed.map(tool => 'mcp__telegram_gateway__' + tool).join(','), '--append-system-prompt', note, ...(session ? ['--resume', session] : [])];
          const done = await run('claude', args, { cwd: clientDir, env }, 600_000);
          writeFileSync(join(logs, `${which}-turn${index}.jsonl`), done.stdout + '\n--- stderr\n' + done.stderr, { mode: 0o600 });
          check(!done.stopped, 'The client was stopped: ' + done.stopped);
          events = done.stdout.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return {}; } });
          // The client has the gateway as its only server and no tool of its own.
          const init = events.find(event => event.type === 'system' && event.subtype === 'init');
          check(init && (init.tools ?? []).every(name => name.startsWith('mcp__telegram_gateway__'))
            && JSON.stringify((init.mcp_servers ?? []).map(server => [server.name, server.status])) === JSON.stringify([['telegram_gateway', 'connected']]),
          'The client has more than the gateway: ' + excerpt({ tools: init?.tools?.filter(name => !name.startsWith('mcp__telegram_gateway__')), servers: init?.mcp_servers }, 400));
          const final = events.find(event => event.type === 'result') ?? {};
          session = final.session_id ?? session;
          const returned = new Map(events.filter(event => event.type === 'user').flatMap(event => event.message?.content ?? []).filter(item => item.type === 'tool_result')
            .map(item => [item.tool_use_id, Array.isArray(item.content) ? item.content.map(part => part.text ?? '').join('\n') : String(item.content ?? '')]));
          for (const item of events.filter(event => event.type === 'assistant').flatMap(event => event.message?.content ?? []).filter(item => item.type === 'tool_use')) {
            const tool = String(item.name).replace(/^mcp__telegram_gateway__/, '');
            if (String(item.name).startsWith('mcp__telegram_gateway__') && allowed.includes(tool)) receipt.calls.push({ turn: index, tool, args: item.input, result: returned.get(item.id) ?? '' });
            else outside.push(String(item.name));
          }
          text = String(final.result ?? '');
        } else {
          const settings = ['-c', `mcp_servers.telegram_gateway.url="${url}"`, '-c', 'mcp_servers.telegram_gateway.bearer_token_env_var="TG_LIVE_TOKEN"',
            '-c', 'mcp_servers.telegram_gateway.default_tools_approval_mode="approve"', '-c', `mcp_servers.telegram_gateway.enabled_tools=[${allowed.map(tool => JSON.stringify(tool)).join(',')}]`];
          const common = ['--json', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', ...CODEX_OFF.flatMap(feature => ['--disable', feature]), ...settings];
          const args = session
            ? ['exec', 'resume', ...common, '-c', 'sandbox_mode="read-only"', session, `${note}\n\n${prompt}`]
            : ['exec', ...common, '-s', 'read-only', '-C', clientDir, `${note}\n\n${prompt}`];
          const done = await run('codex', args, { cwd: clientDir, env: { ...env, TG_LIVE_TOKEN: token } }, 600_000);
          writeFileSync(join(logs, `${which}-turn${index}.jsonl`), done.stdout + '\n--- stderr\n' + done.stderr, { mode: 0o600 });
          check(!done.stopped, 'The client was stopped: ' + done.stopped);
          events = done.stdout.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return {}; } });
          const thread = events.find(event => event.type === 'thread.started')?.thread_id;
          check(thread && (!session || thread === session), 'The client did not continue its own session.');
          session = thread;
          check(!events.some(event => event.type === 'turn.failed' || event.type === 'error'), 'The client failed: ' + excerpt(events.find(event => event.type === 'turn.failed' || event.type === 'error'), 400));
          for (const event of events.filter(event => event.type === 'item.completed')) {
            const item = event.item ?? {};
            if (item.type === 'mcp_tool_call' && item.server === 'telegram_gateway' && allowed.includes(item.tool)) {
              receipt.calls.push({ turn: index, tool: item.tool, args: item.arguments, result: (item.result?.content ?? []).map(part => part.text ?? '').join('\n') });
            } else if (item.type !== 'agent_message' && item.type !== 'reasoning') outside.push(String(item.type) + (item.tool ? ':' + item.server + '/' + item.tool : ''));
          }
          text = events.filter(event => event.type === 'item.completed' && event.item?.type === 'agent_message').map(event => event.item.text).join('\n');
        }
        receipt.calls = receipt.calls.map(call => ({ ...call, result: String(call.result).slice(0, 4000) }));
        receipt.outside.push(...outside.map(name => ({ turn: index, name })));
        console.log(`turn ${index}: ${receipt.calls.filter(call => call.turn === index).map(call => call.tool + ' ' + excerpt(call.args, 160)).join(' ; ')}`);
        check(outside.length === 0, 'The client used something other than the gateway tools of this step: ' + outside.join(', '));
        return text;
      };

      // ---------- prepare ----------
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

      // The plans the gateway stored for the approvals of this step: each has to be exactly one consented post, with nothing else set.
      const media = (spec, name) => spec?.sha256 === digest[name] && spec.as === 'photo' && spec.spoiler === false && spec.ttl_seconds === null
        && spec.cover === undefined && spec.motion === undefined && spec.start_at === undefined;
      const consented = intent => {
        const plan = intent?.plan;
        if (!plan || intent.userId !== clientUser || intent.accountId !== premiumId || intent.chatKey !== channel.id || intent.state !== 'prepared') return null;
        const plain = plan.chat === channel.id && plan.account === premiumId && plan.telegram_user_id === premium.tgUserId && plan.silent === true && plan.schedule_at === null
          && plan.topic === null && plan.clear_draft === false && plan.verify === 'required' && plan.max_stars === 0 && plan.reply_to === null && empty(plan.entities)
          && ['repeat', 'effect', 'stars', 'suggest', 'send_as', 'resumes', 'thread', 'direct', 'quote', 'reply_chat', 'reply_source', 'reply_story', 'poll_option', 'checklist_item']
            .every(key => plan[key] === undefined);
        if (!plain) return null;
        if (plan.kind === 'media' && plan.text === posts.photo && plan.caption_above === false && media(plan.media, 'photo.png')) return 'photo';
        if (plan.kind === 'album' && plan.caption_above === false && plan.items?.length === 2 && plan.items[0].text === posts.album && plan.items[1].text === ''
          && plan.items.every(item => empty(item.entities)) && media(plan.items[0].media, 'first.png') && media(plan.items[1].media, 'second.png')) return 'album';
        if (plan.kind === 'rich' && plan.text === '' && plan.files?.length === 1 && media(plan.files[0], 'chart.png') && canonical(plan.rich) === canonical(written)) return 'rich';
        return null;
      };
      const issued = [...new Set(receipt.calls.filter(call => call.turn === 1 && call.tool === 'tg_send').flatMap(call => String(call.result).match(/ap_[0-9a-f]{10}\b/g) ?? []))];
      const found = {};
      receipt.plans = {};
      for (const approval of issued) {
        const intent = sendStore.byApproval(approval);
        const kind = consented(intent);
        receipt.plans[approval] = { intent: intent?.id ?? null, kind: intent?.kind ?? null, state: intent?.state ?? null, consented: kind };
        if (kind) found[kind] = approval;
      }
      receipt.approvals = found;
      check(['photo', 'album', 'rich'].every(kind => found[kind]), 'The client did not prepare the three consented posts: ' + JSON.stringify(receipt.plans) + ' ' + prepared.slice(0, 600));

      if (options.mode === 'prepare') {
        receipt.stage = 'prepared';
      } else {
        // ---------- confirm ----------
        // The owner's consent covers exactly these plans: the harness passes it on only now, and opens the writes until they settle.
        receipt.stage = 'confirm';
        save(receiptPath, receipt);
        confirming = true;
        const confirmed = await turn(2, `I have read the three previews. The owner approves exactly these three and nothing else: ${found.photo}, ${found.album} and ${found.rich}. `
          + 'Confirm each with tg_confirm, wait until each is delivered, and tell me the message ID or link of each post.');
        writeFileSync(join(logs, `${which}-answer2.txt`), confirmed, { mode: 0o600 });
        const intents = Object.fromEntries(Object.entries(found).map(([kind, approval]) => [kind, sendStore.byApproval(approval)?.id]));
        const states = () => Object.fromEntries(Object.entries(intents).map(([kind, id]) => [kind, sendStore.get(id)?.state ?? null]));
        for (const until = Date.now() + 300_000; Date.now() < until;) {
          const now = Object.values(states());
          if (now.every(value => SETTLED.has(value)) || now.some(value => value === 'prepared')) break;
          await new Promise(done => setTimeout(done, 2_000));
        }
        confirming = false;

        // ---------- delivery ----------
        receipt.stage = 'delivery';
        receipt.results = {};
        const expected = { photo: ['messages.SendMedia', 1], album: ['messages.SendMultiMedia', 2], rich: ['messages.SendMessage', 1] };
        for (const [kind, [method, count]] of Object.entries(expected)) {
          const intent = sendStore.get(intents[kind]);
          const ids = sendStore.steps(intents[kind]).map(step => step.messageId).filter(id => id !== null).sort((a, b) => a - b);
          receipt.results[kind] = { state: intent?.state ?? null, ids, links: ids.map(id => 'https://t.me/devwip/' + id) };
          const sent = receipt.sent.filter(entry => entry.method === method);
          check(intent?.state === 'verified', `The ${kind} post is ${intent?.state ?? 'missing'}, not verified.`);
          check(sent.length === 1 && sent[0].ids.length === count && JSON.stringify(sent[0].ids) === JSON.stringify(ids), `The ${kind} post was not sent once as ${count} message(s) with the IDs the gateway recorded.`);
        }
        check(receipt.sent.length === 3, 'Telegram took more sends than the three posts.');
        check(!receipt.refused_by_guard, 'The harness refused a request: ' + JSON.stringify(receipt.refused_by_guard));
        receipt.delivered = true;
      }
    }

    if (options.mode !== 'prepare') {
      // ---------- read back ----------
      receipt.stage = 'read_back';
      const sentIds = receipt.sent.flatMap(entry => entry.ids);
      receipt.message_ids = sentIds;
      receipt.links = sentIds.map(id => 'https://t.me/devwip/' + id);
      // Each post carries the marker of its run on its first message; Telegram puts the caption of an album on its first photo alone.
      for (const entry of receipt.sent) {
        for (const [index, id] of [...entry.ids].sort((a, b) => a - b).entries()) {
          const shown = await ask('tg_get_message', { account: premiumId, chat: channel.handle, id });
          if (index === 0) check(shown.includes(receipt.marker), 'tg_get_message does not show post ' + id + ' with the marker of the run: ' + shown.slice(0, 400));
          else check(entry.method === 'messages.SendMultiMedia' && /\[album photo\]/.test(shown), 'Post ' + id + ' is not a photo of the album: ' + shown.slice(0, 400));
        }
      }
      check(!receipt.refused_by_guard, 'The harness refused a request: ' + JSON.stringify(receipt.refused_by_guard));
      receipt.stage = options.mode === 'read_back' ? 'verified_read_back' : 'verified';
    }
  }
  save(receiptPath, receipt);
} catch (error) {
  receipt.failed_at = receipt.stage;
  receipt.stage = 'failed';
  receipt.message = String(error?.message ?? error).replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 600);
  console.error(receipt.message);
  process.exitCode = 1;
} finally {
  for (const child of children) killGroup(child, 'SIGKILL');
  if (http) await http.close().catch(() => {});
  services?.jobs.stop();
  // The user of this run, its token and its plans go first; its staged files then have no record and are swept.
  if (created && storage) {
    try { removeUser(storage, clientUser); created = false; receipt.user_removed = true; } catch (error) {
      receipt.user_removed = false;
      console.error('The run user was not removed: ' + String(error?.message ?? error).slice(0, 200));
      process.exitCode = 1;
    }
    try { receipt.swept = await services.writeGate.assets.sweep(); } catch (error) {
      console.error('The staged files of the run were not swept: ' + String(error?.message ?? error).slice(0, 200));
      process.exitCode = 1;
    }
  }
  if (runtime) await runtime.close().catch(() => {});
  if (options.mode !== 'cleanup') {
    cleanupNow();
    if (receipt.schema_restored_to === null || receipt.user_removed === false) process.exitCode = 1;
  } else {
    try { storage?.close(); } catch { /* closed already */ }
    rmSync(work, { recursive: true, force: true });
  }
  if (lock) await lock.release().catch(() => {});
  try { save(receiptPath, receipt); } catch (error) { console.error('The receipt was not written: ' + String(error?.message ?? error).slice(0, 200)); process.exitCode = 1; }
  console.log(JSON.stringify({ stage: receipt.stage, client: which, mode: options.mode, marker: receipt.marker, links: receipt.links ?? [], approvals: receipt.approvals ?? {},
    results: receipt.results ?? null, user_removed: receipt.user_removed ?? null, schema_restored_to: receipt.schema_restored_to ?? null, logs, refused: receipt.refused_by_guard ?? null }));
}
