#!/usr/bin/env node
// Owner-side live qualification of structured tg_send. Build the exact candidate before running this script.
//
// Uses the isolated live-test profile under ~/.tg-mcp-live/state, its two test accounts and their standing consent
// for one test channel and the discussion group Telegram links to it. Every Telegram request is checked against that account,
// those numeric chats and the exact content of this scenario. Published fixtures stay in the channel; the queue entry is removed again.
// A candidate with a newer database schema upgrades the profile while it runs; the tables it added are
// dropped afterwards so builds of the previous schema keep working on the same profile.
// An optional second argument names the sections or single rows to publish, for example "media" or
// "album" or "text,schedule" or "video_soundless"; without it everything runs, which is what a qualification records.
// "limits" alone publishes nothing: it reads the reference, the limits and what the account is entitled to.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateSync } from 'node:zlib';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig, loadSessionSecret } from '../../dist/core/config.js';
import { peerKey } from '../../dist/core/chatId.js';
import { peerKeyOfPeer, toInputChannel, toInputPeer } from '../../dist/core/entities.js';
import { acquireLock } from '../../dist/core/lock.js';
import { createLogger } from '../../dist/core/log.js';
import { createMcpServer } from '../../dist/mcp/server.js';
import { createRuntime } from '../../dist/runtime.js';
import { buildServices } from '../../dist/services/index.js';
import { parseRichHtml } from '../../dist/services/richHtml.js';
import { richDocument } from '../../dist/services/richMarkdown.js';
import { inputRichMessage } from '../../dist/services/richMessage.js';
import { MIGRATIONS } from '../../dist/storage/migrations.js';
import { openStorage } from '../../dist/storage/sqlite.js';

const [sha, only = ''] = process.argv.slice(2);
const SECTIONS = ['text', 'media', 'paid', 'album', 'special', 'parts', 'draft', 'forward', 'send_as', 'routes', 'checklist', 'direct', 'rich', 'schedule'];
const MEDIA_ROWS = ['photo_caption', 'document_original', 'gif_animation', 'audio_mp3', 'video_mp4', 'video_cover', 'live_photo', 'video_soundless', 'animation_mp4', 'voice_opus',
  'poll_regular', 'poll_quiz', 'poll_options', 'poll_quiz_multiple', 'poll_hidden', 'poll_described', 'poll_files', 'poll_other_files', 'quiz_file', 'quiz_file_only', 'contact', 'location_venue', 'location_point', 'dice'];
/** Rows of a section that can also run on their own. */
const PART_ROWS = ['parts_resume'];
/** Rows of the rich section, each of which can also run on its own. */
const RICH_ROWS = ['rich_markdown', 'rich_json', 'rich_rtl', 'rich_lists', 'rich_long', 'rich_group', 'rich_files', 'rich_gallery', 'rich_html', 'rich_buttons', 'rich_quote'];
const selected = only === '' ? SECTIONS : only.split(',');
/** Whether a section runs, or one named row of it. */
const section = (name, row) => selected.includes(name) || (row !== undefined && selected.includes(row));
const root = join(homedir(), '.tg-mcp-live');
const state = join(root, 'state');
const channel = { handle: '@devwip', id: '-1002659288352' };
const accountId = 'devwip_test';
/** The Premium test account the owner logged in to this profile; it owns the discussion group and speaks there as the channel or as the group. */
const premiumId = 'devwip_premium';
const userId = 'live_owner';
const scenario = 'send-text-media-paid-album-special-parts-forward-sendas-routes-checklist-direct-rich-v23';
const consent = { policy: 'devwip-channel-tests-v3', repository: 'NickShtefan/telegram-mcp-gateway', scope: 'channel-content-live-tests' };
// A run that only reads the limits keeps the record of the last run that published.
const receiptPath = join(state, only === 'limits' ? 'send-limits.json' : 'send-result.json');
const journalPath = join(state, 'send-in-progress.json');
/** Tables added by each schema version after 9, children first. */
const ADDED_TABLES = { 10: ['send_steps', 'send_intents'], 11: ['send_asset_refs', 'send_assets'], 12: ['send_stars'] };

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

/**
 * A small animated GIF with four colors. The picture data uses the plainest valid LZW stream: a clear
 * code before every second pixel keeps the code table from growing, so every code is three bits.
 */
function gifImage(width, height, frames, comment) {
  const le16 = n => [n & 255, n >> 8];
  const blocks = bytes => { const out = []; for (let i = 0; i < bytes.length; i += 255) { const part = bytes.slice(i, i + 255); out.push(part.length, ...part); } out.push(0); return out; };
  const picture = shift => {
    const codes = [];
    for (let i = 0; i < width * height; i += 2) {
      const color = at => ((at % width >> 3) + (Math.floor(at / width) >> 3) + shift) & 3;
      codes.push(4, color(i));
      if (i + 1 < width * height) codes.push(color(i + 1));
    }
    codes.push(5);
    const bytes = [];
    let pending = 0, bits = 0;
    for (const code of codes) { pending |= code << bits; bits += 3; while (bits >= 8) { bytes.push(pending & 255); pending >>= 8; bits -= 8; } }
    if (bits) bytes.push(pending & 255);
    return [2, ...blocks(bytes)];
  };
  const out = [...Buffer.from('GIF89a', 'latin1'), ...le16(width), ...le16(height), 0xa1, 0, 0,
    0x10, 0x20, 0x60, 0x30, 0xa0, 0xf0, 0xf0, 0xc0, 0x40, 0xf8, 0xf8, 0xf8,
    0x21, 0xff, 0x0b, ...Buffer.from('NETSCAPE2.0', 'latin1'), 3, 1, 0, 0, 0,
    0x21, 0xfe, ...blocks([...Buffer.from(comment, 'latin1')])];
  for (let frame = 0; frame < frames; frame++) out.push(0x21, 0xf9, 4, 0, ...le16(25), 0, 0, 0x2c, 0, 0, 0, 0, ...le16(width), ...le16(height), 0, ...picture(frame * 2));
  out.push(0x3b);
  return Buffer.from(out);
}

/** Silent MPEG-1 Layer III audio at 128 kbit/s and 44.1 kHz with an ID3 title that is unique to this run. */
function mp3Audio(frames, title) {
  const text = Buffer.concat([Buffer.from([0]), Buffer.from(title, 'latin1')]);
  const frame = Buffer.concat([Buffer.from('TIT2', 'latin1'), Buffer.from([0, 0, 0, text.length, 0, 0]), text]);
  const tag = Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.from([3, 0, 0, 0, 0, frame.length >> 7, frame.length & 127]), frame]);
  const silence = Buffer.alloc(417);
  silence.set([0xff, 0xfb, 0x90, 0x00]);
  return Buffer.concat([tag, ...Array.from({ length: frames }, () => silence)]);
}

/** A short clip made by ffmpeg, when it is installed: the gateway itself never transcodes. Returns null without it. */
function encoded(args, name, comment) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-live-'));
  try {
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args, '-metadata', 'comment=' + comment, '-y', join(dir, name)], { stdio: 'ignore', timeout: 60_000 });
    return readFileSync(join(dir, name));
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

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
check(process.getuid && [3, 4].includes(process.argv.length) && /^[a-f0-9]{40}$/.test(sha ?? '') && selected.every(name => SECTIONS.includes(name) || MEDIA_ROWS.includes(name) || PART_ROWS.includes(name) || RICH_ROWS.includes(name) || name === 'limits'),
  'Usage: node scripts/checks/send-live.mjs FULL_COMMIT_SHA [' + ['limits', ...SECTIONS, ...MEDIA_ROWS, ...PART_ROWS, ...RICH_ROWS].join(',') + ']');
// The quote rows answer the posts of three other rows of the run.
check(!selected.includes('rich_quote') || selected.includes('rich') || ['rich_markdown', 'rich_json', 'rich_long'].every(row => selected.includes(row)),
  'rich_quote quotes the posts of rich_markdown, rich_json and rich_long: select them in the same run.');
for (const dir of [root, state]) privatePath(dir, true);
for (const file of ['.env', 'session.key', 'gateway.sqlite', 'approval.json']) privatePath(join(state, file), false);
check(!existsSync(journalPath), 'A previous run was interrupted. Inspect ' + journalPath + ' and the channel before sending anything new.');

let runtime, storage, lock, services, server, sdk;
/** The owner's rule this run adds for the thread of the test account in the direct messages, removed again whatever happens. */
let addedRule = null;
/** Whether the profile let the gateway write before this run turned it on: put back whatever happens. */
let hadWrites = null;
const receipt = { sha, scenario, sections: selected, channel, stage: 'starting', rows: [] };
const versionBefore = schemaVersion();
try {
  lock = await acquireLock(state);
  const config = loadConfig({ TG_MCP_HOME: state });
  check(config.home === state && config.dbPath === join(state, 'gateway.sqlite'), 'The profile points outside the isolated live-test directory.');
  const secret = loadSessionSecret(state, {});
  storage = openStorage(config.dbPath);
  const actor = storage.accounts.get(accountId);
  check(actor?.status === 'active' && actor.tgUserId && storage.sessions.get(accountId), 'The saved live-test Telegram session is unavailable.');
  const premium = storage.accounts.get(premiumId);
  check(premium?.status === 'active' && premium.tgUserId && storage.sessions.get(premiumId), 'The saved Premium live-test Telegram session is unavailable.');
  const granted = JSON.parse(readFileSync(join(state, 'approval.json'), 'utf8'));
  // The consent names the discussion group as the one Telegram links to the channel: the harness reads which group that is.
  check(JSON.stringify(granted) === JSON.stringify({ policy: consent.policy, repository: consent.repository, accountId, telegramUserId: actor.tgUserId, channel, discussion: 'linked',
    premium: { accountId: premiumId, telegramUserId: premium.tgUserId }, scope: consent.scope }), 'The standing consent does not match these accounts, the channel and the discussion group.');
  /** The account that speaks: the Premium account only inside the rows that need it. */
  let speaker = accountId;
  /** The account the shared publishing rows prepare their requests for: the Premium account, which owns the channel, only in the paid rows. */
  let poster = accountId;
  const actorOf = id => (id === premiumId ? premium : actor);
  check(storage.users.get(userId), 'The live-test gateway user is missing. Run the profile setup first.');
  hadWrites = storage.users.get(userId).managedWrites === true;
  storage.users.update(userId, { managedWrites: true });

  runtime = createRuntime(config, { storage, sessionSecret: secret, log: createLogger('send-live', { level: 'warn' }) });
  const tg = runtime.tg;
  const realInvoke = tg.invoke.bind(tg);
  const realIdentity = tg.whoami.bind(tg);
  tg.whoami = id => { check(id === speaker, 'Account switch refused.'); return realIdentity(id); };
  const reads = new Set(['contacts.ResolveUsername', 'channels.GetMessages', 'channels.GetChannels', 'channels.GetParticipant', 'help.GetConfig', 'help.GetAppConfig', 'users.GetUsers',
    'messages.GetScheduledMessages', 'messages.GetScheduledHistory', 'messages.GetWebPagePreview', 'messages.GetHistory', 'updates.GetState', 'messages.GetPeerDialogs',
    'channels.GetFullChannel', 'channels.GetSendAs', 'messages.GetDiscussionMessage', 'messages.GetReplies', 'messages.GetSavedDialogs', 'messages.GetSavedDialogsByID', 'messages.GetSavedHistory', 'messages.GetRichMessage']);
  /** File parts of a media row and the storing of an album file. They are no message; they are allowed only while that row's send is the open step. */
  const parts = new Set(['upload.SaveFilePart', 'upload.SaveBigFilePart', 'messages.UploadMedia']);
  const writes = new Set(['messages.SendMessage', 'messages.SendMedia', 'messages.SendMultiMedia', 'messages.ForwardMessages', 'messages.DeleteScheduledMessages', 'messages.SaveDraft',
    'messages.ToggleTodoCompleted', 'messages.AppendTodoList']);
  let permitted = null;
  /** The photos and documents Telegram stored without a message since the open step began, in the order they were stored. */
  let storedIds = [];
  /** The same, as a request names them: a stored photo or document with its access hash and file reference. */
  let storedHeld = [];
  let sentIds = [];
  /** Called once a write of the open step has its reply: a row stops its own request there, as the owner can. */
  let afterWrite = null;
  /** How Telegram reported the last removal from the queue: which updates, how many entries each names, and how many posts. */
  let removal = null;
  const channelOf = peer => (peer?.className === 'InputPeerChannel' || peer?.className === 'InputChannel' ? String(BigInt(String(peer.channelId)) + 1000000000000n) : '');
  /** The discussion group of the test channel once Telegram named it: the one other chat of the scenario, written to only in its own section. */
  let discussion = null;
  /** The supergroup of the direct messages of the test channel once Telegram named it, written to only in its own section. */
  let directs = null;
  const ours = numeric => numeric === channel.id.slice(1) || (discussion !== null && numeric === discussion.numeric) || (directs !== null && numeric === directs.numeric);
  /** In the direct messages the test account is the one reader: the Premium account, which owns the channel, answers no one else. */
  const reader = peer => peer?.className === 'InputPeerUser' && String(peer.userId) === String(actor.tgUserId);
  const inDirects = peer => directs !== null && channelOf(peer) === directs.numeric;
  /** The gateway reports a write the guard refused as an outcome it cannot know. The reason is kept and fails the run. */
  const guard = (id, request) => {
    check(id === speaker, 'Account switch refused.');
    const method = request.className;
    check(reads.has(method) || writes.has(method) || (parts.has(method) && permitted?.upload === true && (method !== 'messages.UploadMedia' || permitted.stores === true)),
      'Method outside the live scenario: ' + method);
    if (method === 'contacts.ResolveUsername') check(request.username?.toLowerCase() === channel.handle.slice(1), 'Only ' + channel.handle + ' may be resolved.');
    // The thread of a reader names the reader as its peer, inside the direct messages of the test channel.
    if (method === 'messages.GetSavedHistory') check(inDirects(request.parentPeer) && reader(request.peer), 'Thread of another chat or reader refused.');
    else if (request.peer || request.channel) check(ours(channelOf(request.peer ?? request.channel)), 'Request to another numeric chat refused.');
    if (method === 'messages.GetSavedDialogs') check(inDirects(request.parentPeer), 'Threads of another chat refused.');
    if (method === 'messages.GetSavedDialogsByID') check(inDirects(request.parentPeer) && request.ids?.length === 1 && reader(request.ids[0]), 'Threads of another chat or reader refused.');
    // An answer in the direct messages goes to the thread of the test account only.
    if (request.replyTo?.monoforumPeerId) check(inDirects(request.peer ?? request.toPeer) && reader(request.replyTo.monoforumPeerId), 'Answer to another reader refused.');
    // The group is named by Telegram, from the full record of the test channel; its senders are read only for the group.
    if (method === 'channels.GetFullChannel') check(channelOf(request.channel) === channel.id.slice(1), 'Full record of another chat refused.');
    if (method === 'channels.GetSendAs') check(discussion !== null && channelOf(request.peer) === discussion.numeric, 'Senders of another chat refused.');
    // The thread of a post is looked up only for a post of the test channel.
    if (method === 'messages.GetDiscussionMessage') check(channelOf(request.peer) === channel.id.slice(1), 'Thread of another chat refused.');
    // A reply may answer a message of the other chat of the scenario, never one of a third chat, and never a story.
    if (request.replyTo?.replyToPeerId) check(ours(channelOf(request.replyTo.replyToPeerId)), 'Reply to a message of another chat refused.');
    check(request.replyTo?.className !== 'InputReplyToStory', 'Reply to a story refused.');
    // A forward names two chats, and a channel lookup a list of them: each has to be the test channel.
    if (method === 'messages.ForwardMessages') check(channelOf(request.fromPeer) === channel.id.slice(1) && channelOf(request.toPeer) === channel.id.slice(1), 'Forward from or to another chat refused.');
    // The draft of a dialog is read only for the test channel.
    if (method === 'messages.GetPeerDialogs') check(request.peers?.length === 1 && channelOf(request.peers[0]?.peer) === channel.id.slice(1), 'Dialog of another chat refused.');
    if (method === 'channels.GetChannels') check(request.id?.length === 1 && ours(channelOf(request.id[0])), 'Lookup of another channel refused.');
    if (method === 'users.GetUsers') check(request.id?.length === 1 && request.id[0].className === 'InputUserSelf', 'Only the own account may be read.');
    if (writes.has(method)) {
      check(permitted && permitted.method === method && permitted.accept(request), 'The write does not match the approved scenario step.');
      // A plan of several parts opens the write of its next part; every other step is closed by its one write.
      permitted = permitted.then ?? null;
    }
  };
  tg.invoke = (id, request, options = {}) => {
    try { guard(id, request); } catch (error) {
      receipt.refused_by_guard = { method: String(request?.className), reason: String(error?.message ?? error).slice(0, 300) };
      console.error('The harness refused ' + receipt.refused_by_guard.method + ': ' + receipt.refused_by_guard.reason);
      throw error;
    }
    let answer = realInvoke(id, request, { ...options, expectedTelegramUserId: actorOf(id).tgUserId });
    // The IDs Telegram gave to the messages of each write of the open step, in the order of the writes: a later part has to answer exactly these.
    if (writes.has(request.className)) {
      answer = answer.then(reply => {
        sentIds.push((reply?.updates ?? []).filter(update => update.className === 'UpdateMessageID').map(update => update.id));
        const then = afterWrite;
        afterWrite = null;
        then?.();
        return reply;
      });
    }
    if (request.className === 'messages.DeleteScheduledMessages') {
      answer = answer.then(reply => {
        removal = { reply: reply?.className ?? null, updates: (reply?.updates ?? (reply?.update ? [reply.update] : [])).map(update => ({ update: update.className,
          ...(update.className === 'UpdateDeleteScheduledMessages' ? { same_chat: peerKeyOfPeer(update.peer) === channel.id, entries: update.messages?.length ?? null, posts: update.sentMessages?.length ?? null } : {}) })) };
        return reply;
      });
    }
    // What Telegram stored for a file of the open step: the send request has to name exactly these, each in its place.
    return request.className !== 'messages.UploadMedia' ? answer
      : answer.then(media => {
        storedIds.push(String(media?.photo?.id ?? media?.document?.id ?? ''));
        const kept = media?.photo ?? media?.document;
        storedHeld.push(kept ? new (media.photo ? Api.InputPhoto : Api.InputDocument)({ id: kept.id, accessHash: kept.accessHash, fileReference: kept.fileReference }) : null);
        return media;
      });
  };
  // `upload` allows the parts of a file while the step is open; 'stored' also allows a file to be stored without a message, as the files of a poll are.
  const permit = (method, accept, upload = false) => { check(!permitted, 'A previous write step is still open.'); storedIds = []; storedHeld = []; sentIds = []; permitted = { method, accept, upload: upload !== false, stores: upload === 'stored' || method === 'messages.SendMultiMedia' }; };
  /** The writes of a plan of several parts, in order: each is open only after the one before it was made. Every file is uploaded and stored while the first is open, and none after it. */
  const permitSeries = steps => {
    check(!permitted, 'A previous write step is still open.');
    storedIds = [];
    storedHeld = [];
    sentIds = [];
    permitted = steps.reduceRight((then, step, index) => ({ ...step, upload: index === 0, stores: index === 0, then }), null);
  };

  services = buildServices(runtime, { ownerToolsets: true });
  ({ server } = createMcpServer({ services, principal: services.access.principalOf(userId), toolsets: ['core', 'write'], version: 'live-' + sha.slice(0, 7), log: runtime.log }));
  const [agent, daemon] = InMemoryTransport.createLinkedPair();
  sdk = new Client({ name: 'send-live', version: '1' });
  await server.connect(daemon);
  await sdk.connect(agent);
  // The harness reads the fields of each result, as a program does: it asks for them. A model reads the text, which is the default.
  const call = async (name, args) => {
    const r = await sdk.callTool({ name, arguments: name === 'tg_send' && args.op !== undefined ? { response_format: 'structured', ...args } : args });
    return { error: r.isError === true, text: r.content.filter(c => c.type === 'text').map(c => c.text).join('\n'), data: r.structuredContent ?? {} };
  };
  /** A call that sends nothing. When the gateway's own queue is busy it is repeated after the stated wait, as a client would. */
  const ok = async (name, args) => {
    let r = await call(name, args);
    for (let attempt = 0; attempt < 2 && r.error && /FLOOD_WAIT\s+The gateway queue/.test(r.text); attempt++) {
      const seconds = Number(/retry_after: (\d+)/.exec(r.text)?.[1] ?? 30);
      check(seconds <= 60, name + ' was asked to wait ' + seconds + ' seconds.');
      await new Promise(resolve => setTimeout(resolve, (seconds + 1) * 1000));
      r = await call(name, args);
    }
    check(!r.error, name + ' failed: ' + r.text.replace(/\s+/g, ' ').slice(0, 400));
    return r;
  };
  /** A confirmation is never repeated, so each one starts with room in the minute for its own calls. */
  const room = async (id = accountId) => {
    for (let lane = tg.laneStatus(id); lane.callsInWindow > lane.perMinute - 25; lane = tg.laneStatus(id)) await new Promise(resolve => setTimeout(resolve, 2000));
  };
  /** The discussion group Telegram links to the test channel, as the Premium account that owns it reads it. The harness does not guess it. */
  const linkDiscussion = async () => {
    await tg.invoke(premiumId, new Api.contacts.ResolveUsername({ username: channel.handle.slice(1) }));
    const full = await tg.invoke(premiumId, new Api.channels.GetFullChannel({ channel: toInputChannel(storage.entities.get(premiumId, channel.id)) }));
    const linked = full.fullChat?.linkedChatId;
    check(linked !== undefined && linked !== null, 'The test channel has no discussion group.');
    const groupKey = peerKey({ kind: 'channel', id: BigInt(String(linked)) });
    const group = storage.entities.get(premiumId, groupKey);
    check(group?.kind === 'channel' && group.meta?.broadcast !== true, 'The discussion group is not known to the account as a group.');
    discussion = { id: groupKey, numeric: groupKey.slice(1) };
    return group;
  };

  /** A message of the discussion group as Telegram returns it to the Premium account that owns the group. */
  const groupMessage = async id => {
    const read = await tg.invoke(premiumId, new Api.channels.GetMessages({ channel: toInputChannel(storage.entities.get(premiumId, discussion.id)), id: [new Api.InputMessageID({ id })] }));
    return read.messages.find(m => m.className === 'Message' && m.id === id && peerKeyOfPeer(m.peerId) === discussion.id);
  };

  /** Prepare a message of the Premium account in the group, check its preview, confirm it under the standing consent and read it back. */
  const routed = async (row, chat, content, request, shows, accept) => {
    receipt.stage = row;
    await room(premiumId);
    const prepared = await ok('tg_send', { op: 'prepare', account: premiumId, chat, content, request_json: JSON.stringify({ ...request, silent: true }) });
    check(prepared.data.operation === 'prepare' && prepared.data.kind === 'text' && prepared.data.approval_id, row + ': the preparation lacks the contract markers or its approval.');
    const to = prepared.text.split('\n').find(line => line.includes('To: ')) ?? '';
    check(to.includes('ID ' + discussion.id + ')') && prepared.text.includes('Telegram ID ' + premium.tgUserId) && shows.every(text => prepared.text.includes(text)),
      row + ': the preview does not show where the message goes: ' + prepared.text.slice(0, 600));
    console.log(JSON.stringify({ row, intent: prepared.data.intent_id, digest: prepared.data.digest, preview_bytes: Buffer.byteLength(prepared.text), authorization: consent.policy }));
    save(journalPath, { sha, marker, row, intent_id: prepared.data.intent_id });
    permit('messages.SendMessage', r => r.message === content && r.silent === true && r.scheduleDate === undefined && channelOf(r.peer) === discussion.numeric && r.sendAs === undefined
      && r.replyTo?.className === 'InputReplyToMessage' && accept(r.replyTo));
    const done = await call('tg_confirm', { approval_id: prepared.data.approval_id });
    unlinkSync(journalPath);
    const result = { row, state: done.data.state ?? 'error', message_id: done.data.message_id ?? null, differences: done.data.differences ?? null,
      ...(done.error ? { error: done.text.replace(/\s+/g, ' ').slice(0, 300) } : {}) };
    receipt.rows.push(result);
    save(receiptPath, receipt);
    check(result.state === 'verified' && result.differences?.length === 0, row + ' was not verified: ' + JSON.stringify(result));
    // How Telegram stores the reply: where it leads, in which thread, and what it shows of the answered message.
    const delivered = await groupMessage(result.message_id);
    check(delivered?.message === content, row + ': the delivered message is not in the discussion group.');
    const header = delivered.replyTo?.className === 'MessageReplyHeader' ? delivered.replyTo : null;
    receipt.rows.push({ row: row + '_read_back', reply_to: header?.replyToMsgId ?? null, top: header?.replyToTopId ?? null, peer: header?.replyToPeerId ? peerKeyOfPeer(header.replyToPeerId) : null,
      quote: header?.quote === true, quote_offset: header?.quoteOffset ?? null, reply_from: Boolean(header?.replyFrom), reply_media: Boolean(header?.replyMedia), todo_item: header?.todoItemId ?? null,
      replies_counted: delivered.replies?.replies ?? null });
    save(receiptPath, receipt);
    return { prepared, result, header };
  };

  const clock = await tg.invoke(accountId, new Api.updates.GetState());
  check(Number.isSafeInteger(clock.date) && Math.abs(clock.date - Date.now() / 1000) < 180, 'Telegram time and the local clock differ.');
  const marker = randomBytes(6).toString('hex');
  const tag = '[PR-LIVE ' + marker + ']';
  const send = (content, request) => ({ op: 'prepare', account: poster, chat: channel.handle, ...(content === '' ? {} : { content }), request_json: JSON.stringify(request) });

  /** Prepare, show the preview on stdout, confirm under the standing consent and return the outcome. */
  async function publish(row, content, request, expectText, method = 'messages.SendMessage', extra = () => true, upload = false, keepJournal = false) {
    receipt.stage = row;
    await room(poster);
    const prepared = await ok('tg_send', send(content, request));
    check(prepared.data.operation === 'prepare' && prepared.data.contract_version === 1 && prepared.data.kind === (request.price_stars !== undefined ? 'paid' : request.album ? 'album' : request.media ? 'media' : ['poll', 'contact', 'location', 'dice', 'forward'].find(kind => request[kind] !== undefined) ?? 'text') && prepared.data.approval_id,
      row + ': the preparation lacks the contract markers or its approval.');
    check(prepared.text.includes('To: ' + channel.handle + ' (channel, ID ' + channel.id + ')') && prepared.text.includes('Telegram ID ' + actorOf(poster).tgUserId),
      row + ': the preview names another destination or sender.');
    console.log(JSON.stringify({ row, intent: prepared.data.intent_id, digest: prepared.data.digest, preview_bytes: Buffer.byteLength(prepared.text), authorization: consent.policy }));
    save(journalPath, { sha, marker, row, intent_id: prepared.data.intent_id });
    // An album request carries its texts in its items: the row checks them itself.
    // A message that is not scheduled carries no date: Telegram would queue it instead of publishing it.
    permit(method, r => (expectText === null || r.message === expectText) && r.silent === true && (request.schedule ? Number.isInteger(r.scheduleDate) : r.scheduleDate === undefined) && extra(r), upload);
    const done = await call('tg_confirm', { approval_id: prepared.data.approval_id });
    // A row that leaves an entry in the schedule queue keeps the journal until it has removed the entry: an interrupted run is then noticed.
    if (!keepJournal) unlinkSync(journalPath);
    // A refusal answers as an error without a state: the record says whether anything was sent.
    const recorded = done.data.state ?? (await call('tg_send', { op: 'status', account: poster, request_json: JSON.stringify({ intent_id: prepared.data.intent_id }) })).data.state;
    const result = { row, state: recorded ?? 'error', message_id: done.data.message_id ?? null, namespace: done.data.namespace ?? null,
      link: done.data.link ?? null, differences: done.data.differences ?? null, ...(done.data.message_ids ? { message_ids: done.data.message_ids, links: done.data.links ?? null } : {}),
      ...(done.data.dice_value !== undefined ? { dice_value: done.data.dice_value } : {}), ...(done.error ? { error: done.text.replace(/\s+/g, ' ').slice(0, 300) } : {}) };
    receipt.rows.push(result);
    save(receiptPath, receipt);
    return { prepared, done, result };
  }

  /**
   * Let the gateway cancel exactly these entries of an intent under an approval of its own, and prove it in the queue. Whatever goes
   * wrong, an entry of this run that still waits is removed before anything is judged: `ours` says which entry is one.
   */
  async function cancelQueued(row, intentId, ids, ours, shows) {
    receipt.stage = row;
    save(journalPath, { sha, marker, row, scheduled_ids: ids });
    const target = toInputPeer(storage.entities.get(poster, channel.id));
    const waiting = async () => {
      const read = await tg.invoke(poster, new Api.messages.GetScheduledMessages({ peer: target, id: ids }));
      return (read.messages ?? []).filter(m => m.className === 'Message' && ids.includes(m.id) && peerKeyOfPeer(m.peerId) === channel.id);
    };
    let failed = null;
    let cancelled = null;
    removal = null;
    try {
      const asked = await ok('tg_send', { op: 'cancel_scheduled', account: poster, request_json: JSON.stringify({ intent_id: intentId }) });
      check(asked.data.operation === 'cancel_scheduled' && asked.data.intent_id === intentId && JSON.stringify(asked.data.entries) === JSON.stringify(ids) && asked.data.approval_id,
        row + ': the preparation does not name exactly the queued entries.');
      check(asked.text.includes('Chat: ' + channel.handle + ' (channel, ID ' + channel.id + ')') && ids.every(id => asked.text.includes(' entry ' + id + ': ')) && shows.every(text => asked.text.includes(text)),
        row + ': the preview does not show the chat and every entry.');
      check(!asked.text.includes('not as it was approved'), row + ': the preview says that an entry is not as it was approved.');
      await room(poster);
      permit('messages.DeleteScheduledMessages', r => JSON.stringify(r.id) === JSON.stringify(ids));
      cancelled = await call('tg_confirm', { approval_id: asked.data.approval_id });
      check(!permitted, row + ': no removal was sent.');
    } catch (err) { failed = err; }
    permitted = null;
    const left = (await waiting()).filter(ours).map(m => m.id);
    if (left.length) {
      permit('messages.DeleteScheduledMessages', r => JSON.stringify(r.id) === JSON.stringify(left));
      await tg.invoke(poster, new Api.messages.DeleteScheduledMessages({ peer: target, id: left }), { write: true, singleAttempt: true });
      receipt.rows.push({ row: row + '_fallback', removed: left.length });
    }
    check((await waiting()).length === 0, row + ': an entry is still in the queue.');
    unlinkSync(journalPath);
    const settled = await ok('tg_send', { op: 'status', account: poster, request_json: JSON.stringify({ intent_id: intentId }) });
    receipt.rows.push({ row, state: settled.data.state, namespace: 'scheduled', cancelled_ids: ids, cancellation: settled.data.cancellation ?? null, reply: removal, text: (cancelled?.text ?? '').replace(/\s+/g, ' ').slice(0, 200) });
    save(receiptPath, receipt);
    if (failed) throw failed;
    check(left.length === 0, row + ': the gateway left an entry in the queue.');
    const known = settled.data.cancellation;
    check(!cancelled.error && cancelled.text.startsWith('Done: ') && cancelled.data.state === 'cancelled' && settled.data.state === 'cancelled' && JSON.stringify(known?.cancelled) === JSON.stringify(ids)
      && known.published.length === 0 && known.unclear.length === 0 && known.untouched.length === 0, row + ' was not reported as cancelled: ' + cancelled.text.slice(0, 300));
    // Once more: nothing is left to cancel, and nothing is sent.
    check((await call('tg_send', { op: 'cancel_scheduled', account: poster, request_json: JSON.stringify({ intent_id: intentId }) })).text.includes('Nothing is left to cancel.'), row + ': a cancelled request could be cancelled again.');
  }

  /** Posts of this run that a later row forwards. */
  const published = { photo: null, album: null, poll: null, cover: null, live: null };

  // Row 0: reference and refusals that must not reach Telegram writes.
  receipt.stage = 'contract';
  const reference = await ok('tg_send', { op: 'capabilities', account: accountId, chat: channel.handle, request_json: '{"kind":"text"}' });
  // The direct messages of the channel need no right to post: the account writes there as a reader. Checklists are written only in the
  // discussion group, and rich messages only by the Premium account.
  const posts = selected.some(name => !['direct', 'checklist', 'rich', 'paid', ...RICH_ROWS].includes(name));
  check((!posts || reference.text.includes('Posting: allowed for this account')) && reference.text.includes('Read-back: available'), 'The account cannot post to or read the test channel: '
    + reference.text.split('\n').filter(text => /^(?:Posting|Read-back):/.test(text)).join(' '));
  const limit = Number(/Text limit: (\d+) characters/.exec(reference.text)?.[1]);
  // Without the request for fields the reply is its text alone, with the markers in its first line.
  const plain = await sdk.callTool({ name: 'tg_send', arguments: { op: 'capabilities' } });
  check(plain.structuredContent === undefined && plain.content[0]?.text?.startsWith('tg_send contract v1'), 'A reply without response_format carried structuredContent, or its text no markers.');
  check((await call('tg_send', { op: 'prepare', account: accountId, chat: channel.handle, content: 'x', request_json: '{"replyTo":1}' })).text.includes('unknown key "replyTo"'), 'An unknown key was accepted.');
  check((await call('tg_send', { op: 'prepare', account: accountId, chat: channel.handle, content: 'x', text: 'x' })).error, 'Legacy text was accepted together with op.');
  // What the account is entitled to decides which rows can be qualified at all: read it, never assume it.
  const [self] = await tg.invoke(accountId, new Api.users.GetUsers({ id: [new Api.InputUserSelf()] }));
  const settings = await tg.invoke(accountId, new Api.help.GetAppConfig({ hash: 0 }));
  const entries = settings.className === 'help.AppConfig' && settings.config.className === 'JsonObject' ? settings.config.value : [];
  const relevant = Object.fromEntries(entries.filter(entry => /rich|caption_length|message_length|upload_max|page_block|about_length|poll|todo|dice|quote|stars_paid_post/i.test(entry.key))
    .map(entry => [entry.key, 'value' in entry.value && typeof entry.value.value !== 'object' ? entry.value.value : entry.value.className]));
  receipt.rows.push({ row: 'contract', text_limit: limit, premium: self?.premium === true, app_config: relevant });

  /** Posts of the test channel as Telegram returns them to the harness itself. */
  const postsOf = async ids => {
    const read = await tg.invoke(speaker, new Api.channels.GetMessages({ channel: toInputChannel(storage.entities.get(speaker, channel.id)), id: ids.map(id => new Api.InputMessageID({ id })) }));
    return ids.map(id => read.messages.find(m => m.className === 'Message' && m.id === id && peerKeyOfPeer(m.peerId) === channel.id));
  };
  const shape = entities => (entities ?? []).map(entity => entity.className + ':' + entity.offset + ':' + entity.length).sort().join(',');
  /** A reply of a request that quotes exactly these words of that post, at that place, with these ranges, and names nothing else. */
  const quoteIs = (reply, target, quote, place, kept) => reply?.className === 'InputReplyToMessage' && reply.replyToMsgId === target && reply.quoteText === quote && reply.quoteOffset === place
    && shape(reply.quoteEntities) === kept && [reply.topMsgId, reply.replyToPeerId, reply.monoforumPeerId, reply.todoItemId, reply.pollOption].every(value => value === undefined);
  /** The reply header of a delivered message that carries exactly that quote. */
  const quoted = (header, target, quote, place, kept) => header?.replyToMsgId === target && header.quote === true && header.quoteText === quote && (header.quoteOffset ?? 0) === place && shape(header.quoteEntities) === kept;

  if (section('text')) {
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

  // Replies that quote the two posts above. The gateway finds the words in the post; the harness pins the place and the ranges it expects,
  // and reads the delivered reply itself.
  const quoting = async (row, target, source, quote, kept, { place = source.indexOf(quote), request = {}, content = tag + ' ' + row.replace(/_/g, ' '), method = 'messages.SendMessage' } = {}) => {
    const sent = await publish(row, content, { reply_to: target, quote, silent: true, ...request }, content, method, r => quoteIs(r.replyTo, target, quote, place, kept));
    check(sent.result.state === 'verified' && sent.result.differences?.length === 0, row + ' was not verified: ' + JSON.stringify(sent.result));
    check(sent.prepared.text.includes('reply to message ' + target + ' with a quote of it') && sent.prepared.text.includes(' quote ---\n'), row + ': the preview does not show the quote.');
    const header = (await postsOf([sent.result.message_id]))[0]?.replyTo;
    check(quoted(header, target, quote, place, kept), row + ': the delivered reply does not carry the approved quote: ' + JSON.stringify({ quote: header?.quote, text: header?.quoteText, offset: header?.quoteOffset, ranges: shape(header?.quoteEntities) }));
    return sent;
  };
  // Words with three styles a quote keeps.
  await quoting('reply_quote', styled.result.message_id, plainOfMarkdown, 'italic underline strike', 'MessageEntityItalic:0:6,MessageEntityStrike:17:6,MessageEntityUnderline:7:9');
  // Words under a link: the quote carries them without it.
  await quoting('reply_quote_link', styled.result.message_id, plainOfMarkdown, 'Link: Telegram', '');
  // Words that stand twice in the post: the second place is asked for, and Telegram is told where it is.
  await quoting('reply_quote_second', styled.result.message_id, plainOfMarkdown, 'line', '', { place: plainOfMarkdown.lastIndexOf('line'), request: { quote_occurrence: 2 } });
  // The first words of the post: a quote at the very start, in the bold of the first line.
  await quoting('reply_quote_start', styled.result.message_id, plainOfMarkdown, tag, 'MessageEntityBold:0:' + tag.length);
  // Words after an emoji made of several parts: the place counts in the units Telegram uses.
  await quoting('reply_quote_emoji', ranges.result.message_id, plain, 'ranges', 'MessageEntityBold:0:6');
  // The emoji itself, copied as the read tools show it, without the joiner between its parts: the quote takes it whole, joiner included.
  const coder = String.fromCodePoint(0x1f469, 0x200d, 0x1f4bb);
  await quoting('reply_quote_joined', ranges.result.message_id, plain, 'plain ' + coder, '', { request: { quote: 'plain ' + String.fromCodePoint(0x1f469, 0x1f4bb) } });
  // A message without a text of its own that quotes: a contact.
  await quoting('reply_quote_contact', styled.result.message_id, plainOfMarkdown, 'quoted line', '', { content: '', method: 'messages.SendMedia', request: { contact: { phone: '+15550100', first_name: 'PR live', last_name: marker } } });
  check((await call('tg_send', send(tag + ' no such words', { reply_to: styled.result.message_id, quote: 'words the post does not hold', silent: true }))).text.includes('is not a part of the text of message'),
    'A quote the post does not hold was accepted for approval.');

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

  }

  // Media rows: generated files, each staged, previewed with its digest, uploaded after the approval and read back.
  const { assets } = services.writeGate;
  const stagedAssets = [];
  const stage = async (name, bytes, type, account = accountId) => {
    const id = (await assets.begin(userId, account, { filename: name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })).record.id;
    for (let offset = 0; offset < bytes.length; offset += assets.policy.chunkBytes) await assets.append(userId, id, offset, bytes.subarray(offset, offset + assets.policy.chunkBytes));
    const view = await assets.finalize(userId, id);
    check(view.record.sniffed?.type === type, name + ' was recognized as ' + view.record.sniffed?.type + ', not as ' + type + '.');
    stagedAssets.push(id);
    return id;
  };
  const attributeOf = (r, name) => r.media?.attributes?.find(a => a.className === name);
  const media = async (row, name, bytes, type, content, request, expectText, accept) => {
    const asset = await stage(name, bytes, type);
    const sent = await publish(row, content, { media: asset, silent: true, ...request }, expectText, 'messages.SendMedia', accept, true);
    check(sent.prepared.text.includes('SHA-256 ' + createHash('sha256').update(bytes).digest('hex').slice(0, 16)), row + ': the preview does not carry the digest of the file.');
    check(sent.result.state === 'verified', row + ' was not verified: ' + JSON.stringify(sent.result));
    return sent;
  };

  // A photo with a formatted caption, then the same bytes as an original document.
  const image = pngImage(640, 400, tag);
  if (section('media', 'photo_caption')) {
    const photo = await media('photo_caption', 'pr-live-' + marker + '.png', image, 'png', '**' + tag + ' photo**\nSource: [Telegram](https://telegram.org/)', {}, tag + ' photo\nSource: Telegram',
      r => r.media?.className === 'InputMediaUploadedPhoto' && r.entities?.length === 2);
    check(photo.prepared.text.includes('Attachment: photo'), 'The preview does not name the presentation.');
    published.photo = photo.result.message_id;
    // Staging the same bytes under the same name again transfers nothing and returns the same asset.
    const restaged = await assets.begin(userId, accountId, { filename: 'pr-live-' + marker + '.png', bytes: image.length, sha256: createHash('sha256').update(image).digest('hex') });
    check(restaged.reused === true && restaged.record.id === stagedAssets[0], 'An identical file was staged a second time.');
  }
  if (section('media', 'document_original')) {
    await media('document_original', 'pr-live-' + marker + '-original.png', image, 'png', tag + ' original file', { as: 'document' }, tag + ' original file',
      r => r.media?.className === 'InputMediaUploadedDocument' && r.media.forceFile === true && r.media.mimeType === 'image/png');
  }

  // A GIF, which Telegram stores as a silent MP4, and music with tags.
  if (section('media', 'gif_animation')) {
    await media('gif_animation', 'pr-live-' + marker + '.gif', gifImage(96, 64, 3, tag), 'gif', tag + ' animation', {}, tag + ' animation',
      r => r.media?.className === 'InputMediaUploadedDocument' && r.media.mimeType === 'image/gif' && !!attributeOf(r, 'DocumentAttributeAnimated'));
  }
  if (section('media', 'audio_mp3')) {
    await media('audio_mp3', 'pr-live-' + marker + '.mp3', mp3Audio(200, tag), 'mp3', tag + ' audio', { title: 'Live tone ' + marker, performer: 'Gateway check' }, tag + ' audio',
      r => r.media?.mimeType === 'audio/mpeg' && attributeOf(r, 'DocumentAttributeAudio')?.title === 'Live tone ' + marker && attributeOf(r, 'DocumentAttributeAudio').duration === 6);
  }

  // Videos and a voice message need an encoder: they run when ffmpeg is installed on this machine.
  const picture = ['-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x240:rate=15'];
  const h264 = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];
  const encodedRow = async (row, name, args, run) => {
    if (!section('media', row)) return;
    const bytes = encoded(args, name, tag + ' ' + row);
    if (bytes) await run(bytes);
    else receipt.rows.push({ row, skipped: 'ffmpeg with the needed encoder is not available' });
  };
  const size = (r, w, h) => attributeOf(r, 'DocumentAttributeVideo')?.w === w && attributeOf(r, 'DocumentAttributeVideo').h === h;
  await encodedRow('video_mp4', 'clip.mp4', [...picture, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', ...h264, '-c:a', 'aac', '-shortest'], bytes =>
    media('video_mp4', 'pr-live-' + marker + '.mp4', bytes, 'mp4', tag + ' video', {}, tag + ' video',
      r => r.media?.mimeType === 'video/mp4' && size(r, 320, 240) && r.media.forceFile === undefined));
  // A video with a cover of its own and a second it starts to play at. The cover is a photo Telegram stores before the video is sent;
  // the request has to name exactly that photo, and the harness reads the delivered post itself.
  await encodedRow('video_cover', 'covered.mp4', [...picture, '-f', 'lavfi', '-i', 'sine=frequency=550:duration=3', ...h264, '-c:a', 'aac', '-shortest'], async bytes => {
    const video = await stage('pr-live-' + marker + '-covered.mp4', bytes, 'mp4');
    const cover = await stage('pr-live-' + marker + '-cover-of-video.png', pngImage(320, 240, tag + ' cover of a video'), 'png');
    const sent = await publish('video_cover', tag + ' video with a cover', { media: video, cover, start_at: 2, silent: true }, tag + ' video with a cover', 'messages.SendMedia',
      r => r.media?.className === 'InputMediaUploadedDocument' && r.media.mimeType === 'video/mp4' && size(r, 320, 240) && r.media.videoTimestamp === 2
        && r.media.videoCover?.className === 'InputPhoto' && storedIds.length === 1 && storedIds[0] !== '' && String(r.media.videoCover.id) === storedIds[0], 'stored');
    check(sent.prepared.text.includes('cover shown before it plays: "pr-live-' + marker + '-cover-of-video.png"') && sent.prepared.text.includes('starts to play at second 2'), 'video_cover: the preview does not show the cover and the starting second.');
    const shown = (await postsOf([sent.result.message_id ?? 0]))[0]?.media;
    receipt.rows.push({ row: 'video_cover_stored', cover: shown?.videoCover?.className ?? null, same_photo: String(shown?.videoCover?.id ?? '') === storedIds[0], timestamp: shown?.videoTimestamp ?? null });
    check(sent.result.state === 'verified', 'video_cover was not verified: ' + JSON.stringify(sent.result));
    check(String(shown?.videoCover?.id ?? '') === storedIds[0] && shown.videoTimestamp === 2, 'video_cover: the delivered video does not carry the stored cover and the starting second.');
    published.cover = { id: sent.result.message_id, photo: storedIds[0] };
  });
  // A Live Photo: a still picture with a short video that moves it. The video is stored first, and the photo has to name exactly that stored file.
  if (section('media', 'live_photo')) {
    const still = encoded([...picture, '-frames:v', '1', '-q:v', '3'], 'still.jpg', tag + ' live still');
    const moving = encoded([...picture, ...h264, '-an'], 'moving.mp4', tag + ' live motion');
    if (still && moving) {
      const photo = await stage('pr-live-' + marker + '-live.jpg', still, 'jpeg');
      const motion = await stage('pr-live-' + marker + '-live.mp4', moving, 'mp4');
      const sent = await publish('live_photo', tag + ' live photo', { media: photo, motion, silent: true }, tag + ' live photo', 'messages.SendMedia',
        r => r.media?.className === 'InputMediaUploadedPhoto' && r.media.livePhoto === true && r.media.video?.className === 'InputDocument' && storedIds.length === 1 && storedIds[0] !== ''
          && String(r.media.video.id) === storedIds[0], 'stored');
      const shown = sent.result.message_id ? (await postsOf([sent.result.message_id]))[0]?.media : undefined;
      receipt.rows.push({ row: 'live_photo_stored', media: shown?.className ?? null, live: shown?.livePhoto === true, video: shown?.video?.className ?? null, same_document: String(shown?.video?.id ?? '') === storedIds[0] });
      check(sent.result.state === 'verified', 'live_photo was not verified: ' + JSON.stringify(sent.result));
      check(sent.prepared.text.includes('a Live Photo, moving by "pr-live-' + marker + '-live.mp4"'), 'live_photo: the preview does not name the moving part.');
      check(shown?.livePhoto === true && String(shown.video?.id ?? '') === storedIds[0], 'live_photo: the delivered photo does not move by the stored video.');
      published.live = { id: sent.result.message_id, video: storedIds[0] };
    } else receipt.rows.push({ row: 'live_photo', skipped: 'ffmpeg with the needed encoder is not available' });
  }
  // A recording without a sound track stays a video only because the request says so: read-back proves Telegram kept it one.
  await encodedRow('video_soundless', 'mute.mp4', [...picture, ...h264, '-an'], bytes =>
    media('video_soundless', 'pr-live-' + marker + '-mute.mp4', bytes, 'mp4', tag + ' video without sound', {}, tag + ' video without sound',
      r => r.media?.nosoundVideo === true && size(r, 320, 240) && !attributeOf(r, 'DocumentAttributeAnimated')));
  // The same kind of file sent as an animation is shown as a GIF.
  await encodedRow('animation_mp4', 'loop.mp4', [...picture, ...h264, '-an'], bytes =>
    media('animation_mp4', 'pr-live-' + marker + '-loop.mp4', bytes, 'mp4', tag + ' MP4 animation', { as: 'animation' }, tag + ' MP4 animation',
      r => r.media?.nosoundVideo === undefined && !!attributeOf(r, 'DocumentAttributeAnimated') && size(r, 320, 240)));
  await encodedRow('voice_opus', 'voice.ogg', ['-f', 'lavfi', '-i', 'sine=frequency=330:duration=3', '-c:a', 'libopus', '-b:a', '24k', '-ac', '1'], bytes =>
    media('voice_opus', 'pr-live-' + marker + '.ogg', bytes, 'ogg', '', { as: 'voice' }, '',
      r => r.media?.mimeType === 'audio/ogg' && attributeOf(r, 'DocumentAttributeAudio')?.voice === true));


  // A paid post: one message whose photos and videos a reader opens for a price in Stars. Sending it spends nothing; the channel has to allow it.
  // The Premium account owns the channel and posts them: selling the files of a post is a right of the channel's owner and admins.
  if (section('paid')) {
    receipt.stage = 'paid_allowed';
    speaker = premiumId;
    poster = premiumId;
    await tg.invoke(premiumId, new Api.contacts.ResolveUsername({ username: channel.handle.slice(1) }));
    const reference = await ok('tg_send', { op: 'capabilities', account: premiumId, chat: channel.handle, request_json: '{"kind":"media"}' });
    const line = reference.text.split('\n').find(text => text.startsWith('Paid posts:')) ?? null;
    receipt.rows.push({ row: 'paid_allowed', line });
    if (!line?.startsWith('Paid posts: allowed')) receipt.rows.push({ row: 'paid', skipped: 'Telegram does not allow paid posts in the test channel: ' + line });
    else {
      /**
       * One paid post of these files at this price: each file is stored first, and the post names exactly those, in order. With `schedule`
       * it waits in the queue, which keeps the journal of the run until the row has removed it.
       */
      const paid = async (row, files, price, content, expectText, schedule) => {
        const staged = [];
        for (const [name, bytes, type] of files) staged.push(await stage(name, bytes, type, premiumId));
        const request = { ...(files.length === 1 ? { media: staged[0] } : { album: staged }), price_stars: price, silent: true, ...(schedule ? { schedule } : {}) };
        const sent = await publish(row, content, request, expectText, 'messages.SendMedia', r => r.media?.className === 'InputMediaPaidMedia' && String(r.media.starsAmount) === String(price)
          && r.media.extendedMedia?.length === files.length && storedIds.length === files.length
          && r.media.extendedMedia.every((held, index) => held.className === (files[index][2] === 'png' ? 'InputMediaPhoto' : 'InputMediaDocument') && String(held.id?.id) === storedIds[index])
          && (schedule ? r.scheduleDate === schedule.at && r.scheduleRepeatPeriod === schedule.repeat : r.scheduleRepeatPeriod === undefined), 'stored', Boolean(schedule));
        check(sent.prepared.text.includes('Price: a reader pays ' + price + ' Star' + (price === 1 ? '' : 's') + ' to open the'), row + ': the preview does not state the price.');
        check(sent.prepared.text.includes('Sending the post costs this account no Stars.'), row + ': the preview does not set the price apart from the cost of sending.');
        if (schedule) return sent;
        // What Telegram shows the account that posted it: the files whole, or the previews of a reader who has not paid.
        const shown = sent.result.message_id ? (await postsOf([sent.result.message_id]))[0]?.media : undefined;
        receipt.rows.push({ row: row + '_shown', media: shown?.className ?? null, stars: shown?.starsAmount !== undefined ? String(shown.starsAmount) : null,
          items: (shown?.extendedMedia ?? []).map(item => item.className + (item.media ? ':' + item.media.className : '')) });
        check(sent.result.state === 'verified', row + ' was not verified: ' + JSON.stringify(sent.result));
        return sent;
      };
      const photo = await paid('paid_photo', [['pr-live-' + marker + '-paid.png', pngImage(640, 400, tag + ' paid'), 'png']], 1, '**' + tag + ' paid photo**', tag + ' paid photo');
      published.paid = [photo.result.message_id];
      const clip = encoded([...['-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x240:rate=15'], '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-c:a', 'aac', '-shortest'], 'paid.mp4', tag + ' paid video');
      if (clip) {
        const pair = await paid('paid_album', [['pr-live-' + marker + '-paid2.png', pngImage(480, 320, tag + ' paid two'), 'png'], ['pr-live-' + marker + '-paid.mp4', clip, 'mp4']], 2,
          tag + ' paid album', tag + ' paid album');
        published.paid.push(pair.result.message_id);
      } else receipt.rows.push({ row: 'paid_album', skipped: 'ffmpeg with the needed encoder is not available' });
      // A paid post a week ahead that repeats every day: Telegram queues and repeats it as one message. It is read in the queue, where
      // the gateway shows its price and files, and removed again.
      const queuedText = tag + ' paid post scheduled, removed after the check';
      const queued = await paid('paid_scheduled', [['pr-live-' + marker + '-paid-queued.png', pngImage(560, 360, tag + ' paid queued'), 'png']], 3, queuedText, queuedText,
        { at: clock.date + 7 * 86_400, repeat: 86_400 });
      receipt.rows.push({ row: 'paid_scheduled_queue', state: queued.result.state, differences: queued.result.differences });
      const ours = m => m.message === queuedText;
      if (queued.result.state === 'scheduled_verified' && queued.result.message_id) {
        await cancelQueued('paid_scheduled_cancel', queued.prepared.data.intent_id, [queued.result.message_id], ours,
          [queuedText, 'paid post, a reader pays 3 Stars to open its file, file 1: photo', 'repeats every 1 d (86400 seconds)']);
      } else {
        // Whatever the outcome, nothing of this row stays in the queue.
        const target = toInputPeer(storage.entities.get(premiumId, channel.id));
        const left = (await tg.invoke(premiumId, new Api.messages.GetScheduledHistory({ peer: target, hash: bigInt.zero }))).messages?.filter(m => m.className === 'Message' && ours(m)).map(m => m.id) ?? [];
        if (left.length) {
          permit('messages.DeleteScheduledMessages', r => JSON.stringify(r.id) === JSON.stringify(left));
          await tg.invoke(premiumId, new Api.messages.DeleteScheduledMessages({ peer: target, id: left }), { write: true, singleAttempt: true });
        }
        unlinkSync(journalPath);
        check(false, 'paid_scheduled was not verified as a queue entry: ' + JSON.stringify(queued.result));
      }
    }
    speaker = accountId;
    poster = accountId;
  }

  if (section('album')) {
  // Albums: three photos with one caption, which Telegram shows under the group, and two documents with a caption each.
  const album = async (row, names, files, type, content, items, texts, accept) => {
    const staged = [];
    for (const [index, bytes] of files.entries()) staged.push(await stage(names[index], bytes, type));
    const sent = await publish(row, content, { album: staged.map((asset, index) => ({ media: asset, ...items[index] })), silent: true }, null, 'messages.SendMultiMedia',
      r => r.multiMedia?.length === files.length && r.multiMedia.every((single, index) => single.message === texts[index]) && new Set(r.multiMedia.map(single => String(single.randomId))).size === files.length && accept(r), true);
    check(sent.prepared.text.includes('Attachments: ' + files.length + ', shown in this order.'), row + ': the preview does not list the attachments.');
    check(sent.result.state === 'verified' && sent.result.message_ids?.length === files.length && sent.result.message_ids.every(Number.isSafeInteger),
      row + ' was not verified: ' + JSON.stringify(sent.result));
    return sent;
  };
  const views = [0, 1, 2].map(index => pngImage(480 + index * 16, 320, tag + ' view ' + index));
  const photos = await album('album_photos', views.map((_, index) => 'pr-live-' + marker + '-view' + index + '.png'), views, 'png', '**' + tag + ' album**', [{}, {}, {}],
    [tag + ' album', '', ''], r => r.multiMedia.every(single => single.media?.className === 'InputMediaPhoto') && r.multiMedia[0].entities?.length === 1);
  check(photos.prepared.text.includes('One item has a caption: Telegram shows it under the whole album.'), 'The preview does not say where the caption shows.');
  published.album = photos.result.message_ids;
  // An album that answers the first one and quotes its caption. What Telegram returns for each item of such an album is recorded.
  {
    const pair = [0, 1].map(index => pngImage(400 + index * 16, 300, tag + ' answer ' + index));
    const staged = [];
    for (const [index, bytes] of pair.entries()) staged.push(await stage('pr-live-' + marker + '-answer' + index + '.png', bytes, 'png'));
    const target = photos.result.message_ids[0];
    const answer = await publish('album_quote', tag + ' album that quotes', { album: staged, reply_to: target, quote: 'album', silent: true }, null, 'messages.SendMultiMedia',
      r => r.multiMedia?.length === 2 && r.multiMedia[0].message === tag + ' album that quotes' && r.multiMedia[1].message === '' && quoteIs(r.replyTo, target, 'album', (tag + ' album').lastIndexOf('album'), 'MessageEntityBold:0:5'), true);
    const headers = (await postsOf(answer.result.message_ids ?? [])).map(post => post?.replyTo);
    receipt.rows.push({ row: 'album_quote_headers', items: headers.map(header => ({ reply_to: header?.replyToMsgId ?? null, quote: header?.quote === true, text: header?.quoteText ?? null, offset: header?.quoteOffset ?? null })) });
    check(answer.result.state === 'verified' && answer.result.message_ids?.length === 2, 'album_quote was not verified: ' + JSON.stringify(answer.result));
  }
  const sheets = [0, 1].map(index => Buffer.from('%PDF-1.4\n% ' + tag + ' sheet ' + index + '\n%%EOF\n', 'latin1'));
  await album('album_documents', sheets.map((_, index) => 'pr-live-' + marker + '-sheet' + index + '.pdf'), sheets, 'pdf', '', [{ caption: tag + ' first sheet' }, { caption: tag + ' second sheet' }],
    [tag + ' first sheet', tag + ' second sheet'], r => r.multiMedia.every(single => single.media?.className === 'InputMediaDocument'));
  // A photo next to a recording without sound: Telegram must keep the recording a video, or the album is not sent.
  const recording = encoded(['-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x240:rate=15', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an'], 'mute.mp4', tag + ' album');
  if (recording) {
    const cover = pngImage(320, 240, tag + ' cover');
    const names = ['pr-live-' + marker + '-cover.png', 'pr-live-' + marker + '-recording.mp4'];
    const staged = [await stage(names[0], cover, 'png'), await stage(names[1], recording, 'mp4')];
    const mixed = await publish('album_mixed', tag + ' photo and video', { album: staged, silent: true }, null, 'messages.SendMultiMedia',
      r => r.multiMedia?.length === 2 && r.multiMedia[0].media?.className === 'InputMediaPhoto' && r.multiMedia[1].media?.className === 'InputMediaDocument' && r.multiMedia[0].message === tag + ' photo and video', true);
    check(mixed.result.state === 'verified' && mixed.result.message_ids?.length === 2, 'album_mixed was not verified: ' + JSON.stringify(mixed.result));
    // The same pair where the video has a cover of its own and a second it starts at: the cover is stored first, the video names it when it is stored and again in the album.
    const names2 = ['pr-live-' + marker + '-first.png', 'pr-live-' + marker + '-covered-item.mp4', 'pr-live-' + marker + '-item-cover.png'];
    const item = encoded(['-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x240:rate=15', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-an'], 'covered.mp4', tag + ' covered item');
    const parts = [await stage(names2[0], pngImage(320, 240, tag + ' first of covered'), 'png'), await stage(names2[1], item, 'mp4'), await stage(names2[2], pngImage(320, 240, tag + ' cover of an item'), 'png')];
    const covered = await publish('album_cover', tag + ' album with a covered video', { album: [parts[0], { media: parts[1], cover: parts[2], start_at: 1 }], silent: true }, null, 'messages.SendMultiMedia',
      // Three files are stored: the photo, the cover, then the video. The video of the album names the stored cover.
      r => r.multiMedia?.length === 2 && r.multiMedia[0].media?.className === 'InputMediaPhoto' && r.multiMedia[1].media?.className === 'InputMediaDocument' && storedIds.length === 3
        && r.multiMedia[0].message === tag + ' album with a covered video' && r.multiMedia[1].message === ''
        && r.multiMedia[1].media.videoCover?.className === 'InputPhoto' && String(r.multiMedia[1].media.videoCover.id) === storedIds[1] && r.multiMedia[1].media.videoTimestamp === 1
        && String(r.multiMedia[0].media.id?.id) === storedIds[0] && String(r.multiMedia[1].media.id?.id) === storedIds[2] && r.multiMedia[0].media.videoCover === undefined, true);
    const shown = (await postsOf(covered.result.message_ids ?? []))[1]?.media;
    receipt.rows.push({ row: 'album_cover_stored', cover: shown?.videoCover?.className ?? null, same_photo: String(shown?.videoCover?.id ?? '') === storedIds[1], timestamp: shown?.videoTimestamp ?? null });
    check(covered.result.state === 'verified' && covered.result.message_ids?.length === 2, 'album_cover was not verified: ' + JSON.stringify(covered.result));
    check(String(shown?.videoCover?.id ?? '') === storedIds[1] && shown.videoTimestamp === 1, 'album_cover: the delivered video of the album does not carry the stored cover and the starting second.');
    // A Live Photo as the first item of an album, next to a video: the moving part is stored first, the photo names it when it is stored,
    // and the item of the album names it again, without which Telegram sends the photo still.
    const still = encoded([...picture, '-frames:v', '1', '-q:v', '3'], 'album-still.jpg', tag + ' album live still');
    const moving = encoded([...picture, ...h264, '-an'], 'album-moving.mp4', tag + ' album live motion');
    const beside = encoded([...picture, ...h264, '-an'], 'album-beside.mp4', tag + ' album beside the live photo');
    if (still && moving && beside) {
      const files = [await stage('pr-live-' + marker + '-album-live.jpg', still, 'jpeg'), await stage('pr-live-' + marker + '-album-live.mp4', moving, 'mp4'),
        await stage('pr-live-' + marker + '-album-beside.mp4', beside, 'mp4')];
      const live = await publish('album_live', tag + ' album with a Live Photo', { album: [{ media: files[0], motion: files[1] }, files[2]], silent: true }, null, 'messages.SendMultiMedia',
        // Three files are stored: the moving part, the photo that names it, then the video beside it. The photo of the album names the moving part again.
        r => r.multiMedia?.length === 2 && storedIds.length === 3 && r.multiMedia[0].message === tag + ' album with a Live Photo' && r.multiMedia[1].message === ''
          && r.multiMedia[0].media?.className === 'InputMediaPhoto' && r.multiMedia[0].media.livePhoto === true && String(r.multiMedia[0].media.video?.id ?? '') === storedIds[0]
          && String(r.multiMedia[0].media.id?.id) === storedIds[1] && r.multiMedia[1].media?.className === 'InputMediaDocument' && r.multiMedia[1].media.video === undefined, true);
      const delivered = await postsOf(live.result.message_ids ?? []);
      receipt.rows.push({ row: 'album_live_stored', live: delivered[0]?.media?.livePhoto === true, same_document: String(delivered[0]?.media?.video?.id ?? '') === storedIds[0],
        beside: delivered[1]?.media?.className ?? null, grouped: delivered.length === 2 && String(delivered[0]?.groupedId) === String(delivered[1]?.groupedId) });
      check(live.result.state === 'verified' && live.result.message_ids?.length === 2, 'album_live was not verified: ' + JSON.stringify(live.result));
      check(live.prepared.text.includes('a Live Photo, moving by "pr-live-' + marker + '-album-live.mp4"'), 'album_live: the preview does not name the moving part.');
      check(delivered[0]?.media?.livePhoto === true && String(delivered[0].media.video?.id ?? '') === storedIds[0], 'album_live: the delivered photo of the album does not move by the stored video.');
    } else receipt.rows.push({ row: 'album_live', skipped: 'ffmpeg with the needed encoder is not available' });
  } else receipt.rows.push({ row: 'album_mixed', skipped: 'ffmpeg with libx264 is not available' });

  }

  // Every poll row, published or queued, pins what may be sent: the texts, the numbers and the options of its request, also the options it does not use.
  const pollShape = poll => JSON.stringify({ question: poll.question ?? null, answers: poll.answers ?? [], flags: [...(poll.flags ?? [])].sort(), countries: poll.countries ?? null, period: poll.period ?? null,
    date: poll.date ?? null, correct: poll.correct ?? null, solution: poll.solution ?? null, ranges: poll.ranges ?? [], media: poll.media ?? false });
  const POLL_FLAGS = ['closed', 'publicVoters', 'multipleChoice', 'quiz', 'openAnswers', 'revotingDisabled', 'shuffleAnswers', 'hideResultsUntilClose', 'subscribersOnly'];
  const sentPoll = r => (r.media?.className !== 'InputMediaPoll' ? '' : pollShape({ question: r.media.poll.question?.text, answers: (r.media.poll.answers ?? []).map(answer => answer.text?.text),
    flags: POLL_FLAGS.filter(name => r.media.poll[name] === true), countries: r.media.poll.countriesIso2, period: r.media.poll.closePeriod, date: r.media.poll.closeDate, correct: r.media.correctAnswers,
    solution: r.media.solution, ranges: (r.media.solutionEntities ?? []).map(entity => entity.className + ':' + entity.offset + ':' + entity.length),
    media: [r.media.attachedMedia, r.media.solutionMedia, ...(r.media.poll.answers ?? []).map(answer => answer.media)].some(Boolean) }));
  const pollIs = poll => r => sentPoll(r) === pollShape(poll);

  {
  // Messages without text or file: a poll, a quiz, a contact, a venue, a point and a dice.
  const special = async (row, content, request, accept) => {
    if (!section('special', row)) return null;
    const sent = await publish(row, content, { ...request, silent: true }, '', 'messages.SendMedia', accept);
    check(sent.result.state === 'verified', row + ' was not verified: ' + JSON.stringify(sent.result));
    return sent;
  };
  const poll = await special('poll_regular', tag + ' which day suits a release?', { poll: { answers: ['Monday', 'Wednesday', 'Friday'], multiple: true, close_in: '1d' } },
    pollIs({ question: tag + ' which day suits a release?', answers: ['Monday', 'Wednesday', 'Friday'], flags: ['multipleChoice'], period: 86_400 }));
  check(!poll || poll.prepared.text.includes('Answers, 3: 1. "Monday"  2. "Wednesday"  3. "Friday"'), 'The preview does not list the answers of the poll.');
  if (poll) published.poll = poll.result.message_id;
  await special('poll_quiz', tag + ' what is 2 + 2?', { poll: { answers: ['3', '4', '5'], correct: [2], solution: 'Two and two make **four**.', shuffle: true } },
    pollIs({ question: tag + ' what is 2 + 2?', answers: ['3', '4', '5'], flags: ['quiz', 'shuffleAnswers'], correct: [1], solution: 'Two and two make four.', ranges: ['MessageEntityBold:17:4'] }));
  // Options no earlier row carries. A channel poll is anonymous, so it cannot let voters add answers: Telegram answered that
  // combination with ANONYMOUS_OPEN_INVALID, and the gateway refuses it before approval.
  await special('poll_options', tag + ' options of a poll', { poll: { answers: ['First', 'Second'], hide_results: true, revoting_disabled: true, subscribers_only: true, countries: ['DE', 'AT'], close_in: '90m' } },
    pollIs({ question: tag + ' options of a poll', answers: ['First', 'Second'], flags: ['hideResultsUntilClose', 'revotingDisabled', 'subscribersOnly'], countries: ['DE', 'AT'], period: 5400 }));
  check(!section('special') || (await call('tg_send', send('Open?', { poll: { answers: ['Yes', 'No'], open_answers: true, public_voters: true } }))).text.includes('Voters cannot add answers to a poll in a channel'),
    'A poll Telegram refuses was accepted for approval.');
  // Two combinations Telegram's references do not settle: a quiz with several correct answers, and results hidden in a poll
  // that never closes by itself. What Telegram answers is recorded; a refusal is an answer too.
  for (const [row, content, request, shape] of [
    ['poll_quiz_multiple', tag + ' which are prime?', { answers: ['2', '3', '4', '5'], correct: [1, 2, 4], multiple: true }, { answers: ['2', '3', '4', '5'], flags: ['multipleChoice', 'quiz'], correct: [0, 1, 3] }],
    ['poll_hidden', tag + ' results hidden, no timer', { answers: ['First', 'Second'], hide_results: true }, { answers: ['First', 'Second'], flags: ['hideResultsUntilClose'] }],
  ]) {
    if (!section('special', row)) continue;
    const sent = await publish(row, content, { poll: request, silent: true }, '', 'messages.SendMedia', pollIs({ question: content, ...shape }));
    check(['verified', 'not_sent'].includes(sent.result.state), row + ' ended in doubt: ' + JSON.stringify(sent.result));
  }
  // A poll with a description: the text of its message, formatted like any text.
  if (section('special', 'poll_described')) {
    const asked = tag + ' a poll with a description';
    const shown = 'Synthetic description of ' + marker + '.\nMore: Telegram';
    // The description leaves with exactly its two ranges: the bold word and the link with its target.
    const ranges = 'MessageEntityBold:0:9:,MessageEntityTextUrl:' + shown.indexOf('Telegram') + ':8:https://telegram.org/';
    const described = await publish('poll_described', asked, { poll: { answers: ['Yes', 'No'], description: '**Synthetic** description of ' + marker + '.\nMore: [Telegram](https://telegram.org/)' }, silent: true },
      shown, 'messages.SendMedia', r => pollIs({ question: asked, answers: ['Yes', 'No'] })(r)
        && (r.entities ?? []).map(entity => entity.className + ':' + entity.offset + ':' + entity.length + ':' + (entity.url ?? '')).join(',') === ranges);
    check(described.result.state === 'verified', 'poll_described was not verified: ' + JSON.stringify(described.result));
    check(described.prepared.text.includes('description: ') && described.prepared.text.includes('<b>Synthetic</b> description of ' + marker + '.'), 'The preview does not show the description of the poll.');
  }
  // A poll with a picture and pictures on its answers, and a quiz with a file shown with its explanation. Each file is uploaded
  // and stored by Telegram without a message before the one request that sends the poll.
  /** A post of the run as Telegram returns it to the harness itself: where its files stand is not taken from the gateway's word alone. */
  const pollOf = async id => (await tg.invoke(accountId, new Api.channels.GetMessages({ channel: toInputChannel(storage.entities.get(accountId, channel.id)), id: [new Api.InputMessageID({ id })] })))
    .messages.find(m => m.className === 'Message' && m.id === id && peerKeyOfPeer(m.peerId) === channel.id)?.media;
  const fileId = file => String(file?.photo?.id ?? file?.document?.id ?? '');
  if (section('special', 'poll_files')) {
    const asked = tag + ' a poll with files';
    const files = [await stage('pr-live-' + marker + '-poll-cover.png', pngImage(640, 360, tag + ' poll cover'), 'png'), await stage('pr-live-' + marker + '-poll-choice.png', pngImage(320, 320, tag + ' poll choice'), 'png')];
    // The request names the two photos Telegram stored for this step, the first with the poll and the second on the first answer, and nothing else.
    // Telegram dropped a spoiler from every file of a poll it was asked for, so none is sent and the gateway refuses one before approval.
    const stored = (input, at) => input?.className === 'InputMediaPhoto' && storedIds[at] !== '' && String(input.id?.id) === storedIds[at] && input.spoiler !== true;
    check((await call('tg_send', send(asked, { poll: { answers: ['First', 'Second'], media: { media: files[0], spoiler: true } } }))).text.includes('it keeps no spoiler there'), 'A spoiler on a file of a poll was accepted for approval.');
    const filed = await publish('poll_files', asked, { poll: { answers: ['First', 'Second'], media: files[0], answer_media: [files[1], null], description: 'Synthetic files of ' + marker }, silent: true },
      'Synthetic files of ' + marker, 'messages.SendMedia', r => pollIs({ question: asked, answers: ['First', 'Second'], media: true })(r) && r.entities === undefined && storedIds.length === 2
        && stored(r.media.attachedMedia, 0) && stored(r.media.poll.answers[0].media, 1) && r.media.poll.answers[1].media === undefined && r.media.solutionMedia === undefined, 'stored');
    check(filed.result.state === 'verified', 'poll_files was not verified: ' + JSON.stringify(filed.result));
    check(filed.prepared.text.includes('File shown with the poll: photo, "pr-live-' + marker + '-poll-cover.png"') && filed.prepared.text.includes('File of answer 1: photo,'), 'The preview does not name the files of the poll.');
    const shown = await pollOf(filed.result.message_id);
    check(fileId(shown?.attachedMedia) === storedIds[0] && fileId(shown?.poll?.answers?.[0]?.media) === storedIds[1] && !shown.poll.answers[1].media && !shown.results?.solutionMedia,
      'poll_files: the delivered poll does not carry the stored photos in their places.');
  }
  // Files that Telegram keeps as documents: the original of a picture with the poll and a GIF, which Telegram converts, on an answer.
  if (section('special', 'poll_other_files')) {
    const asked = tag + ' a poll with a document and an animation';
    const files = [await stage('pr-live-' + marker + '-poll-original.png', pngImage(480, 270, tag + ' poll original'), 'png'), await stage('pr-live-' + marker + '-poll-loop.gif', gifImage(96, 64, 3, tag + ' poll'), 'gif')];
    const kept = (input, at) => input?.className === 'InputMediaDocument' && storedIds[at] !== '' && String(input.id?.id) === storedIds[at] && input.spoiler !== true;
    const other = await publish('poll_other_files', asked, { poll: { answers: ['First', 'Second'], media: { media: files[0], as: 'document' }, answer_media: [files[1], null] }, silent: true },
      '', 'messages.SendMedia', r => pollIs({ question: asked, answers: ['First', 'Second'], media: true })(r) && r.entities === undefined && storedIds.length === 2
        && kept(r.media.attachedMedia, 0) && kept(r.media.poll.answers[0].media, 1) && r.media.poll.answers[1].media === undefined && r.media.solutionMedia === undefined, 'stored');
    check(other.result.state === 'verified', 'poll_other_files was not verified: ' + JSON.stringify(other.result));
    check(other.prepared.text.includes('File shown with the poll: document, "pr-live-' + marker + '-poll-original.png"') && other.prepared.text.includes('File of answer 1: animation,'), 'The preview does not name the files of the poll.');
    const shown = await pollOf(other.result.message_id);
    check(fileId(shown?.attachedMedia) === storedIds[0] && fileId(shown?.poll?.answers?.[0]?.media) === storedIds[1], 'poll_other_files: the delivered poll does not carry the stored documents in their places.');
  }
  if (section('special', 'quiz_file')) {
    const asked = tag + ' a quiz with a file';
    const proof = await stage('pr-live-' + marker + '-proof.png', pngImage(400, 300, tag + ' proof'), 'png');
    const quizzed = await publish('quiz_file', asked, { poll: { answers: ['3', '4'], correct: [2], solution: 'See the picture.', solution_media: proof }, silent: true }, '', 'messages.SendMedia',
      // The one stored photo stands with the explanation, without a spoiler; the poll and its answers carry no file and the message no text.
      r => pollIs({ question: asked, answers: ['3', '4'], flags: ['quiz'], correct: [1], solution: 'See the picture.', media: true })(r) && r.entities === undefined && storedIds.length === 1
        && r.media.solutionMedia?.className === 'InputMediaPhoto' && storedIds[0] !== '' && String(r.media.solutionMedia.id?.id) === storedIds[0] && r.media.solutionMedia.spoiler !== true
        && r.media.attachedMedia === undefined && r.media.poll.answers.every(answer => answer.media === undefined), 'stored');
    check(quizzed.result.state === 'verified', 'quiz_file was not verified: ' + JSON.stringify(quizzed.result));
    // "verified" is also the result when Telegram returns neither the key nor the explanation: the harness sees for itself that it returned them with the file.
    const shown = await pollOf(quizzed.result.message_id);
    check(shown?.results?.solution === 'See the picture.' && fileId(shown.results.solutionMedia) === storedIds[0] && !shown.attachedMedia, 'quiz_file: Telegram did not return the explanation with its file to the author.');
  }
  // A file with the explanation of a quiz that has no explanation text: Telegram's references do not settle it. What Telegram answers is recorded.
  if (section('special', 'quiz_file_only')) {
    const asked = tag + ' a quiz with a file and no explanation';
    const proof = await stage('pr-live-' + marker + '-proof-only.png', pngImage(360, 240, tag + ' proof only'), 'png');
    const bare = await publish('quiz_file_only', asked, { poll: { answers: ['3', '4'], correct: [2], solution_media: proof }, silent: true }, '', 'messages.SendMedia',
      r => pollIs({ question: asked, answers: ['3', '4'], flags: ['quiz'], correct: [1], media: true })(r) && r.entities === undefined && storedIds.length === 1
        && r.media.solutionMedia?.className === 'InputMediaPhoto' && storedIds[0] !== '' && String(r.media.solutionMedia.id?.id) === storedIds[0]
        && r.media.attachedMedia === undefined && r.media.poll.answers.every(answer => answer.media === undefined), 'stored');
    check(['verified', 'not_sent'].includes(bare.result.state), 'quiz_file_only ended in doubt: ' + JSON.stringify(bare.result));
    if (bare.result.state === 'verified') check(fileId((await pollOf(bare.result.message_id))?.results?.solutionMedia) === storedIds[0], 'quiz_file_only: Telegram did not return the file of the explanation.');
  }
  // The number is from the range reserved for fiction; nobody is reached by it. The vCard is shown in the preview and compared afterwards.
  const vcard = 'BEGIN:VCARD\nVERSION:3.0\nFN:PR live ' + marker + '\nNOTE:synthetic\nEND:VCARD';
  const person = await special('contact', '', { contact: { phone: '+15550100', first_name: 'PR live', last_name: marker, vcard } },
    r => r.media?.className === 'InputMediaContact' && r.media.phoneNumber === '+15550100' && r.media.firstName === 'PR live' && r.media.lastName === marker && r.media.vcard === vcard);
  check(!person || person.prepared.text.includes('NOTE:synthetic'), 'The preview does not show the vCard.');
  const near = (value, expected) => Math.abs(value - expected) < 1e-9;
  await special('location_venue', '', { location: { lat: 52.520008, lon: 13.404954, title: 'PR live ' + marker, address: 'Synthetic test venue' } },
    r => r.media?.className === 'InputMediaVenue' && r.media.title === 'PR live ' + marker && r.media.address === 'Synthetic test venue' && near(r.media.geoPoint.lat, 52.520008) && near(r.media.geoPoint.long, 13.404954));
  await special('location_point', '', { location: { lat: 48.85837, lon: 2.294481, accuracy: 25 }, idempotency_key: 'point-' + marker },
    r => r.media?.className === 'InputMediaGeoPoint' && near(r.media.geoPoint.lat, 48.85837) && near(r.media.geoPoint.long, 2.294481) && r.media.geoPoint.accuracyRadius === 25);
  const rolled = await special('dice', '', { dice: '🎲', idempotency_key: 'roll-' + marker }, r => r.media?.className === 'InputMediaDice' && r.media.emoticon.replace(/\uFE0F/g, '') === '🎲');
  check(!rolled || (Number.isInteger(rolled.result.dice_value) && rolled.result.dice_value >= 1 && rolled.result.dice_value <= 6), 'The result does not carry the value the dice rolled: ' + JSON.stringify(rolled?.result));
  }

  if (section('parts')) {
    // A plan of several parts under one approval: a text, a photo that answers it and an album that answers the text too, not the photo before it.
    receipt.stage = 'parts_thread';
    await room();
    const files = [await stage('pr-live-' + marker + '-part-photo.png', pngImage(320, 240, tag + ' part photo'), 'png'),
      await stage('pr-live-' + marker + '-part-a.png', pngImage(320, 240, tag + ' part a'), 'png'), await stage('pr-live-' + marker + '-part-b.png', pngImage(320, 240, tag + ' part b'), 'png')];
    const texts = [tag + ' thread, part one', tag + ' thread, part two', tag + ' thread, part three'];
    const request = { silent: true, parts: [{ text: tag + ' thread, **part one**' }, { media: files[0], text: texts[1], reply_to: { part: 1 } }, { album: [files[1], files[2]], text: texts[2], reply_to: { part: 1 } }] };
    // What a plan of several parts does not take is refused before any approval.
    check((await call('tg_send', send('', { ...request, schedule: { in: '2h' } }))).text.includes('it takes no "schedule"'), 'parts_thread: a schedule was accepted for a plan of several parts.');
    check((await call('tg_send', send('A text', request))).text.includes('Omit content'), 'parts_thread: content was accepted next to parts.');
    const prepared = await ok('tg_send', send('', request));
    check(prepared.data.operation === 'prepare' && prepared.data.contract_version === 1 && prepared.data.kind === 'parts' && prepared.data.approval_id, 'parts_thread: the preparation lacks the contract markers or its approval.');
    check(prepared.text.includes('To: ' + channel.handle + ' (channel, ID ' + channel.id + ')') && prepared.text.includes('Telegram ID ' + actor.tgUserId), 'parts_thread: the preview names another destination or sender.');
    check(prepared.text.includes('Result: 4 messages in 3 parts') && prepared.text.split('answers part 1').length === 3 && prepared.text.includes('<b>part one</b>'),
      'parts_thread: the preview does not state the parts, what they answer and their texts.');
    console.log(JSON.stringify({ row: 'parts_thread', intent: prepared.data.intent_id, digest: prepared.data.digest, preview_bytes: Buffer.byteLength(prepared.text), authorization: consent.policy }));
    save(journalPath, { sha, marker, row: 'parts_thread', intent_id: prepared.data.intent_id });
    const plain = reply => reply?.className === 'InputReplyToMessage' && [reply.topMsgId, reply.replyToPeerId, reply.quoteText, reply.monoforumPeerId, reply.todoItemId, reply.pollOption].every(value => value === undefined);
    permitSeries([
      { method: 'messages.SendMessage', accept: r => r.message === texts[0] && r.silent === true && r.scheduleDate === undefined && r.replyTo === undefined
        && shape(r.entities) === 'MessageEntityBold:' + (tag + ' thread, ').length + ':8' && storedIds.length === 2 },
      // Each later part answers the first message of the part it names, by the ID Telegram returned for it a moment ago.
      { method: 'messages.SendMedia', accept: r => r.message === texts[1] && r.silent === true && r.scheduleDate === undefined && r.media?.className === 'InputMediaUploadedPhoto'
        && sentIds.length === 1 && sentIds[0].length === 1 && plain(r.replyTo) && r.replyTo.replyToMsgId === sentIds[0][0] },
      { method: 'messages.SendMultiMedia', accept: r => r.silent === true && r.scheduleDate === undefined && r.multiMedia?.length === 2 && r.multiMedia[0].message === texts[2] && r.multiMedia[1].message === ''
        && r.multiMedia.every(single => single.media?.className === 'InputMediaPhoto') && String(r.multiMedia[0].media.id?.id) === storedIds[0] && String(r.multiMedia[1].media.id?.id) === storedIds[1]
        && sentIds.length === 2 && sentIds[1].length === 1 && plain(r.replyTo) && r.replyTo.replyToMsgId === sentIds[0][0] },
    ]);
    const done = await call('tg_confirm', { approval_id: prepared.data.approval_id });
    unlinkSync(journalPath);
    check(!permitted, 'parts_thread: a part of the plan was not sent.');
    const reported = done.data.parts ?? [];
    const ids = reported.flatMap(part => part.message_ids ?? [part.message_id]);
    receipt.rows.push({ row: 'parts_thread', state: done.data.state ?? 'error', namespace: reported.some(part => part.namespace === 'scheduled') ? 'scheduled' : 'published',
      differences: done.data.differences ?? null, message_ids: ids, parts: reported.map(part => ({ part: part.part, state: part.state, message_ids: part.message_ids ?? [part.message_id] })),
      ...(done.error ? { error: done.text.replace(/\s+/g, ' ').slice(0, 300) } : {}) });
    save(receiptPath, receipt);
    check(done.data.state === 'verified' && reported.length === 3 && reported.every(part => part.state === 'verified') && ids.length === 4 && ids.every(Number.isInteger), 'parts_thread was not verified: ' + done.text.replace(/\s+/g, ' ').slice(0, 400));
    check(JSON.stringify(sentIds.flat()) === JSON.stringify(ids), 'parts_thread: the reported IDs are not the ones Telegram returned for the writes.');
    // The harness reads the posts itself: their texts, their order, what each answers and that the album is one group.
    const read = await postsOf(ids);
    const answered = read.map(post => (post?.replyTo?.className === 'MessageReplyHeader' ? post.replyTo.replyToMsgId ?? null : null));
    receipt.rows.push({ row: 'parts_thread_read', texts: read.map(post => post?.message ?? null), answers: answered, grouped: read.map(post => (post?.groupedId ? String(post.groupedId) : null)) });
    check(read.every(Boolean) && JSON.stringify(read.map(post => post.message)) === JSON.stringify([texts[0], texts[1], texts[2], '']), 'parts_thread: the posts do not carry the approved texts in the approved order.');
    check(ids.every((id, index) => index === 0 || id > ids[index - 1]), 'parts_thread: the posts are not in the order of the parts.');
    check(answered[0] === null && answered[1] === ids[0] && answered[2] === ids[0] && answered[3] === ids[0], 'parts_thread: the posts do not answer the parts they were approved to answer: ' + JSON.stringify(answered));
    check(!read[0].groupedId && !read[1].groupedId && read[2].groupedId && String(read[2].groupedId) === String(read[3].groupedId), 'parts_thread: the album of the third part is not one group.');
    // The same request again is the same plan: nothing new is prepared and nothing is sent.
    const again = await ok('tg_send', send('', request));
    check(again.text.includes('Nothing new was prepared') && again.data.intent_id === prepared.data.intent_id, 'parts_thread: a repeated request was prepared again.');
  }

  if (section('parts', 'parts_resume')) {
    // A request of several parts that the owner stops after its first part, and its rest, prepared with op=resume and sent under an approval of its own.
    receipt.stage = 'parts_resume';
    await room();
    const texts = [tag + ' resumed thread, part one', tag + ' resumed thread, part two', tag + ' resumed thread, part three'];
    const request = { silent: true, parts: [{ text: texts[0] }, { text: texts[1], reply_to: { part: 1 } }, { text: texts[2], reply_to: { part: 2 } }] };
    const prepared = await ok('tg_send', send('', request));
    check(prepared.data.kind === 'parts' && prepared.data.approval_id && prepared.text.includes('Result: 3 messages in 3 parts'), 'parts_resume: the request was not prepared.');
    const intent = prepared.data.intent_id;
    console.log(JSON.stringify({ row: 'parts_resume', intent, digest: prepared.data.digest, preview_bytes: Buffer.byteLength(prepared.text), authorization: consent.policy }));
    save(journalPath, { sha, marker, row: 'parts_resume', intent_id: intent });
    const first = services.writeGate.sendStore.steps(intent).map(step => step.randomId);
    // The owner stops the request as soon as Telegram has answered for the first part: the gateway asks once more before the second leaves.
    // Nothing is thrown there: the reply of the first part has to reach the gateway as Telegram gave it.
    let stopping = null;
    afterWrite = () => { stopping = services.writeGate.sendPlans.cancel(prepared.data.approval_id, userId); };
    permitSeries([{ method: 'messages.SendMessage', accept: r => r.message === texts[0] && r.silent === true && r.replyTo === undefined && String(r.randomId) === first[0] }]);
    const stopped = await call('tg_confirm', { approval_id: prepared.data.approval_id });
    check(!permitted, 'parts_resume: the first part was not sent.');
    check(stopping === true, 'parts_resume: the request could not be stopped after its first part.');
    const head = stopped.data.parts?.[0]?.message_id;
    receipt.rows.push({ row: 'parts_resume_stop', state: stopped.data.state ?? 'error', stopped: stopped.data.stopped ?? null, message_ids: [head ?? null] });
    save(receiptPath, receipt);
    check(stopped.data.state === 'partial' && stopped.data.stopped?.part === 2 && stopped.data.stopped?.state === 'owner' && Number.isInteger(head) && JSON.stringify(sentIds) === JSON.stringify([[head]]),
      'parts_resume: the request did not stop after its first part: ' + stopped.text.replace(/\s+/g, ' ').slice(0, 300));
    // The rest: a plan of its own that names what is in the chat and answers its first post by its ID. Asked twice, it is one plan.
    const rest = await ok('tg_send', { op: 'resume', account: accountId, request_json: JSON.stringify({ intent_id: intent }) });
    check(rest.data.operation === 'resume' && rest.data.kind === 'parts' && rest.data.state === 'prepared' && rest.data.approval_id && rest.data.intent_id !== intent, 'parts_resume: the rest was not prepared for an approval of its own.');
    check(rest.text.includes('This sends the unsent rest of intent ' + intent + ': its parts 2 to 3 of 3, as approved then. Sent before, and not sent again: part 1 message ' + head)
      && rest.text.includes('answers message ' + head) && rest.text.includes('answers part 1') && rest.text.includes('To: ' + channel.handle + ' (channel, ID ' + channel.id + ')'),
      'parts_resume: the preview of the rest does not say what it sends and what it answers.');
    const again = await ok('tg_send', { op: 'resume', account: accountId, request_json: JSON.stringify({ intent_id: intent }) });
    check(again.text.includes('Nothing new was prepared') && again.data.intent_id === rest.data.intent_id, 'parts_resume: the rest was prepared a second time.');
    save(journalPath, { sha, marker, row: 'parts_resume', intent_id: rest.data.intent_id });
    await room();
    // The rest leaves with the request IDs chosen for those parts at first, the second part answering the post of the first request.
    permitSeries([
      { method: 'messages.SendMessage', accept: r => r.message === texts[1] && r.silent === true && r.replyTo?.replyToMsgId === head && r.replyTo.quoteText === undefined && String(r.randomId) === first[1] },
      { method: 'messages.SendMessage', accept: r => r.message === texts[2] && r.silent === true && sentIds.length === 1 && r.replyTo?.replyToMsgId === sentIds[0][0] && String(r.randomId) === first[2] },
    ]);
    const done = await call('tg_confirm', { approval_id: rest.data.approval_id });
    unlinkSync(journalPath);
    check(!permitted, 'parts_resume: a part of the rest was not sent.');
    const ids = [head, ...(done.data.parts ?? []).map(part => part.message_id)];
    const settled = await ok('tg_send', { op: 'status', account: accountId, request_json: JSON.stringify({ intent_id: intent }) });
    const read = await postsOf(ids);
    const answered = read.map(post => (post?.replyTo?.className === 'MessageReplyHeader' ? post.replyTo.replyToMsgId ?? null : null));
    receipt.rows.push({ row: 'parts_resume', state: done.data.state ?? 'error', namespace: 'published', message_ids: ids, resumed_by: settled.data.resumed_by ?? null,
      texts: read.map(post => post?.message ?? null), answers: answered, ...(done.error ? { error: done.text.replace(/\s+/g, ' ').slice(0, 300) } : {}) });
    save(receiptPath, receipt);
    check(done.data.state === 'verified' && ids.length === 3 && ids.every(Number.isInteger) && JSON.stringify(sentIds.flat()) === JSON.stringify(ids.slice(1)), 'parts_resume: the rest was not verified: ' + done.text.replace(/\s+/g, ' ').slice(0, 400));
    check(read.every(Boolean) && JSON.stringify(read.map(post => post.message)) === JSON.stringify(texts) && answered[0] === null && answered[1] === ids[0] && answered[2] === ids[1],
      'parts_resume: the posts do not carry the approved texts and answers: ' + JSON.stringify(answered));
    check(settled.data.state === 'partial' && settled.data.resumed_by === rest.data.intent_id, 'parts_resume: the first request does not name the plan that took its rest.');
  }

  if (section('draft')) {
    // The draft of the test channel for this account: saved, replaced by a second one whose preview shows the first, and removed again.
    // Nothing of it reaches the channel. The harness reads the draft of the dialog itself after each step.
    const target = toInputPeer(storage.entities.get(accountId, channel.id));
    /** What Telegram returned for the draft besides its text, by field name and class: recorded, never its words. */
    const seen = [];
    const dialogDraft = async () => {
      const read = await tg.invoke(accountId, new Api.messages.GetPeerDialogs({ peers: [new Api.InputDialogPeer({ peer: target })] }));
      const found = read.dialogs?.[0]?.draft;
      seen.push(found ? { class: found.className, fields: Object.keys(found).filter(key => found[key] !== undefined && !['CONSTRUCTOR_ID', 'SUBCLASS_OF_ID', 'className', 'classType', 'originalArgs', 'message', 'date'].includes(key)),
        media: found.media?.className ?? null, webpage: found.media?.webpage?.className ?? null, reply: found.replyTo?.className ?? null, effect: found.effect === undefined ? null : String(found.effect) } : null);
      return found?.className === 'DraftMessage' && (found.message ?? '') !== '' ? found : null;
    };
    const states = [];
    const saveDraft = async (row, content, accept, shows) => {
      receipt.stage = row;
      await room();
      const prepared = await ok('tg_send', send(content, { draft: true }));
      check(prepared.data.kind === 'draft' && prepared.data.approval_id && prepared.text.includes('Nothing reaches the chat.') && shows.every(text => prepared.text.includes(text)),
        row + ': the preview does not say what it saves and what it replaces.');
      save(journalPath, { sha, marker, row, intent_id: prepared.data.intent_id });
      permit('messages.SaveDraft', r => accept(r) && channelOf(r.peer) === channel.id.slice(1));
      const done = await call('tg_confirm', { approval_id: prepared.data.approval_id });
      unlinkSync(journalPath);
      check(!permitted, row + ': no draft was saved.');
      states.push({ row, state: done.data.state ?? 'error', cleared: done.data.cleared === true, differences: done.data.differences ?? null, ...(done.error ? { error: done.text.replace(/\s+/g, ' ').slice(0, 300) } : {}) });
      const after = await dialogDraft();
      receipt.rows.push({ row: row + '_seen', states, seen });
      save(receiptPath, receipt);
      check(done.data.state === 'verified' && done.data.draft === true, row + ' was not verified: ' + done.text.replace(/\s+/g, ' ').slice(0, 300));
      return after;
    };
    // A draft that a failed run of this harness left behind carries its tag: it is removed through the gateway before the rows run.
    const left = await dialogDraft();
    if (left && String(left.message).startsWith('[PR-LIVE ')) await saveDraft('draft_leftover', '', r => r.message === '', ['the draft of this chat is removed']);
    const before = await dialogDraft();
    // A draft of the test account that is there already is the owner's: the run does not replace it.
    check(before === null, 'draft: the test channel holds a draft of this account. Remove it in Telegram, then run again.');
    const first = tag + ' draft, first';
    const saved = await saveDraft('draft_save', first, r => r.message === first && r.noWebpage === true && !r.replyTo, [first, 'There is no draft in this chat now.']);
    check(saved?.message === first, 'draft_save: the harness reads another draft.');
    const second = tag + ' draft, second';
    const replaced = await saveDraft('draft_replace', tag + ' draft, **second**', r => r.message === second && r.entities?.length === 1 && r.entities[0].className === 'MessageEntityBold',
      [first, 'draft there now', '<b>second</b>']);
    check(replaced?.message === second && replaced.entities?.length === 1, 'draft_replace: the harness reads another draft.');
    // The draft there now is shown with its formatting as HTML tags.
    const removed = await saveDraft('draft_remove', '', r => r.message === '' && !r.entities && !r.replyTo && !r.noWebpage, [tag + ' draft, <b>second</b>', 'the draft of this chat is removed']);
    check(removed === null, 'draft_remove: a draft is still in the input field.');
    receipt.rows.push({ row: 'draft', steps: states });
    save(receiptPath, receipt);
  }

  if (section('forward')) {
  // Forwards and copies of posts of this run. The source is the test channel itself, so nothing leaves it and nothing foreign enters it.
  const sourceText = tag + ' source of a forward';
  const origin = await publish('forward_source', sourceText, { silent: true }, sourceText, 'messages.SendMessage', r => r.noWebpage === true);
  check(origin.result.state === 'verified', 'forward_source was not verified: ' + JSON.stringify(origin.result));
  const forwardIs = (ids, options = {}) => r => JSON.stringify([...r.id]) === JSON.stringify(ids) && r.randomId?.length === ids.length && (r.dropAuthor === true) === (options.copy === true)
    && (r.dropMediaCaptions === true) === (options.dropCaptions === true) && (options.at === undefined ? r.scheduleDate === undefined : r.scheduleDate === options.at)
    && [r.topMsgId, r.replyTo, r.sendAs, r.noforwards, r.withMyScore, r.background, r.quickReplyShortcut, r.effect, r.allowPaidStars, r.suggestedPost, r.scheduleRepeatPeriod,
      r.videoTimestamp, r.allowPaidFloodskip, r.fromEphemeral].every(value => value === undefined);
  const sourceOf = forward => ({ forward: { from: channel.handle, ...forward }, silent: true });
  const names = (text, count) => text.includes('Forward: ' + count + (count === 1 ? ' message' : ' messages') + ' of ' + channel.handle + ' (channel, ID ' + channel.id + ')');
  /** The delivered posts, read by the harness itself: what a forward did is not taken from the gateway's word alone. */
  const delivered = async ids => {
    const read = await tg.invoke(accountId, new Api.channels.GetMessages({ channel: toInputChannel(storage.entities.get(accountId, channel.id)), id: ids.map(id => new Api.InputMessageID({ id })) }));
    return ids.map(id => read.messages.find(m => m.className === 'Message' && m.id === id && peerKeyOfPeer(m.peerId) === channel.id));
  };
  const forwarded = async (row, forward, accept, count, proves) => {
    const sent = await publish(row, '', sourceOf(forward), null, 'messages.ForwardMessages', accept);
    check(names(sent.prepared.text, count), row + ': the preview names another source.');
    check(sent.result.state === 'verified' && sent.result.message_ids?.length === count, row + ' was not verified: ' + JSON.stringify(sent.result));
    const posts = await delivered(sent.result.message_ids);
    check(posts.every(Boolean) && proves(posts), row + ': the delivered posts are not what was approved.');
    return sent;
  };
  const sourceId = origin.result.message_id;
  const plain = await forwarded('forward_text', { ids: [sourceId] }, forwardIs([sourceId]), 1,
    posts => posts[0].message === sourceText && posts[0].fwdFrom?.channelPost === sourceId && peerKeyOfPeer(posts[0].fwdFrom.fromId) === channel.id);
  check(plain.prepared.text.includes('shown with the line that names the origin') && plain.prepared.text.includes('message ' + sourceId + ' https://t.me/' + channel.handle.slice(1) + '/' + sourceId)
    && plain.prepared.text.includes('\n' + sourceText + '\n'), 'The preview of a forward does not show its source message.');
  check((await ok('tg_send', send('', sourceOf({ ids: [sourceId] })))).text.includes('Nothing new was prepared'), 'A repeated forward created a second plan.');
  await forwarded('forward_copy', { ids: [sourceId], as: 'copy' }, forwardIs([sourceId], { copy: true }), 1, posts => posts[0].message === sourceText && !posts[0].fwdFrom);
  if (published.photo) {
    // A copy of the photo of this run without its caption.
    await forwarded('forward_photo', { ids: [published.photo], as: 'copy', drop_captions: true }, forwardIs([published.photo], { copy: true, dropCaptions: true }), 1,
      posts => posts[0].message === '' && !posts[0].fwdFrom && posts[0].media?.className === 'MessageMediaPhoto');
  } else receipt.rows.push({ row: 'forward_photo', skipped: 'the photo row did not run' });
  if (published.album) {
    // The album of three photos stays an album, and a part of it is refused before approval.
    check((await call('tg_send', send('', sourceOf({ ids: published.album.slice(0, 2) })))).text.includes('belongs to an album with message ' + published.album[2]), 'A part of an album was accepted.');
    await forwarded('forward_album', { ids: published.album }, forwardIs(published.album), 3,
      posts => posts.every(post => post.fwdFrom && post.media?.className === 'MessageMediaPhoto' && post.groupedId) && new Set(posts.map(post => String(post.groupedId))).size === 1);
  } else receipt.rows.push({ row: 'forward_album', skipped: 'the album row did not run' });
  if (published.poll) {
    // A copy of the poll of this run: a poll of its own that asks the same.
    await forwarded('forward_poll', { ids: [published.poll], as: 'copy' }, forwardIs([published.poll], { copy: true }), 1, posts => !posts[0].fwdFrom && posts[0].media?.className === 'MessageMediaPoll'
      && posts[0].media.poll.question.text === tag + ' which day suits a release?');
  } else receipt.rows.push({ row: 'forward_poll', skipped: 'the poll row did not run' });
  // A video with a cover and a Live Photo, sent on: the preview names the cover, the starting second and the moving part, and the delivered
  // message has to carry the same stored photo and video as its source.
  if (published.cover) {
    const sent = await forwarded('forward_cover', { ids: [published.cover.id], as: 'copy' }, forwardIs([published.cover.id], { copy: true }), 1,
      posts => !posts[0].fwdFrom && String(posts[0].media?.videoCover?.id ?? '') === published.cover.photo && posts[0].media.videoTimestamp === 2);
    check(sent.prepared.text.includes('with a cover picture of its own') && sent.prepared.text.includes('starts to play at second 2'), 'forward_cover: the preview does not name the cover and the starting second.');
  } else receipt.rows.push({ row: 'forward_cover', skipped: 'the video with a cover did not run' });
  if (published.live) {
    const sent = await forwarded('forward_live', { ids: [published.live.id] }, forwardIs([published.live.id]), 1,
      posts => posts[0].media?.livePhoto === true && String(posts[0].media.video?.id ?? '') === published.live.video);
    check(sent.prepared.text.includes('Live Photo, moving by a video of '), 'forward_live: the preview does not name the moving part.');
  } else receipt.rows.push({ row: 'forward_live', skipped: 'the Live Photo did not run' });
  // An answer forwarded together with the message it answers. Whether Telegram keeps the link between the two is recorded; the gateway takes either.
  const answerText = tag + ' answer to the source of a forward';
  const answer = await publish('forward_answer', answerText, { silent: true, reply_to: sourceId }, answerText, 'messages.SendMessage', r => r.noWebpage === true && r.replyTo?.replyToMsgId === sourceId);
  check(answer.result.state === 'verified', 'forward_answer was not verified: ' + JSON.stringify(answer.result));
  const thread = await forwarded('forward_thread', { ids: [sourceId, answer.result.message_id], as: 'copy' }, forwardIs([sourceId, answer.result.message_id], { copy: true }), 2,
    posts => posts[0].message === sourceText && posts[1].message === answerText && posts.every(post => !post.fwdFrom));
  const pair = await delivered(thread.result.message_ids);
  receipt.rows.push({ row: 'forward_thread_link', reply_to: pair[1].replyTo?.replyToMsgId ?? null, kept: pair[1].replyTo?.replyToMsgId === thread.result.message_ids[0] });

  // Two posts forwarded a week ahead: the queue holds an entry for each, and the gateway cancels them together. The entries are
  // looked for by what they hold and by the IDs the result names, and removed before anything is judged: no outcome leaves one there.
  const when = clock.date + 7 * 86_400;
  const pairIds = [sourceId, answer.result.message_id];
  const pairTexts = [sourceText, answerText];
  const later = await publish('forward_scheduled', '', { ...sourceOf({ ids: pairIds }), schedule: { at: when }, idempotency_key: 'forward-later-' + marker }, null, 'messages.ForwardMessages', forwardIs(pairIds, { at: when }), false, true);
  save(journalPath, { sha, marker, row: 'remove_queue_entry', forwarded_from: pairIds });
  const target = toInputPeer(storage.entities.get(accountId, channel.id));
  const ours = m => m.className === 'Message' && pairIds.some((id, index) => m.fwdFrom?.channelPost === id && m.message === pairTexts[index]);
  const waiting = await tg.invoke(accountId, new Api.messages.GetScheduledHistory({ peer: target, hash: bigInt.zero }));
  const found = waiting.messages.filter(ours).map(m => m.id).sort((x, y) => x - y);
  const named = later.result.namespace === 'scheduled' ? (later.result.message_ids ?? []).filter(Number.isInteger) : [];
  const asApproved = later.result.state === 'scheduled_verified' && named.length === 2 && JSON.stringify(found) === JSON.stringify(named);
  if (asApproved) await cancelQueued('cancel_forward', later.prepared.data.intent_id, named, ours, pairTexts);
  else if (found.length) {
    // Only entries whose content is the forward of this run are removed: a wrong ID must not cost another post of the queue.
    permit('messages.DeleteScheduledMessages', r => JSON.stringify(r.id) === JSON.stringify(found));
    await tg.invoke(accountId, new Api.messages.DeleteScheduledMessages({ peer: target, id: found }), { write: true, singleAttempt: true });
    receipt.rows.push({ row: 'cancel_forward_fallback', removed: found.length });
  }
  const left = await tg.invoke(accountId, new Api.messages.GetScheduledHistory({ peer: target, hash: bigInt.zero }));
  check('messages' in left && !left.messages.some(ours), 'The scheduled forward is still in the queue.');
  if (existsSync(journalPath)) unlinkSync(journalPath);
  save(receiptPath, receipt);
  check(names(later.prepared.text, 2), 'forward_scheduled: the preview names another source.');
  check(asApproved, 'forward_scheduled was not verified as two queue entries: ' + JSON.stringify(later.result));
  }

  // Delivered files lapse on their own an hour later; this run removes its staging at once.
  for (const id of stagedAssets) await assets.abort(userId, id);
  receipt.rows.push({ row: 'staging_removed', assets: stagedAssets.length });

  if (section('send_as')) {
  // Messages in the discussion group of the test channel, from the Premium account that owns the group: as the channel, then as the group
  // itself with the account anonymous. Telegram names the group; the harness does not guess it, and allows no other sender.
  receipt.stage = 'send_as';
  speaker = premiumId;
  const group = await linkDiscussion();
  const reference = await ok('tg_send', { op: 'capabilities', account: premiumId, chat: discussion.id, request_json: '{"kind":"text"}' });
  const offers = reference.text.split('\n').find(line => line.startsWith('Senders offered here')) ?? '';
  const asChannel = channel.handle + ' (channel, ID ' + channel.id + ')';
  const asGroup = '(this group itself, the account stays anonymous, ID ' + discussion.id + ')';
  // Other channels of the account may be offered too: the record keeps only whether the two of the scenario are.
  receipt.rows.push({ row: 'send_as_offered', group: discussion.id, channel_offered: offers.includes(asChannel), group_offered: offers.includes(asGroup),
    posting: /Posting: [^\n]*/.exec(reference.text)?.[0] ?? null, read_back: /Read-back: [^\n]*/.exec(reference.text)?.[0] ?? null });
  save(receiptPath, receipt);
  check(offers.includes(asChannel) && offers.includes(asGroup), 'Telegram does not offer ' + channel.handle + ' and the group itself as senders in the discussion group.');
  // A sender Telegram does not offer is refused before anything is approved.
  const stranger = await call('tg_send', { op: 'prepare', account: premiumId, chat: discussion.id, content: tag + ' never sent', request_json: JSON.stringify({ send_as: '@telegram', silent: true }) });
  check(stranger.error && stranger.text.includes('Telegram does not offer "@telegram" as a sender here.'), 'A sender Telegram does not offer was accepted: ' + stranger.text.slice(0, 300));

  /** Prepare a message in the group as this sender, confirm it under the standing consent and read its author back. */
  const speakAs = async (row, sendAs, named, expectedSender) => {
    receipt.stage = row;
    const content = tag + ' ' + row.replace(/_/g, ' ');
    const prepared = await ok('tg_send', { op: 'prepare', account: premiumId, chat: discussion.id, content, request_json: JSON.stringify({ send_as: sendAs, silent: true }) });
    check(prepared.data.operation === 'prepare' && prepared.data.kind === 'text' && prepared.data.approval_id, row + ': the preparation lacks the contract markers or its approval.');
    const from = prepared.text.split('\n').find(line => line.includes(' From: ')) ?? '';
    check(from.includes(named + ', written by account ' + premiumId) && from.includes('Telegram ID ' + premium.tgUserId),
      row + ': the preview does not name the sender and the account: ' + prepared.text.slice(0, 400));
    console.log(JSON.stringify({ row, intent: prepared.data.intent_id, digest: prepared.data.digest, preview_bytes: Buffer.byteLength(prepared.text), authorization: consent.policy }));
    save(journalPath, { sha, marker, row, intent_id: prepared.data.intent_id });
    permit('messages.SendMessage', r => r.message === content && r.silent === true && r.scheduleDate === undefined && channelOf(r.peer) === discussion.numeric && channelOf(r.sendAs) === expectedSender.slice(1));
    const done = await call('tg_confirm', { approval_id: prepared.data.approval_id });
    unlinkSync(journalPath);
    const result = { row, state: done.data.state ?? 'error', message_id: done.data.message_id ?? null, differences: done.data.differences ?? null,
      ...(done.error ? { error: done.text.replace(/\s+/g, ' ').slice(0, 300) } : {}) };
    receipt.rows.push(result);
    save(receiptPath, receipt);
    check(result.state === 'verified' && result.differences?.length === 0, row + ' was not verified: ' + JSON.stringify(result));
    // The harness reads the message itself and records how Telegram names its author.
    const read = await tg.invoke(premiumId, new Api.channels.GetMessages({ channel: toInputChannel(group), id: [new Api.InputMessageID({ id: result.message_id })] }));
    const delivered = read.messages.find(m => m.className === 'Message' && m.id === result.message_id);
    const author = delivered?.fromId ? peerKeyOfPeer(delivered.fromId) : null;
    receipt.rows.push({ row: row + '_read_back', author, in_group: delivered ? peerKeyOfPeer(delivered.peerId) === discussion.id : false, post: delivered?.post === true });
    save(receiptPath, receipt);
    check(delivered?.message === content && peerKeyOfPeer(delivered.peerId) === discussion.id && (author === expectedSender || (author === null && expectedSender === discussion.id)),
      row + ': the delivered message is not from the approved sender: ' + JSON.stringify({ author }));
  };
  await room(premiumId);
  await speakAs('send_as_channel', channel.handle, asChannel, channel.id);
  await room(premiumId);
  await speakAs('send_as_group', discussion.id, asGroup, discussion.id);
  speaker = accountId;
  }

  if (section('routes')) {
  // Replies that lead elsewhere than the chat's own last message: a reply about one answer of a poll, a comment under a post of the
  // test channel, a comment that answers that comment, and a reply in the discussion group to the post in the channel with a quote
  // of it. A reply about an item of a checklist is part of the checklist section. The harness reads where Telegram put each one itself.
  receipt.stage = 'routes';
  const postText = tag + ' post with comments';
  const post = await publish('routes_post', postText, { silent: true }, postText);
  check(post.result.state === 'verified' && post.result.differences?.length === 0, 'routes_post was not verified: ' + JSON.stringify(post.result));
  const postId = post.result.message_id;
  // A reply about an answer of a poll, on a message without a poll, is refused before approval.
  const notPoll = await call('tg_send', send(tag + ' never sent', { reply_to: postId, poll_option: 1, silent: true }));
  check(notPoll.error && notPoll.text.includes('Message ' + postId + ' is not a poll'), 'poll_option on a message without a poll was accepted: ' + notPoll.text.slice(0, 300));

  // A reply in the channel about the second answer of a poll of the channel.
  const question = tag + ' which colour?';
  const poll = await publish('routes_poll', question, { poll: { answers: ['Red', 'Green', 'Blue'] }, silent: true }, '', 'messages.SendMedia', pollIs({ question, answers: ['Red', 'Green', 'Blue'] }));
  check(poll.result.state === 'verified', 'routes_poll was not verified: ' + JSON.stringify(poll.result));
  const pollId = poll.result.message_id;
  const option = (await postsOf([pollId]))[0]?.media?.poll?.answers?.[1]?.option;
  check(option?.length > 0, 'The poll of the run has no second answer.');
  const aboutText = tag + ' about the second answer';
  const about = await publish('routes_poll_option', aboutText, { reply_to: pollId, poll_option: 2, silent: true }, aboutText, 'messages.SendMessage',
    r => r.replyTo?.className === 'InputReplyToMessage' && r.replyTo.replyToMsgId === pollId && Buffer.from(r.replyTo.pollOption ?? []).equals(Buffer.from(option))
      && [r.replyTo.topMsgId, r.replyTo.replyToPeerId, r.replyTo.quoteText, r.replyTo.todoItemId, r.replyTo.monoforumPeerId].every(value => value === undefined));
  check(about.prepared.text.includes('reply to message ' + pollId + ', about answer 2 of its poll, "Green"'), 'routes_poll_option: the preview does not name the answer.');
  check(about.result.state === 'verified' && about.result.differences?.length === 0, 'routes_poll_option was not verified: ' + JSON.stringify(about.result));
  const aboutHeader = (await postsOf([about.result.message_id]))[0]?.replyTo;
  receipt.rows.push({ row: 'routes_poll_option_read_back', reply_to: aboutHeader?.replyToMsgId ?? null, poll_option: aboutHeader?.pollOption ? Buffer.from(aboutHeader.pollOption).equals(Buffer.from(option)) : null });
  save(receiptPath, receipt);
  check(aboutHeader?.replyToMsgId === pollId && aboutHeader.pollOption && Buffer.from(aboutHeader.pollOption).equals(Buffer.from(option)), 'routes_poll_option: Telegram does not show the reply about that answer.');

  // Telegram opens the comments of a fresh post a few seconds after it is published, with the post's copy in the discussion group.
  for (let tries = 0; tries < 15 && (await postsOf([postId]))[0]?.replies?.comments !== true; tries++) await new Promise(resolve => setTimeout(resolve, 2000));
  check((await postsOf([postId]))[0]?.replies?.comments === true, 'Telegram did not open the comments of the post.');

  // The rest is written in the discussion group by the Premium account that owns it.
  speaker = premiumId;
  await linkDiscussion();
  const thread = await tg.invoke(premiumId, new Api.messages.GetDiscussionMessage({ peer: toInputPeer(storage.entities.get(premiumId, channel.id)), msgId: postId }));
  const root = (thread.messages ?? []).filter(m => m.className === 'Message' && peerKeyOfPeer(m.peerId) === discussion.id).map(m => m.id).sort((a, b) => a - b)[0];
  check(Number.isInteger(root), 'Telegram names no copy of the post in the discussion group.');
  const nobody = reply => [reply.replyToPeerId, reply.quoteText, reply.pollOption, reply.todoItemId, reply.monoforumPeerId].every(value => value === undefined);


  const onPost = 'comment on post ' + postId + ' of ' + channel.handle + ' (channel, ID ' + channel.id + ')';
  const commentText = tag + ' comment under the post';
  const comment = await routed('routes_comment', channel.handle, commentText, { comment_on: postId }, [onPost],
    reply => reply.replyToMsgId === root && reply.topMsgId === undefined && nobody(reply));
  check(comment.header?.replyToMsgId === root, 'routes_comment: Telegram did not put the comment under the post.');
  const commentId = comment.result.message_id;

  const answerText = tag + ' answer to the comment';
  const answer = await routed('routes_comment_reply', channel.handle, answerText, { comment_on: postId, reply_to: commentId }, [onPost + '; reply to comment ' + commentId],
    reply => reply.replyToMsgId === commentId && reply.topMsgId === root && nobody(reply));
  check(answer.header?.replyToMsgId === commentId && answer.header.replyToTopId === root, 'routes_comment_reply: Telegram did not keep the answer in the thread of the post.');
  // Both are comments of the post as a reader of the channel finds them.
  const shown = await ok('tg_get_comments', { account: premiumId, chat: channel.handle, id: postId });
  check(shown.text.includes(commentText) && shown.text.includes(answerText), 'The comments of the post do not show the comment and the answer.');

  // A reply in the group to the post in the channel, with a quote of it: a message of another chat.
  const quote = 'post with comments';
  const elsewhereText = tag + ' reply from the group to the channel';
  const elsewhere = await routed('routes_other_chat', discussion.id, elsewhereText, { reply_to: { chat: channel.handle, id: postId }, quote },
    ['reply to message ' + postId + ' of ' + channel.handle + ' (channel, ID ' + channel.id + ') with a quote of it', 'The reply answers a message of another chat'],
    reply => reply.replyToMsgId === postId && channelOf(reply.replyToPeerId) === channel.id.slice(1) && reply.quoteText === quote && reply.quoteOffset === postText.indexOf(quote)
      && (reply.quoteEntities ?? []).length === 0 && [reply.topMsgId, reply.pollOption, reply.todoItemId, reply.monoforumPeerId].every(value => value === undefined));
  check(elsewhere.header?.replyToMsgId === postId && elsewhere.header.replyToPeerId && peerKeyOfPeer(elsewhere.header.replyToPeerId) === channel.id && elsewhere.header.quote === true,
    'routes_other_chat: Telegram does not show the reply to the post of the channel with its quote.');

  speaker = accountId;
  }

  if (section('checklist')) {
  // A checklist in the discussion group of the test channel, from the Premium account that owns the group: Telegram takes none in a
  // channel, and only an account with Premium creates one. It is created, two items are marked done, one of them is marked not done
  // again, an item is added, and a message replies about one item. A scheduled checklist is queued and removed again. The harness reads
  // each state from Telegram itself.
  receipt.stage = 'checklist';
  speaker = premiumId;
  await linkDiscussion();
  const owner = peerKey({ kind: 'user', id: BigInt(String(premium.tgUserId)) });
  const reference = await ok('tg_send', { op: 'capabilities', account: premiumId, chat: discussion.id, request_json: '{"kind":"checklist"}' });
  const limits = /Checklist limits: [^\n]*/.exec(reference.text)?.[0] ?? null;
  receipt.rows.push({ row: 'checklist_reference', creates: reference.text.includes('Checklists: this account has Telegram Premium and creates them (Telegram).'), limits });
  save(receiptPath, receipt);
  check(receipt.rows.at(-1).creates && /up to \d+ items, a title of up to \d+ and items of up to \d+ characters/.test(limits ?? ''),
    'The reference does not state that the Premium account creates checklists in the group, with its limits: ' + reference.text.slice(0, 600));
  // In the channel itself a checklist is refused before anything is approved.
  const inChannel = await call('tg_send', { op: 'prepare', account: premiumId, chat: channel.handle, content: tag + ' never sent', request_json: JSON.stringify({ checklist: { items: ['One'] }, silent: true }) });
  check(inChannel.error && inChannel.text.includes('Telegram takes no checklist in a channel.'), 'A checklist for the channel was accepted: ' + inChannel.text.slice(0, 300));

  /** The checklist of a message of the group as Telegram returns it: items with their IDs, the items done and who marked them. */
  const todoOf = async id => {
    const media = (await groupMessage(id))?.media;
    if (media?.className !== 'MessageMediaToDo') return null;
    const completions = media.completions ?? [];
    // The account writes in the group it owns as an anonymous admin: Telegram then names the group as the one who marked an item.
    return { title: media.todo.title.text, items: media.todo.list.map(item => item.id + ':' + item.title.text), done: completions.map(c => c.id).sort((a, b) => a - b),
      by_owner: completions.every(c => [owner, discussion.id].includes(peerKeyOfPeer(c.completedBy))), others_can_mark: media.todo.othersCanComplete === true, others_can_add: media.todo.othersCanAppend === true };
  };
  const title = tag + ' checklist';
  const items = ['First step', 'Second step', 'Third step'];
  /** A request that sends exactly this checklist with plain titles, items numbered from 1, and only others_can_mark set. */
  const todoIs = r => {
    const todo = r.media?.className === 'InputMediaTodo' ? r.media.todo : null;
    return todo !== null && r.message === '' && todo.title.text === title && (todo.title.entities ?? []).length === 0 && todo.list.length === items.length
      && todo.list.every((item, index) => item.id === index + 1 && item.title.text === items[index] && (item.title.entities ?? []).length === 0)
      && todo.othersCanComplete === true && !todo.othersCanAppend;
  };

  receipt.stage = 'checklist_create';
  await room(premiumId);
  const prepared = await ok('tg_send', { op: 'prepare', account: premiumId, chat: discussion.id, content: title, request_json: JSON.stringify({ checklist: { items, others_can_mark: true }, silent: true }) });
  check(prepared.data.operation === 'prepare' && prepared.data.kind === 'checklist' && prepared.data.approval_id, 'checklist_create: the preparation lacks the contract markers or its approval.');
  check(prepared.text.includes('ID ' + discussion.id + ')') && prepared.text.includes('Telegram ID ' + premium.tgUserId)
    && prepared.text.includes('Checklist: others may mark items, others may not add items.') && prepared.text.includes('Items, 3: 1. "First step"  2. "Second step"  3. "Third step"'),
    'checklist_create: the preview does not show the checklist, its rights and its destination: ' + prepared.text.slice(0, 600));
  console.log(JSON.stringify({ row: 'checklist_create', intent: prepared.data.intent_id, digest: prepared.data.digest, preview_bytes: Buffer.byteLength(prepared.text), authorization: consent.policy }));
  save(journalPath, { sha, marker, row: 'checklist_create', intent_id: prepared.data.intent_id });
  permit('messages.SendMedia', r => r.silent === true && r.scheduleDate === undefined && channelOf(r.peer) === discussion.numeric && r.sendAs === undefined && r.replyTo === undefined && todoIs(r));
  const created = await call('tg_confirm', { approval_id: prepared.data.approval_id });
  unlinkSync(journalPath);
  const listId = created.data.message_id ?? null;
  receipt.rows.push({ row: 'checklist_create', state: created.data.state ?? 'error', message_id: listId, differences: created.data.differences ?? null,
    ...(created.error ? { error: created.text.replace(/\s+/g, ' ').slice(0, 300) } : {}) });
  save(receiptPath, receipt);
  check(created.data.state === 'verified' && created.data.differences?.length === 0, 'checklist_create was not verified: ' + JSON.stringify(receipt.rows.at(-1)));
  const fresh = await todoOf(listId);
  receipt.rows.push({ row: 'checklist_create_read_back', ...fresh });
  save(receiptPath, receipt);
  check(fresh?.title === title && JSON.stringify(fresh.items) === JSON.stringify(['1:First step', '2:Second step', '3:Third step']) && fresh.done.length === 0 && fresh.others_can_mark && !fresh.others_can_add,
    'checklist_create: Telegram does not hold the approved checklist.');

  /** Prepare a change of the checklist, check its preview, confirm it under the standing consent and read the checklist back. */
  const change = async (row, request, shows, method, accept, expected) => {
    receipt.stage = row;
    await room(premiumId);
    const asked = await ok('tg_send', { op: 'checklist', account: premiumId, chat: discussion.id, request_json: JSON.stringify({ message: listId, ...request }) });
    check(asked.data.operation === 'checklist' && asked.data.message_id === listId && asked.data.approval_id && shows.every(text => asked.text.includes(text)),
      row + ': the preview does not show the change: ' + asked.text.slice(0, 600));
    console.log(JSON.stringify({ row, preview_bytes: Buffer.byteLength(asked.text), authorization: consent.policy }));
    permit(method, r => r.msgId === listId && channelOf(r.peer) === discussion.numeric && accept(r));
    const done = await call('tg_confirm', { approval_id: asked.data.approval_id });
    const sent = permitted === null;
    permitted = null;
    const after = await todoOf(listId);
    receipt.rows.push({ row, sent, result: done.text.replace(/\s+/g, ' ').slice(0, 300), ...(done.error ? { error: true } : {}), items: after?.items ?? null, done: after?.done ?? null, by_owner: after?.by_owner ?? null });
    save(receiptPath, receipt);
    check(sent && !done.error && done.text.startsWith('Done: ') && done.text.includes(expected.result), row + ' was not reported as done: ' + done.text.slice(0, 300));
    check(JSON.stringify(after?.items) === JSON.stringify(expected.items) && JSON.stringify(after.done) === JSON.stringify(expected.done) && after.by_owner, row + ': Telegram does not hold the approved state.');
  };
  const intro = 'the checklist "' + title + '" in message ' + listId;
  await change('checklist_mark_done', { done: [1, 3] }, ['Mark items of ' + intro, 'it has 3 items, 0 done; others may mark items and only its author may add items.', 'Mark done: 1. "First step"  3. "Third step"'],
    'messages.ToggleTodoCompleted', r => JSON.stringify(r.completed) === '[1,3]' && (r.incompleted ?? []).length === 0,
    { result: 'marked done: item 1 and 3. Read back: 2 of 3 items done.', items: ['1:First step', '2:Second step', '3:Third step'], done: [1, 3] });
  // Marking an item that is done already is refused before anything is approved.
  const again = await call('tg_send', { op: 'checklist', account: premiumId, chat: discussion.id, request_json: JSON.stringify({ message: listId, done: [1] }) });
  check(again.error && again.text.includes('Item 1 is done already.'), 'An item that is done already could be marked again: ' + again.text.slice(0, 300));
  await change('checklist_mark_undone', { undone: [3] }, ['Mark items of ' + intro, 'it has 3 items, 2 done;', 'Mark not done: 3. "Third step"'],
    'messages.ToggleTodoCompleted', r => (r.completed ?? []).length === 0 && JSON.stringify(r.incompleted) === '[3]',
    { result: 'marked not done: item 3. Read back: 1 of 3 items done.', items: ['1:First step', '2:Second step', '3:Third step'], done: [1] });
  await change('checklist_add', { add: ['Fourth step'] }, ['Add items to ' + intro, 'New items, numbered as they will stand: 4. "Fourth step"'],
    'messages.AppendTodoList', r => r.list?.length === 1 && r.list[0].id === 4 && r.list[0].title.text === 'Fourth step' && (r.list[0].title.entities ?? []).length === 0,
    { result: '1 item added as item 4. Read back: 4 items, 1 done.', items: ['1:First step', '2:Second step', '3:Third step', '4:Fourth step'], done: [1] });

  // How a model reads it: in full with who marked what, and in a list as its title and a count.
  receipt.stage = 'checklist_read';
  const full = await ok('tg_get_message', { account: premiumId, chat: discussion.id, id: listId });
  const brief = await ok('tg_read_history', { account: premiumId, chat: discussion.id, limit: 10 });
  receipt.rows.push({ row: 'checklist_read', full_bytes: Buffer.byteLength(full.text), full_items: ['1. [x] First step', '2. [ ] Second step', '3. [ ] Third step', '4. [ ] Fourth step'].every(line => full.text.includes(line)),
    marked_by: /checklist: others may mark items, only its author may add items; done: 1 by /.test(full.text), brief: brief.text.includes('[checklist, 1 of 4 done]') && brief.text.includes(title) });
  save(receiptPath, receipt);
  check(receipt.rows.at(-1).full_items && receipt.rows.at(-1).marked_by && receipt.rows.at(-1).brief, 'The checklist does not read as it stands: ' + JSON.stringify(receipt.rows.at(-1)));

  // A reply about the second item.
  const itemText = tag + ' about the second item';
  const item = await routed('checklist_item_reply', discussion.id, itemText, { reply_to: listId, checklist_item: 2 }, ['reply to message ' + listId + ', about item 2 of its checklist, "Second step"'],
    reply => reply.replyToMsgId === listId && reply.todoItemId === 2 && [reply.topMsgId, reply.replyToPeerId, reply.quoteText, reply.pollOption, reply.monoforumPeerId].every(value => value === undefined));
  check(item.header?.replyToMsgId === listId && item.header.todoItemId === 2, 'checklist_item_reply: Telegram does not show the reply about that item.');

  // A scheduled checklist: verified in the queue, then removed by the gateway under an approval of its own. Whatever goes wrong, an entry
  // of this run that still waits is removed before anything is judged.
  receipt.stage = 'checklist_scheduled';
  const date = clock.date + 7 * 86_400;
  const queuedTitle = tag + ' scheduled checklist, removed after the check';
  const groupPeer = () => toInputPeer(storage.entities.get(premiumId, discussion.id));
  const queuedOf = async () => ((await tg.invoke(premiumId, new Api.messages.GetScheduledHistory({ peer: groupPeer(), hash: bigInt.zero }))).messages ?? [])
    .filter(m => m.className === 'Message' && m.media?.className === 'MessageMediaToDo' && m.media.todo.title.text === queuedTitle).map(m => m.id);
  save(journalPath, { sha, marker, row: 'checklist_scheduled', title: queuedTitle });
  let failed = null;
  try {
    await room(premiumId);
    const queued = await ok('tg_send', { op: 'prepare', account: premiumId, chat: discussion.id, content: queuedTitle, request_json: JSON.stringify({ checklist: { items: ['Later'] }, silent: true, schedule: { at: date } }) });
    check(queued.data.kind === 'checklist' && queued.data.approval_id, 'checklist_scheduled: the preparation lacks its approval.');
    permit('messages.SendMedia', r => r.scheduleDate === date && r.silent === true && channelOf(r.peer) === discussion.numeric && r.media?.className === 'InputMediaTodo' && r.media.todo.title.text === queuedTitle
      && r.media.todo.list.length === 1 && r.media.todo.list[0].id === 1 && r.media.todo.list[0].title.text === 'Later');
    const sent = await call('tg_confirm', { approval_id: queued.data.approval_id });
    receipt.rows.push({ row: 'checklist_scheduled', state: sent.data.state ?? 'error', namespace: sent.data.namespace ?? null, message_id: sent.data.message_id ?? null, differences: sent.data.differences ?? null });
    save(receiptPath, receipt);
    check(sent.data.state === 'scheduled_verified' && sent.data.namespace === 'scheduled' && sent.data.differences?.length === 0, 'checklist_scheduled was not verified in the queue: ' + JSON.stringify(receipt.rows.at(-1)));
    const asked = await ok('tg_send', { op: 'cancel_scheduled', account: premiumId, request_json: JSON.stringify({ intent_id: queued.data.intent_id }) });
    check(JSON.stringify(asked.data.entries) === JSON.stringify([sent.data.message_id]) && asked.data.approval_id, 'checklist_scheduled: the cancellation does not name the queued entry.');
    await room(premiumId);
    permit('messages.DeleteScheduledMessages', r => channelOf(r.peer) === discussion.numeric && JSON.stringify(r.id) === JSON.stringify([sent.data.message_id]));
    const cancelled = await call('tg_confirm', { approval_id: asked.data.approval_id });
    receipt.rows.push({ row: 'checklist_scheduled_cancel', state: cancelled.data.state ?? 'error', text: cancelled.text.replace(/\s+/g, ' ').slice(0, 200) });
    save(receiptPath, receipt);
    check(!cancelled.error && cancelled.data.state === 'cancelled', 'checklist_scheduled was not cancelled: ' + cancelled.text.slice(0, 300));
  } catch (error) { failed = error; }
  permitted = null;
  const left = await queuedOf();
  if (left.length) {
    permit('messages.DeleteScheduledMessages', r => channelOf(r.peer) === discussion.numeric && JSON.stringify(r.id) === JSON.stringify(left));
    await tg.invoke(premiumId, new Api.messages.DeleteScheduledMessages({ peer: groupPeer(), id: left }), { write: true, singleAttempt: true });
    receipt.rows.push({ row: 'checklist_scheduled_fallback', removed: left.length });
    save(receiptPath, receipt);
  }
  check((await queuedOf()).length === 0, 'checklist_scheduled: an entry is still in the queue.');
  unlinkSync(journalPath);
  if (failed) throw failed;
  check(left.length === 0, 'checklist_scheduled: the gateway left an entry in the queue.');
  speaker = accountId;
  }

  if (section('direct')) {
  // The direct messages of the test channel: the test account writes there as a reader, and the Premium account, which owns the channel
  // and so manages them, answers that reader as the channel. The supergroup that holds them is the one Telegram links to the channel.
  receipt.stage = 'direct';
  speaker = accountId;
  const readerKey = String(actor.tgUserId);
  await tg.invoke(accountId, new Api.contacts.ResolveUsername({ username: channel.handle.slice(1) }));
  const full = await tg.invoke(accountId, new Api.channels.GetFullChannel({ channel: toInputChannel(storage.entities.get(accountId, channel.id)) }));
  const own = full.chats.find(c => c.className === 'Channel' && peerKey({ kind: 'channel', id: BigInt(String(c.id)) }) === channel.id);
  check(own?.broadcastMessagesAllowed === true && own.linkedMonoforumId !== undefined && own.linkedMonoforumId !== null, 'The test channel takes no direct messages.');
  check(!own.sendPaidMessagesStars || String(own.sendPaidMessagesStars) === '0', 'The direct messages of the test channel cost Stars: this run spends none.');
  check(own.creator !== true && own.adminRights?.manageDirectMessages !== true, 'The test account manages the direct messages: it would answer them, not write as a reader.');
  const directKey = peerKey({ kind: 'channel', id: BigInt(String(own.linkedMonoforumId)) });
  directs = { id: directKey, numeric: directKey.slice(1) };
  const where = 'the direct messages of ' + channel.handle + ' (channel, ID ' + channel.id + ')';

  /** Prepare a message for the direct messages as `id`, check its preview, confirm it under the standing consent and read it back there. */
  const direct = async (row, id, content, request, shows, accept) => {
    receipt.stage = row;
    speaker = id;
    await room(id);
    const prepared = await ok('tg_send', { op: 'prepare', account: id, chat: channel.handle, content, request_json: JSON.stringify({ ...request, silent: true }) });
    check(prepared.data.operation === 'prepare' && prepared.data.kind === 'text' && prepared.data.approval_id, row + ': the preparation lacks the contract markers or its approval.');
    check(prepared.text.includes('Telegram ID ' + actorOf(id).tgUserId) && shows.every(text => prepared.text.includes(text)), row + ': the preview does not show where the message goes: ' + prepared.text.slice(0, 700));
    console.log(JSON.stringify({ row, intent: prepared.data.intent_id, digest: prepared.data.digest, preview_bytes: Buffer.byteLength(prepared.text), authorization: consent.policy }));
    save(journalPath, { sha, marker, row, intent_id: prepared.data.intent_id });
    permit('messages.SendMessage', r => r.message === content && r.silent === true && r.scheduleDate === undefined && inDirects(r.peer) && r.sendAs === undefined && accept(r.replyTo));
    const done = await call('tg_confirm', { approval_id: prepared.data.approval_id });
    unlinkSync(journalPath);
    const result = { row, state: done.data.state ?? 'error', message_id: done.data.message_id ?? null, link: done.data.link ?? null, differences: done.data.differences ?? null,
      ...(done.error ? { error: done.text.replace(/\s+/g, ' ').slice(0, 300) } : {}) };
    receipt.rows.push(result);
    save(receiptPath, receipt);
    check(result.state === 'verified' && result.differences?.length === 0 && result.link === null, row + ' was not verified: ' + JSON.stringify(result));
    // How Telegram stores the message: the thread it stands in, its author and what it answers.
    const read = await tg.invoke(id, new Api.channels.GetMessages({ channel: toInputChannel(storage.entities.get(id, directs.id)), id: [new Api.InputMessageID({ id: result.message_id })] }));
    const delivered = read.messages.find(m => m.className === 'Message' && m.id === result.message_id && peerKeyOfPeer(m.peerId) === directs.id);
    check(delivered?.message === content, row + ': the delivered message is not in the direct messages.');
    const header = delivered.replyTo?.className === 'MessageReplyHeader' ? delivered.replyTo : null;
    receipt.rows.push({ row: row + '_read_back', thread: delivered.savedPeerId ? peerKeyOfPeer(delivered.savedPeerId) : null, author: delivered.fromId ? peerKeyOfPeer(delivered.fromId) : null,
      reply_to: header?.replyToMsgId ?? null, post: delivered.post === true });
    save(receiptPath, receipt);
    return { result, delivered, header };
  };

  const question = tag + ' a question to the channel, from a reader';
  const asked = await direct('direct_reader', accountId, question, { direct: true }, ['To: ' + where], reply => reply === undefined);
  check(asked.delivered.fromId && peerKeyOfPeer(asked.delivered.fromId) === readerKey, 'direct_reader: Telegram does not show the test account as the author of its question.');
  const ownView = await ok('tg_read_history', { account: accountId, chat: channel.handle, direct: 'all' });
  check(ownView.text.includes('your conversation with the channel') && ownView.text.includes(question), 'direct_reader_history: the reader does not see its question: ' + ownView.text.slice(0, 400));
  receipt.rows.push({ row: 'direct_reader_history', state: 'verified' });

  // The Premium account answers. The owner's rule of this run lets the profile read and answer the thread of the test account, as a private chat with it.
  speaker = premiumId;
  if (!storage.scopes.list(userId, premiumId).some(rule => rule.target === readerKey)) {
    storage.scopes.put({ userId, accountId: premiumId, target: readerKey, effect: 'allow' });
    addedRule = readerKey;
  }
  const threads = await ok('tg_read_history', { account: premiumId, chat: channel.handle, direct: 'all' });
  // The profile may read no other person: the list shows the test account alone and counts any other reader as hidden. Nothing of it is printed.
  const lines = threads.text.split('\n');
  const listed = lines.slice(1, lines.indexOf('')).filter(line => line !== 'No threads.' && !/^\d+ threads hidden/.test(line));
  check(listed.length === 1 && listed[0].includes('id ' + readerKey) && listed[0].includes(tag),
    'direct_threads: the list shows another reader, or not the thread of the test account with its question.');
  receipt.rows.push({ row: 'direct_threads', state: 'verified' });
  const thread = 'ID ' + readerKey + ') in ' + where;
  const signed = 'Telegram signs answers in direct messages with the channel';
  const fromChannel = m => m.savedPeerId && peerKeyOfPeer(m.savedPeerId) === readerKey && m.fromId && peerKeyOfPeer(m.fromId) === channel.id;
  const answerText = tag + ' an answer from the channel';
  const answer = await direct('direct_answer', premiumId, answerText, { direct: readerKey }, ['To: the thread of ', thread, signed],
    reply => reply?.className === 'InputReplyToMonoForum' && reader(reply.monoforumPeerId));
  check(fromChannel(answer.delivered), 'direct_answer: Telegram did not put the answer in the thread of the test account, signed with the channel.');
  const replyText = tag + ' an answer to the question';
  const replied = await direct('direct_answer_reply', premiumId, replyText, { direct: readerKey, reply_to: asked.result.message_id }, ['To: the thread of ', thread, signed, 'reply to message ' + asked.result.message_id],
    reply => reply?.className === 'InputReplyToMessage' && reply.replyToMsgId === asked.result.message_id && reader(reply.monoforumPeerId)
      && [reply.topMsgId, reply.replyToPeerId, reply.quoteText, reply.pollOption, reply.todoItemId].every(value => value === undefined));
  check(fromChannel(replied.delivered) && replied.header?.replyToMsgId === asked.result.message_id, 'direct_answer_reply: Telegram does not show the answer to the question in its thread.');
  const history = await ok('tg_read_history', { account: premiumId, chat: channel.handle, direct: readerKey });
  check([question, answerText, replyText].every(text => history.text.includes(text)), 'direct_thread: the thread does not hold the question and both answers: ' + history.text.slice(0, 600));
  receipt.rows.push({ row: 'direct_thread', state: 'verified' });
  if (addedRule !== null) storage.scopes.remove(userId, premiumId, addedRule);
  addedRule = null;

  // The reader sees both answers in its conversation with the channel.
  speaker = accountId;
  const seen = await ok('tg_read_history', { account: accountId, chat: channel.handle, direct: 'all' });
  check([answerText, replyText].every(text => seen.text.includes(text)), 'direct_reader_sees: the reader does not see the answers: ' + seen.text.slice(0, 600));
  receipt.rows.push({ row: 'direct_reader_sees', state: 'verified' });
  save(receiptPath, receipt);
  }

  if (section('rich') || RICH_ROWS.some(row => selected.includes(row))) {
  // Rich messages: one message of blocks, which Telegram takes only from an account with Premium. The test account, which has none, is
  // refused before anything is approved, in the direct messages of the channel, where it may write as a reader. The Premium account, which
  // owns the channel, publishes four posts there and one message in the discussion group. Each request has to carry exactly the blocks
  // written here, and the harness reads every one back from Telegram itself.
  // The rows of the section all run; what failed is judged at its end, so one run shows every way Telegram differs.
  receipt.stage = 'rich';
  const failures = [];
  const expect = (value, message) => { if (!value) failures.push(message); };
  speaker = accountId;
  if (receipt.rows.find(row => row.row === 'contract')?.premium === false) {
    if (directs === null) {
      await tg.invoke(accountId, new Api.contacts.ResolveUsername({ username: channel.handle.slice(1) }));
      const full = await tg.invoke(accountId, new Api.channels.GetFullChannel({ channel: toInputChannel(storage.entities.get(accountId, channel.id)) }));
      const own = full.chats.find(c => c.className === 'Channel' && peerKey({ kind: 'channel', id: BigInt(String(c.id)) }) === channel.id);
      check(own?.linkedMonoforumId !== undefined && own.linkedMonoforumId !== null, 'The test channel takes no direct messages.');
      const directKey = peerKey({ kind: 'channel', id: BigInt(String(own.linkedMonoforumId)) });
      directs = { id: directKey, numeric: directKey.slice(1) };
    }
    const refused = await call('tg_send', { op: 'prepare', account: accountId, chat: channel.handle, content: tag + ' never sent', request_json: '{"kind":"rich","direct":true,"silent":true}' });
    receipt.rows.push({ row: 'rich_without_premium', refused: refused.error, text: refused.text.replace(/\s+/g, ' ').slice(0, 300) });
    expect(refused.error && refused.text.includes('Only an account with Telegram Premium posts a rich message'), 'rich_without_premium: an account without Premium was not refused: ' + refused.text.slice(0, 300));
  }
  speaker = premiumId;
  await tg.invoke(premiumId, new Api.contacts.ResolveUsername({ username: channel.handle.slice(1) }));
  await linkDiscussion();
  const reference = await ok('tg_send', { op: 'capabilities', account: premiumId, chat: channel.handle, request_json: '{"kind":"rich"}' });
  const richLimits = /Rich message limits: [^\n]*/.exec(reference.text)?.[0] ?? null;
  receipt.rows.push({ row: 'rich_reference', posts: reference.text.includes('Posting: allowed for this account'),
    premium: reference.text.includes('Rich messages: this account has Telegram Premium and posts them (Telegram).'), limits: richLimits });
  save(receiptPath, receipt);
  check(receipt.rows.at(-1).posts && receipt.rows.at(-1).premium && /up to \d+ characters of text, \d+ blocks .* nesting \d+ deep, \d+ table columns/.test(richLimits ?? ''),
    'The reference does not state that the Premium account posts rich messages in the channel, with its limits: ' + reference.text.slice(0, 600));

  /** The kinds of blocks at the top of a message, as Telegram names them without the common prefix. */
  const kinds = blocks => (blocks ?? []).map(block => String(block.className).replace(/^PageBlock/, ''));
  /** The first place where the blocks Telegram stored differ from the blocks the request carried, with both sides, or null. */
  const SKIP = new Set(['className', 'CONSTRUCTOR_ID', 'SUBCLASS_OF_ID', 'classType', 'originalArgs', 'flags']);
  const firstDifference = (sent, stored, path = 'blocks') => {
    if (Array.isArray(sent) || Array.isArray(stored)) {
      if (!Array.isArray(sent) || !Array.isArray(stored) || sent.length !== stored.length) return { path, sent: Array.isArray(sent) ? sent.length + ' entries' : String(sent?.className ?? sent), stored: Array.isArray(stored) ? stored.length + ' entries' : String(stored?.className ?? stored) };
      for (let i = 0; i < sent.length; i++) { const found = firstDifference(sent[i], stored[i], path + '[' + i + ']'); if (found) return found; }
      return null;
    }
    const object = value => value !== null && typeof value === 'object' && typeof value.className === 'string';
    if (object(sent) || object(stored)) {
      if (!object(sent) || !object(stored) || sent.className !== stored.className) return { path, sent: String(sent?.className ?? JSON.stringify(sent)), stored: String(stored?.className ?? JSON.stringify(stored)) };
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
  /** A message of the channel or the group as Telegram returns it to the Premium account; a part is read whole as well. */
  const richAt = async (where, id) => {
    const key = where === 'group' ? discussion.id : channel.id;
    const message = where === 'group' ? await groupMessage(id)
      : (await tg.invoke(premiumId, new Api.channels.GetMessages({ channel: toInputChannel(storage.entities.get(premiumId, key)), id: [new Api.InputMessageID({ id })] })))
        .messages.find(m => m.className === 'Message' && m.id === id && peerKeyOfPeer(m.peerId) === key);
    if (message?.richMessage?.part !== true) return { message, whole: message?.richMessage ?? null };
    const read = await tg.invoke(premiumId, new Api.messages.GetRichMessage({ peer: toInputPeer(storage.entities.get(premiumId, key)), id }));
    return { message, whole: (read.messages ?? []).find(m => m.className === 'Message' && m.id === id)?.richMessage ?? null };
  };

  /**
   * Prepare a rich message of the Premium account, check its preview, confirm it under the standing consent, then read it back: the
   * blocks Telegram stored, what tg_get_message shows of them, and whatever Telegram added to the message besides its blocks.
   */
  const richRow = async (row, where, content, request, expected, accept, shows, reads, files = []) => {
    if (!section('rich', row)) return null;
    receipt.stage = row;
    await room(premiumId);
    const chat = where === 'group' ? discussion.id : channel.handle;
    const prepared = await ok('tg_send', { op: 'prepare', account: premiumId, chat, ...(content === null ? {} : { content }), request_json: JSON.stringify({ ...request, silent: true }) });
    check(prepared.data.operation === 'prepare' && prepared.data.kind === 'rich', row + ': the preparation lacks the contract markers.');
    // A long message has a preview of several pages: the approval comes with the last of them, as a model reads them.
    let preview = prepared.text;
    let approval = prepared.data.approval_id;
    for (let page = 1; !approval && page < (prepared.data.pages ?? 1); page++) {
      const next = await ok('tg_send', { op: 'preview', request_json: JSON.stringify({ intent_id: prepared.data.intent_id, page, digest: prepared.data.digest }) });
      preview += '\n' + next.text;
      approval = next.data.approval_id;
    }
    check(approval, row + ': no approval after every page of the preview.');
    const to = prepared.text.split('\n').find(line => line.includes('To: ')) ?? '';
    check(to.includes('ID ' + (where === 'group' ? discussion.id : channel.id) + ')') && prepared.text.includes('Telegram ID ' + premium.tgUserId)
      && ['Rich message: ', 'Message in rich Markdown', ...shows].every(text => preview.includes(text)), row + ': the preview does not show the message and where it goes: ' + prepared.text.slice(0, 800));
    console.log(JSON.stringify({ row, intent: prepared.data.intent_id, digest: prepared.data.digest, pages: prepared.data.pages, preview_bytes: Buffer.byteLength(preview), authorization: consent.policy }));
    save(journalPath, { sha, marker, row, intent_id: prepared.data.intent_id });
    const target = where === 'group' ? discussion.numeric : channel.id.slice(1);
    // The message the request must carry: what was written, compiled apart from the run by the build under test. The harness mentions nobody by ID.
    const options = request.rich ?? {};
    const source = content === null ? { blocks: options.blocks } : request.format === 'html' ? { parsed: parseRichHtml(content).blocks } : { markdown: content };
    const written = richDocument({ ...source, rtl: options.direction === 'rtl', autolink: options.automatic_detection !== false });
    const nobody = id => { throw new Error('The harness mentions nobody by ID, not ' + id + '.'); };
    // A message with files names the photos and documents Telegram stored for them during this step, each as it is shown.
    const wantedOf = () => inputRichMessage(written, nobody, files.map((as, index) => ({ as, held: storedHeld[index] })));
    let carried = null;
    permit('messages.SendMessage', r => {
      const wanted = files.length === storedHeld.length && storedHeld.every(Boolean) ? wantedOf() : null;
      const exact = wanted !== null && r.message === '' && r.entities === undefined && r.noWebpage === undefined && r.media === undefined && r.richMessage?.className === 'InputRichMessage'
        && r.silent === true && r.scheduleDate === undefined && r.replyTo === undefined && r.sendAs === undefined && channelOf(r.peer) === target
        && firstDifference(wanted, r.richMessage, 'request') === null && JSON.stringify(kinds(r.richMessage.blocks)) === JSON.stringify(expected) && accept(r.richMessage);
      if (exact) carried = r.richMessage;
      return exact;
    }, files.length ? 'stored' : false);
    let done = await call('tg_confirm', { approval_id: approval });
    // A message with files may still be uploading them when the confirmation answers: the upload permit stays open until the request settles.
    for (const until = Date.now() + 180_000; !done.error && done.data.state === 'executing' && Date.now() < until;) {
      await new Promise(resolve => setTimeout(resolve, 2_000));
      done = await call('tg_send', { op: 'status', account: premiumId, request_json: JSON.stringify({ intent_id: prepared.data.intent_id }) });
    }
    permitted = null;
    unlinkSync(journalPath);
    const id = done.data.message_id ?? null;
    const result = { row, state: done.data.state ?? 'error', message_id: id, link: done.data.link ?? null, differences: done.data.differences ?? null,
      ...(done.error ? { error: done.text.replace(/\s+/g, ' ').slice(0, 400) } : {}) };
    receipt.rows.push(result);
    save(receiptPath, receipt);
    expect(result.state === 'verified' && result.differences?.length === 0, row + ' was not verified: ' + JSON.stringify(result));
    if (id === null) return result;
    const { message, whole } = await richAt(where, id);
    const shown = await call('tg_get_message', { account: premiumId, chat, id });
    // What Telegram keeps besides the blocks, and whether it stored them exactly as sent: what the gateway's own comparison allows for.
    Object.assign(result, { part: message?.richMessage?.part === true, text_besides: message?.message ?? null, entities: shape(message?.entities), media: message?.media?.className ?? null,
      top: kinds(whole?.blocks), rtl: whole?.rtl === true, stored_differs: carried && whole ? firstDifference(carried.blocks, whole.blocks) : 'unread', shown_chars: shown.text.length });
    save(receiptPath, receipt);
    // Telegram keeps a map that was sent with a point as a map of its own.
    const kept = expected.map(kind => (kind === 'InputPageBlockMap' ? 'Map' : kind));
    expect(whole !== null && JSON.stringify(result.top) === JSON.stringify(kept), row + ': Telegram does not hold the blocks of the request: ' + JSON.stringify(result.top));
    const missing = reads.filter(text => !shown.text.includes(text));
    expect(!shown.error && missing.length === 0, row + ': tg_get_message does not show ' + JSON.stringify(missing) + ' of the message: ' + shown.text.slice(-1200));
    return result;
  };

  const intro = 'Intro with **bold**, *italic*, __underline__, ~~strike~~, ||spoiler||, `code`, ==marked==, H~2~O, x^2^, $E=mc^2$ and [the notes](#notes).';
  const document = ['# Rich message ' + marker, '', intro, 'Second line, ' + channel.handle + ' and #release, mail [us](mailto:a@example.org), [call](tel:+15550100).', '',
    '## Changes {#changes}', '', '- [x] Faster sync', '- [ ] Dark theme', '  - nested item', '- plain', '', '3. third', '4. fourth', '',
    '> [!collapsed]', '> A quoted **line**', '>', '> second paragraph', '', '::: quote | Ann Lee', 'Quoted words.', ':::', '', '::: details open | More', 'Hidden text.', ':::', '',
    '::: pullquote | Credit', 'Big words.', ':::', '', '```ts', 'const x = 1;', '```', '', '$$', '\\int_0^1 x\\,dx', '$$', '', '---', '', '{#notes}', '',
    '| Platform | Size |', '|:--|--:|', '| macOS | 41 MB |', '| Linux | 38 MB |', '', '::: table bordered striped | Sizes', '| A | B |', '|---|---|', '| 1 | 2 |', ':::', '',
    '::: json', '{"type":"table","rows":[[{"text":"wide","colspan":2}],["a","b"]]}', ':::', '', '::: footer', 'Fine print.', ':::'].join('\n');
  const full = await richRow('rich_markdown', 'channel', document, { kind: 'rich' },
    ['Heading1', 'Paragraph', 'Heading2', 'List', 'OrderedList', 'BlockquoteBlocks', 'BlockquoteBlocks', 'Details', 'Pullquote', 'Preformatted', 'Math', 'Divider', 'Anchor', 'Table', 'Table', 'Table', 'Footer'],
    rich => rich.rtl === undefined && rich.noautolink === undefined && rich.users === undefined, ['left to right'], [marker, '- [x] Faster sync', '| macOS | 41 MB |', '::: footer']);

  const blocks = [
    { type: 'heading', level: 2, text: 'Exact blocks ' + marker },
    { type: 'paragraph', text: 'Written as **JSON** blocks with [a web page](https://example.org), one line\nand the next.' },
    { type: 'list', ordered: 'a', start: 2, items: ['second', 'third'] },
    { type: 'table', caption: 'Grid', bordered: true, rows: [[{ text: 'Name', header: true }, { text: 'Value', header: true, align: 'right' }], ['alpha', null], [{ text: 'wide', colspan: 2 }]] },
    { type: 'details', title: 'Closed', blocks: [{ type: 'paragraph', text: 'inside' }] },
  ];
  const exact = await richRow('rich_json', 'channel', null, { rich: { blocks } }, ['Heading2', 'Paragraph', 'OrderedList', 'Table', 'Details'],
    rich => rich.blocks[2].items.map(item => item.num + item.value + item.type).join() === 'b2a,c3a', [], [marker, 'alpha', 'Closed']);

  await richRow('rich_rtl', 'channel', '# ימין לשמאל ' + marker + '\n\nכתובת ' + channel.handle + ' #release https://example.org',
    { kind: 'rich', rich: { direction: 'rtl', automatic_detection: false } }, ['Heading1', 'Paragraph'], rich => rich.rtl === true && rich.noautolink === true,
    ['right to left', 'automatic detection off'], [marker, 'https://example.org']);

  // Lists counting down and items numbered on their own, written in HTML: Telegram keeps each number, and the numbering of an item
  // in letters or Roman numerals; one in digits it leaves out. Two lists reach 0, which a flag of Telegram could leave out too.
  await richRow('rich_lists', 'channel', '<h2>Lists ' + marker + '</h2><ol reversed><li>three</li><li>two</li><li>one</li></ol>'
    + '<ol type="a"><li>first</li><li value="5">fifth</li><li type="1">sixth in digits</li></ol>'
    + '<ol start="0"><li>zero up</li><li>one up</li></ol><ol reversed start="2"><li>two down</li><li>one down</li><li>zero down</li></ol>', { kind: 'rich', format: 'html' },
    ['Heading2', 'OrderedList', 'OrderedList', 'OrderedList', 'OrderedList'],
    rich => rich.blocks[1].reversed === true && rich.blocks[1].items.map(item => item.num + item.value).join() === '33,22,11'
      && rich.blocks[2].reversed === undefined && rich.blocks[2].items.map(item => item.num + item.value + item.type).join() === 'a1a,e5a,661'
      && rich.blocks[3].items.map(item => item.num + item.value).join() === '00,11' && rich.blocks[4].reversed === true && rich.blocks[4].items.map(item => item.num + item.value).join() === '22,11,00',
    ['"reversed":true', '"value":5'], [marker, 'sixth in digits', 'zero up', 'zero down']);

  // A long message near the limits of the account: Telegram may then return only its start, and the gateway reads it whole.
  const filler = 'Each paragraph of this post repeats plain words so the message grows long without saying anything new. ';
  const long = ['# Long rich message ' + marker, '', ...Array.from({ length: 40 }, (_, index) => 'Paragraph ' + (index + 1) + '. ' + filler.repeat(4).trim() + '\n'),
    ...Array.from({ length: 200 }, (_, index) => '- item ' + (index + 1))].join('\n');
  const longPost = await richRow('rich_long', 'channel', long, { kind: 'rich' }, ['Heading1', ...Array(40).fill('Paragraph'), 'List'], rich => rich.blocks[41].items.length === 200, ['- item 200'], [marker, '- item 200']);

  await richRow('rich_group', 'group', '## In the group ' + marker + '\n\n- one\n- two', { kind: 'rich' }, ['Heading2', 'List'], () => true, [], [marker, '- two']);

  // Files inside a rich message: each kind as Telegram shows it, uploaded and stored after the approval, then named by the stored photo or document.
  const richAssets = [];
  const richStage = async (name, bytes, type) => { const id = await stage('pr-live-' + marker + '-' + name, bytes, type, premiumId); richAssets.push(id); return id; };
  if (section('rich', 'rich_files')) {
    const clip = encoded([...picture, '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', ...h264, '-c:a', 'aac', '-shortest'], 'rich-clip.mp4', tag + ' rich video');
    const memo = encoded(['-f', 'lavfi', '-i', 'sine=frequency=330:duration=3', '-c:a', 'libopus', '-b:a', '24k', '-ac', '1'], 'rich-voice.ogg', tag + ' rich voice');
    if (clip && memo) {
      const photo = await richStage('photo.png', pngImage(640, 400, tag + ' rich photo'), 'png');
      const video = await richStage('clip.mp4', clip, 'mp4');
      const loop = await richStage('loop.gif', gifImage(96, 64, 3, tag + ' rich gif'), 'gif');
      const song = await richStage('tone.mp3', mp3Audio(200, tag + ' rich audio'), 'mp3');
      const voice = await richStage('voice.ogg', memo, 'ogg');
      const original = await richStage('original.png', pngImage(320, 200, tag + ' rich document'), 'png');
      const content = ['## Files ' + marker, '', '![A **photo** with a caption](' + photo + ' "Credit (test)")', '', '![A video](' + video + ')', '', '![](' + loop + ')', '', '![Music](' + song + ' "Gateway check")', '',
        '::: json', JSON.stringify([{ type: 'media', media: voice, as: 'voice' }, { type: 'media', media: original, as: 'document', caption: 'The original' }]), ':::'].join('\n');
      await richRow('rich_files', 'channel', content, { kind: 'rich' }, ['Heading2', 'Photo', 'Video', 'Video', 'Audio', 'Audio', 'Document'],
        rich => rich.photos?.length === 1 && rich.documents?.length === 5 && rich.blocks[3].autoplay === true && rich.blocks[3].loop === true,
        ['Files: 6, in the order of the message.', '4. audio, ', '5. voice, ', '6. document, '], [marker, '[photo 1: A **photo** with a caption (Credit \\(test\\))]', '[video 2: A video]', '[GIF 3]', '[audio 4: Music (Gateway check)]', '[voice message 5]', '[file 6: The original]'],
        ['photo', 'video', 'animation', 'audio', 'voice', 'document']);
    } else receipt.rows.push({ row: 'rich_files', skipped: 'ffmpeg with the needed encoder is not available' });
  }
  // A collage and a slideshow of files, and a map, which Telegram keeps by a point on a grid of its own.
  if (section('rich', 'rich_gallery')) {
    const one = await richStage('collage-1.png', pngImage(640, 400, tag + ' collage one'), 'png');
    const two = await richStage('collage-2.png', pngImage(400, 640, tag + ' collage two'), 'png');
    const three = await richStage('slide-1.png', pngImage(640, 360, tag + ' slide one'), 'png');
    const four = await richStage('slide-2.gif', gifImage(96, 64, 3, tag + ' slide two'), 'gif');
    const content = ['## Gallery ' + marker, '', '::: collage | Two pictures', '![](' + one + ')', '![Second](' + two + ')', ':::', '', '::: slideshow | Slides', '![](' + three + ')', '![](' + four + ')', ':::', '',
      '::: json', JSON.stringify([{ type: 'map', lat: 52.520008, lon: 13.404954, zoom: 14, width: 640, height: 320, caption: 'Brandenburg Gate', credit: 'Test' },
        // Telegram draws a narrow map wider, keeping its proportions: these sizes show how it rounds the height.
        // 640x34 is drawn 42.5 pixels high: the rounding of a half.
        ...[[700, 333], [750, 101], [600, 301], [640, 34], [2000, 1000]].map(([width, height]) => ({ type: 'map', lat: 48.8584, lon: 2.2945, zoom: 15, width, height, caption: width + 'x' + height })),
        // The bounds of the zoom.
        { type: 'map', lat: 0, lon: 0, zoom: 0, caption: 'zoom 0' }, { type: 'map', lat: 35.6586, lon: 139.7454, zoom: 24, caption: 'zoom 24' }]), ':::'].join('\n');
    await richRow('rich_gallery', 'channel', content, { kind: 'rich' }, ['Heading2', 'Collage', 'Slideshow', ...Array(8).fill('InputPageBlockMap')],
      rich => rich.blocks[1].items.length === 2 && rich.blocks[2].items.length === 2 && rich.blocks[3].geo?.className === 'InputGeoPoint' && rich.blocks[3].w === 640,
      ['Files: 4, in the order of the message.', '::: collage | Two pictures', '"type":"map"', 'Map 1: Telegram draws a map at least 800 pixels wide and at most 800 high, so it shows this one at 800x400, not 640x320.'], [marker, '::: collage | Two pictures', '[photo 2: Second]', '::: slideshow | Slides', '[GIF 4]', '"type":"map"', '"zoom":24'],
      ['photo', 'photo', 'photo', 'animation']);
  }
  // The same blocks written in Telegram's rich HTML: compiled by the gateway, previewed as rich Markdown and sent as blocks; files take their presentation from the tag.
  const htmlVoice = section('rich', 'rich_html') ? encoded(['-f', 'lavfi', '-i', 'sine=frequency=330:duration=3', '-c:a', 'libopus', '-b:a', '24k', '-ac', '1'], 'html-voice.ogg', tag + ' html voice') : null;
  if (section('rich', 'rich_html') && !htmlVoice) receipt.rows.push({ row: 'rich_html', skipped: 'ffmpeg with the needed encoder is not available' });
  else if (section('rich', 'rich_html')) {
    const photo = await richStage('html-photo.png', pngImage(640, 400, tag + ' html photo'), 'png');
    const first = await richStage('html-collage.png', pngImage(400, 640, tag + ' html collage'), 'png');
    const loop = await richStage('html-loop.gif', gifImage(96, 64, 3, tag + ' html gif'), 'gif');
    const song = await richStage('html-tone.mp3', mp3Audio(200, tag + ' html audio'), 'mp3');
    // An OGG with Opus in <audio> is a voice message, as Telegram reads its rich HTML.
    const voice = await richStage('html-voice.ogg', htmlVoice, 'ogg');
    const original = await richStage('html-original.png', pngImage(320, 200, tag + ' html document'), 'png');
    const content = ['<h1>Rich HTML ' + marker + '</h1>',
      '<p>Intro with <b>bold</b>, <i>italic</i>, <u>underline</u>, <s>strike</s>, <tg-spoiler>spoiler</tg-spoiler>, <code>code</code>, <mark>marked</mark>,',
      '   H<sub>2</sub>O, x<sup>2</sup>, <tg-math>E=mc^2</tg-math>, &lt;tags&gt; &amp;&nbsp;entities and <a href="#notes">the notes</a>.<br>',
      '   Second line with <a href="https://example.org">a web page</a>.</p>',
      // Spaces at the edges of a style stand between the words, and a subscript holds a space.
      '<p><b>Note: </b>salt dissolves <sub>in water</sub>.</p>',
      '<h2>Checklist</h2>',
      '<ul>', '  <li><input type="checkbox" checked> Faster sync</li>', '  <li><input type="checkbox"> Dark theme', '    <ul><li>nested item</li></ul>', '  </li>', '</ul>',
      '<ol start="3" type="a"><li>third</li><li>fourth</li></ol>',
      '<blockquote expandable><p>A quoted <strong>line</strong></p><p>second paragraph</p></blockquote>',
      '<blockquote>Quoted words.<cite>Ann Lee</cite></blockquote>',
      '<details><summary>More</summary><p>Hidden text.</p></details>',
      '<aside>Big words.<cite>Credit</cite></aside>',
      '<pre><code class="language-ts">', 'const x = 1;', 'const y = x &lt; 2;</code></pre>',
      '<tg-math-block>\\int_0^1 x\\,dx</tg-math-block>',
      '<hr>',
      '<a name="notes"></a>',
      '<table bordered striped><caption>Sizes</caption>', '  <tr><th>Platform</th><th align="right">Size</th></tr>', '  <tr><td>macOS</td><td align="right">41 MB</td></tr>',
      '  <tr><td colspan="2">wide</td></tr>', '</table>',
      '<figure><img src="' + photo + '"><figcaption>A <b>photo</b><cite>Credit (test)</cite></figcaption></figure>',
      '<tg-collage><img src="' + first + '"><video src="' + loop + '"></video><figcaption>Two pictures</figcaption></tg-collage>',
      '<audio src="' + song + '"></audio>',
      '<audio src="' + voice + '"/>',
      '<tg-document src="' + original + '"></tg-document>',
      '<tg-map lat="52.520008" long="13.404954" zoom="14"/>',
      '<footer>Fine print.</footer>'].join('\n');
    await richRow('rich_html', 'channel', content, { kind: 'rich', format: 'html' },
      ['Heading1', 'Paragraph', 'Paragraph', 'Heading2', 'List', 'OrderedList', 'BlockquoteBlocks', 'BlockquoteBlocks', 'Details', 'Pullquote', 'Preformatted', 'Math', 'Divider', 'Anchor', 'Table',
        'Photo', 'Collage', 'Audio', 'Audio', 'Document', 'InputPageBlockMap', 'Footer'],
      rich => rich.blocks[5].items.map(item => item.num + item.type).join() === 'ca,da' && rich.blocks[16].items.length === 2 && rich.photos?.length === 2 && rich.documents?.length === 4,
      ['Files: 6, in the order of the message.', '5. voice, ', '# Rich HTML ' + marker, '**Note:** salt dissolves ~in\\ water~.', '- [x] Faster sync', '<tags> &', '![A **photo**](', '::: collage | Two pictures',
        '"as":"voice"', '"type":"map"'],
      [marker, '**Note:** salt dissolves ~in\\ water~.', '- [x] Faster sync', '{"text":"41 MB","align":"right"}', '[photo 1: A **photo** (Credit \\(test\\))]', '::: collage | Two pictures', '[GIF 3]',
        '[audio 4]', '[voice message 5]', '[file 6]', '::: footer'],
      ['photo', 'photo', 'animation', 'audio', 'voice', 'document']);
  }
  for (const id of richAssets) await assets.abort(userId, id).catch(() => {});

  // Buttons of a user account: one that copies words inside a text, and a centered row of an address and a tg:// link. Telegram
  // stores the web address in its standard form, which the gateway's comparison allows for.
  if (section('rich', 'rich_buttons')) {
    const content = ['# Buttons ' + marker, '', 'Copy [the code](copy:CODE ' + marker + '){button success} and read on.', '', '::: buttons center',
      '[Open](https://example.org){button primary}', '[Channel](tg://resolve?domain=telegram){button}', ':::'].join('\n');
    await richRow('rich_buttons', 'channel', content, { kind: 'rich' }, ['Heading1', 'Paragraph', 'ButtonRow'],
      rich => rich.blocks[2].alignCenter === true && rich.blocks[2].buttons.map(button => button.type.className).join() === 'InlineButtonTypeUrl,InlineButtonTypeUrl'
        && rich.blocks[1].text.texts?.[1]?.type?.className === 'InlineButtonTypeCopy',
      ['::: buttons center', '[Open](https://example.org){button primary}', '(copy:CODE ' + marker + '){button success}'],
      [marker, '::: buttons center', '[Open](https://example.org/){button primary}', '[Channel](tg://resolve?domain=telegram){button}']);
  }

  // Replies of the Premium account that quote the rich posts of this run. A quote of a rich message is one piece of each text it covers,
  // with the formatting a quote keeps, placed in the texts of the message joined by line breaks; texts without words count for nothing.
  // The harness writes the pieces and the joined texts it expects itself, requires the request to carry exactly those, and reads the
  // delivered reply: what Telegram stored is recorded, and the gateway has to verify it.
  if (section('rich', 'rich_quote')) {
    const p = text => new Api.TextPlain({ text });
    const richQuoteIs = (reply, target, pieces, place) => reply?.className === 'InputReplyToMessage' && reply.replyToMsgId === target && reply.quoteText === undefined
      && reply.quoteEntities === undefined && reply.quoteOffset === place && firstDifference(pieces, reply.quoteRich ?? null, 'quote') === null
      && [reply.topMsgId, reply.replyToPeerId, reply.monoforumPeerId, reply.todoItemId, reply.pollOption].every(value => value === undefined);
    const richQuoting = async (row, target, joined, quote, pieces, at = quote, shows = null) => {
      receipt.stage = row;
      const place = joined.indexOf(at);
      if (place < 0) { failures.push(row + ': the harness does not find ' + JSON.stringify(at) + ' in its own texts of the post.'); return; }
      await room(premiumId);
      const content = tag + ' ' + row.replace(/_/g, ' ');
      const prepared = await ok('tg_send', { op: 'prepare', account: premiumId, chat: channel.handle, content, request_json: JSON.stringify({ reply_to: target, quote, silent: true }) });
      check(prepared.data.operation === 'prepare' && prepared.data.kind === 'text' && prepared.data.approval_id, row + ': the preparation lacks the contract markers or its approval.');
      check(prepared.text.includes('To: ' + channel.handle + ' (channel, ID ' + channel.id + ')') && prepared.text.includes('Telegram ID ' + premium.tgUserId), row + ': the preview names another destination or sender.');
      console.log(JSON.stringify({ row, intent: prepared.data.intent_id, digest: prepared.data.digest, preview_bytes: Buffer.byteLength(prepared.text), authorization: consent.policy }));
      save(journalPath, { sha, marker, row, intent_id: prepared.data.intent_id });
      permit('messages.SendMessage', r => r.message === content && r.silent === true && r.scheduleDate === undefined && r.sendAs === undefined && channelOf(r.peer) === channel.id.slice(1)
        && richQuoteIs(r.replyTo, target, pieces, place));
      const done = await call('tg_confirm', { approval_id: prepared.data.approval_id });
      permitted = null;
      unlinkSync(journalPath);
      const id = done.data.message_id ?? null;
      const result = { row, state: done.data.state ?? 'error', message_id: id, link: done.data.link ?? null, differences: done.data.differences ?? null, place,
        ...(done.error ? { error: done.text.replace(/\s+/g, ' ').slice(0, 400) } : {}) };
      receipt.rows.push(result);
      const header = id === null ? null : (await richAt('channel', id)).message?.replyTo ?? null;
      Object.assign(result, { stored_quote: header?.quote === true, stored_text: header?.quoteText ?? null, stored_entities: shape(header?.quoteEntities), stored_offset: header?.quoteOffset ?? null,
        stored_differs: header ? firstDifference(pieces, header.quoteRich ?? null, 'quote') : 'unread' });
      save(receiptPath, receipt);
      expect(result.state === 'verified' && result.differences?.length === 0, row + ' was not verified: ' + JSON.stringify(result));
      expect(prepared.text.includes('reply to message ' + target + ' with a quote of it') && prepared.text.includes(' of the rich message in its Markdown')
        && prepared.text.includes(' quote ---\n'), row + ': the preview does not show the quote of the rich message.');
      if (shows) expect(prepared.text.includes(shows), row + ': the preview does not show ' + JSON.stringify(shows) + '.');
      expect(header?.quote === true && (header.quoteOffset ?? 0) === place, row + ': the delivered reply does not carry the approved quote at its place: ' + JSON.stringify(result));
      expect(result.stored_differs === null, row + ': Telegram stored other pieces than the request carried: ' + JSON.stringify(result.stored_differs));
    };
    // A post that failed to publish leaves its quotes unchecked: that is a failure, not a pass.
    expect(full?.message_id && exact?.message_id && longPost?.message_id, 'rich_quote: a rich post it quotes was not published, so its quotes were not checked.');
    if (full?.message_id) {
      const intro = 'Intro with bold, italic, underline, strike, spoiler, code, marked, H2O, x2, E=mc^2 and the notes.\nSecond line, ' + channel.handle + ' and #release, mail us, call.';
      // The heading keeps the space before its anchor, as the Markdown writes it.
      const joined = ['Rich message ' + marker, intro, 'Changes ', 'Faster sync', 'Dark theme', 'nested item', 'plain', 'third', 'fourth', 'A quoted line', 'second paragraph',
        'Quoted words.', 'Ann Lee', 'More', 'Hidden text.', 'Big words.', 'Credit'].join('\n');
      // Styles a quote keeps, code and a mark as their words, a formula whole and the words of a link.
      await richQuoting('rich_quote', full.message_id, joined, 'bold, italic, underline, strike, spoiler, code, marked, H2O, x2, E=mc^2 and the notes', [new Api.TextConcat({ texts: [
        new Api.TextBold({ text: p('bold') }), p(', '), new Api.TextItalic({ text: p('italic') }), p(', '), new Api.TextUnderline({ text: p('underline') }), p(', '), new Api.TextStrike({ text: p('strike') }), p(', '),
        new Api.TextSpoiler({ text: p('spoiler') }), p(', code, marked, H'), new Api.TextSubscript({ text: p('2') }), p('O, x'), new Api.TextSuperscript({ text: p('2') }), p(', '), new Api.TextMath({ source: 'E=mc^2' }),
        p(' and the notes')] })]);
      // Across the items of two lists, a nested one among them, as Markdown shows them apart.
      await richQuoting('rich_quote_across', full.message_id, joined, 'sync\nDark theme\n  nested item\n\nplain third', ['sync', 'Dark theme', 'nested item', 'plain', 'third'].map(p),
        'sync\nDark theme\nnested item\nplain\nthird');
      // After a quote block without a credit: the empty credit is no text of a quote.
      await richQuoting('rich_quote_after_empty', full.message_id, joined, 'Big words', [p('Big words')]);
      // From a heading that ends in a space: the first piece keeps it, and the preview shows that piece as JSON.
      await richQuoting('rich_quote_edges', full.message_id, joined, 'Changes\n\nFaster', ['Changes ', 'Faster'].map(p), 'Changes \nFaster', '::: json');
    }
    // After an empty table cell, which Telegram keeps as an empty text.
    if (exact?.message_id) {
      const joined = ['Exact blocks ' + marker, 'Written as JSON blocks with a web page, one line\nand the next.', 'second', 'third', 'Grid', 'Name', 'Value', 'alpha', 'wide', 'Closed', 'inside'].join('\n');
      await richQuoting('rich_quote_cells', exact.message_id, joined, 'alpha wide', ['alpha', 'wide'].map(p), 'alpha\nwide');
    }
    // The end of a long message, which Telegram returns as its start: the gateway reads it whole to find the words.
    if (longPost?.message_id) {
      const joined = ['Long rich message ' + marker, ...Array.from({ length: 40 }, (_, index) => 'Paragraph ' + (index + 1) + '. ' + filler.repeat(4).trim()),
        ...Array.from({ length: 200 }, (_, index) => 'item ' + (index + 1))].join('\n');
      await richQuoting('rich_quote_long', longPost.message_id, joined, 'item 199 item 200', ['item 199', 'item 200'].map(p), 'item 199\nitem 200');
    }
  }

  // Reading: the history names a rich post with its title and size; a forward of it is refused before anything is approved.
  const history = await ok('tg_read_history', { account: premiumId, chat: channel.handle, limit: 10 });
  receipt.rows.push({ row: 'rich_brief', shows: history.text.includes('[rich, ') });
  expect(history.text.includes('[rich, '), 'rich_brief: the history does not mark the rich posts: ' + history.text.slice(0, 600));
  if (full?.message_id) {
    const forward = await call('tg_send', { op: 'prepare', account: premiumId, chat: channel.handle, request_json: JSON.stringify({ forward: { from: channel.handle, ids: [full.message_id] }, silent: true }) });
    receipt.rows.push({ row: 'rich_forward_refused', refused: forward.error });
    expect(forward.error && forward.text.includes('is a rich message, which this build does not forward'), 'rich_forward_refused: a forward of a rich post was accepted: ' + forward.text.slice(0, 300));
  }
  save(receiptPath, receipt);
  speaker = accountId;
  check(failures.length === 0, 'Rich rows failed:\n' + failures.join('\n'));
  }

  if (section('schedule')) {
  // Row 6: a queue entry a week ahead, read back in the queue and then removed.
  const date = clock.date + 7 * 86_400;
  const queuedText = tag + ' scheduled send, removed after the check';
  const queued = await publish('scheduled', queuedText, { silent: true, schedule: { at: date } }, queuedText, 'messages.SendMessage', r => r.scheduleDate === date && r.noWebpage === true, false, true);
  check(queued.result.state === 'scheduled_verified' && queued.result.namespace === 'scheduled' && queued.result.link === null, 'scheduled was not verified as a queue entry: ' + JSON.stringify(queued.result));
  // The entry is read in the queue view, then removed whatever the view showed; only then is the view judged.
  let entry = null;
  let unread = null;
  try {
    entry = await ok('tg_get_message', { account: accountId, chat: channel.handle, view: 'scheduled', id: queued.result.message_id, response_format: 'structured' });
  } catch (err) { unread = err; }
  const peer = () => toInputPeer(storage.entities.get(accountId, channel.id));
  await cancelQueued('cancel_scheduled', queued.prepared.data.intent_id, [queued.result.message_id], m => m.message === queuedText, [queuedText]);
  if (unread) throw unread;
  check(entry.data.message_id === queued.result.message_id && entry.data.value === queuedText && entry.data.schedule_date === date, 'The queue view shows another entry.');

  // Two scheduled polls, removed from the queue again. What Telegram stores for their timers is recorded: it counts the
  // longest timer from the request and shortens a later closing date without a refusal, so the gateway refuses that date itself.
  const question = tag + ' scheduled poll, removed after the check';
  const timer = async (row, poll, shape) => {
    const sent = await publish(row, question, { poll: { answers: ['Yes', 'No'], ...poll }, silent: true, schedule: { at: date }, idempotency_key: row + '-' + marker }, '', 'messages.SendMedia',
      r => r.scheduleDate === date && pollIs({ question, answers: ['Yes', 'No'], ...shape })(r), false, true);
    // The entry is looked for in the queue by its question, which carries the marker of this run, and removed before the outcome
    // is judged: neither a difference nor an outcome without an ID leaves it there.
    save(journalPath, { sha, marker, row: 'remove_queue_entry', question });
    const waiting = await tg.invoke(accountId, new Api.messages.GetScheduledHistory({ peer: peer(), hash: bigInt.zero }));
    const mine = waiting.messages.filter(m => m.className === 'Message' && m.media?.className === 'MessageMediaPoll' && m.media.poll.question.text === question);
    for (const entry of mine) {
      receipt.rows.push({ row: row + '_stored', requested_at: Math.floor(Date.now() / 1000), schedule_date: entry.date, close_period: entry.media.poll.closePeriod ?? null, close_date: entry.media.poll.closeDate ?? null });
      permit('messages.DeleteScheduledMessages', r => r.id.length === 1 && r.id[0] === entry.id);
      await tg.invoke(accountId, new Api.messages.DeleteScheduledMessages({ peer: peer(), id: [entry.id] }), { write: true, singleAttempt: true });
      receipt.rows.push({ row: 'remove_' + row, removed: true });
    }
    const left = await tg.invoke(accountId, new Api.messages.GetScheduledHistory({ peer: peer(), hash: bigInt.zero }));
    check('messages' in left && !left.messages.some(m => m.className === 'Message' && m.media?.className === 'MessageMediaPoll' && m.media.poll.question.text === question), 'The scheduled poll is still in the queue.');
    unlinkSync(journalPath);
    save(receiptPath, receipt);
    check(mine.length <= 1 && (sent.result.namespace !== 'scheduled' || (mine.length === 1 && mine[0].id === sent.result.message_id)), 'The schedule queue did not hold the poll the result names.');
    return sent;
  };
  const closing = date + 86_400;
  const dated = await timer('scheduled_poll_date', { close_at: closing }, { date: closing });
  check(dated.result.state === 'scheduled_verified', 'scheduled_poll_date was not verified as a queue entry: ' + JSON.stringify(dated.result));
  check((await call('tg_send', send('Too far?', { poll: { answers: ['Yes', 'No'], close_at: date + 30 * 86_400 }, schedule: { at: date } }))).text.includes('from now'), 'A closing date Telegram would shorten was accepted.');

  // A poll scheduled a minute and a half ahead with a timer of ten minutes, which Telegram publishes itself. Telegram counts
  // a delay from the request (a poll sent that way was open for 512 seconds after its publication), so the gateway sends the
  // moment the timer ends. The published poll has to be open for ten minutes.
  const soon = Math.floor(Date.now() / 1000) + 90;
  const title = tag + ' poll scheduled a minute ahead';
  const timed = await publish('scheduled_poll_period', title, { poll: { answers: ['Yes', 'No'], close_in: '10m' }, silent: true, schedule: { at: soon } }, '', 'messages.SendMedia',
    r => r.scheduleDate === soon && pollIs({ question: title, answers: ['Yes', 'No'], date: soon + 600 })(r), false, true);
  check(timed.result.state === 'scheduled_verified' && timed.result.namespace === 'scheduled', 'scheduled_poll_period was not verified as a queue entry: ' + JSON.stringify(timed.result));
  const waiting = await tg.invoke(accountId, new Api.messages.GetScheduledMessages({ peer: peer(), id: [timed.result.message_id] }));
  const inQueue = waiting.messages.find(m => m.className === 'Message' && m.id === timed.result.message_id)?.media?.poll;
  receipt.rows.push({ row: 'scheduled_poll_period_stored', requested_at: Math.floor(Date.now() / 1000), schedule_date: soon, close_period: inQueue?.closePeriod ?? null, close_date: inQueue?.closeDate ?? null });
  save(receiptPath, receipt);
  await new Promise(resolve => setTimeout(resolve, Math.max(0, soon - Date.now() / 1000 + 25) * 1000));
  const recent = await tg.invoke(accountId, new Api.messages.GetHistory({ peer: peer(), offsetId: 0, offsetDate: 0, addOffset: 0, limit: 5, maxId: 0, minId: 0, hash: bigInt.zero }));
  const published = recent.messages.find(m => m.className === 'Message' && m.media?.className === 'MessageMediaPoll' && m.media.poll.question.text === title);
  check(published, 'The scheduled poll was not published within its time.');
  // Telegram published the entry itself: nothing of it is left in the queue.
  unlinkSync(journalPath);
  const runs = published.media.poll.closeDate - published.date;
  receipt.rows.push({ row: 'scheduled_poll_published', message_id: published.id, link: 'https://t.me/' + channel.handle.slice(1) + '/' + published.id, published_at: published.date,
    close_period: published.media.poll.closePeriod ?? null, close_date: published.media.poll.closeDate ?? null, seconds_open_after_publication: runs });
  save(receiptPath, receipt);
  check(Math.abs(runs - 600) <= 10, 'The timer of a scheduled poll does not run from its publication: it is open for ' + runs + ' seconds after it.');
  }

  check(!receipt.refused_by_guard, 'The harness refused a request: ' + JSON.stringify(receipt.refused_by_guard));
  // A run that published nothing has verified nothing.
  receipt.stage = only === 'limits' ? 'limits_read' : receipt.rows.some(row => row.skipped) ? 'verified_with_skips' : 'verified';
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
  // The owner's rule this run added does not outlive it.
  if (addedRule !== null) try { storage?.scopes.remove(userId, premiumId, addedRule); } catch { /* reported by the next run's scope listing */ }
  // So does the switch that lets the gateway write for this profile.
  if (hadWrites !== null) {
    try { storage?.users.update(userId, { managedWrites: hadWrites }); } catch (error) {
      console.error('The profile kept managed writes on: ' + String(error?.message ?? error).slice(0, 200));
      process.exitCode = 1;
    }
  }
  storage?.close();
  try {
    // Leave the shared profile on the schema it had, so builds without these migrations still open it.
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
  console.log(JSON.stringify(receipt));
}
