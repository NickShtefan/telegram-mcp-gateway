import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { rawChannel } from '../../__tests__/helpers/fakeTg.js';
import { GatewayError } from '../../core/errors.js';

/** The channel a preview names. */
const CHANNEL = 500;
const CHANNEL_KEY = '-1000000000500';
/** A channel that takes over the username of the first one between preview and confirmation. */
const OTHER = 600;
const OTHER_KEY = '-1000000000600';
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 11, 3, 12, 0, 0);

let gw: TestGateway;
let agent: TestClient;
let clock: number;
/** The username each channel holds in Telegram now. */
let names: Map<number, string | undefined>;
/** Published posts by channel and ID. */
let posts: Map<string, Api.Message>;
let nextId: number;

const json = (value: unknown) => JSON.stringify(value);
const channel = (id: number) => rawChannel(id, { username: names.get(id), title: id === CHANNEL ? 'Fixture Channel' : 'Other Channel' });
const sends = () => gw.tg.callsOf('messages.SendMessage');
/** The channel a send request went to. */
const target = (call: { request: any }) => Number(call.request.peer.channelId.toString());
const sendStore = () => gw.services.writeGate.sendStore;
const pendingSends = () => gw.services.writeGate.store.listApprovals('user_a', ['pending']).filter(approval => approval.kind === 'send_intent');

/** What Telegram stores for an accepted send request, in the channel the request names. `chats` come with the reply. */
function deliver(req: any, chats: unknown[] = []) {
  const channelId = target({ request: req });
  const id = nextId++;
  const message = new Api.Message({ id, peerId: new Api.PeerChannel({ channelId: bigInt(channelId) }), date: Math.floor(clock / 1000), message: req.message,
    entities: req.entities ?? [], out: true, post: true, silent: req.silent });
  posts.set(`${channelId}/${id}`, message);
  return { className: 'Updates', chats, users: [], updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId }, { className: 'UpdateNewChannelMessage', message }] };
}

beforeEach(async () => {
  clock = START;
  names = new Map([[CHANNEL, 'fixture_channel'], [OTHER, undefined]]);
  posts = new Map();
  nextId = 100;
  gw = makeTestGateway({ now: () => clock });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  gw.tg.on('contacts.ResolveUsername', (req: { username: string }) => {
    const holder = [...names].find(([, name]) => name === req.username)?.[0];
    if (holder === undefined) throw new GatewayError('CHAT_NOT_FOUND', 'Nothing found by this username.', { telegramCode: 'USERNAME_NOT_OCCUPIED' });
    return { peer: { className: 'PeerChannel', channelId: BigInt(holder) }, chats: [channel(holder)], users: [] };
  });
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('messages.SendMessage', req => deliver(req));
  gw.tg.on('channels.GetMessages', (req: { channel: { channelId: unknown }; id: Array<{ id: number }> }) => {
    const channelId = Number(String(req.channel.channelId));
    return { messages: req.id.flatMap(item => posts.get(`${channelId}/${item.id}`) ?? []), chats: [channel(channelId)], users: [] };
  });
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
  vi.restoreAllMocks();
});

const prepare = (content: string | undefined, request: Record<string, unknown> = {}) =>
  agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', ...(content !== undefined ? { content } : {}), request_json: json(request) });
const confirm = (reply: ToolReply) => agent.call('tg_confirm', { approval_id: reply.structured!.approval_id });
const intentOf = (reply: ToolReply) => String(reply.structured!.intent_id);
/** The username moves: the first channel gives it up, another takes it, and the gateway meets the new holder under that name. */
async function rebind(): Promise<void> {
  names.set(CHANNEL, undefined);
  names.set(OTHER, 'fixture_channel');
  await gw.tg.invoke('agent', new Api.contacts.ResolveUsername({ username: 'fixture_channel' }));
  expect(gw.storage.entities.getByUsername('agent', 'fixture_channel')!.peerKey).toBe(OTHER_KEY);
}

describe('a destination named by its username', () => {
  it('sends to the chat the preview showed when another chat takes its username before confirmation', async () => {
    const reply = await prepare('For the original channel');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain(`To: @fixture_channel (channel, ID ${CHANNEL_KEY}).`);
    await rebind();
    // A request prepared now goes to the new holder, and says so: it is a plan of its own, not the one waiting.
    const now = await prepare('For the original channel');
    expect(now.text).toContain(`To: @fixture_channel (channel, ID ${OTHER_KEY}).`);
    expect(intentOf(now)).not.toBe(intentOf(reply));
    const resolved = gw.tg.callsOf('contacts.ResolveUsername').length;

    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.structured).toMatchObject({ state: 'verified', message_id: 100 });
    // The approved chat is the one by its ID: the username is not looked up again, and the link does not name the new holder.
    expect(sends().map(target)).toEqual([CHANNEL]);
    expect(sends()[0]!.request.peer.accessHash.toString()).toBe(String(CHANNEL * 7 + 1));
    expect(gw.tg.callsOf('contacts.ResolveUsername')).toHaveLength(resolved);
    expect(done.text).toContain('Message 100 https://t.me/c/500/100 was read back');
    expect(posts.has(`${OTHER}/100`)).toBe(false);
    expect(sendStore().get(intentOf(reply))).toMatchObject({ state: 'verified', chatKey: CHANNEL_KEY });
  });

  it('sends to the chat the preview showed when its username moved in Telegram and the gateway has not met the new holder', async () => {
    const reply = await prepare('Nobody told the gateway');
    names.set(CHANNEL, undefined);
    names.set(OTHER, 'fixture_channel');
    const resolved = gw.tg.callsOf('contacts.ResolveUsername').length;
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', message_id: 100 });
    expect(sends().map(target)).toEqual([CHANNEL]);
    expect(gw.tg.callsOf('contacts.ResolveUsername')).toHaveLength(resolved);
    expect([...posts.keys()]).toEqual([`${CHANNEL}/100`]);
    // The read-back showed the chat without its old username: the link names the chat by its ID, not the username another chat holds now.
    expect(done.structured!.link).toBe('https://t.me/c/500/100');
    expect(sendStore().get(intentOf(reply))!.result).toMatchObject({ link: 'https://t.me/c/500/100' });
  });

  it('sends to the chat the preview showed when that chat is renamed before confirmation', async () => {
    const reply = await prepare('Before the rename');
    names.set(CHANNEL, 'renamed_channel');
    // A preparation looks the name up afresh, and the old name now finds nothing.
    expect((await prepare('After the rename')).text).toContain('Error: CHAT_NOT_FOUND');
    const resolved = gw.tg.callsOf('contacts.ResolveUsername').length;
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified' });
    expect(sends().map(target)).toEqual([CHANNEL]);
    expect(gw.tg.callsOf('contacts.ResolveUsername')).toHaveLength(resolved);
    expect(sendStore().get(intentOf(reply))).toMatchObject({ state: 'verified', chatKey: CHANNEL_KEY });
    // The read-back taught the cache the new name, and the link uses it.
    expect(gw.storage.entities.get('agent', CHANNEL_KEY)!.username).toBe('renamed_channel');
    expect(done.structured!.link).toBe('https://t.me/renamed_channel/100');
  });

  it('keeps sending the remaining parts to the approved chat when its username moves after the first part', async () => {
    const reply = await prepare(undefined, { parts: [{ text: 'One' }, { text: 'Two' }, { text: 'Three' }] });
    expect(reply.isError, reply.text).toBe(false);
    let first = true;
    gw.tg.on('messages.SendMessage', req => {
      if (!first) return deliver(req);
      first = false;
      names.set(CHANNEL, undefined);
      names.set(OTHER, 'fixture_channel');
      // The reply to the first part already names the new holder of the username.
      return deliver(req, [channel(OTHER)]);
    });
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified' });
    expect(gw.storage.entities.getByUsername('agent', 'fixture_channel')!.peerKey).toBe(OTHER_KEY);
    expect(sends().map(call => [target(call), call.request.message])).toEqual([[CHANNEL, 'One'], [CHANNEL, 'Two'], [CHANNEL, 'Three']]);
  });

  it('does not name the new holder of the username in a result that is not read back', async () => {
    const reply = await prepare('Receipt only', { verify: 'receipt_only' });
    await rebind();
    // The cache gave the name up for the approved chat when another chat was met under it.
    expect(gw.storage.entities.get('agent', CHANNEL_KEY)!.username).toBeNull();
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'acknowledged_unverified', message_id: 100 });
    expect(sends().map(target)).toEqual([CHANNEL]);
    expect(done.text).toContain('Telegram accepted message 100; read-back was not requested (receipt only).');
    expect(done.text).not.toContain('https://t.me/fixture_channel/');
  });
});

/** The body of one page: what stands between its markers. */
const shownText = (text: string) => /<<<([0-9a-f]{6})\n([\s\S]*)\n\1>>>/.exec(text)![2]!;
/** The next call a page asks for, exactly as it is written there. */
const nextCall = (text: string) => /Continue with tg_send op=preview request_json (\{[^\n]*?\})\. The approval_id is issued with the last page\./.exec(text)?.[1];
const approvalIn = (text: string) => /tg_confirm approval_id (ap_[0-9a-f]+)/.exec(text)?.[1];
const intentIn = (text: string) => /intent (in_[0-9a-f]{12})/.exec(text)![1]!;

/** The largest text one part may hold under the default limits: 4096 characters, many of them of four bytes, with blank lines and a line no page can hold. */
const partText = (part: number) => {
  const lines = Array.from({ length: 6 }, (_, line) => `Часть ${part}, строка ${line + 1}: ${'слово 😀 '.repeat(30)}конец.`).join('\n');
  const text = [...`${lines}\n\n\nДлинная строка ${part}: ${'буква😀'.repeat(600)}`].slice(0, 4095).join('');
  return `${text}!`;
};

describe('paged previews through the MCP tools', () => {
  it('reads the largest request page by page as a text-only client, and confirms it with the approval of the last page', async () => {
    const texts = Array.from({ length: 10 }, (_, index) => partText(index + 1));
    expect(texts.every(text => [...text].length === 4096)).toBe(true);
    const plain = await gw.client('user_a', ALL);
    const call = (name: string, args: Record<string, unknown>) => plain.call(name, args);
    const first = await call('tg_send', { op: 'prepare', chat: '@fixture_channel', request_json: json({ parts: texts.map(text => ({ text, format: 'plain' })) }) });
    expect(first.isError, first.text).toBe(false);
    expect(first.structured).toBeUndefined();
    const intent = intentIn(first.text);
    const pages = Number(/Page 1 of (\d+)\./.exec(first.text)![1]);
    expect(pages).toBeGreaterThan(6);
    expect(approvalIn(first.text)).toBeUndefined();
    const mark = /<<<([0-9a-f]{6})\n/.exec(first.text)![1]!;
    const before = gw.tg.calls.length;

    // A page asked for out of order, one that does not exist and a digest of another plan are refused, show nothing and issue nothing.
    for (const [request, refusal] of [
      [{ intent_id: intent, page: pages - 1 }, `Error: INVALID_ARGUMENT\nPages are issued in order. The next page of intent ${intent} is 1.`],
      [{ intent_id: intent, page: pages }, `Error: INVALID_ARGUMENT\nIntent ${intent} has ${pages} preview page(s), numbered from 0.`],
      [{ intent_id: intent, page: 1, digest: 'ffffffffffff' }, 'Error: EDIT_CONFLICT\nThis digest does not belong to the intent. Prepare the request again.'],
    ] as const) {
      const refused = await call('tg_send', { op: 'preview', request_json: json(request) });
      expect(refused.isError).toBe(true);
      expect(refused.text).toBe(refusal);
      expect(refused.structured).toBeUndefined();
    }
    expect(sendStore().get(intent)!.pagesIssued).toBe(1);
    expect(pendingSends()).toHaveLength(0);

    // Every page names the call for the next one; following it as written leads to the last page and its approval.
    const replies = [first];
    for (let next = nextCall(first.text); next !== undefined; next = nextCall(replies[replies.length - 1]!.text)) {
      expect(JSON.parse(next)).toEqual({ intent_id: intent, page: replies.length });
      const page = await call('tg_send', { op: 'preview', request_json: next });
      expect(page.isError, page.text).toBe(false);
      expect(page.structured).toBeUndefined();
      expect(page.text).toMatch(new RegExp(`^Preview of intent ${intent}, page ${replies.length + 1} of ${pages}\\.`));
      replies.push(page);
    }
    expect(replies).toHaveLength(pages);
    for (const reply of replies) expect(Buffer.byteLength(reply.text)).toBeLessThan(13 * 1024);
    const approval = approvalIn(replies[pages - 1]!.text)!;
    expect(approval).toMatch(/^ap_/);
    expect(replies.slice(0, -1).every(reply => approvalIn(reply.text) === undefined)).toBe(true);

    // The pages together are the whole request, every character of it, under the lines the gateway writes.
    let shown = '';
    for (const reply of replies) {
      shown += shownText(reply.text);
      if (reply.text.includes('The text continues on the next page, starting on a new line.')) shown += '\n';
    }
    expect(shown).toBe(texts.map((text, index) => `--- ${mark} part ${index + 1}: link preview off; text of 4096 characters, no formatting ---\n${text}`).join('\n'));

    // An issued page reads the same again, and the last one gives the same approval: nothing new is issued.
    for (const index of [0, 3, pages - 1]) {
      const again = await call('tg_send', { op: 'preview', request_json: json({ intent_id: intent, page: index }) });
      expect(again.text).toBe(replies[index]!.text);
    }
    expect(pendingSends().map(item => item.id)).toEqual([approval]);
    // Reading pages is local: Telegram was not asked anything.
    expect(gw.tg.calls.length).toBe(before);

    const done = await call('tg_confirm', { approval_id: approval });
    expect(done.isError, done.text).toBe(false);
    expect(done.structured).toBeUndefined();
    expect(done.text).toContain(`Done: intent ${intent}`);
    expect(done.text).toContain('verified. All 10 parts were read back and match the approved plan');
    expect(sends().map(item => [target(item), item.request.message])).toEqual(texts.map(text => [CHANNEL, text]));
    await plain.close();
  });

  it('gives no page of an intent of another profile, also one on an account both profiles hold, and none once the account is taken back', async () => {
    gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 30_000, captionLengthMax: 1024 }));
    const secret = `Private plan ${'я'.repeat(9000)}`;
    const shared = await prepare(secret, { format: 'plain' });
    expect(shared.structured!.pages).toBeGreaterThan(1);
    const own = await agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', account: 'user_a', content: secret, request_json: json({ format: 'plain' }) });
    expect(own.isError, own.text).toBe(false);
    const before = gw.tg.calls.length;

    const other = await gw.client('user_b', ALL);
    const missing = (await other.call('tg_send', { op: 'preview', request_json: json({ intent_id: 'in_000000000000', page: 0 }) })).text;
    expect(missing).toBe('Error: NOT_FOUND\nIntent "in_000000000000" not found.');
    for (const reply of [shared, own]) {
      for (const args of [{ page: 0 }, { page: 1 }, {}, { page: 0, digest: String(reply.structured!.digest) }]) {
        for (const account of [undefined, 'agent']) {
          const refused = await other.call('tg_send', { op: 'preview', ...(account ? { account } : {}), request_json: json({ intent_id: intentOf(reply), ...args }) });
          expect(refused.isError).toBe(true);
          // Exactly what an intent that does not exist gets: nothing says that it exists.
          expect(refused.text).toBe(missing.replace('in_000000000000', intentOf(reply)));
        }
      }
    }
    await other.close();
    // None of it moved the pages on for the profile that prepared them.
    expect(sendStore().get(intentOf(shared))!.pagesIssued).toBe(1);
    expect(sendStore().get(intentOf(own))!.pagesIssued).toBe(1);

    // The profile that prepared it gets no page once the account is no longer granted to it.
    gw.storage.accounts.revoke('agent', 'user_a');
    for (const page of [0, 1]) {
      const denied = await agent.call('tg_send', { op: 'preview', request_json: json({ intent_id: intentOf(shared), page }) });
      expect(denied.isError).toBe(true);
      expect(denied.text).toBe('Error: ACCESS_DENIED\nThis account is no longer granted to your profile.');
    }
    expect(sendStore().get(intentOf(shared))!.pagesIssued).toBe(1);
    expect(gw.tg.calls.length).toBe(before);
  });

  it('answers a page after the approval expired with the expiry alone, and issues no new approval', async () => {
    gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 30_000, captionLengthMax: 1024 }));
    const secret = `Expiring plan ${'я'.repeat(9000)}`;
    const first = await prepare(secret, { format: 'plain' });
    const last = await agent.call('tg_send', { op: 'preview', request_json: json({ intent_id: intentOf(first), page: 1 }) });
    expect(last.structured).toMatchObject({ page: 1, pages: 2, all_pages_issued: true });
    const approval = String(last.structured!.approval_id);
    // A second plan whose last page was never asked for, and so has no approval.
    const unfinished = await prepare(`Never finished ${'ж'.repeat(9000)}`, { format: 'plain' });
    expect(unfinished.structured!.approval_id).toBeUndefined();
    const before = gw.tg.calls.length;

    clock += 31 * 60_000;
    for (const [reply, page] of [[first, 0], [first, 1], [unfinished, 0], [unfinished, 1]] as const) {
      const late = await agent.call('tg_send', { op: 'preview', request_json: json({ intent_id: intentOf(reply), page }) });
      expect(late.isError).toBe(true);
      expect(late.text).toBe(`Error: LIMIT_REACHED\nIntent ${intentOf(reply)} expired before confirmation. Nothing was sent: prepare it again.`);
      expect(late.structured).toBeUndefined();
    }
    expect(sendStore().get(intentOf(unfinished))).toMatchObject({ state: 'expired', approvalId: null, pagesIssued: 1 });
    // The only approval is the one the last page gave before it lapsed.
    expect(pendingSends().map(item => item.id)).toEqual([approval]);
    const refused = await agent.call('tg_confirm', { approval_id: approval });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('has expired');
    expect(gw.tg.calls.length).toBe(before);
    expect(sends()).toHaveLength(0);
  });
});
