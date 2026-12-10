import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { rawChannel, rawUser } from '../../__tests__/helpers/fakeTg.js';
import { GatewayError } from '../../core/errors.js';
import { writePrivateMode } from '../../policy/scopes.js';
import { NAMESPACE_MS, namespaceOf, parsePrepareRequest, sendKinds } from '../../services/sendPayload.js';
import { paginate } from '../../services/previewPages.js';
import { INTENT_QUOTA } from '../../services/sendPlan.js';

const CHANNEL = 500;
const CHANNEL_KEY = '-1000000000500';
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 10, 30, 12, 0, 0);

let gw: TestGateway;
let agent: TestClient;
let clock: number;
let posts: Map<number, Api.Message>;
let queue: Map<number, Api.Message>;
let nextId: number;

const channel = (extra: Record<string, unknown> = {}) => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel', ...extra });
const sends = () => [...gw.tg.callsOf('messages.SendMessage'), ...gw.tg.callsOf('messages.SendMedia')];
const sendStore = () => gw.services.writeGate.sendStore;
const json = (value: unknown) => JSON.stringify(value);

/** What Telegram would store for an accepted send request. */
function deliver(req: any, peer: Api.TypePeer, change: (message: Api.Message) => void = () => undefined) {
  const id = nextId++;
  const scheduled = req.scheduleDate !== undefined;
  const entities = (req.entities ?? []).map((e: any) => e.className === 'InputMessageEntityMentionName'
    ? new Api.MessageEntityMentionName({ offset: e.offset, length: e.length, userId: e.userId.userId }) : e);
  const card = req.media?.className === 'InputMediaWebPage' ? new Api.MessageMediaWebPage({
    manual: true, forceSmallMedia: req.media.forceSmallMedia, forceLargeMedia: req.media.forceLargeMedia,
    webpage: new Api.WebPage({ id: bigInt(9), hash: 0, url: req.media.url, displayUrl: req.media.url, hasLargeMedia: true }),
  }) : undefined;
  const message = new Api.Message({
    id, peerId: peer, date: scheduled ? req.scheduleDate : Math.floor(clock / 1000), message: req.message, entities,
    out: true, post: peer.className === 'PeerChannel', silent: req.silent, media: card,
    replyTo: req.replyTo ? new Api.MessageReplyHeader({ replyToMsgId: req.replyTo.replyToMsgId, replyToTopId: req.replyTo.topMsgId }) : undefined,
  });
  (message as { invertMedia?: boolean }).invertMedia = req.invertMedia;
  change(message);
  (scheduled ? queue : posts).set(id, message);
  return { className: 'Updates', chats: [], users: [], updates: [
    { className: 'UpdateMessageID', id, randomId: req.randomId },
    { className: scheduled ? 'UpdateNewScheduledMessage' : 'UpdateNewChannelMessage', message },
  ] };
}

const channelPeer = () => new Api.PeerChannel({ channelId: bigInt(CHANNEL) });

beforeEach(async () => {
  clock = START;
  posts = new Map();
  queue = new Map();
  nextId = 100;
  gw = makeTestGateway({ now: () => clock });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  gw.tg.on('contacts.ResolveUsername', (req: { username: string }) => req.username === 'ann_user'
    ? { peer: { className: 'PeerUser', userId: 42n }, chats: [], users: [rawUser(42, { username: 'ann_user', firstName: 'Ann' })] }
    : { peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [channel()], users: [] });
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('messages.SendMessage', req => deliver(req, channelPeer()));
  gw.tg.on('messages.SendMedia', req => deliver(req, channelPeer()));
  gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({
    messages: req.id.flatMap(item => (posts.has(item.id) ? [posts.get(item.id)!] : [])), chats: [channel()], users: [] }));
  gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => ({
    messages: req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : [])), chats: [channel()], users: [] }));
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
  vi.restoreAllMocks();
});

const prepare = (content: string | undefined, request?: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', ...(content !== undefined ? { content } : {}),
    ...(request ? { request_json: json(request) } : {}), ...extra });
const confirm = (reply: ToolReply, extra: Record<string, unknown> = {}) => agent.call('tg_confirm', { approval_id: reply.structured!.approval_id, ...extra });
const intentOf = (reply: ToolReply) => String(reply.structured!.intent_id);
const status = (reply: ToolReply) => agent.call('tg_send', { op: 'status', request_json: json({ intent_id: intentOf(reply) }) });
/** The text between the preview markers of one page. */
const shownText = (text: string) => /<<<([0-9a-f]{6})\n([\s\S]*)\n\1>>>/.exec(text)![2]!;

describe('contract and compatibility with the plain tg_send', () => {
  it('prepares plain text as content in plain text, and reads every other form as a request to prepare', async () => {
    // The older call of a chat and a text takes the one path of every message: its preview, its read-back and no second post for a
    // repeated call.
    const legacy = await agent.call('tg_send', { chat: '@fixture_channel', text: 'Plain **announcement**' });
    expect(legacy.isError, legacy.text).toBe(false);
    expect(legacy.text).toMatch(/^Prepared, nothing sent yet: tg_send v1 kind=text/);
    expect(shownText(legacy.text)).toBe('Plain **announcement**');
    expect(legacy.structured).toBeUndefined();
    const legacyApproval = legacy.text.match(/approval_id (ap_[0-9a-f]+)/)![1]!;
    expect((await agent.call('tg_send', { chat: '@fixture_channel', text: 'Plain **announcement**' })).text).toContain(`approval_id ${legacyApproval}`);
    const done = await agent.call('tg_confirm', { approval_id: legacyApproval });
    expect(done.text).toContain('verified');
    expect(sends()[0]!.request.entities).toBeUndefined();
    expect((await agent.call('tg_send', { chat: '@fixture_channel', text: 'Plain **announcement**' })).text).toContain('Nothing new was prepared');
    expect(gw.services.writeGate.store.listApprovals('user_a', ['pending', 'executed']).filter(a => a.kind === 'send')).toHaveLength(0);

    // Content without op is a request to prepare, in Markdown; the plain text beside a setting stays plain.
    const formatted = await agent.call('tg_send', { chat: '@fixture_channel', content: '**x**' });
    expect(formatted.text).toMatch(/^Prepared, nothing sent yet: tg_send v1/);
    expect(formatted.text).toContain('<b>x</b>');
    const plain = await agent.call('tg_send', { chat: '@fixture_channel', text: '**y**', request_json: '{}' });
    expect(plain.text).toMatch(/^Prepared, nothing sent yet: tg_send v1/);
    expect(plain.text).toContain('**y**');
    // The older arguments beside op are read as the keys of request_json they stand for.
    gw.tg.on('messages.GetWebPagePreview', () => ({ media: new Api.MessageMediaEmpty() }));
    const card = await agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', content: 'No link', link_preview: true });
    expect(card.text).toContain('Telegram found no link to preview in this text');
    expect((await agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', content: 'x', text: 'x' })).text).toContain('Pass the message once: "content" (Markdown) or "text" (plain).');
    expect((await agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', content: 'x', format: 'plain', request_json: json({ format: 'html' }) })).text).toContain('"format" is given both as an argument and in request_json. Pass it once.');
    expect((await agent.call('tg_send', { op: 'status', reply_to: 5, request_json: json({ intent_id: 'in_0123456789ab' }) })).text).toContain('"reply_to" is no key of op=status, which takes "intent_id", "approval_id".');
    // A status is read by the approval_id of the preview as well as by its intent.
    const byApproval = await agent.call('tg_send', { op: 'status', request_json: json({ approval_id: /approval_id (ap_[0-9a-f]+)/.exec(formatted.text)![1]! }) });
    expect(byApproval.text).toContain(/intent (in_[0-9a-f]{12})/.exec(formatted.text)![1]!);
    // The names of the Bot API that models write point to what a request says instead, as arguments and as keys of request_json.
    const botApi = await agent.call('tg_send', { chat: '@fixture_channel', content: 'x', parse_mode: 'HTML', disable_notification: true });
    expect(botApi.text).toContain('"parse_mode" is a name of the Bot API: here, "format": "markdown" (default), "html" or "plain". "disable_notification" is a name of the Bot API: here, "silent": true.');
    expect((await agent.call('tg_send', { chat: '@fixture_channel', content: 'x', request_json: json({ reply_markup: {} }) })).text)
      .toContain('"reply_markup" is a name of the Bot API: here, buttons stand in "kind":"rich" (op=capabilities with {"kind":"rich"}).');
    expect((await agent.call('tg_send', { chat: '@fixture_channel', content: 'x', photo: 'https://example.org/a.jpg' })).text)
      .toContain('"media": an asset ID or an https URL of the file');
    expect((await agent.call('tg_send', { op: 'capabilities', kind: 'effect' })).text).toContain('"effect" is a key of request_json of every kind, not a kind: {"kind":"text"} describes it.');
    // The keys of an op are taken as arguments of their own, as the settings of a message are; at a preparation they are named.
    expect((await agent.call('tg_send', { op: 'status', approval_id: /approval_id (ap_[0-9a-f]+)/.exec(formatted.text)![1]! })).text).toBe(byApproval.text);
    expect((await agent.call('tg_send', { op: 'status', intent_id: 'in_0123456789ab', request_json: json({ intent_id: 'in_0123456789ab' }) })).text).toContain('"intent_id" is given both as an argument and in request_json.');
    expect((await agent.call('tg_send', { chat: '@fixture_channel', content: 'x', intent_id: 'in_0123456789ab' })).text)
      .toContain('"intent_id" belongs to op=preview, op=status, op=resume, op=cancel_scheduled, not to a message to prepare.');
    // Words written as "message", the name MTProto gives them, are content; a number there is the checklist message of op=checklist.
    expect((await agent.call('tg_send', { chat: '@fixture_channel', message: 'Hello' })).text).toContain('The words of a message go in "content" (Markdown), not in "message".');
    expect((await agent.call('tg_send', { chat: '@fixture_channel', content: 'x', message: 211 })).text).toContain('"message" belongs to op=checklist, op=suggestion, not to a message to prepare.');
    expect((await agent.call('tg_send', { op: 'status', request_json: json({ approval_id: 'ap_0123456789' }) })).text).toContain('Error: NOT_FOUND');
    const shownApproval = /approval_id (ap_[0-9a-f]+)/.exec(formatted.text)![1]!;
    const shownIntent = /intent (in_[0-9a-f]{12})/.exec(formatted.text)![1]!;
    expect((await agent.call('tg_send', { op: 'preview', request_json: json({ approval_id: shownApproval, page: 0 }) })).text)
      .toBe((await agent.call('tg_send', { op: 'preview', request_json: json({ intent_id: shownIntent, page: 0 }) })).text);
    // Another profile does not reach the plan by its approval.
    const other = await gw.client('user_b', ALL);
    expect((await other.call('tg_send', { op: 'status', request_json: json({ approval_id: shownApproval }) })).text).toContain('Error: NOT_FOUND');
    await other.close();
    expect((await agent.call('tg_send', { op: 'status', request_json: json({ intent_id: 'in_0123456789ab', approval_id: 'ap_0123456789' }) })).text).toContain('request_json needs "intent_id"');
    expect((await agent.call('tg_send', { chat: '@fixture_channel' })).text).toContain('op=prepare with kind=text needs "content": the message text.');
    expect(sends()).toHaveLength(1);
  });

  it('answers with its text alone unless structured replies are asked for, and confirms as the preparation asked', async () => {
    // Some clients give the model only structuredContent when a result carries it: by default there is none, and every model reads the text.
    const plain = await gw.client('user_a', ALL);
    const send = (args: Record<string, unknown>) => plain.call('tg_send', args);
    const prepared = await send({ op: 'prepare', chat: '@fixture_channel', content: 'Hello **world**' });
    expect(prepared.structured).toBeUndefined();
    expect(prepared.text).toMatch(/^Prepared, nothing sent yet: tg_send v1 kind=text, intent in_[0-9a-f]{12}, digest [0-9a-f]{12}\./);
    expect(prepared.text).toContain('<b>world</b>');
    const intent = /intent (in_[0-9a-f]{12})/.exec(prepared.text)![1]!;
    const approval = /approval_id (ap_[0-9a-f]+)/.exec(prepared.text)![1]!;
    expect(gw.services.writeGate.approvals.status(approval, 'user_a').payload).not.toHaveProperty('structured');
    const done = await plain.call('tg_confirm', { approval_id: approval });
    expect(done.structured).toBeUndefined();
    expect(done.text).toContain(`intent ${intent}`);
    expect(done.text).toContain('verified');
    // The audit log names the account and the chat as before.
    expect(gw.storage.audit.recent()[0]).toMatchObject({ userId: 'user_a', accountId: 'agent', peerKey: CHANNEL_KEY, tool: 'tg_confirm' });
    for (const args of [{ op: 'status', request_json: json({ intent_id: intent }) }, { op: 'preview', request_json: json({ intent_id: intent }) }, { op: 'capabilities' }, { op: 'upload_status' }]) {
      const reply = await send(args);
      expect(reply.isError, json(args)).toBe(false);
      expect(reply.structured, json(args)).toBeUndefined();
    }
    // The status read, four calls back, names its account and chat.
    expect(gw.storage.audit.recent()[3]).toMatchObject({ accountId: 'agent', peerKey: CHANNEL_KEY, tool: 'tg_send' });
    expect((await plain.call('tg_confirm', { approval_id: approval, action: 'status' })).structured).toBeUndefined();
    // Once it ran, the form of an approval stays: a later call that asks for fields changes nothing for it.
    await send({ op: 'status', request_json: json({ intent_id: intent }), response_format: 'structured' });
    expect((await plain.call('tg_confirm', { approval_id: approval })).structured).toBeUndefined();
    // Nor can another profile change it.
    const other = await send({ op: 'prepare', chat: '@fixture_channel', content: 'Mine', response_format: 'structured' });
    gw.services.writeGate.approvals.answerIn(String(other.structured!.approval_id), 'user_b', false);
    expect(gw.services.writeGate.approvals.status(String(other.structured!.approval_id), 'user_a').payload).toMatchObject({ structured: true });
    await plain.call('tg_confirm', { approval_id: other.structured!.approval_id, action: 'reject' });
    // Asked for, the fields come as structuredContent as well, and the confirmation of that plan answers so too.
    const asked = await send({ op: 'prepare', chat: '@fixture_channel', content: 'Hello again', response_format: 'structured' });
    expect(asked.text).toContain('Hello again');
    expect(asked.structured).toMatchObject({ operation: 'prepare', contract_version: 1, kind: 'text', state: 'prepared' });
    expect(gw.services.writeGate.approvals.status(String(asked.structured!.approval_id), 'user_a').payload).toMatchObject({ structured: true });
    expect((await plain.call('tg_confirm', { approval_id: asked.structured!.approval_id })).structured).toMatchObject({ state: 'verified' });
    // Plain text without op is a preparation too, and gives its fields when asked.
    const fields = await plain.call('tg_send', { chat: '@fixture_channel', text: 'x', response_format: 'structured' });
    expect(fields.structured).toMatchObject({ operation: 'prepare', kind: 'text', state: 'prepared' });
    await plain.call('tg_confirm', { approval_id: fields.structured!.approval_id, action: 'reject' });
    // The approval answers in the form of the last call that showed it: a repeated preparation, a status read, the last page again.
    const shown = await send({ op: 'prepare', chat: '@fixture_channel', content: 'Asked twice', response_format: 'structured' });
    const id = String(shown.structured!.approval_id);
    expect((await send({ op: 'prepare', chat: '@fixture_channel', content: 'Asked twice' })).text).toContain(`approval_id ${id}`);
    expect(gw.services.writeGate.approvals.status(id, 'user_a').payload).not.toHaveProperty('structured');
    await send({ op: 'status', request_json: json({ intent_id: shown.structured!.intent_id }), response_format: 'structured' });
    expect(gw.services.writeGate.approvals.status(id, 'user_a').payload).toMatchObject({ structured: true });
    await send({ op: 'preview', request_json: json({ intent_id: shown.structured!.intent_id, page: 0 }) });
    expect(gw.services.writeGate.approvals.status(id, 'user_a').payload).not.toHaveProperty('structured');
    expect((await plain.call('tg_confirm', { approval_id: id })).structured).toBeUndefined();
    // A long preview: every page is text alone, and the approval comes with the last.
    const long = await send({ op: 'prepare', chat: '@fixture_channel', request_json: json({ parts: Array.from({ length: 5 }, (_, index) => ({ text: `${index} ${'x'.repeat(4000)}` })) }) });
    expect(long.structured).toBeUndefined();
    expect(long.text).toContain('The approval_id is issued with the last page.');
    const next = await send({ op: 'preview', request_json: json({ intent_id: /intent (in_[0-9a-f]{12})/.exec(long.text)![1]! , page: 1 }) });
    expect(next.structured).toBeUndefined();
    // Removing a staged file answers with its text too.
    const staged = (await gw.services.writeGate.assets.begin('user_a', 'agent', { filename: 'a.txt', bytes: 1, sha256: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb' })).record.id;
    const removed = await send({ op: 'upload_abort', request_json: json({ asset_id: staged }) });
    expect(removed.isError, removed.text).toBe(false);
    expect(removed.structured).toBeUndefined();
    expect(removed.text).toContain(`Asset ${staged} was removed`);
    await plain.close();
  });

  it('a gateway from before this contract rejects a structured call instead of sending plain text', async () => {
    // Input schema of tg_send in release 0.3.0: chat and text were required.
    const released = z.object({ chat: z.string(), text: z.string(), reply_to: z.number().optional(), link_preview: z.boolean().optional(), account: z.string().optional() });
    expect(released.safeParse({ op: 'prepare', chat: '@fixture_channel', content: '**Hello**' }).success).toBe(false);
    expect(released.safeParse({ op: 'status', request_json: '{"intent_id":"in_0123456789ab"}' }).success).toBe(false);
    const schema = (await agent.tools()).find(tool => tool.name === 'tg_send')!.inputSchema as { required?: string[]; properties: Record<string, unknown> };
    expect(schema.required ?? []).toEqual([]);
    // The argument for programs is taken but not advertised: a model that took it would lose the preview in some clients.
    expect(Object.keys(schema.properties)).toEqual(['chat', 'content', 'reply_to', 'request_json', 'op', 'account']);
  });

  it('marks every structured response with the operation, contract version, kind and intent', async () => {
    const reply = await prepare('Hello **world**');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.structured).toMatchObject({ operation: 'prepare', contract_version: 1, kind: 'text', state: 'prepared', page: 0, pages: 1, all_pages_issued: true });
    expect(reply.structured!.intent_id).toMatch(/^in_[0-9a-f]{12}$/);
    expect(reply.structured!.digest).toMatch(/^[0-9a-f]{12}$/);
    expect(reply.text.split('\n')[0]).toBe(`Prepared, nothing sent yet: tg_send v1 kind=text, intent ${intentOf(reply)}, digest ${reply.structured!.digest}.`);
    expect((await status(reply)).structured).toMatchObject({ operation: 'status', contract_version: 1, kind: 'text', intent_id: intentOf(reply) });
  });
});

describe('prepare, preview and confirm', () => {
  it('sends a formatted post only after confirmation and verifies it by reading it back', async () => {
    const reply = await prepare('**Release 1.2** is out 🎉\nNotes: [changelog](https://example.org/log)', { silent: true });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('To: @fixture_channel (channel, ID -1000000000500). From: account agent (@agent_acc), Telegram ID 1001.');
    expect(reply.text).toContain('When: immediately after confirmation. Result: 1 message.');
    expect(reply.text).toContain('Options: link preview off; silent.');
    expect(reply.text).toMatch(/Text, 37 characters, 2 formatted ranges shown as HTML tags\. It is everything between the lines <<<([0-9a-f]{6}) and \1>>>:/);
    expect(shownText(reply.text)).toBe('<b>Release 1.2</b> is out 🎉\nNotes: <a href="https://example.org/log">changelog</a>');
    expect(reply.text).toContain(`tg_confirm approval_id ${reply.structured!.approval_id} (expires 2026-11-30 12:30 UTC)`);
    expect(sends()).toHaveLength(0);
    expect(gw.tg.calls.map(c => c.className).filter(name => /^upload\.|Send|Forward|Edit/.test(name))).toEqual([]);

    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toBe(`Done: intent ${intentOf(reply)} (tg_send v1, kind=text, digest ${reply.structured!.digest}): verified. Message 100 https://t.me/fixture_channel/100 was read back and matches the approved plan.`);
    expect(done.structured).toMatchObject({ operation: 'status', state: 'verified', message_id: 100, namespace: 'published', link: 'https://t.me/fixture_channel/100', differences: [] });

    const call = gw.tg.last('messages.SendMessage');
    expect(call.request.message).toBe('Release 1.2 is out 🎉\nNotes: changelog');
    expect(call.request.entities.map((e: Api.TypeMessageEntity) => [e.className, e.offset, e.length])).toEqual([['MessageEntityBold', 0, 11], ['MessageEntityTextUrl', 29, 9]]);
    expect(call.request).toMatchObject({ noWebpage: true, silent: true });
    expect(call.request.peer.channelId.toString()).toBe(String(CHANNEL));
    expect(call.options).toMatchObject({ write: true, singleAttempt: true, expectedTelegramUserId: '1001' });
    expect(gw.tg.last('channels.GetMessages').options).toMatchObject({ expectedTelegramUserId: '1001' });

    const intent = sendStore().get(intentOf(reply))!;
    expect(intent).toMatchObject({ state: 'verified', approvalId: reply.structured!.approval_id, chatKey: CHANNEL_KEY, telegramUserId: '1001' });
    expect(sendStore().steps(intent.id)).toMatchObject([{ state: 'verified', messageId: 100, namespace: 'published', randomId: call.request.randomId.toString() }]);
    expect(gw.services.writeGate.store.writesSince('agent', 'send', 0)).toBe(1);
  });

  it('never rewords an approved plan at confirmation', async () => {
    const reply = await prepare('Approved wording');
    const reworded = await confirm(reply, { text: 'Different wording' });
    expect(reworded.isError).toBe(true);
    expect(reworded.text).toContain('A structured send cannot be reworded at confirmation');
    expect(sends()).toHaveLength(0);
    expect(sendStore().get(intentOf(reply))!.state).toBe('prepared');
    expect((await confirm(reply)).text).toContain('verified');
    expect(gw.tg.last('messages.SendMessage').request.message).toBe('Approved wording');
  });

  it('executes once under repeated and concurrent confirmation', async () => {
    const reply = await prepare('Only once');
    const both = await Promise.all([confirm(reply), confirm(reply)]);
    expect(sends()).toHaveLength(1);
    expect(both.every(r => !r.isError), both.map(r => r.text).join('\n')).toBe(true);
    const again = await confirm(reply);
    expect(again.text).toContain('Nothing was done by this call. Recorded outcome of intent');
    expect(again.text).toContain('verified. Message 100');
    expect((await confirm(reply, { action: 'reject' })).text).toContain('Recorded outcome');
    expect(sends()).toHaveLength(1);
  });

  it('a rejected plan can never run, and the same content can be prepared afresh', async () => {
    const reply = await prepare('Maybe later');
    expect((await confirm(reply, { action: 'reject' })).text).toContain('is rejected. Nothing was done in Telegram.');
    expect(sendStore().get(intentOf(reply))!.state).toBe('rejected');
    expect((await confirm(reply)).text).toContain('rejected.');
    expect(sends()).toHaveLength(0);
    const second = await prepare('Maybe later');
    expect(second.structured).toMatchObject({ state: 'prepared' });
    expect(intentOf(second)).not.toBe(intentOf(reply));
  });

  it('hides an intent from another profile', async () => {
    const reply = await prepare('Private plan');
    const other = await gw.client('user_b', ALL, { structuredSends: true });
    for (const call of [
      other.call('tg_send', { op: 'status', request_json: json({ intent_id: intentOf(reply) }) }),
      other.call('tg_send', { op: 'preview', request_json: json({ intent_id: intentOf(reply), page: 0 }) }),
      other.call('tg_confirm', { approval_id: reply.structured!.approval_id }),
    ]) {
      const denied = await call;
      expect(denied.isError).toBe(true);
      expect(denied.text).toContain('Error: NOT_FOUND');
      expect(denied.text).not.toContain('Private plan');
    }
    await other.close();
    expect(sends()).toHaveLength(0);
  });

  it('expires an unconfirmed plan with its approval', async () => {
    const reply = await prepare('Too slow');
    clock += 31 * 60_000;
    const late = await confirm(reply);
    expect(late.isError).toBe(true);
    expect(late.text).toContain('has expired');
    expect((await status(reply)).text).toContain('expired.');
    expect(sends()).toHaveLength(0);
    expect((await prepare('Too slow')).structured).toMatchObject({ state: 'prepared' });
  });
});

describe('paged preview', () => {
  // Blank lines, a page boundary inside a long line and one at a line break must all survive exactly.
  const long = [
    ...Array.from({ length: 40 }, (_, i) => `Строка ${i + 1}: ${'текст '.repeat(10)}конец.`),
    '', '', `Длинная строка без переносов: ${'слово '.repeat(1400)}всё.`, '', 'Последний абзац.',
  ].join('\n');

  it('issues the approval only with the last page, in order, without Telegram calls', async () => {
    // An account with a raised text limit: a classic 4096-character text fits one page.
    gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 30_000, captionLengthMax: 1024 }));
    const first = await prepare(long, { format: 'plain' });
    expect(first.isError, first.text).toBe(false);
    const pages = Number(first.structured!.pages);
    expect(pages).toBeGreaterThan(2);
    expect(first.structured).toMatchObject({ page: 0, all_pages_issued: false });
    expect(first.structured!.approval_id).toBeUndefined();
    expect(first.text).not.toContain('tg_confirm approval_id');
    expect(first.text).toContain(`Page 1 of ${pages}. Continue with tg_send op=preview request_json {"intent_id":"${intentOf(first)}","page":1}. The approval_id is issued with the last page.`);
    expect(gw.services.writeGate.approvals.findPending('user_a', 'send_intent', () => true)).toBeNull();

    const before = gw.tg.calls.length;
    const page = (n?: number, extra: Record<string, unknown> = {}) => agent.call('tg_send', { op: 'preview', request_json: json({ intent_id: intentOf(first), ...(n !== undefined ? { page: n } : {}), ...extra }) });
    const skipped = await page(pages - 1);
    expect(skipped.isError).toBe(true);
    expect(skipped.text).toContain(`Pages are issued in order. The next page of intent ${intentOf(first)} is 1.`);
    expect(skipped.text).not.toContain('Строка');
    expect((await page(pages)).text).toContain(`has ${pages} preview page(s), numbered from 0`);
    expect((await page(0, { digest: 'ffffffffffff' })).text).toContain('This digest does not belong to the intent');

    const replies = [first];
    for (let n = 1; n < pages; n++) {
      // Omitting the page takes the next unissued one.
      const next = await page(n === 1 ? undefined : n);
      expect(next.structured).toMatchObject({ operation: 'preview', page: n, pages, intent_id: intentOf(first) });
      replies.push(next);
    }
    const last = replies[replies.length - 1]!;
    expect(last.structured).toMatchObject({ all_pages_issued: true });
    expect(last.structured!.approval_id).toMatch(/^ap_/);
    // Reading an issued page again changes nothing and creates no second approval.
    const reread = await page(0);
    expect(reread.text.split('\n').slice(0, -1)).toEqual(first.text.split('\n').slice(0, -1));
    expect((await page(pages - 1)).structured!.approval_id).toBe(last.structured!.approval_id);
    expect(gw.tg.calls.length).toBe(before);

    // Each page says how the next one attaches; following that gives back the text exactly.
    let shown = '';
    let midLine = 0;
    for (const reply of replies) {
      shown += shownText(reply.text);
      if (reply.text.includes('The text continues on the next page, starting on a new line.')) shown += '\n';
      else if (reply.text.includes('The text continues on the next page, in the same line, without a break.')) midLine++;
      else expect(reply).toBe(last);
      expect(Buffer.byteLength(reply.text)).toBeLessThan(13 * 1024);
    }
    expect(shown).toBe(long);
    expect(midLine).toBeGreaterThan(0);

    const done = await agent.call('tg_confirm', { approval_id: last.structured!.approval_id });
    expect(done.text).toContain('verified');
    expect(gw.tg.last('messages.SendMessage').request.message).toBe(long);
  });

  it('a full-length Cyrillic message needs one page', async () => {
    const reply = await prepare('я'.repeat(4096), { format: 'plain' });
    expect(reply.structured).toMatchObject({ pages: 1, all_pages_issued: true });
    expect(reply.structured!.approval_id).toMatch(/^ap_/);
  });

  it('cuts pages without losing or inventing a character', () => {
    const join = (pieces: Array<{ text: string; breakAfter: boolean }>) => pieces.map(p => p.text + (p.breakAfter ? '\n' : '')).join('');
    expect(paginate('aa\nbb\ncc', 5, 5)).toEqual([{ text: 'aa\nbb', breakAfter: true }, { text: 'cc', breakAfter: false }]);
    expect(paginate('абвгд', 4, 4).map(p => p.text)).toEqual(['аб', 'вг', 'д']);
    expect(paginate('😀😀😀', 5, 5).map(p => p.text)).toEqual(['😀', '😀', '😀']);
    expect(paginate('', 5, 5)).toEqual([{ text: '', breakAfter: false }]);
    // These three texts once produced the same pages.
    const variants = ['aaaa\n\n\n\nbbbb', 'aaaa\nbbbb', 'aaaabbbb', '\n\naaaa\n', 'a\n\n\n\n\n\n\nb', 'line one\n\n' + 'x'.repeat(40) + '\nlast'];
    for (const text of variants) {
      for (const budget of [1, 2, 3, 4, 5, 7, 16]) {
        const pieces = paginate(text, budget, budget);
        expect(join(pieces), `${JSON.stringify(text)} at ${budget}`).toBe(text);
        expect(pieces.every(p => Buffer.byteLength(p.text) <= Math.max(budget, 1)), `${JSON.stringify(text)} at ${budget}`).toBe(true);
      }
    }
    expect(new Set(variants.slice(0, 3).map(text => JSON.stringify(paginate(text, 4, 4)))).size).toBe(3);
  });
});

describe('idempotency', () => {
  it('returns the earlier intent for identical content instead of a second message', async () => {
    const first = await prepare('Same announcement');
    const repeat = await prepare('Same announcement');
    expect(repeat.isError, repeat.text).toBe(false);
    expect(repeat.text).toContain(`Nothing new was prepared. This request repeats intent ${intentOf(first)}`);
    expect(repeat.text).toContain(`approval_id ${first.structured!.approval_id} waits for the owner's decision`);
    expect(repeat.structured).toMatchObject({ intent_id: intentOf(first), approval_id: first.structured!.approval_id, state: 'prepared' });
    expect(gw.services.writeGate.store.listApprovals('user_a', ['pending'])).toHaveLength(1);

    await confirm(first);
    const after = await prepare('Same announcement');
    expect(after.text).toContain('verified. Message 100');
    expect(after.text).toContain('To send the same content once more on purpose, add "idempotency_key" with a new value');
    expect(after.structured!.approval_id).toBe(first.structured!.approval_id);

    const deliberate = await prepare('Same announcement', { idempotency_key: 'again-1' });
    expect(deliberate.structured).toMatchObject({ state: 'prepared' });
    expect(intentOf(deliberate)).not.toBe(intentOf(first));
    expect((await confirm(deliberate)).text).toContain('verified. Message 101');
    expect(sends()).toHaveLength(2);

    // A different destination option is different content.
    expect(intentOf(await prepare('Same announcement', { silent: true }))).not.toBe(intentOf(first));
    // After a day the gateway key no longer matches, so a recurring message needs no key.
    clock += 25 * 3_600_000;
    expect((await prepare('Same announcement')).structured).toMatchObject({ state: 'prepared' });
  });

  it('binds a client key to its content and keeps it after the plan settles', async () => {
    const first = await prepare('Post A', { idempotency_key: 'post-a' });
    const conflict = await prepare('Post A, edited', { idempotency_key: 'post-a' });
    expect(conflict.isError).toBe(true);
    expect(conflict.text).toContain(`Error: IDEMPOTENCY_CONFLICT\nidempotency_key "post-a" already belongs to intent ${intentOf(first)} with different content or options`);
    await confirm(first);
    const repeat = await prepare('Post A', { idempotency_key: 'post-a' });
    expect(repeat.text).toContain('Nothing new was prepared');
    expect(repeat.text).toContain('verified. Message 100');
    expect(sends()).toHaveLength(1);
  });

  it('keeps duplicate protection through housekeeping and never revives a retired key', async () => {
    const first = await prepare('Evergreen', { idempotency_key: 'evergreen' });
    await confirm(first);
    const qualified = sendStore().get(intentOf(first))!.idemKey;
    expect(qualified).toBe(`${namespaceOf(START)}:evergreen`);

    // Past the seven-day approval sweep: the approval row and the private text are gone, the protection is not.
    clock += 8 * 86_400_000;
    gw.services.writeGate.approvals.sweep();
    gw.services.writeGate.sendPlans.sweep();
    expect(gw.services.writeGate.store.getApproval(String(first.structured!.approval_id))).toBeNull();
    const kept = sendStore().get(intentOf(first))!;
    expect(kept).toMatchObject({ state: 'verified', plan: null, preview: null, result: { message_id: 100 } });
    expect(JSON.stringify(kept)).not.toContain('Evergreen');
    const repeat = await prepare('Evergreen', { idempotency_key: 'evergreen' });
    expect(repeat.text).toContain('Nothing new was prepared');
    expect(repeat.text).toContain('verified. Message 100');
    expect((await agent.call('tg_send', { op: 'preview', request_json: json({ intent_id: intentOf(first), page: 0 }) })).text).toContain('is no longer stored');

    // In the next namespace a bare key still finds the previous one.
    clock = START + NAMESPACE_MS;
    gw.services.writeGate.sendPlans.sweep();
    expect((await prepare('Evergreen', { idempotency_key: 'evergreen' })).text).toContain('verified. Message 100');
    // Two namespaces later the row is pruned and the qualified key is refused outright.
    clock = START + 2 * NAMESPACE_MS;
    gw.services.writeGate.sendPlans.sweep();
    expect(sendStore().get(intentOf(first))).toBeNull();
    const retired = await prepare('Evergreen', { idempotency_key: qualified });
    expect(retired.isError).toBe(true);
    expect(retired.text).toContain('Error: IDEMPOTENCY_KEY_EXPIRED');
    expect(sends()).toHaveLength(1);
  });

  it('never prepares under a retired key, also one that names a request never sent and not yet swept', async () => {
    const first = await prepare('Not this time', { idempotency_key: 'k-one' });
    const qualified = sendStore().get(intentOf(first))!.idemKey;
    expect((await agent.call('tg_confirm', { approval_id: first.structured!.approval_id, action: 'reject' })).isError).toBe(false);
    expect(sendStore().get(intentOf(first))!.state).toBe('rejected');
    // The namespace retires; housekeeping has not run yet (right after the turn, or after a restart).
    clock = START + 2 * NAMESPACE_MS;
    const retired = await prepare('Not this time', { idempotency_key: qualified });
    expect(retired.isError).toBe(true);
    expect(retired.text).toContain('Error: IDEMPOTENCY_KEY_EXPIRED');
    expect(sendStore().get(intentOf(first))!.state).toBe('rejected');
    expect(gw.services.writeGate.store.listApprovals('user_a', ['pending'])).toHaveLength(0);
    // The bare key prepares afresh under the current namespace, in place of the rejected record.
    const fresh = await prepare('Not this time', { idempotency_key: 'k-one' });
    expect(fresh.structured).toMatchObject({ state: 'prepared' });
    expect(sendStore().get(intentOf(fresh))!.idemKey).toBe(`${namespaceOf(clock)}:k-one`);
    expect(sendStore().get(intentOf(first))).toBeNull();
    expect(sends()).toHaveLength(0);
  });

  it('refuses new preparations at the record quota instead of dropping protection', async () => {
    vi.spyOn(sendStore(), 'count').mockReturnValue(INTENT_QUOTA);
    const reply = await prepare('One too many');
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain(`This profile holds ${INTENT_QUOTA} publishing records`);
  });
});

describe('authority is checked again at confirmation', () => {
  it('stops when the owner closes the chat after the preview', async () => {
    const reply = await prepare('Will be blocked');
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: CHANNEL_KEY, effect: 'deny' });
    const denied = await confirm(reply);
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain('Error: ACCESS_DENIED\nNothing was sent: This chat is on the deny list set by the owner.');
    expect(sends()).toHaveLength(0);
    expect(sendStore().get(intentOf(reply))).toMatchObject({ state: 'not_sent', result: { code: 'ACCESS_DENIED' } });
    expect(sendStore().steps(intentOf(reply))[0]!.state).toBe('not_sent');
  });

  it('stops when the account grant is revoked', async () => {
    const reply = await prepare('Will lose the account');
    gw.storage.accounts.revoke('agent', 'user_a');
    const denied = await confirm(reply);
    expect(denied.text).toContain('This account is no longer granted to your profile');
    expect(sends()).toHaveLength(0);
  });

  it('stops when another Telegram user is logged in under the account alias', async () => {
    const reply = await prepare('Bound to user 1001');
    vi.spyOn(gw.tg, 'whoami').mockResolvedValue({ tgUserId: '2002', username: 'other', displayName: 'Other' });
    const denied = await confirm(reply);
    expect(denied.isError).toBe(true);
    expect(denied.text).toContain('Error: EDIT_CONFLICT');
    expect(sends()).toHaveLength(0);
    expect(sendStore().get(intentOf(reply))!.state).toBe('not_sent');
  });

  it('requires the right to post in a broadcast channel at both steps', async () => {
    gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantAdmin', adminRights: { editMessages: true } } }));
    const refused = await prepare('No post right');
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Error: WRITE_FORBIDDEN\nThis Telegram account cannot post to this channel');
    expect(sendStore().count('user_a')).toBe(0);

    gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantAdmin', adminRights: { postMessages: true } } }));
    const reply = await prepare('Has the right for now');
    gw.tg.on('channels.GetParticipant', () => { throw new GatewayError('TELEGRAM_ERROR', 'not a participant', { telegramCode: 'USER_NOT_PARTICIPANT' }); });
    expect((await confirm(reply)).text).toContain('Error: WRITE_FORBIDDEN');
    expect(sends()).toHaveLength(0);
  });

  it('refuses a plain post without the right to post before anything waits for approval', async () => {
    gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantAdmin', adminRights: { editMessages: true } } }));
    const refused = await agent.call('tg_send', { chat: '@fixture_channel', text: 'No post right' });
    expect(refused.text).toBe('Error: WRITE_FORBIDDEN\nThis Telegram account cannot post to this channel. It needs to be the creator or an admin with the Post Messages right.');
    expect(gw.services.writeGate.store.listApprovals('user_a', ['pending']).filter(a => a.kind === 'send')).toHaveLength(0);
    gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantAdmin', adminRights: { postMessages: true } } }));
    expect((await agent.call('tg_send', { chat: '@fixture_channel', text: 'Has the right' })).text).toContain('approval_id ap_');
    expect(sends()).toHaveLength(0);
  });

  it('applies the account text limit from Telegram at both steps', async () => {
    gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 10, captionLengthMax: 1024 }));
    const tooLong = await prepare('Twelve chars');
    expect(tooLong.text).toContain("The text is 12 characters; this account's limit for one message is 10.");
    // Characters are Unicode code points, as Telegram counts them: each of these emoji sequences is three.
    const reply = await prepare('👩‍💻👩‍💻 ok');
    expect(reply.isError, reply.text).toBe(false);
    gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 5, captionLengthMax: 1024 }));
    expect((await confirm(reply)).text).toContain("this account's limit for one message is 5");
    expect(sends()).toHaveLength(0);
  });

  it('refuses a read-only managed profile', async () => {
    const managed = makeTestGateway({ ownerToolsets: true });
    const client = await managed.client('user_a', ALL);
    managed.tg.on('contacts.ResolveUsername', () => ({ peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [channel()], users: [] }));
    const reply = await client.call('tg_send', { op: 'prepare', chat: '@fixture_channel', content: 'x' });
    expect(reply.text).toContain('Error: ACCESS_DENIED\nThis profile is read-only.');
    await client.close();
    managed.cleanup();
  });
});

describe('private chats', () => {
  const toAnn = (request?: Record<string, unknown>) => agent.call('tg_send', { op: 'prepare', chat: '@ann_user', content: 'Hello Ann', ...(request ? { request_json: json(request) } : {}) });
  beforeEach(() => {
    gw.tg.on('messages.SendMessage', req => deliver(req, new Api.PeerUser({ userId: bigInt(42) })));
    gw.tg.on('messages.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [], users: [] }));
  });

  it('stays closed by default', async () => {
    const reply = await toAnn();
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain('Private chats are closed by default');
  });

  it('a send-only grant never becomes a read: the message is sent on Telegram\'s receipt alone, as the preview says', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'send');
    // A read-back asked for in so many words is refused: it would read a chat the owner opened for sending only.
    const required = await toAnn({ verify: 'required' });
    expect(required.isError).toBe(true);
    expect(required.text).toContain('Error: ACCESS_DENIED\nThis profile may send to this chat but not read it');
    expect(required.text).toContain('Without "verify":"required" the request is prepared with Telegram\'s receipt alone');

    // Without a word on it, the request takes the receipt alone, and its preview says so before the owner consents.
    const reply = await toAnn();
    expect(reply.isError, reply.text).toBe(false);
    expect((await toAnn({ verify: 'receipt_only' })).text).toContain('Nothing new was prepared');
    expect(reply.text).toContain('To: @ann_user (user, ID 42).');
    expect(reply.text).toContain('no read-back (receipt only)');
    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('acknowledged_unverified. Telegram accepted message 100; read-back was not requested (receipt only). Do not send it again.');
    expect(done.text).not.toContain('verified. Message');
    expect(gw.tg.callsOf('messages.GetMessages')).toHaveLength(0);
    // Status does not read the conversation either.
    expect((await status(reply)).text).toContain('acknowledged_unverified');
    expect(gw.tg.callsOf('messages.GetMessages')).toHaveLength(0);
  });

  it('verifies in a chat the owner opened for reading and counts new dialogs', async () => {
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: '42', effect: 'allow' });
    const reply = await toAnn();
    expect((await confirm(reply)).text).toContain('verified. Message 100 was read back');
    expect(gw.services.writeGate.store.hasWrittenTo('agent', '42')).toBe(true);

    for (let i = 0; i < 5; i++) gw.services.writeGate.store.recordWrite({ ts: clock, userId: 'user_a', accountId: 'agent', kind: 'send', chatKey: String(900 + i), postId: null, sentMessageId: 1 });
    gw.tg.on('contacts.ResolveUsername', () => ({ peer: { className: 'PeerUser', userId: 43n }, chats: [], users: [rawUser(43, { username: 'bob_user' })] }));
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: '43', effect: 'allow' });
    const limited = await agent.call('tg_send', { op: 'prepare', chat: '@bob_user', content: 'Hello Bob' });
    expect(limited.text).toContain('Error: LIMIT_REACHED\nDaily limit of 5 new dialogs');
  });
});

describe('delivery outcomes', () => {
  it('a definite refusal is not_sent and may be prepared again', async () => {
    const reply = await prepare('Refused by Telegram');
    gw.tg.on('messages.SendMessage', () => { throw new GatewayError('WRITE_FORBIDDEN', 'You cannot write in this chat.', { telegramCode: 'CHAT_WRITE_FORBIDDEN' }); });
    const failed = await confirm(reply);
    expect(failed.isError).toBe(true);
    expect(failed.text).toBe('Error: WRITE_FORBIDDEN\nNothing was sent: You cannot write in this chat.');
    expect(sendStore().get(intentOf(reply))).toMatchObject({ state: 'not_sent', result: { code: 'WRITE_FORBIDDEN', telegram_code: 'CHAT_WRITE_FORBIDDEN' } });
    expect((await status(reply)).text).toContain('not_sent. You cannot write in this chat.');
    expect((await confirm(reply)).text).toContain('not_sent');
    expect((await prepare('Refused by Telegram')).structured).toMatchObject({ state: 'prepared' });
  });

  it('reports a rate limit with retry_after and sends nothing', async () => {
    const reply = await prepare('Rate limited');
    gw.tg.on('messages.SendMessage', () => { throw new GatewayError('FLOOD_WAIT', 'Telegram rate limit: wait 40 seconds.', { retryAfter: 40 }); });
    const failed = await confirm(reply);
    expect(failed.text).toContain('Error: FLOOD_WAIT');
    expect(failed.text).toContain('retry_after: 40');
    expect(sendStore().get(intentOf(reply))!.state).toBe('not_sent');
  });

  it('a lost reply stays unknown: no resend, no fresh plan for the same content', async () => {
    const reply = await prepare('Maybe delivered');
    gw.tg.on('messages.SendMessage', () => { throw new GatewayError('TIMEOUT', 'messages.SendMessage timed out', { outcomeUnknown: true }); });
    const lost = await confirm(reply);
    expect(lost.isError).toBe(true);
    expect(lost.text).toContain('Error: UNAVAILABLE');
    expect(lost.text).toContain('outcome: unknown');
    expect(lost.text).toContain('Check the chat before preparing this content again; the gateway will not resend it.');
    expect(sendStore().get(intentOf(reply))!.state).toBe('unknown');
    expect(sendStore().steps(intentOf(reply))[0]).toMatchObject({ state: 'unknown', messageId: null });

    gw.tg.on('messages.SendMessage', req => deliver(req, channelPeer()));
    expect((await status(reply)).text).toContain('unknown.');
    expect((await confirm(reply)).text).toContain('unknown.');
    const repeat = await prepare('Maybe delivered');
    expect(repeat.text).toContain('Nothing new was prepared');
    expect(repeat.text).toContain('unknown.');
    expect(sends()).toHaveLength(1);
    // An unresolved outcome keeps blocking the same request after the 24-hour window, for as long as its record is kept.
    clock = START + NAMESPACE_MS - 60_000;
    gw.services.writeGate.sendPlans.sweep();
    expect((await prepare('Maybe delivered')).text).toContain('Nothing new was prepared');
    // It counts against the daily limits as if it had been delivered.
    expect(gw.services.writeGate.store.writesSince('agent', 'send', 0)).toBe(1);
    // Unlike a settled record it outlives both key namespaces: the message may be in the chat.
    clock = START + 3 * NAMESPACE_MS;
    gw.services.writeGate.sendPlans.sweep();
    expect(sendStore().get(intentOf(reply))).toMatchObject({ state: 'unknown', plan: null, preview: null });
    const later = await prepare('Maybe delivered');
    expect(later.text).toContain('Nothing new was prepared');
    expect(later.text).toContain('add "idempotency_key" with a new value');
    // The owner sends it again on purpose under a new key.
    expect((await prepare('Maybe delivered', { idempotency_key: 'checked-the-chat' })).structured).toMatchObject({ state: 'prepared' });
    expect(sends()).toHaveLength(1);
  });

  it('answers a client key with its unresolved record in any later namespace', async () => {
    const reply = await prepare('Keyed and lost', { idempotency_key: 'keyed-lost' });
    const qualified = sendStore().get(intentOf(reply))!.idemKey;
    gw.tg.on('messages.SendMessage', () => { throw new GatewayError('TIMEOUT', 'messages.SendMessage timed out', { outcomeUnknown: true }); });
    expect((await confirm(reply)).text).toContain('outcome: unknown');

    clock = START + 3 * NAMESPACE_MS;
    gw.services.writeGate.sendPlans.sweep();
    // The bare key, and the key qualified with its retired namespace or with either live one, all answer with the record still kept.
    for (const key of ['keyed-lost', qualified, `${namespaceOf(clock)}:keyed-lost`, `${namespaceOf(clock, -1)}:keyed-lost`]) {
      const again = await prepare('Keyed and lost', { idempotency_key: key });
      expect(again.isError, again.text).toBe(false);
      expect(again.text).toContain('Nothing new was prepared');
      expect(again.text).toContain('unknown.');
    }
    // Other content under the same bare key is a conflict, not a fresh request.
    expect((await prepare('Other words', { idempotency_key: 'keyed-lost' })).text).toContain('Error: IDEMPOTENCY_CONFLICT');
    expect(sends()).toHaveLength(1);
  });

  it('treats a duplicate request ID without a message as unknown, never as verified', async () => {
    const reply = await prepare('Duplicate id');
    gw.tg.on('messages.SendMessage', () => { throw new GatewayError('TELEGRAM_ERROR', 'RANDOM_ID_DUPLICATE', { telegramCode: 'RANDOM_ID_DUPLICATE' }); });
    expect((await confirm(reply)).text).toContain('Telegram reports this request ID as already used, without returning the message.');
    expect(sendStore().get(intentOf(reply))!.state).toBe('unknown');
  });

  it('an acknowledgement without a message ID is accepted but unverified', async () => {
    const reply = await prepare('No id returned');
    gw.tg.on('messages.SendMessage', () => ({ className: 'Updates', updates: [], chats: [], users: [] }));
    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('acknowledged_unverified. Telegram accepted message (no ID returned); Telegram acknowledged the request without returning a message ID. Do not send it again.');
  });

  it('reports the fields in which the delivered message differs', async () => {
    const reply = await prepare('Exact **wording**');
    gw.tg.on('messages.SendMessage', req => deliver(req, channelPeer(), message => { message.message = 'Exact wording!'; message.entities = []; }));
    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('acknowledged_unverified. Telegram accepted message 100 https://t.me/fixture_channel/100; the read-back differs in: text, entities. Do not send it again.');
    expect(done.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['text', 'entities'] });
  });

  it('ignores ranges Telegram detects itself and accepts a split style', async () => {
    const reply = await prepare('**Bold title** see https://example.org and #news');
    gw.tg.on('messages.SendMessage', req => deliver(req, channelPeer(), message => {
      message.entities = [new Api.MessageEntityBold({ offset: 0, length: 4 }), new Api.MessageEntityBold({ offset: 4, length: 6 }),
        new Api.MessageEntityUrl({ offset: 15, length: 19 }), new Api.MessageEntityHashtag({ offset: 39, length: 5 })];
    }));
    expect((await confirm(reply)).text).toContain('verified. Message 100');
  });

  it('finishes a missing read-back from status without sending again', async () => {
    const reply = await prepare('Read back later');
    gw.tg.on('channels.GetMessages', () => { throw new GatewayError('FLOOD_WAIT', 'wait', { retryAfter: 9 }); });
    const done = await confirm(reply);
    expect(done.text).toContain('acknowledged_unverified. Telegram accepted message 100; the read-back failed (FLOOD_WAIT). Do not send it again.');
    gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [channel()], users: [] }));
    const later = await agent.call('tg_confirm', { approval_id: reply.structured!.approval_id, action: 'status' });
    expect(later.text).toContain('verified. Message 100 https://t.me/fixture_channel/100 was read back');
    expect(sendStore().steps(intentOf(reply))[0]!.state).toBe('verified');
    expect(sends()).toHaveLength(1);
  });

  it('a storage failure after Telegram accepted the message is never reported as not sent', async () => {
    const reply = await prepare('Accepted, then the disk failed');
    const original = sendStore().updateStep.bind(sendStore());
    vi.spyOn(sendStore(), 'updateStep').mockImplementation((id, step, member, patch) => {
      if (patch.state === 'acknowledged') throw new Error('disk full');
      original(id, step, member, patch);
    });
    const failed = await confirm(reply);
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain('outcome: unknown');
    expect(sendStore().get(intentOf(reply))!.state).toBe('unknown');
    expect(sends()).toHaveLength(1);
    vi.restoreAllMocks();
    expect((await prepare('Accepted, then the disk failed')).text).toContain('Nothing new was prepared');
  });

  it('settles interrupted executions from the journal after a restart', async () => {
    const plans = gw.services.writeGate.sendPlans;
    const claim = async (text: string, step?: { state: 'submitting' | 'acknowledged'; messageId?: number }) => {
      const reply = await prepare(text);
      sendStore().transition(intentOf(reply), ['prepared'], 'executing');
      if (step) sendStore().updateStep(intentOf(reply), 0, 0, { state: step.state, messageId: step.messageId, namespace: step.messageId ? 'published' : undefined });
      return reply;
    };
    const unsent = await claim('Crashed before the request');
    const uncertain = await claim('Crashed during the request', { state: 'submitting' });
    const delivered = await claim('Crashed after the acknowledgement', { state: 'acknowledged', messageId: 777 });
    posts.set(777, new Api.Message({ id: 777, peerId: channelPeer(), date: 1, message: 'Crashed after the acknowledgement', out: true, post: true }));

    const before = gw.tg.calls.length;
    expect(plans.recover()).toBe(3);
    expect(gw.tg.calls.length).toBe(before);
    expect(sendStore().get(intentOf(unsent))).toMatchObject({ state: 'not_sent' });
    expect(sendStore().get(intentOf(uncertain))).toMatchObject({ state: 'unknown' });
    expect(sendStore().get(intentOf(delivered))).toMatchObject({ state: 'acknowledged_unverified', result: { message_id: 777 } });
    expect(plans.recover()).toBe(0);

    expect((await status(delivered)).text).toContain('verified. Message 777');
    expect((await status(uncertain)).text).toContain('Interrupted while the request was being submitted');
    expect(sends()).toHaveLength(0);
  });
});

describe('scheduled delivery', () => {
  it('keeps the record of a queue entry past both key namespaces until its date', async () => {
    const reply = await prepare('Far ahead', { schedule: { in: '100d' }, idempotency_key: 'far-ahead' });
    expect(reply.isError, reply.text).toBe(false);
    expect((await confirm(reply)).text).toContain('scheduled_verified');
    clock = START + 3 * NAMESPACE_MS;
    gw.services.writeGate.sendPlans.sweep();
    expect(sendStore().get(intentOf(reply))).toMatchObject({ state: 'scheduled_verified' });
    const again = await prepare('Far ahead', { schedule: { in: '100d' }, idempotency_key: 'far-ahead' });
    expect(again.text).toContain('Nothing new was prepared');
    // Past its date the record goes with the others.
    clock = START + 101 * 86_400_000;
    gw.services.writeGate.sendPlans.sweep();
    expect(sendStore().get(intentOf(reply))).toBeNull();
    expect(sends()).toHaveLength(1);
  });

  it('queues a post, reads the queue entry back and never calls it published', async () => {
    const reply = await prepare('Scheduled **news**', { schedule: { in: '2h' } });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toMatch(/When: scheduled for 2026-11-30 14:00 UTC(, 2026-1[12]-\d\d \d\d:\d\d UTC[+-]\d\d:\d\d on the gateway host)?\. Result: 1 entry in the Telegram schedule queue, published at that time\./);
    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('scheduled_verified. Queue entry 100 for 2026-11-30 14:00 UTC matches the approved plan. It is not published yet; queue IDs are not post IDs.');
    expect(done.structured).toMatchObject({ state: 'scheduled_verified', message_id: 100, namespace: 'scheduled' });
    expect(done.structured!.link).toBeUndefined();
    expect(gw.tg.last('messages.SendMessage').request.scheduleDate).toBe(START / 1000 + 7200);
    expect(gw.tg.callsOf('messages.GetScheduledMessages')).toHaveLength(1);
    expect(gw.tg.callsOf('channels.GetMessages')).toHaveLength(0);
    // Once the time has passed, status says so instead of "not published yet".
    clock = START + 3 * 3_600_000;
    expect((await status(reply)).text).toContain('That time has passed: Telegram has published or dropped it since');
  });

  it('takes the ID space from the reply: an entry Telegram published at once is a published message', async () => {
    const reply = await prepare('Meant for later', { schedule: { at: '2026-11-30T13:00:00Z' } });
    gw.tg.on('messages.SendMessage', req => deliver({ ...req, scheduleDate: undefined, message: req.message, randomId: req.randomId, entities: req.entities }, channelPeer()));
    const done = await confirm(reply);
    expect(done.text).toContain('acknowledged_unverified. Telegram accepted message 100 https://t.me/fixture_channel/100; the read-back differs in: schedule.');
    expect(done.structured).toMatchObject({ namespace: 'published' });
  });

  it('refuses a time that became too near instead of publishing immediately', async () => {
    const reply = await prepare('Almost due', { schedule: { in: '1m' } });
    expect(reply.isError, reply.text).toBe(false);
    clock += 45_000;
    const late = await confirm(reply);
    expect(late.isError).toBe(true);
    expect(late.text).toContain('Error: SCHEDULE_WINDOW_EXPIRED\nNothing was sent: The approved schedule time is now less than 30 seconds away');
    expect(sends()).toHaveLength(0);
    expect(sendStore().get(intentOf(reply))!.state).toBe('not_sent');
  });

  it('checks the window again inside the account lane, after waiting for other calls', async () => {
    const reply = await prepare('Delayed in the queue', { schedule: { in: '1m' } });
    // The limiter runs this hook when the request is admitted, which can be long after preflight.
    const invoke = gw.tg.invoke.bind(gw.tg);
    vi.spyOn(gw.tg, 'invoke').mockImplementation(async (account, request, options) => {
      if ((request as { className?: string }).className === 'messages.SendMessage') clock += 40_000;
      return invoke(account, request as never, options);
    });
    const late = await confirm(reply);
    expect(late.text).toContain('Error: SCHEDULE_WINDOW_EXPIRED');
    expect(posts.size + queue.size).toBe(0);
  });

  it('validates the requested time at preparation', async () => {
    expect((await prepare('x', { schedule: { in: '10m' } })).isError).toBe(false);
    expect((await prepare('too near', { schedule: { at: START / 1000 + 20 } })).text).toContain('Error: SCHEDULE_WINDOW_EXPIRED\nThe schedule time must be at least 30 seconds ahead');
    expect((await prepare('past', { schedule: { at: '2026-01-01T00:00:00Z' } })).text).toContain('Error: SCHEDULE_WINDOW_EXPIRED');
    expect((await prepare('too far', { schedule: { at: '2028-01-01T00:00:00Z' } })).text).toContain('Telegram schedules messages at most 367 days ahead');
  });

  it('reads a delay or a date written as the schedule itself, as an argument or in request_json', async () => {
    const delay = await prepare('Later', { schedule: { in: '2h' } });
    expect((await prepare('Later', { schedule: '2h' })).text).toContain('Nothing new was prepared');
    expect((await agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', content: 'Later', schedule: '2h' })).text).toContain('Nothing new was prepared');
    expect(intentOf(delay)).toMatch(/^in_/);
    const date = await prepare('At noon', { schedule: { at: '2026-12-01T12:00:00Z' } });
    expect((await prepare('At noon', { schedule: '2026-12-01T12:00:00Z' })).text).toContain('Nothing new was prepared');
    expect((await prepare('At noon', { schedule: Date.UTC(2026, 11, 1, 12) / 1000 })).text).toContain('Nothing new was prepared');
    expect(date.text).toContain('When: scheduled for 2026-12-01 12:00 UTC');
    for (const written of ['2 hours', '2 Hours', '120min', '2hr']) expect((await prepare('Later', { schedule: written })).text, written).toContain('Nothing new was prepared');
    expect((await prepare('Later', { schedule: { in: '2 hours' } })).text).toContain('Nothing new was prepared');
    expect((await prepare('Soon', { schedule: '1M' })).text).toContain('a delay takes the units m, h, d and w');
    expect((await prepare('Soon', { schedule: '90s' })).text).toContain('request_json.schedule "90s": a delay takes the units m, h, d and w, such as "2h" or "30m".');
    // A delay with too many digits is refused for its length, not for a unit it has.
    expect((await prepare('Soon', { schedule: '1000000h' })).text).toContain('request_json.schedule "1000000h" is longer than a delay may be: at most 6 digits');
    expect((await prepare('Soon', { schedule: { in: '1000000 hours' } })).text).toContain('request_json.schedule.in "1000000 hours" is longer than a delay may be');
    expect((await prepare('Never', { schedule: 'tomorrow' })).text).toContain('request_json.schedule is a delay such as "2h" or "30m", or a date-time');
  });
});

describe('link preview cards', () => {
  const page = (url: string, extra: Record<string, unknown> = {}) => ({ media: new Api.MessageMediaWebPage({
    webpage: new Api.WebPage({ id: bigInt(9), hash: 0, url, displayUrl: url, hasLargeMedia: true, ...extra }) }) });

  it('sends the card the author named and verifies its address, size and position', async () => {
    gw.tg.on('messages.GetWebPagePreview', (req: { message: string }) => page(req.message));
    const reply = await prepare('Read the [report](https://example.org/report)', { link_preview: 'https://example.org/report', preview_size: 'large', preview_position: 'top' });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Options: link preview https://example.org/report (top, large).');
    const done = await confirm(reply);
    expect(done.text).toContain('verified. Message 100');
    const call = gw.tg.last('messages.SendMedia');
    expect(call.request.media).toMatchObject({ className: 'InputMediaWebPage', url: 'https://example.org/report', forceLargeMedia: true });
    expect(call.request).toMatchObject({ invertMedia: true, message: 'Read the report' });
    expect(gw.tg.callsOf('messages.SendMessage')).toHaveLength(0);
  });

  it('never swaps in the page Telegram resolved, and names the card it would pick automatically', async () => {
    gw.tg.on('messages.GetWebPagePreview', () => page('https://example.org/canonical'));
    const moved = await prepare('See https://example.org/short', { link_preview: 'https://example.org/short' });
    expect(moved.isError).toBe(true);
    expect(moved.text).toContain('Telegram resolves this link to https://example.org/canonical. Pass that URL as link_preview to use its card.');

    const auto = await prepare('See https://example.org/short', { link_preview: 'auto' });
    expect(auto.text).toContain('Options: link preview https://example.org/canonical (bottom).');
    expect((await confirm(auto)).text).toContain('verified');
    expect(gw.tg.last('messages.SendMedia').request.media.url).toBe('https://example.org/canonical');
  });

  it('refuses unavailable cards and invalid combinations before approval', async () => {
    gw.tg.on('messages.GetWebPagePreview', () => ({ media: new Api.MessageMediaEmpty() }));
    expect((await prepare('No links here', { link_preview: 'auto' })).text).toContain('Telegram found no link to preview in this text');
    gw.tg.on('messages.GetWebPagePreview', () => ({ media: new Api.MessageMediaWebPage({ webpage: new Api.WebPagePending({ id: bigInt(1), date: 1 }) }) }));
    expect((await prepare('x', { link_preview: 'https://example.org/slow' })).text).toContain('Telegram is still resolving the web preview. Prepare again in a few seconds.');
    gw.tg.on('messages.GetWebPagePreview', (req: { message: string }) => page(req.message, { hasLargeMedia: false }));
    expect((await prepare('x', { link_preview: 'https://example.org/a', preview_size: 'small' })).text).toContain('does not allow a forced media size');
    expect((await prepare('x', { link_preview: 'ftp://example.org/a' })).text).toContain('link_preview is "off", "auto" or one absolute http(s) URL');
    expect(sendStore().count('user_a')).toBe(0);
  });

  it('a delivered message that lost its card is reported', async () => {
    gw.tg.on('messages.GetWebPagePreview', (req: { message: string }) => page(req.message));
    const reply = await prepare('Card', { link_preview: 'https://example.org/report' });
    gw.tg.on('messages.SendMedia', req => deliver(req, channelPeer(), message => { message.media = undefined; }));
    expect((await confirm(reply)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['link_preview'] });
  });
});

describe('text, entities and options', () => {
  it('sends explicit ranges with plain text and discloses what was changed or hidden', async () => {
    const zeroWidth = String.fromCharCode(0x200b);
    const reply = await prepare(`  Привет 👩‍💻 мир${zeroWidth}!\n`, { format: 'plain', entities: [{ type: 'bold', offset: 9, length: 5 }, { type: 'text_url', offset: 15, length: 3, url: 'https://example.org/' }] });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Note: Whitespace at the start or end was dropped: Telegram does not keep it.');
    expect(reply.text).toContain('Note: Invisible characters are kept as written: U+200B x1.');
    expect(shownText(reply.text)).toBe(`Привет <b>👩‍💻</b> <a href="https://example.org/">мир</a>${zeroWidth}!`);
    await confirm(reply);
    const sent = gw.tg.last('messages.SendMessage').request;
    expect(sent.message).toBe(`Привет 👩‍💻 мир${zeroWidth}!`);
    expect(sent.entities.map((e: Api.TypeMessageEntity) => [e.className, e.offset, e.length])).toEqual([['MessageEntityBold', 7, 5], ['MessageEntityTextUrl', 13, 3]]);
  });

  it('keeps plain text literal and refuses empty or malformed content', async () => {
    const literal = await prepare('**not bold** <b>not a tag</b>', { format: 'plain' });
    expect(literal.text).toContain('Text, 29 characters, no formatting.');
    expect(shownText(literal.text)).toBe('**not bold** <b>not a tag</b>');
    expect((await prepare(undefined)).text).toContain('op=prepare with kind=text needs "content"');
    expect((await prepare('   \n ')).text).toContain('The message text is empty');
    expect((await prepare('line\r\nbreak')).text).toContain('The text contains carriage returns');
    expect((await prepare('x', { format: 'plain', entities: [{ type: 'bold', offset: 0, length: 9 }] })).text).toContain('request_json.entities.0: the range ends at 9, beyond the text of 1 UTF-16 units.');
    expect((await prepare('a&#13;b', { format: 'html' })).text).toContain('The text contains carriage returns');
    expect((await prepare('x'.repeat(32_769), { format: 'plain' })).text).toContain('content is 32769 characters; a text message with its markup fits in 32768.');
    expect((await prepare('👩‍💻 x', { format: 'plain', entities: [{ type: 'bold', offset: 1, length: 2 }] })).text).toContain('Entity range is invalid or splits a grapheme');
    expect((await prepare('link', { format: 'plain', entities: [{ type: 'text_url', offset: 0, length: 4 }] })).text).toContain('text_url needs "url"');
    expect((await prepare('ok', { format: 'html' })).isError).toBe(false);
    expect((await prepare('<b>open', { format: 'html' })).text).toContain('Markup error at line 1, column 1: <b> is never closed.');
    expect((await prepare('# Title\n\n| a | b |')).text).toContain('Note: Heading and table syntax stays literal text in kind=text.');
  });

  it('mentions a user by ID only when this account already knows them', async () => {
    const unknown = await prepare('Thanks [Ann](tg://user?id=42)');
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('User 42 is not known to this account. Resolve them with tg_resolve first');
    gw.storage.entities.putMany([{ accountId: 'agent', peerKey: '42', kind: 'user', accessHash: '127', username: 'ann', title: 'Ann', meta: {} }]);
    const reply = await prepare('Thanks [Ann](tg://user?id=42)');
    expect(reply.text).toContain('<a href="tg://user?id=42">Ann</a>');
    expect((await confirm(reply)).text).toContain('verified');
    const entity = gw.tg.last('messages.SendMessage').request.entities[0];
    expect(entity.className).toBe('InputMessageEntityMentionName');
    expect(entity.userId.accessHash.toString()).toBe('127');
  });

  it('checks custom emoji against the account before approval', async () => {
    gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject', value: [] } }));
    gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium: false }]);
    gw.tg.on('messages.GetCustomEmojiDocuments', () => [new Api.Document({ id: bigInt(77), accessHash: bigInt(1), fileReference: Buffer.alloc(0), date: 1, mimeType: 'image/webp', size: bigInt(1), dcId: 1,
      attributes: [new Api.DocumentAttributeCustomEmoji({ alt: '🙂', stickerset: new Api.InputStickerSetEmpty(), free: false })] })]);
    const refused = await prepare('Hi ![🙂](tg://emoji?id=77)');
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Every outgoing custom emoji requires its Telegram fallback glyph and verified account eligibility');
  });

  it('targets a reply and a forum topic, and clears the draft only on request', async () => {
    posts.set(7, new Api.Message({ id: 7, peerId: channelPeer(), date: 1, message: 'target', post: true }));
    const reply = await prepare('An answer', { reply_to: 7, clear_draft: true });
    expect(reply.text).toContain('Options: link preview off; reply to message 7; clears the chat draft.');
    expect((await confirm(reply)).text).toContain('verified');
    expect(gw.tg.last('messages.SendMessage').request).toMatchObject({ clearDraft: true, replyTo: { replyToMsgId: 7 } });
    expect((await prepare('To nothing', { reply_to: 8 })).text).toContain('Error: MESSAGE_NOT_FOUND\nMessage 8 was not found in this chat');
    expect((await prepare('Topic in a channel', { topic: 3 })).text).toContain('topic applies to forum chats only');
    // What is wrong with the chat is said before what is wrong with a file or a poll that would not be sent there anyway.
    const elsewhere = (request: Record<string, unknown>) => agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', content: 'Which?', request_json: json({ topic: 3, ...request }) });
    expect((await elsewhere({ media: 'as_0123456789ab' })).text).toContain('topic applies to forum chats only');
    expect((await elsewhere({ poll: { answers: ['Yes', 'No'], close_in: 'soon' } })).text).toContain('topic applies to forum chats only');

    gw.tg.on('contacts.ResolveUsername', () => ({ peer: { className: 'PeerChannel', channelId: 600n }, users: [],
      chats: [rawChannel(600, { username: 'fixture_forum', broadcast: false, megagroup: true, forum: true })] }));
    const forumPeer = new Api.PeerChannel({ channelId: bigInt(600) });
    gw.tg.on('messages.GetForumTopicsByID', (req: { topics: number[] }) => ({ topics: req.topics.includes(3) ? [{ className: 'ForumTopic', id: 3 }] : [{ className: 'ForumTopicDeleted', id: req.topics[0] }] }));
    gw.tg.on('messages.SendMessage', req => deliver(req, forumPeer, message => { message.post = false; (message.replyTo as Api.MessageReplyHeader).forumTopic = true; }));
    gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [], users: [] }));
    const inTopic = await agent.call('tg_send', { op: 'prepare', chat: '@fixture_forum', content: 'In the topic', request_json: json({ topic: 3 }) });
    expect(inTopic.text).toContain('To: @fixture_forum (forum, ID -1000000000600).');
    expect((await confirm(inTopic)).text).toContain('verified');
    expect(gw.tg.last('messages.SendMessage').request.replyTo).toMatchObject({ replyToMsgId: 3 });
    expect(gw.tg.callsOf('channels.GetParticipant').filter(c => c.request.channel.channelId.toString() === '600')).toHaveLength(0);
    // An ID that is no topic root would become an ordinary reply: refused before approval.
    const wrong = await agent.call('tg_send', { op: 'prepare', chat: '@fixture_forum', content: 'Nowhere', request_json: json({ topic: 9 }) });
    expect(wrong.text).toContain('Forum topic 9 does not exist in this chat. tg_list_topics lists the topic IDs.');
    // A delivered message that is not marked as part of the topic does not verify.
    gw.tg.on('messages.SendMessage', req => deliver(req, forumPeer, message => { message.post = false; }));
    const plain = await agent.call('tg_send', { op: 'prepare', chat: '@fixture_forum', content: 'Outside the topic', request_json: json({ topic: 3 }) });
    expect((await confirm(plain)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['topic'] });
  });
});

describe('capabilities on demand', () => {
  it('serves the index and a kind reference without calling Telegram', async () => {
    const before = gw.tg.calls.length;
    const index = await agent.call('tg_send', { op: 'capabilities' });
    expect(index.isError, index.text).toBe(false);
    expect(index.text).toContain('tg_send contract v1');
    expect(index.text).toContain('teleproto 1.234.0, layer 234');
    // Every kind of this build, each with a call of its own; the grammar of a kind stays in its reference.
    for (const kind of sendKinds) expect(index.text, kind).toMatch(new RegExp(`^- ${kind}: `, 'm'));
    expect(index.text).toContain('- media: {"media":"https://a.example/chart.png"} or an asset ID; content is the caption');
    expect(index.text).not.toContain('kind=text: one message.');
    expect(index.structured).toEqual({ operation: 'capabilities', contract_version: 1 });
    const kind = await agent.call('tg_send', { op: 'capabilities', request_json: '{"kind":"text"}' });
    expect(kind.text).toContain('kind=text: one message.');
    expect(kind.text).toContain('idempotency_key');
    expect(kind.text).not.toContain('tg_send contract v1');
    expect(gw.tg.calls.length).toBe(before);
    expect((await agent.call('tg_send', { op: 'capabilities', request_json: '{"kind":"html"}' })).text).toContain('Kind "html" is not available in this gateway build. Kinds: text, rich, media, album, poll, checklist, contact, location, dice, story, forward, parts, draft; reply targets and routes: "routes"; rich JSON blocks and HTML: "rich_json", "rich_html". The Markdown, HTML and entities of a message are in {"kind":"text"}.');
  });

  it('every request_json of the index is a valid request of its kind', async () => {
    const index = (await agent.call('tg_send', { op: 'capabilities' })).text;
    const examples = index.split('\n').filter(line => /^- [a-z]+: \{/.test(line));
    expect(examples.length).toBe(sendKinds.length - 1);
    for (const line of examples) {
      // The shortest run from the first brace that is a JSON object.
      const start = line.indexOf('{');
      const json = [...line.matchAll(/\}/g)].map(m => line.slice(start, m.index + 1)).find(text => { try { JSON.parse(text); return true; } catch { return false; } })!;
      expect(json, line).toBeDefined();
      expect(() => parsePrepareRequest(json), line).not.toThrow();
    }
  });

  it('every example in the reference is a valid call', async () => {
    const kind = await agent.call('tg_send', { op: 'capabilities', request_json: '{"kind":"text"}' });
    const example = JSON.parse(kind.text.split('\n').find(line => line.startsWith('Example: '))!.slice(9)) as Record<string, unknown>;
    gw.tg.on('contacts.ResolveUsername', () => ({ peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [channel({ username: 'channel' })], users: [] }));
    const reply = await agent.call('tg_send', example);
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('<b>Release 1.2</b>\nNotes: <a href="https://example.org/log">changelog</a>');
  });

  it('describes one destination: rights, read-back, limits and their sources', async () => {
    const facts = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel' });
    expect(facts.text).toContain('Destination: @fixture_channel (channel, ID -1000000000500). Sender: account agent, Telegram ID 1001.');
    expect(facts.text).toContain('Posting: allowed for this account (Telegram participant rights).');
    expect(facts.text).toContain('Read-back: available (gateway scopes).');
    expect(facts.text).toContain('Text limit: 4096 characters per message (Telegram configuration of this account).');
    expect(facts.text).toContain('Scheduling: from 30 seconds ahead (gateway setting) up to 367 days ahead (Telegram).');
    expect(facts.text).toContain('Spending: none, this gateway spends no Stars (owner setting TG_MCP_STARS_DAY_MAX).');
    writePrivateMode(gw.storage, 'user_a', 'agent', 'send');
    const person = await agent.call('tg_send', { op: 'capabilities', chat: '@ann_user' });
    expect(person.text).toContain('Read-back: unavailable, this profile cannot read the chat, so Telegram\'s receipt alone is checked (gateway scopes).');
    expect(person.text).toContain('Posting: decided by Telegram when the message is sent');
    expect(gw.tg.callsOf('channels.GetParticipant')).toHaveLength(1);
    expect(person.text).toContain('New dialogs left today for this account: 5 (gateway daily limit).');
  });
});

describe('storage lifecycle', () => {
  it('removes plans together with their profile and upgrades a database from the previous schema', async () => {
    const reply = await prepare('Owned by user_a');
    expect(sendStore().get(intentOf(reply))).not.toBeNull();
    gw.storage.users.remove('user_a');
    expect(sendStore().get(intentOf(reply))).toBeNull();
    expect(Number((gw.storage.db.prepare('SELECT COUNT(*) AS n FROM send_steps').get() as { n: number }).n)).toBe(0);
    expect(Number((gw.storage.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBeGreaterThanOrEqual(10);
  });
});

describe('repeated requests', () => {
  it('a relative schedule still matches its own repeat', async () => {
    const first = await prepare('Reminder for later', { schedule: { in: '2h' } });
    expect((await confirm(first)).text).toContain('scheduled_verified');
    // The same call seconds later resolves "2h" to another moment, yet asks for the same thing.
    clock += 5_000;
    const repeat = await prepare('Reminder for later', { schedule: { in: '2h' } });
    expect(repeat.text).toContain(`Nothing new was prepared. This request repeats intent ${intentOf(first)}`);
    expect(queue.size).toBe(1);
    expect(intentOf(await prepare('Reminder for later', { schedule: { in: '3h' } }))).not.toBe(intentOf(first));
  });

  it('answers a replay from its record before any check that only suits a new plan', async () => {
    posts.set(7, new Api.Message({ id: 7, peerId: channelPeer(), date: 1, message: 'target', post: true }));
    const at = START / 1000 + 120;
    const keyed = await prepare('Keyed and scheduled', { idempotency_key: 'sched-1', schedule: { at }, reply_to: 7 });
    expect((await confirm(keyed)).text).toContain('scheduled_verified');
    // By now the time is too near for a new plan and the reply target is gone.
    clock += 100_000;
    posts.delete(7);
    const before = gw.tg.calls.filter(c => c.className !== 'contacts.ResolveUsername').length;
    const replay = await prepare('Keyed and scheduled', { idempotency_key: 'sched-1', schedule: { at }, reply_to: 7 });
    expect(replay.isError, replay.text).toBe(false);
    expect(replay.text).toContain(`Nothing new was prepared. This request repeats intent ${intentOf(keyed)}`);
    expect(gw.tg.calls.filter(c => c.className !== 'contacts.ResolveUsername').length).toBe(before);
    expect(sends()).toHaveLength(1);
  });

  it('a client key whose plan never reached Telegram carries a fresh preview of the same request', async () => {
    const first = await prepare('Second thoughts', { idempotency_key: 'retry-me' });
    await confirm(first, { action: 'reject' });
    const second = await prepare('Second thoughts', { idempotency_key: 'retry-me' });
    expect(second.isError, second.text).toBe(false);
    expect(second.structured).toMatchObject({ state: 'prepared' });
    expect(intentOf(second)).not.toBe(intentOf(first));
    expect(sendStore().get(intentOf(first))).toBeNull();
    // Other content under that key is still refused.
    expect((await prepare('Something else', { idempotency_key: 'retry-me' })).text).toContain('Error: IDEMPOTENCY_CONFLICT');
    clock += 31 * 60_000;
    expect((await prepare('Second thoughts', { idempotency_key: 'retry-me' })).structured).toMatchObject({ state: 'prepared' });
    gw.tg.on('messages.SendMessage', () => { throw new GatewayError('WRITE_FORBIDDEN', 'no', { telegramCode: 'CHAT_WRITE_FORBIDDEN' }); });
    const refused = await prepare('Refused once', { idempotency_key: 'refused-1' });
    expect((await confirm(refused)).text).toContain('Nothing was sent');
    expect((await prepare('Refused once', { idempotency_key: 'refused-1' })).structured).toMatchObject({ state: 'prepared' });
  });
});

describe('storage failures after Telegram accepted the message', () => {
  it.each(['step', 'intent'])('reports the delivery, not "nothing was sent", when the %s record cannot be written', async where => {
    const reply = await prepare(`Delivered before the ${where} write failed`);
    if (where === 'step') {
      const original = sendStore().updateStep.bind(sendStore());
      vi.spyOn(sendStore(), 'updateStep').mockImplementation((id, step, member, patch) => {
        if (patch.state === 'verified') throw new Error('disk full');
        original(id, step, member, patch);
      });
    } else {
      const original = sendStore().transition.bind(sendStore());
      vi.spyOn(sendStore(), 'transition').mockImplementation((id, from, to, result) => {
        if (to === 'verified') throw new Error('disk full');
        return original(id, from, to, result);
      });
    }
    const done = await confirm(reply);
    expect(done.text).not.toContain('Nothing was sent');
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('verified. Message 100');
    expect(sends()).toHaveLength(1);
    vi.restoreAllMocks();
    // Whatever the records say afterwards, the same content is never offered as a new plan.
    if (where === 'intent') expect(gw.services.writeGate.sendPlans.recover()).toBe(1);
    expect((await prepare(`Delivered before the ${where} write failed`)).text).toContain('Nothing new was prepared');
    expect((await status(reply)).text).toMatch(/verified\. Message 100/);
  });

  it('says what the journal proves when even the approval cannot be closed', async () => {
    const reply = await prepare('Approval record lost');
    const store = gw.services.writeGate.store;
    const original = store.updateApproval.bind(store);
    vi.spyOn(store, 'updateApproval').mockImplementation((id, patch) => {
      if (patch.state === 'executed' || patch.state === 'failed') throw new Error('disk full');
      original(id, patch);
    });
    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('verified. Message 100');
    expect(sends()).toHaveLength(1);
  });

  it('a plan whose stored content no longer matches its digest is closed, not left waiting', async () => {
    const reply = await prepare('Tampered in storage');
    gw.storage.db.prepare('UPDATE send_intents SET plan = ? WHERE id = ?').run(JSON.stringify({ ...sendStore().get(intentOf(reply))!.plan, text: 'Other text' }), intentOf(reply));
    const refused = await confirm(reply);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Error: EDIT_CONFLICT\nNothing was sent: The stored plan does not match its approved digest');
    expect(sends()).toHaveLength(0);
    expect(sendStore().get(intentOf(reply))!.state).toBe('not_sent');
    expect((await prepare('Tampered in storage')).structured).toMatchObject({ state: 'prepared' });
  });
});

describe('read-back details', () => {
  const page = (url: string) => ({ media: new Api.MessageMediaWebPage({ webpage: new Api.WebPage({ id: bigInt(9), hash: 0, url, displayUrl: url, hasLargeMedia: true }) }) });

  it('a card Telegram could not build, or is still building, is not verified', async () => {
    gw.tg.on('messages.GetWebPagePreview', (req: { message: string }) => page(req.message));
    const empty = await prepare('Empty card', { link_preview: 'https://example.org/a' });
    gw.tg.on('messages.SendMedia', req => deliver(req, channelPeer(), message => {
      message.media = new Api.MessageMediaWebPage({ manual: true, webpage: new Api.WebPageEmpty({ id: bigInt(9) }) });
    }));
    expect((await confirm(empty)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['link_preview'] });

    const pending = await prepare('Pending card', { link_preview: 'https://example.org/b' });
    gw.tg.on('messages.SendMedia', req => deliver(req, channelPeer(), message => {
      message.media = new Api.MessageMediaWebPage({ manual: true, webpage: new Api.WebPagePending({ id: bigInt(9), date: 1 }) });
    }));
    const done = await confirm(pending);
    expect(done.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['link_preview_pending'] });
    // Telegram finishes resolving the page; a later status read completes the verification.
    posts.get(Number(done.structured!.message_id))!.media = page('https://example.org/b').media;
    (posts.get(Number(done.structured!.message_id))!.media as Api.MessageMediaWebPage).manual = true;
    const later = await status(pending);
    expect(later.structured).toMatchObject({ state: 'verified', differences: [] });
  });

  it('a message that appears under another sender is reported', async () => {
    gw.tg.on('contacts.ResolveUsername', () => ({ peer: { className: 'PeerChannel', channelId: 600n }, users: [],
      chats: [rawChannel(600, { username: 'fixture_group', broadcast: false, megagroup: true })] }));
    const groupPeer = new Api.PeerChannel({ channelId: bigInt(600) });
    gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [], users: [] }));
    const send = (fromId: Api.TypePeer) => gw.tg.on('messages.SendMessage', req => deliver(req, groupPeer, message => { message.post = false; message.fromId = fromId; }));
    send(new Api.PeerUser({ userId: bigInt(1001) }));
    const own = await agent.call('tg_send', { op: 'prepare', chat: '@fixture_group', content: 'As myself' });
    expect((await confirm(own)).structured).toMatchObject({ state: 'verified' });
    // The account's default identity in this group is a channel: the preview promised the account.
    send(new Api.PeerChannel({ channelId: bigInt(777) }));
    const other = await agent.call('tg_send', { op: 'prepare', chat: '@fixture_group', content: 'As a channel' });
    expect((await confirm(other)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['sender'] });
  });
});

describe('access to previews and status', () => {
  it('needs the account grant, like confirmation does', async () => {
    gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 30_000, captionLengthMax: 1024 }));
    const first = await prepare('я'.repeat(9000), { format: 'plain' });
    expect(first.structured!.approval_id).toBeUndefined();
    const sent = await prepare('Sent before the revoke');
    await confirm(sent);
    gw.storage.accounts.revoke('agent', 'user_a');
    for (const call of [
      agent.call('tg_send', { op: 'preview', request_json: json({ intent_id: intentOf(first), page: 1 }) }),
      agent.call('tg_send', { op: 'status', request_json: json({ intent_id: intentOf(sent) }) }),
    ]) {
      const denied = await call;
      expect(denied.isError).toBe(true);
      expect(denied.text).toContain('Error: ACCESS_DENIED\nThis account is no longer granted to your profile.');
    }
    expect(sendStore().get(intentOf(first))!.approvalId).toBeNull();
  });

  it('a send-only private chat is not probed for a reply target', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'send');
    gw.tg.on('messages.SendMessage', req => deliver(req, new Api.PeerUser({ userId: bigInt(42) })));
    const reply = await agent.call('tg_send', { op: 'prepare', chat: '@ann_user', content: 'Answering', request_json: json({ verify: 'receipt_only', reply_to: 12345 }) });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Note: The reply target was not checked: this profile cannot read the chat.');
    expect(gw.tg.callsOf('messages.GetMessages')).toHaveLength(0);
    await confirm(reply);
    expect(gw.tg.last('messages.SendMessage').request.replyTo).toMatchObject({ replyToMsgId: 12345 });
    expect(gw.tg.callsOf('messages.GetMessages')).toHaveLength(0);
  });

  it('resumes a request to a send-only private chat without reading it, and says what was not checked', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'send');
    let refused = false;
    gw.tg.on('messages.SendMessage', req => {
      if (req.message === 'Two' && !refused) { refused = true; throw new GatewayError('FLOOD_WAIT', 'Too many requests.', { retryAfter: 5 }); }
      return deliver(req, new Api.PeerUser({ userId: bigInt(42) }));
    });
    const reply = await agent.call('tg_send', { op: 'prepare', chat: '@ann_user', request_json: json({ verify: 'receipt_only', parts: [{ text: 'One' }, { text: 'Two', reply_to: { part: 1 } }, { text: 'Three', reply_to: 12345 }] }) });
    expect(reply.isError, reply.text).toBe(false);
    expect((await confirm(reply)).structured).toMatchObject({ state: 'partial' });
    const rest = await agent.call('tg_send', { op: 'resume', request_json: json({ intent_id: reply.structured!.intent_id }) });
    expect(rest.isError, rest.text).toBe(false);
    // Neither the answered part nor the message of the chat is looked up, and the preview says so for both.
    expect(rest.text.split('The reply target was not checked: this profile cannot read the chat.')).toHaveLength(3);
    await confirm(rest);
    expect(gw.tg.callsOf('messages.GetMessages')).toHaveLength(0);
    expect(gw.tg.callsOf('messages.SendMessage').map(call => [call.request.message, call.request.replyTo?.replyToMsgId])).toEqual([['One', undefined], ['Two', 100], ['Two', 100], ['Three', 12345]]);
  });

  it('reads a setting passed as an argument as the key of request_json, and refuses one it does not know', async () => {
    const reply = await agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', content: 'x', silent: true, schedule: '2h' });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('silent');
    expect(reply.text).toContain('scheduled for');
    // Without op too: a setting written beside the plain text is never dropped, so a post meant for later is never prepared to go now.
    const plain = await agent.call('tg_send', { chat: '@fixture_channel', text: 'x', schedule: { in: '3h' } });
    expect(plain.isError, plain.text).toBe(false);
    expect(plain.text).toContain('scheduled for');
    expect(gw.services.writeGate.store.listApprovals('user_a', ['pending']).filter(a => a.kind === 'send')).toHaveLength(0);
    const unknown = await agent.call('tg_send', { chat: '@fixture_channel', text: 'x', later: '2h' });
    expect(unknown.text).toBe('Error: INVALID_ARGUMENT\nUnknown argument "later": tg_send takes chat, content, reply_to, request_json, op, account. Settings such as format, silent, quote or schedule are keys of request_json; op=capabilities lists them.');
    expect((await prepare('x', { schedule: { in: '1M' } })).text).toContain('schedule.in is a delay in lowercase units');
    expect((await prepare('x', { schedule: { at: START + 3_600_000 } })).text).toContain('schedule.at looks like milliseconds');
  });
});
