#!/usr/bin/env node
// Owner-side live qualification of structured tg_send. Build the exact candidate before running this script.
//
// Uses the isolated live-test profile under ~/.tg-mcp-live/state and its standing consent for one test
// channel. Every Telegram request is checked against that account, that numeric channel and the exact
// content of this scenario. Published fixtures stay in the channel; the queue entry is removed again.
// A candidate with a newer database schema upgrades the profile while it runs; the tables it added are
// dropped afterwards so builds of the previous schema keep working on the same profile.
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig, loadSessionSecret } from '../../dist/core/config.js';
import { peerKeyOfPeer, toInputPeer } from '../../dist/core/entities.js';
import { acquireLock } from '../../dist/core/lock.js';
import { createLogger } from '../../dist/core/log.js';
import { createMcpServer } from '../../dist/mcp/server.js';
import { createRuntime } from '../../dist/runtime.js';
import { buildServices } from '../../dist/services/index.js';
import { MIGRATIONS } from '../../dist/storage/migrations.js';
import { openStorage } from '../../dist/storage/sqlite.js';

const [sha] = process.argv.slice(2);
const root = join(homedir(), '.tg-mcp-live');
const state = join(root, 'state');
const channel = { handle: '@devwip', id: '-1002659288352' };
const accountId = 'devwip_test';
const userId = 'live_owner';
const scenario = 'send-text-v1';
const consent = { policy: 'devwip-channel-tests-v2', repository: 'NickShtefan/telegram-mcp-gateway', scope: 'channel-content-live-tests' };
const receiptPath = join(state, 'send-result.json');
const journalPath = join(state, 'send-in-progress.json');
/** Tables this contract added on top of schema version 9. */
const ADDED_TABLES = ['send_steps', 'send_intents'];

function check(value, message) { if (!value) throw new Error(message); }
function privatePath(path, directory) {
  const info = lstatSync(path);
  check(info.uid === process.getuid() && !(info.mode & 0o077) && (directory ? info.isDirectory() : info.isFile() && info.nlink === 1), 'Unsafe local live-test path.');
}
function save(path, payload) {
  writeFileSync(path + '.next', JSON.stringify(payload, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  renameSync(path + '.next', path);
}
function schemaVersion() {
  const db = new DatabaseSync(join(state, 'gateway.sqlite'), { readOnly: true });
  try { return Number(db.prepare('PRAGMA user_version').get().user_version); } finally { db.close(); }
}

process.umask(0o077);
check(process.getuid && process.argv.length === 3 && /^[a-f0-9]{40}$/.test(sha ?? ''), 'Usage: node scripts/checks/send-live.mjs FULL_COMMIT_SHA');
for (const dir of [root, state]) privatePath(dir, true);
for (const file of ['.env', 'session.key', 'gateway.sqlite', 'approval.json']) privatePath(join(state, file), false);
check(!existsSync(journalPath), 'A previous run was interrupted. Inspect ' + journalPath + ' and the channel before sending anything new.');

let runtime, storage, lock, services, server, sdk;
const receipt = { sha, scenario, channel, stage: 'starting', rows: [] };
const versionBefore = schemaVersion();
try {
  lock = await acquireLock(state);
  const config = loadConfig({ TG_MCP_HOME: state });
  check(config.home === state && config.dbPath === join(state, 'gateway.sqlite'), 'The profile points outside the isolated live-test directory.');
  const secret = loadSessionSecret(state, {});
  storage = openStorage(config.dbPath);
  const actor = storage.accounts.get(accountId);
  check(actor?.status === 'active' && actor.tgUserId && storage.sessions.get(accountId), 'The saved live-test Telegram session is unavailable.');
  const granted = JSON.parse(readFileSync(join(state, 'approval.json'), 'utf8'));
  check(JSON.stringify(granted) === JSON.stringify({ policy: consent.policy, repository: consent.repository, accountId, telegramUserId: actor.tgUserId, channel, scope: consent.scope }),
    'The standing consent does not match this account and channel.');
  check(storage.users.get(userId), 'The live-test gateway user is missing. Run the profile setup first.');
  const hadWrites = storage.users.get(userId).managedWrites === true;
  storage.users.update(userId, { managedWrites: true });

  runtime = createRuntime(config, { storage, sessionSecret: secret, log: createLogger('send-live', { level: 'warn' }) });
  const tg = runtime.tg;
  const realInvoke = tg.invoke.bind(tg);
  const realIdentity = tg.whoami.bind(tg);
  tg.whoami = id => { check(id === accountId, 'Account switch refused.'); return realIdentity(id); };
  const reads = new Set(['contacts.ResolveUsername', 'channels.GetMessages', 'channels.GetParticipant', 'help.GetConfig', 'users.GetUsers',
    'messages.GetScheduledMessages', 'messages.GetScheduledHistory', 'messages.GetWebPagePreview', 'messages.GetHistory', 'updates.GetState']);
  const writes = new Set(['messages.SendMessage', 'messages.SendMedia', 'messages.DeleteScheduledMessages']);
  let permitted = null;
  const channelOf = peer => (peer?.className === 'InputPeerChannel' || peer?.className === 'InputChannel' ? String(BigInt(String(peer.channelId)) + 1000000000000n) : '');
  tg.invoke = (id, request, options = {}) => {
    check(id === accountId, 'Account switch refused.');
    const method = request.className;
    check(reads.has(method) || writes.has(method), 'Method outside the live scenario: ' + method);
    if (method === 'contacts.ResolveUsername') check(request.username?.toLowerCase() === channel.handle.slice(1), 'Only ' + channel.handle + ' may be resolved.');
    if (request.peer || request.channel) check(channelOf(request.peer ?? request.channel) === channel.id.slice(1), 'Request to another numeric chat refused.');
    if (method === 'users.GetUsers') check(request.id?.length === 1 && request.id[0].className === 'InputUserSelf', 'Only the own account may be read.');
    if (writes.has(method)) {
      check(permitted && permitted.method === method && permitted.accept(request), 'The write does not match the approved scenario step.');
      permitted = null;
    }
    return realInvoke(id, request, { ...options, expectedTelegramUserId: actor.tgUserId });
  };
  const permit = (method, accept) => { check(!permitted, 'A previous write step is still open.'); permitted = { method, accept }; };

  services = buildServices(runtime, { ownerToolsets: true });
  ({ server } = createMcpServer({ services, principal: services.access.principalOf(userId), toolsets: ['core', 'write'], version: 'live-' + sha.slice(0, 7), log: runtime.log }));
  const [agent, daemon] = InMemoryTransport.createLinkedPair();
  sdk = new Client({ name: 'send-live', version: '1' });
  await server.connect(daemon);
  await sdk.connect(agent);
  const call = async (name, args) => {
    const r = await sdk.callTool({ name, arguments: args });
    return { error: r.isError === true, text: r.content.filter(c => c.type === 'text').map(c => c.text).join('\n'), data: r.structuredContent ?? {} };
  };
  const ok = async (name, args) => {
    const r = await call(name, args);
    check(!r.error, name + ' failed: ' + r.text.replace(/\s+/g, ' ').slice(0, 400));
    return r;
  };

  const clock = await tg.invoke(accountId, new Api.updates.GetState());
  check(Number.isSafeInteger(clock.date) && Math.abs(clock.date - Date.now() / 1000) < 180, 'Telegram time and the local clock differ.');
  const marker = randomBytes(6).toString('hex');
  const tag = '[PR-LIVE ' + marker + ']';
  const send = (content, request) => ({ op: 'prepare', account: accountId, chat: channel.handle, content, request_json: JSON.stringify(request) });

  /** Prepare, show the preview on stdout, confirm under the standing consent and return the outcome. */
  async function publish(row, content, request, expectText, method = 'messages.SendMessage', extra = () => true) {
    receipt.stage = row;
    const prepared = await ok('tg_send', send(content, request));
    check(prepared.data.operation === 'prepare' && prepared.data.contract_version === 1 && prepared.data.kind === 'text' && prepared.data.approval_id,
      row + ': the preparation lacks the contract markers or its approval.');
    check(prepared.text.includes('To: ' + channel.handle + ' (channel, ID ' + channel.id + ')') && prepared.text.includes('Telegram ID ' + actor.tgUserId),
      row + ': the preview names another destination or sender.');
    console.log(JSON.stringify({ row, intent: prepared.data.intent_id, digest: prepared.data.digest, preview_bytes: Buffer.byteLength(prepared.text), authorization: consent.policy }));
    save(journalPath, { sha, marker, row, intent_id: prepared.data.intent_id });
    permit(method, r => r.message === expectText && r.silent === true && extra(r));
    const done = await call('tg_confirm', { approval_id: prepared.data.approval_id });
    unlinkSync(journalPath);
    const result = { row, state: done.data.state ?? 'error', message_id: done.data.message_id ?? null, namespace: done.data.namespace ?? null,
      link: done.data.link ?? null, differences: done.data.differences ?? null, ...(done.error ? { error: done.text.split('\n')[0] } : {}) };
    receipt.rows.push(result);
    save(receiptPath, receipt);
    return { prepared, done, result };
  }

  // Row 0: reference and refusals that must not reach Telegram writes.
  receipt.stage = 'contract';
  const reference = await ok('tg_send', { op: 'capabilities', account: accountId, chat: channel.handle, request_json: '{"kind":"text"}' });
  check(reference.text.includes('Posting: allowed for this account') && reference.text.includes('Read-back: available'), 'The account cannot post to or read the test channel.');
  const limit = Number(/Text limit: (\d+) characters/.exec(reference.text)?.[1]);
  check((await call('tg_send', { op: 'prepare', account: accountId, chat: channel.handle, content: 'x', request_json: '{"replyTo":1}' })).text.includes('unknown key "replyTo"'), 'An unknown key was accepted.');
  check((await call('tg_send', { op: 'prepare', account: accountId, chat: channel.handle, content: 'x', text: 'x' })).error, 'Legacy text was accepted together with op.');
  receipt.rows.push({ row: 'contract', text_limit: limit });

  // Row 1: styled text compiled from Markdown.
  const markdown = '**' + tag + ' formatted send**\n*italic* __underline__ ~~strike~~ ||spoiler|| `code`\n> quoted line\n```ts\nconst live = true;\n```\nLink: [Telegram](https://telegram.org/) 🎉';
  const plainOfMarkdown = tag + ' formatted send\nitalic underline strike spoiler code\nquoted line\nconst live = true;\nLink: Telegram 🎉';
  const styled = await publish('styled_markdown', markdown, { silent: true }, plainOfMarkdown, 'messages.SendMessage', r => r.noWebpage === true && r.entities?.length === 9);
  check(styled.result.state === 'verified' && styled.result.differences?.length === 0, 'styled_markdown was not verified: ' + JSON.stringify(styled.result));
  const readBack = await ok('tg_get_message', { account: accountId, chat: channel.handle, id: styled.result.message_id });
  check(readBack.text.includes(tag + ' formatted send') && readBack.text.includes('hidden links: "Telegram" https://telegram.org/'), 'The ordinary read does not show the published post.');
  const again = await ok('tg_send', send(markdown, { silent: true }));
  check(again.data.intent_id === styled.prepared.data.intent_id && again.text.startsWith('Nothing new was prepared'), 'An identical preparation created a second plan.');

  // Row 2: explicit ranges after a multi-unit emoji.
  const plain = tag + ' plain 👩‍💻 ranges';
  const offset = plain.indexOf('ranges');
  const ranges = await publish('plain_entities', plain, { format: 'plain', silent: true, entities: [{ type: 'bold', offset, length: 6 }, { type: 'italic', offset: 0, length: tag.length }] }, plain,
    'messages.SendMessage', r => r.entities?.length === 2);
  check(ranges.result.state === 'verified', 'plain_entities was not verified: ' + JSON.stringify(ranges.result));

  // Row 3: a link card chosen by its URL, placed above the text.
  let cardUrl = 'https://telegram.org/';
  const cardText = tag + ' link card for ' + cardUrl;
  receipt.stage = 'link_card_probe';
  // Telegram may resolve the address to another spelling: the gateway then names it instead of substituting it.
  const first = await call('tg_send', send(cardText, { silent: true, link_preview: cardUrl, preview_position: 'top' }));
  const resolved = /Telegram resolves this link to (\S+)\. Pass that URL/.exec(first.text)?.[1];
  check(!first.error || resolved, 'The link card could not be prepared: ' + first.text.replace(/\s+/g, ' ').slice(0, 300));
  if (first.error) cardUrl = resolved;
  // A plan the probe created is declined; the row below prepares and confirms its own.
  else check((await ok('tg_confirm', { approval_id: first.data.approval_id, action: 'reject' })).text.includes('rejected'), 'The probe plan was not rejected.');
  const card = await publish('link_card', cardText, { silent: true, link_preview: cardUrl, preview_position: 'top' }, cardText, 'messages.SendMedia',
    r => r.media?.className === 'InputMediaWebPage' && r.media.url === cardUrl && r.invertMedia === true);
  check(['verified', 'acknowledged_unverified'].includes(card.result.state), 'link_card was not delivered: ' + JSON.stringify(card.result));
  // A page Telegram is still resolving is confirmed by a later read-only status call.
  for (let attempt = 0; attempt < 5 && card.result.state !== 'verified'; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 3000));
    const later = await ok('tg_send', { op: 'status', request_json: JSON.stringify({ intent_id: card.prepared.data.intent_id }) });
    Object.assign(card.result, { state: later.data.state, differences: later.data.differences ?? null, status_reads: attempt + 1 });
  }
  save(receiptPath, receipt);
  check(card.result.state === 'verified', 'link_card stayed unverified: ' + JSON.stringify(card.result));

  // Row 4: a queue entry a week ahead, read back in the queue and then removed.
  const date = clock.date + 7 * 86_400;
  const queuedText = tag + ' scheduled send, removed after the check';
  const queued = await publish('scheduled', queuedText, { silent: true, schedule: { at: date } }, queuedText, 'messages.SendMessage', r => r.scheduleDate === date && r.noWebpage === true);
  check(queued.result.state === 'scheduled_verified' && queued.result.namespace === 'scheduled' && queued.result.link === null, 'scheduled was not verified as a queue entry: ' + JSON.stringify(queued.result));
  const entry = await ok('tg_get_message', { account: accountId, chat: channel.handle, view: 'scheduled', id: queued.result.message_id });
  check(entry.data.message_id === queued.result.message_id && entry.data.value === queuedText && entry.data.schedule_date === date, 'The queue view shows another entry.');
  receipt.stage = 'remove_queue_entry';
  save(journalPath, { sha, marker, row: 'remove_queue_entry', scheduled_id: queued.result.message_id });
  const peer = () => toInputPeer(storage.entities.get(accountId, channel.id));
  permit('messages.DeleteScheduledMessages', r => r.id.length === 1 && r.id[0] === queued.result.message_id);
  await tg.invoke(accountId, new Api.messages.DeleteScheduledMessages({ peer: peer(), id: [queued.result.message_id] }), { write: true, singleAttempt: true });
  const gone = await tg.invoke(accountId, new Api.messages.GetScheduledMessages({ peer: peer(), id: [queued.result.message_id] }));
  check('messages' in gone && !gone.messages.some(m => m.className === 'Message' && m.id === queued.result.message_id && peerKeyOfPeer(m.peerId) === channel.id), 'The queue entry is still present.');
  unlinkSync(journalPath);
  receipt.rows.push({ row: 'remove_queue_entry', removed: true });

  storage.users.update(userId, { managedWrites: hadWrites });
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
  if (sdk) await sdk.close().catch(() => {});
  if (server) await server.close().catch(() => {});
  services?.jobs.stop();
  if (runtime) await runtime.close().catch(() => {});
  storage?.close();
  try {
    // Leave the shared profile on the schema it had, so builds without this migration still open it.
    if (versionBefore === 9 && MIGRATIONS.length === 10 && schemaVersion() === 10) {
      const db = new DatabaseSync(join(state, 'gateway.sqlite'));
      try {
        db.exec('BEGIN IMMEDIATE');
        for (const table of ADDED_TABLES) db.exec('DROP TABLE IF EXISTS ' + table);
        db.exec('PRAGMA user_version = 9');
        db.exec('COMMIT');
        receipt.schema_restored_to = 9;
      } finally { db.close(); }
    }
  } catch (error) {
    console.error('The profile stayed on the newer schema: ' + String(error?.message ?? error).slice(0, 200));
    process.exitCode = 1;
  }
  if (lock) await lock.release().catch(() => {});
  console.log(JSON.stringify(receipt));
}
