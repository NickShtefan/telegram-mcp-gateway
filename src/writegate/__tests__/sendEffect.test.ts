import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rawChannel, rawUser } from '../../__tests__/helpers/fakeTg.js';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { GatewayError } from '../../core/errors.js';
import { writePrivateMode } from '../../policy/scopes.js';
import { formatMessage } from '../../mcp/format.js';
import { createEnvelope } from '../../policy/envelope.js';
import { normalizeMessage } from '../../services/messages.js';
import { parsePrepareRequest } from '../../services/sendPayload.js';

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

const channel = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel' });
const channelPeer = () => new Api.PeerChannel({ channelId: bigInt(CHANNEL) });
const json = (value: unknown) => JSON.stringify(value);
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
  gw.tg.on('messages.SendMessage', (req: any) => reply(...made(req, req.randomId, {})));
  gw.tg.on('messages.SendMedia', (req: any) => reply(...made(req, req.randomId, { media: new Api.MessageMediaDice({ value: 4, emoticon: req.media.emoticon }) })));
  gw.tg.on('messages.ForwardMessages', (req: any) => reply(...req.id.flatMap((id: number, index: number) => made({ ...req, message: posts.get(id)!.message }, req.randomId[index],
    { fwdFrom: new Api.MessageFwdHeader({ date: 1, fromId: channelPeer(), channelPost: id }) }))));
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
    expect(word.text).toContain('Telegram has no effect for "confetti". An effect is named by one emoji. Without Premium: 👍 👎 ❤ 🎉. With Premium also: 🥰.');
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
