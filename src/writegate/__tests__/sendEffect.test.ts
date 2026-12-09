import { createHash, randomBytes } from 'node:crypto';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rawChannel, rawUser } from '../../__tests__/helpers/fakeTg.js';
import { png } from '../../__tests__/helpers/mediaFiles.js';
import { storedSpecial } from '../../__tests__/helpers/specialMedia.js';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { GatewayError } from '../../core/errors.js';
import { writePrivateMode } from '../../policy/scopes.js';
import { formatMessage } from '../../mcp/format.js';
import { createEnvelope } from '../../policy/envelope.js';
import { normalizeMessage } from '../../services/messages.js';
import { parsePrepareRequest } from '../../services/sendPayload.js';
import { sniffMedia } from '../../services/mediaSniff.js';

const CHANNEL = 500;
const ANN = 42;
const BOT = 77;
const SELF = 1001;
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 11, 2, 12, 0, 0);
const HASH = 1839683073;
/** A part of the list Telegram gave on 2026-12-09: the free effects first for their emoji, then the ones that need Premium. */
const EFFECTS = [
  { id: '5107584321108051014', emoji: '👍', premium: false },
  { id: '5104858069142078462', emoji: '👎', premium: false },
  { id: '5159385139981059251', emoji: '❤', premium: false },
  { id: '5046509860389126442', emoji: '🎉', premium: false },
  { id: '5000000000000000001', emoji: '👍', premium: true },
  { id: '5170169077011841524', emoji: '🥰', premium: true },
];
const THUMBS = EFFECTS[0]!;
const PARTY = EFFECTS[3]!;
const LOVE = EFFECTS[5]!;

let gw: TestGateway;
let agent: TestClient;
let clock: number;
let posts: Map<number, Api.Message>;
let queue: Map<number, Api.Message>;
let nextId: number;
let premium: boolean;
/** Whether Telegram keeps the effect it was asked for. */
let keepsEffect: boolean;
/** A refusal Telegram gives the next send, by its code. */
let refusal: string | undefined;
let draft: Api.TypeDraftMessage | undefined;
/** Parts of uploaded files by Telegram file ID, and what Telegram stored for each uploaded file by the ID it gave it. */
let uploaded: Map<string, Buffer[]>;
let stored: Map<string, Api.MessageMediaPhoto>;

const channel = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel' });
const channelPeer = () => new Api.PeerChannel({ channelId: bigInt(CHANNEL) });
const json = (value: unknown) => JSON.stringify(value);
/** The effect a stored message carries: the typings of teleproto do not name the field. */
const effectOfPost = (id: number): unknown => (posts.get(id) as { effect?: unknown } | undefined)?.effect;
const callsOf = (name: string) => gw.tg.calls.filter(call => call.className === name);
const requests = (name: string) => callsOf(name).map(call => call.request as any);
const reply = (...updates: unknown[]) => ({ className: 'Updates', chats: [], users: [], updates });
const peerOf = (input: any): Api.TypePeer => (input.className === 'InputPeerChannel' ? channelPeer() : new Api.PeerUser({ userId: bigInt(input.userId ?? SELF) }));

beforeEach(async () => {
  clock = START;
  posts = new Map([41, 42].map(id => [id, new Api.Message({ id, peerId: channelPeer(), date: 1, message: `Post ${id}`, entities: [], out: true, post: true })]));
  queue = new Map();
  nextId = 900;
  premium = false;
  keepsEffect = true;
  refusal = undefined;
  draft = undefined;
  uploaded = new Map();
  stored = new Map();
  gw = makeTestGateway({ now: () => clock });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
  gw.tg.on('contacts.ResolveUsername', (req: { username: string }) => (req.username === 'ann_user'
    ? { peer: { className: 'PeerUser', userId: BigInt(ANN) }, chats: [], users: [rawUser(ANN, { username: 'ann_user', firstName: 'Ann' })] }
    : req.username === 'helper_bot' ? { peer: { className: 'PeerUser', userId: BigInt(BOT) }, chats: [], users: [rawUser(BOT, { username: 'helper_bot', bot: true })] }
      : { peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [channel()], users: [] }));
  gw.tg.on('channels.GetChannels', () => ({ chats: [channel()] }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject', value: [] } }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(SELF), premium }]);
  gw.tg.on('users.GetFullUser', () => ({ fullUser: { className: 'UserFull', id: bigInt(ANN) }, chats: [], users: [rawUser(ANN, { username: 'ann_user' })] }));
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('messages.GetAvailableEffects', (req: { hash: number }) => (req.hash === HASH ? { className: 'messages.AvailableEffectsNotModified' } : {
    className: 'messages.AvailableEffects', hash: HASH, documents: [],
    effects: EFFECTS.map(effect => new Api.AvailableEffect({ id: bigInt(effect.id), emoticon: effect.emoji, premiumRequired: effect.premium || undefined, effectStickerId: bigInt(1) })),
  }));
  gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(item => (posts.has(item.id) ? [posts.get(item.id)!] : [])), chats: [channel()], users: [] }));
  gw.tg.on('messages.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(item => (posts.has(item.id) ? [posts.get(item.id)!] : [])), chats: [], users: [rawUser(ANN, { username: 'ann_user' })] }));
  gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => ({ messages: req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : [])), chats: [], users: [] }));
  const made = (req: any, randomId: unknown, extra: Record<string, unknown>) => {
    if (refusal) throw new GatewayError('TELEGRAM_ERROR', `Telegram error: ${refusal}`, { telegramCode: refusal });
    const message = new Api.Message({ id: req.scheduleDate ? nextId++ - 800 : nextId++, peerId: peerOf(req.peer ?? req.toPeer), date: req.scheduleDate ?? clock / 1000, message: req.message ?? '',
      entities: req.entities ?? [], out: true, silent: req.silent, ...(keepsEffect && req.effect ? { effect: req.effect } : {}), ...extra });
    (req.scheduleDate ? queue : posts).set(message.id, message);
    return [{ className: 'UpdateMessageID', id: message.id, randomId }, { className: req.scheduleDate ? 'UpdateNewScheduledMessage' : 'UpdateNewMessage', message }];
  };
  // A rich message of text blocks comes back with the blocks it was sent with.
  gw.tg.on('messages.SendMessage', (req: any) => reply(...made(req, req.randomId, req.richMessage ? { richMessage: new Api.RichMessage({ rtl: req.richMessage.rtl, blocks: req.richMessage.blocks, photos: [], documents: [] }) } : {})));
  // A photo comes back as Telegram stores it; a poll, a dice and the other kinds as the helper of the fixtures stores them.
  gw.tg.on('messages.SendMedia', async (req: any) => reply(...made(req, req.randomId, { media: req.media.className === 'InputMediaUploadedPhoto' ? await keep(req.media)
    : storedSpecial(req.media, clock / 1000) })));
  gw.tg.on('messages.ForwardMessages', (req: any) => reply(...req.id.flatMap((id: number, index: number) => made({ ...req, message: posts.get(id)!.message }, req.randomId[index],
    // A forward keeps the effect of its source when the request names none.
    { fwdFrom: new Api.MessageFwdHeader({ date: 1, fromId: channelPeer(), channelPost: id }), ...(req.effect ? {} : effectOfPost(id) ? { effect: effectOfPost(id) } : {}) }))));
  const savePart = (req: { fileId: { toString(): string }; filePart: number; bytes: Buffer }) => {
    const parts = uploaded.get(req.fileId.toString()) ?? [];
    parts[req.filePart] = Buffer.from(req.bytes);
    uploaded.set(req.fileId.toString(), parts);
    return true;
  };
  gw.tg.on('upload.SaveFilePart', savePart);
  gw.tg.on('upload.SaveBigFilePart', savePart);
  gw.tg.on('messages.UploadMedia', (req: any) => keep(req.media));
  // An album: one message per item, sharing a group, each with the effect Telegram keeps.
  gw.tg.on('messages.SendMultiMedia', (req: any) => {
    const group = bigInt(777000 + nextId);
    return reply(...req.multiMedia.flatMap((single: any) => made({ ...req, message: single.message, entities: single.entities }, single.randomId,
      { media: new Api.MessageMediaPhoto({ photo: stored.get(single.media.id.id.toString())!.photo }), groupedId: group })));
  });
  gw.tg.on('messages.GetPeerDialogs', () => ({ dialogs: [{ className: 'Dialog', peer: new Api.PeerUser({ userId: bigInt(ANN) }), ...(draft ? { draft } : {}) }], messages: [], chats: [], users: [rawUser(ANN, { username: 'ann_user' })] }));
  gw.tg.on('messages.SaveDraft', (req: any) => {
    draft = req.message === '' ? new Api.DraftMessageEmpty({}) : new Api.DraftMessage({ message: req.message, date: clock / 1000, entities: req.entities, noWebpage: req.noWebpage,
      ...(keepsEffect && req.effect ? { effect: req.effect } : {}) });
    return true;
  });
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
  vi.restoreAllMocks();
});

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
/** A staged picture, different in its bytes from every other. */
async function photo(name: string): Promise<string> {
  const data = Buffer.concat([png(800, 600), randomBytes(600)]);
  const assets = gw.services.writeGate.assets;
  const id = (await assets.begin('user_a', 'agent', { filename: name, bytes: data.length, sha256: sha(data) })).record.id;
  for (let offset = 0; offset < data.length; offset += assets.policy.chunkBytes) await assets.append('user_a', id, offset, data.subarray(offset, offset + assets.policy.chunkBytes));
  await assets.finalize('user_a', id);
  return id;
}

/** What Telegram keeps for an uploaded photo: the picture at half its size. */
async function keep(media: any): Promise<Api.MessageMediaPhoto> {
  const bytes = Buffer.concat(uploaded.get(media.file.id.toString()) ?? []);
  const { width = 100, height = 100 } = await sniffMedia(async (offset, length) => bytes.subarray(offset, offset + length), bytes.length);
  const id = bigInt(9000 + stored.size);
  const kept = new Api.MessageMediaPhoto({ photo: new Api.Photo({ id, accessHash: bigInt(7), fileReference: Buffer.from('ref'), date: 1, dcId: 2,
    sizes: [new Api.PhotoSize({ type: 'x', w: Math.round(width / 2), h: Math.round(height / 2), size: 100 })] }) });
  stored.set(id.toString(), kept);
  return kept;
}

const prepare = (content: string | undefined, request: Record<string, unknown>, chat = '@ann_user') =>
  agent.call('tg_send', { op: 'prepare', chat, ...(content === undefined ? {} : { content }), request_json: json(request) });
const confirm = (shown: ToolReply) => agent.call('tg_confirm', { approval_id: shown.structured!.approval_id });
const effectOf = (request: any) => (request.effect === undefined ? undefined : String(request.effect));

describe('a message effect', () => {
  it('names an effect by its emoji in a private chat, shows it, sends it and reads it back', async () => {
    const shown = await prepare('Happy birthday!', { effect: '🎉' });
    expect(shown.isError, shown.text).toBe(false);
    expect(shown.text).toContain(`Options: link preview off; message effect 🎉 (ID ${PARTY.id}), played when the message is opened.`);
    expect(requests('messages.SendMessage')).toHaveLength(0);
    const done = await confirm(shown);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    expect(requests('messages.SendMessage').map(effectOf)).toEqual([PARTY.id]);
    // The list is kept with its hash: Telegram is asked whether it changed, and says it did not.
    await prepare('Again', { effect: '👍' });
    expect(requests('messages.GetAvailableEffects').map(request => request.hash)).toEqual([0, HASH]);
  });

  it('reads an emoji without its variation selector, prefers the free effect of an emoji, and takes an ID as it is', async () => {
    const heart = await prepare('Love', { effect: '❤️' });
    expect(heart.text).toContain(`message effect ❤ (ID ${EFFECTS[2]!.id})`);
    // Two effects share 👍: the one without Premium is chosen, also for an account with Premium.
    premium = true;
    const thumbs = await prepare('Yes', { effect: '👍' });
    expect(thumbs.text).toContain(`message effect 👍 (ID ${THUMBS.id})`);
    const byId = await prepare('Yes', { effect: '5000000000000000001' });
    expect(byId.text, byId.text).toContain('message effect 👍 (ID 5000000000000000001, needs Premium)');
    // One effect written two ways is one request: the second preparation returns the first.
    const again = await prepare('Love', { effect: '❤' });
    expect(again.structured!.intent_id).toBe(heart.structured!.intent_id);
  });

  it('refuses what is no effect before approval, with the emoji that have one', async () => {
    const word = await prepare('Hi', { effect: 'confetti' });
    expect(word.isError).toBe(true);
    expect(word.text).toContain('Telegram has no effect for "confetti". An effect is named by one emoji, without a skin tone. Without Premium: 👍 👎 ❤ 🎉. 1 more needs Premium, for example 🥰.');
    const id = await prepare('Hi', { effect: '123' });
    expect(id.text).toContain('Telegram lists no effect with ID 123 now.');
    const number = await prepare('Hi', { effect: 5 });
    expect(number.text).toContain('an emoji such as "🎉", or the ID of an effect as a string of digits');
    expect(requests('messages.SendMessage')).toHaveLength(0);
  });

  it('plays only in a private chat: a channel is refused before the list is read, a bot and Saved Messages take one', async () => {
    const refused = await prepare('Hi', { effect: '🎉' }, '@fixture_channel');
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Telegram plays a message effect only in a private chat: with a person, a bot or Saved Messages, not in a group or channel (EFFECT_CHAT_INVALID). Omit "effect".');
    expect(requests('messages.GetAvailableEffects')).toHaveLength(0);
    const bot = await prepare('/start', { effect: '🎉' }, '@helper_bot');
    expect(bot.isError, bot.text).toBe(false);
  });

  it('needs Premium for an effect that needs it, at preparation and again at confirmation', async () => {
    const without = await prepare('Hi', { effect: '🥰' });
    expect(without.isError).toBe(true);
    expect(without.text).toContain(`Effect 🥰 (ID ${LOVE.id}) is sent only from an account with Telegram Premium, and this one has none. Choose an effect that needs no Premium, or omit "effect".`);
    premium = true;
    const shown = await prepare('Hi', { effect: '🥰' });
    expect(shown.isError, shown.text).toBe(false);
    premium = false;
    const done = await confirm(shown);
    expect(done.isError).toBe(true);
    expect(done.text).toContain('and this one has none now');
    expect(requests('messages.SendMessage')).toHaveLength(0);
  });

  it('reports an effect Telegram dropped as a difference, and explains a refusal of Telegram', async () => {
    keepsEffect = false;
    const dropped = await confirm(await prepare('Hi', { effect: '🎉' }));
    expect(dropped.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['effect'] });
    keepsEffect = true;
    refusal = 'EFFECT_ID_INVALID';
    const refused = await confirm(await prepare('Hi again', { effect: '🎉' }));
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(`Telegram no longer lists effect ${PARTY.id}.`);
  });

  it('goes with a dice, a scheduled message and a forward of one message, not of two', async () => {
    const dice = await confirm(await prepare(undefined, { dice: '🎲', effect: '🎉' }));
    expect(dice.structured, dice.text).toMatchObject({ state: 'verified' });
    expect(requests('messages.SendMedia').map(effectOf)).toEqual([PARTY.id]);
    const later = await confirm(await prepare('Later', { effect: '👍', schedule: '2h' }));
    expect(later.structured, later.text).toMatchObject({ state: 'scheduled_verified' });
    const one = await confirm(await prepare(undefined, { forward: { from: '@fixture_channel', ids: [41] }, effect: '👍' }));
    expect(one.structured, one.text).toMatchObject({ state: 'verified' });
    expect(requests('messages.ForwardMessages').map(effectOf)).toEqual([THUMBS.id]);
    const two = await prepare(undefined, { forward: { from: '@fixture_channel', ids: [41, 42] }, effect: '👍' });
    expect(two.isError).toBe(true);
    expect(two.text).toContain('Telegram plays an effect on a forward of one message only, and drops it from a forward of 2.');
  });

  it('is kept with a draft and compared when the draft is read back; a draft that is removed takes none', async () => {
    const shown = await prepare('Draft with a party', { draft: true, effect: '🎉' });
    expect(shown.isError, shown.text).toBe(false);
    expect(shown.text).toContain(`Options: link preview off; message effect 🎉 (ID ${PARTY.id}), played when the message is opened, kept with the draft.`);
    const done = await confirm(shown);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    expect(requests('messages.SaveDraft').map(effectOf)).toEqual([PARTY.id]);
    keepsEffect = false;
    const lost = await confirm(await prepare('Another draft', { draft: true, effect: '🎉' }));
    expect(lost.structured).toMatchObject({ differences: ['effect'] });
    const removed = await prepare('', { draft: true, effect: '🎉' });
    expect(removed.text).toContain('A draft that is removed takes no effect.');
  });

  it('is refused in a request of several parts', () => {
    expect(() => parsePrepareRequest(json({ effect: '🎉', parts: [{ text: 'a' }, { text: 'b' }] }))).toThrow('request_json.effect: an effect plays on one message, and a request of several parts takes none.');
    expect(() => parsePrepareRequest(json({ parts: [{ text: 'a', effect: '🎉' }, { text: 'b' }] }))).toThrow('request_json.parts.0.effect: an effect plays on one message');
  });

  it('is shown in a reading by the ID tg_send takes', () => {
    const read = normalizeMessage(new Api.Message({ id: 5, peerId: new Api.PeerUser({ userId: bigInt(ANN) }), date: 1, message: 'Hi', ...({ effect: bigInt(PARTY.id) } as object) }), { users: new Map(), chats: new Map() });
    expect(read?.effect).toBe(PARTY.id);
    expect(formatMessage(read!, { mode: 'full', envelope: createEnvelope('abcd1234') })).toContain(`| effect ${PARTY.id}`);
    const plain = normalizeMessage(new Api.Message({ id: 6, peerId: new Api.PeerUser({ userId: bigInt(ANN) }), date: 1, message: 'Hi' }), { users: new Map(), chats: new Map() });
    expect(plain).not.toHaveProperty('effect');
  });
});

describe('an effect on each kind and its read-back', () => {
  it('goes with a photo, every item of an album and a poll, and the read-back compares it on each', async () => {
    const one = await confirm(await prepare('A photo', { media: await photo('one.png'), effect: '🎉' }));
    expect(one.structured, one.text).toMatchObject({ state: 'verified', differences: [] });
    const album = await prepare('Two photos', { album: [await photo('a.png'), await photo('b.png')], effect: '❤' });
    expect(album.text).toContain(`message effect ❤ (ID ${EFFECTS[2]!.id})`);
    const both = await confirm(album);
    expect(both.structured, both.text).toMatchObject({ state: 'verified', differences: [] });
    expect(requests('messages.SendMultiMedia').map(effectOf)).toEqual([EFFECTS[2]!.id]);
    const poll = await confirm(await prepare('Which day?', { poll: { answers: ['Monday', 'Friday'] }, effect: '👍' }));
    expect(poll.structured, poll.text).toMatchObject({ state: 'verified', differences: [] });
    expect(requests('messages.SendMedia').map(effectOf)).toEqual([PARTY.id, THUMBS.id]);
    // An album item Telegram keeps without the effect is named.
    keepsEffect = false;
    const lost = await confirm(await prepare('Two more', { album: [await photo('c.png'), await photo('d.png')], effect: '❤' }));
    expect(lost.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['item 1: effect', 'item 2: effect'] });
  });

  it('goes with a rich message and with a draft that answers a message', async () => {
    premium = true;
    const rich = await prepare('# Party\n\nSee you **tonight**.', { kind: 'rich', effect: '🎉' });
    expect(rich.isError, rich.text).toBe(false);
    expect(rich.text).toContain(`message effect 🎉 (ID ${PARTY.id})`);
    const richDone = await confirm(rich);
    expect(richDone.structured, richDone.text).toMatchObject({ state: 'verified', differences: [] });
    expect(requests('messages.SendMessage').map(request => [request.richMessage?.className, effectOf(request)])).toEqual([['InputRichMessage', PARTY.id]]);
    gw.tg.on('messages.SaveDraft', (req: any) => {
      draft = new Api.DraftMessage({ message: req.message, date: clock / 1000, entities: req.entities, noWebpage: req.noWebpage,
        replyTo: new Api.InputReplyToMessage({ replyToMsgId: req.replyTo.replyToMsgId }), ...(req.effect ? { effect: req.effect } : {}) });
      return true;
    });
    posts.set(43, new Api.Message({ id: 43, peerId: new Api.PeerUser({ userId: bigInt(ANN) }), date: 1, message: 'Are you coming?', entities: [] }));
    const answer = await confirm(await prepare('Yes!', { draft: true, reply_to: 43, effect: '👍' }));
    expect(answer.structured, answer.text).toMatchObject({ state: 'verified', differences: [] });
    expect(requests('messages.SaveDraft').map(request => [request.replyTo?.replyToMsgId, effectOf(request)])).toEqual([[43, THUMBS.id]]);
  });

  it('leaves the effect a forward carries from its source alone when the request names none', async () => {
    posts.set(44, new Api.Message({ id: 44, peerId: channelPeer(), date: 1, message: 'Post 44', entities: [], out: true, post: true, ...({ effect: bigInt(PARTY.id) } as object) }));
    const done = await confirm(await prepare(undefined, { forward: { from: '@fixture_channel', ids: [44] } }));
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    expect(String(effectOfPost(Math.max(...posts.keys())))).toBe(PARTY.id);
  });

  it('keeps one list of effects per account and Telegram user, and asks for the whole list when Telegram has none to compare', async () => {
    const send = gw.services.writeGate.send;
    // The user logged in under the alias is the one each call names.
    let user = '1001';
    vi.spyOn(gw.tg, 'whoami').mockImplementation(async () => ({ tgUserId: user, username: 'agent_acc', displayName: 'Test Account' }));
    await send.effects({ account: 'agent', telegram_user_id: '1001' });
    await send.effects({ account: 'agent', telegram_user_id: '1001' });
    // Another Telegram user logged in under the same alias has a list of its own.
    user = '2002';
    await send.effects({ account: 'agent', telegram_user_id: '2002' });
    expect(requests('messages.GetAvailableEffects').map(request => request.hash)).toEqual([0, HASH, 0]);
    // Telegram answers "not modified" to a hash the gateway keeps no list for: the whole list is asked for.
    let first = true;
    gw.tg.on('messages.GetAvailableEffects', (req: { hash: number }) => {
      if (first) { first = false; return { className: 'messages.AvailableEffectsNotModified' }; }
      return { className: 'messages.AvailableEffects', hash: HASH, documents: [], effects: [new Api.AvailableEffect({ id: bigInt(PARTY.id), emoticon: '🎉', effectStickerId: bigInt(1) })], ...({ asked: req.hash } as object) };
    });
    user = '3003';
    expect((await send.effects({ account: 'agent', telegram_user_id: '3003' })).map(effect => effect.id)).toEqual([PARTY.id]);
  });

  it('reads the text presentation selector and a negative ID, and explains Premium asked for an effect that had none', async () => {
    const text = await prepare('Love', { effect: '❤\uFE0E' });
    expect(text.text).toContain(`message effect ❤ (ID ${EFFECTS[2]!.id})`);
    const negative = await prepare('Hi', { effect: '-5' });
    expect(negative.text).toContain('Telegram lists no effect with ID -5 now.');
    refusal = 'PREMIUM_ACCOUNT_REQUIRED';
    const asked = await confirm(await prepare('Hi', { effect: '🎉' }));
    expect(asked.isError).toBe(true);
    expect(asked.text).toContain('Telegram asks for Premium: effect 🎉 may need it now.');
  });
});

