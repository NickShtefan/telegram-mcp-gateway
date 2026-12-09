import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rawChannel, rawUser } from '../../__tests__/helpers/fakeTg.js';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { storedSpecial } from '../../__tests__/helpers/specialMedia.js';
import { GatewayError } from '../../core/errors.js';
import { writePrivateMode } from '../../policy/scopes.js';

const CHANNEL = 500;
const GROUP = 600;
const BASIC = 700;
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 10, 30, 12, 0, 0);
const DIE = String.fromCodePoint(0x1f3b2);
const DART = String.fromCodePoint(0x1f3af);
const BALL = String.fromCodePoint(0x26bd);
/** The selector that asks for the emoji form of a character; some dice are written with it and some without. */
const EMOJI_FORM = String.fromCharCode(0xfe0f);
const ZERO_WIDTH = String.fromCharCode(0x200b);
const OVERRIDE = String.fromCharCode(0x202e);

let gw: TestGateway;
let agent: TestClient;
let clock: number;
let posts: Map<number, Api.Message>;
let queue: Map<number, Api.Message>;
let nextId: number;
let config: Array<{ key: string; value: unknown }>;
let dice: string[];
/** What Telegram says about the group for this account: nothing means an ordinary member of a group that allows polls. */
let groupRights: Record<string, unknown>;

const channel = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel' });
const group = () => rawChannel(GROUP, { username: 'fixture_group', title: 'Fixture Group', megagroup: true, broadcast: false });
const json = (value: unknown) => JSON.stringify(value);
const callsOf = (prefix: string) => gw.tg.calls.filter(c => c.className.startsWith(prefix));
const sendStore = () => gw.services.writeGate.sendStore;

/** What Telegram stores for the media of a special message; the double is shared with the fixture of the client scenarios. */
function stored(media: { className: string }): Api.TypeMessageMedia {
  const result = storedSpecial(media, Math.floor(clock / 1000));
  if (!result) throw new Error('unexpected media ' + media.className);
  return result;
}

function deliver(req: any, change: (message: Api.Message) => void = () => undefined) {
  const id = nextId++;
  const scheduled = req.scheduleDate !== undefined;
  const peer = req.peer.className === 'InputPeerUser' ? new Api.PeerUser({ userId: req.peer.userId })
    : req.peer.className === 'InputPeerSelf' ? new Api.PeerUser({ userId: bigInt(1001) })
      : req.peer.className === 'InputPeerChat' ? new Api.PeerChat({ chatId: req.peer.chatId }) : new Api.PeerChannel({ channelId: req.peer.channelId });
  const broadcast = peer.className === 'PeerChannel' && peer.channelId.toString() === String(CHANNEL);
  const message = new Api.Message({ id, peerId: peer, date: scheduled ? req.scheduleDate : Math.floor(clock / 1000), message: req.message, entities: req.entities, out: true, post: broadcast, silent: req.silent,
    media: stored(req.media), ...(broadcast ? {} : { fromId: new Api.PeerUser({ userId: bigInt(1001) }) }) });
  change(message);
  (scheduled ? queue : posts).set(id, message);
  return { className: 'Updates', chats: [], users: [], updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId },
    { className: scheduled ? 'UpdateNewScheduledMessage' : broadcast ? 'UpdateNewChannelMessage' : 'UpdateNewMessage', message }] };
}

beforeEach(async () => {
  clock = START;
  posts = new Map();
  queue = new Map();
  nextId = 100;
  config = [{ key: 'poll_answers_max', value: 12 }, { key: 'poll_close_period_max', value: 2_628_000 }, { key: 'poll_countries_max', value: 12 }];
  dice = [DIE, DART];
  groupRights = {};
  gw = makeTestGateway({ now: () => clock });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  const chats: Record<string, () => unknown> = {
    // The reply also carries a basic group, which has no username: the gateway knows it from then on by its numeric ID.
    fixture_channel: () => ({ peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [channel(), { className: 'Chat', id: BigInt(BASIC), title: 'Basic Group' }], users: [] }),
    fixture_group: () => ({ peer: { className: 'PeerChannel', channelId: BigInt(GROUP) }, chats: [group()], users: [] }),
    ann_user: () => ({ peer: { className: 'PeerUser', userId: 42n }, chats: [], users: [rawUser(42, { username: 'ann_user', firstName: 'Ann' })] }),
    some_bot: () => ({ peer: { className: 'PeerUser', userId: 43n }, chats: [], users: [rawUser(43, { username: 'some_bot', firstName: 'Bot', bot: true })] }),
  };
  gw.tg.on('contacts.ResolveUsername', (req: { username: string }) => chats[req.username]!());
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject', value: [
    ...config.map(e => ({ key: e.key, value: { className: 'JsonNumber', value: e.value } })),
    { key: 'emojies_send_dice', value: { className: 'JsonArray', value: dice.map(value => ({ className: 'JsonString', value })) } }] } }));
  gw.tg.on('channels.GetChannels', () => ({ chats: [{ ...group(), ...groupRights }], users: [] }));
  gw.tg.on('messages.GetChats', () => ({ chats: [{ className: 'Chat', id: BigInt(BASIC), title: 'Basic Group', ...groupRights }], users: [] }));
  gw.tg.on('messages.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [], users: [] }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium: false }]);
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('messages.SendMedia', req => deliver(req));
  gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [channel(), group()], users: [] }));
  gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => ({ messages: req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : [])), chats: [channel()], users: [] }));
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
  vi.restoreAllMocks();
});

const prepare = (request: Record<string, unknown>, content?: string, chat = '@fixture_channel') =>
  agent.call('tg_send', { op: 'prepare', chat, ...(content !== undefined ? { content } : {}), request_json: json(request) });
const confirm = (reply: ToolReply) => agent.call('tg_confirm', { approval_id: reply.structured!.approval_id });
const intentOf = (reply: ToolReply) => String(reply.structured!.intent_id);
const status = (reply: ToolReply) => agent.call('tg_send', { op: 'status', request_json: json({ intent_id: intentOf(reply) }) });
const sent = () => gw.tg.last('messages.SendMedia').request;
const refusal = async (request: Record<string, unknown>, content?: string, chat?: string): Promise<string> => {
  const reply = await prepare(request, content, chat);
  expect(reply.isError, json(request) + ' ' + reply.text).toBe(true);
  return reply.text;
};

describe('a poll', () => {
  it('previews the question and every answer, sends nothing before confirmation, then verifies the poll', async () => {
    const reply = await prepare({ poll: { answers: ['Monday', ' Wednesday ', 'Friday'], multiple: true, close_in: '2d' }, silent: true }, 'Which day suits the release?');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.structured).toMatchObject({ operation: 'prepare', contract_version: 1, kind: 'poll', pages: 1 });
    expect(reply.text).toContain('Result: 1 message with a poll.');
    expect(reply.text).toContain('Poll: poll, anonymous, several answers per voter, closes 2 d after it is sent.');
    expect(reply.text).toContain('Answers, 3: 1. "Monday"  2. "Wednesday"  3. "Friday"');
    expect(reply.text).toContain('Options: silent.');
    expect(reply.text).toMatch(/Question, 28 characters, as it is written\. It is everything between the lines <<<([0-9a-f]{6}) and \1>>>:\n<<<\1\nWhich day suits the release\?\n\1>>>/);
    expect(callsOf('messages.Send')).toHaveLength(0);

    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('verified. Message 100 https://t.me/fixture_channel/100 was read back and matches the approved plan.');
    expect(sent()).toMatchObject({ message: '', silent: true });
    const media = sent().media as Api.InputMediaPoll;
    expect(media.className).toBe('InputMediaPoll');
    expect(media.poll).toMatchObject({ multipleChoice: true, closePeriod: 172_800 });
    expect((media.poll as Api.Poll).question.text).toBe('Which day suits the release?');
    // A new poll names its answers by text and order; their identifiers come from Telegram.
    expect((media.poll as Api.Poll).answers.map(answer => [answer.className, answer.text.text])).toEqual([['InputPollAnswer', 'Monday'], ['InputPollAnswer', 'Wednesday'], ['InputPollAnswer', 'Friday']]);
    // Flags that were not asked for are not sent.
    for (const flag of ['publicVoters', 'quiz', 'openAnswers', 'revotingDisabled', 'shuffleAnswers', 'hideResultsUntilClose', 'subscribersOnly', 'closeDate', 'countriesIso2']) {
      expect((media.poll as unknown as Record<string, unknown>)[flag], flag).toBeUndefined();
    }
    expect(media.correctAnswers).toBeUndefined();
    expect(gw.tg.last('messages.SendMedia').options).toMatchObject({ write: true, singleAttempt: true, expectedTelegramUserId: '1001' });
    // The same poll again is the same plan.
    expect((await prepare({ poll: { answers: ['Monday', 'Wednesday', 'Friday'], multiple: true, close_in: '48h' }, silent: true }, 'Which day suits the release?')).text).toContain('Nothing new was prepared');
    expect((await prepare({ poll: { answers: ['Monday', 'Wednesday', 'Friday'], multiple: true, close_in: '2d' }, silent: true }, 'Which day suits the launch?')).structured).toMatchObject({ state: 'prepared' });
  });

  it('sends a quiz with its key and explanation, and the options a poll takes in a group and in a channel', async () => {
    const reply = await prepare({ poll: { answers: ['3', '4', '5'], correct: [2], solution: 'Two and two make **four**.', revoting_disabled: true, shuffle: true, hide_results: true,
      public_voters: true, close_at: '2026-12-05T09:00:00Z' } }, 'What is 2 + 2?', '@fixture_group');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Result: 1 message with a quiz.');
    expect(reply.text).toContain('Poll: quiz, votes are public, one answer per voter, a vote cannot be changed, answers in a random order for each voter, '
      + 'results hidden until it closes, closes at 2026-12-05 09:00 UTC.');
    expect(reply.text).toContain('Correct: answer 2.');
    expect(reply.text).toContain('Explanation shown after an answer, 22 characters, 1 formatted ranges shown as HTML tags: "Two and two make <b>four</b>."');
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    const media = sent().media as Api.InputMediaPoll;
    expect(media.poll).toMatchObject({ quiz: true, publicVoters: true, revotingDisabled: true, shuffleAnswers: true, hideResultsUntilClose: true, closeDate: Date.UTC(2026, 11, 5, 9) / 1000 });
    expect(media.correctAnswers).toEqual([1]);
    expect(media.solution).toBe('Two and two make four.');
    expect(media.solutionEntities!.map(entity => [entity.className, entity.offset, entity.length])).toEqual([['MessageEntityBold', 17, 4]]);
    // Voters add answers only where their names show.
    const open = await prepare({ poll: { answers: ['Tea', 'Coffee'], open_answers: true, public_voters: true } }, 'What do we order?', '@fixture_group');
    expect(open.text).toContain('Poll: poll, votes are public, one answer per voter, voters can add answers, open until it is closed by hand.');
    expect((await confirm(open)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect((sent().media as Api.InputMediaPoll).poll).toMatchObject({ openAnswers: true, publicVoters: true });
    // Only a channel limits its voters to subscribers and to countries; "FT" stands for the anonymous numbers Telegram sells.
    const limited = await prepare({ poll: { answers: ['Yes', 'No'], subscribers_only: true, countries: ['DE', 'AT', 'FT'] } }, 'For subscribers?');
    expect(limited.text).toContain('Poll: poll, anonymous, one answer per voter, only subscribers of more than 24 hours vote, only voters from Germany (DE), Austria (AT), anonymous numbers (FT), open until it is closed by hand.');
    expect((await confirm(limited)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect((sent().media as Api.InputMediaPoll).poll).toMatchObject({ subscribersOnly: true, countriesIso2: ['DE', 'AT', 'FT'] });
    // A timer is stated exactly: two days and an hour are not "2 d".
    expect((await prepare({ poll: { answers: ['Yes', 'No'], close_in: '49h' } }, 'Timer?', '@fixture_group')).text).toContain('closes 2 d 1 h after it is sent.');
    expect((await prepare({ poll: { answers: ['Yes', 'No'], close_in: '90m' } }, 'Short timer?', '@fixture_group')).text).toContain('closes 1 h 30 min after it is sent.');
    // Several right answers need several answers per voter.
    const several = await prepare({ poll: { answers: ['2', '3', '4', '5'], correct: [3, 1], multiple: true } }, 'Which are prime?', '@fixture_group');
    expect(several.text).toContain('Correct: answer 1 and 3.');
    await confirm(several);
    expect((sent().media as Api.InputMediaPoll).correctAnswers).toEqual([0, 2]);
    // The key written in another order is the same quiz.
    expect((await prepare({ poll: { answers: ['2', '3', '4', '5'], correct: [1, 3], multiple: true } }, 'Which are prime?', '@fixture_group')).text).toContain('Nothing new was prepared');
    // An explanation without formatting is shown as it is written, and said to be so.
    const literal = await prepare({ poll: { answers: ['3', '4'], correct: [2], solution: 'Count: 2 < 4 > 3' } }, 'Plain?', '@fixture_group');
    expect(literal.text).toContain('Explanation shown after an answer, 16 characters, no formatting: "Count: 2 < 4 > 3"');
  });

  it('refuses what a poll cannot be, with the reason and the place', async () => {
    const answers = ['Yes', 'No'];
    const cases: Array<[Record<string, unknown>, string | undefined, string, string?]> = [
      [{ poll: { answers } }, undefined, 'op=prepare with a poll needs "content": the question.'],
      [{ poll: { answers } }, '   ', 'op=prepare with a poll needs "content": the question.'],
      [{ poll: { answers } }, 'q'.repeat(256), 'The question of a poll is 1 to 255 characters; this one has 256.'],
      [{ poll: { answers: ['Only'] } }, 'Q?', 'request_json.poll.answers: a poll has at least 2 answers.'],
      [{ poll: { answers: Array.from({ length: 13 }, (_, i) => `a${i}`) } }, 'Q?', 'This account may give a poll up to 12 answers; the request has 13.'],
      [{ poll: { answers: ['Yes', 'x'.repeat(101)] } }, 'Q?', 'request_json.poll.answers.1 is 101 characters as it is shown; an answer is up to 100.'],
      [{ poll: { answers: ['Yes', ' Yes '] } }, 'Q?', 'request_json.poll.answers.1 repeats an earlier answer.'],
      [{ poll: { answers: ['Yes', 'two\nlines'] } }, 'Q?', 'request_json.poll.answers.1 is one line without control characters, line breaks or directional marks.'],
      [{ poll: { answers: ['Yes', '  '] } }, 'Q?', 'request_json.poll.answers.1 is one line of text.'],
      [{ poll: { answers: ['Yes', 'No' + OVERRIDE] } }, 'Q?', 'request_json.poll.answers.1 is one line without control characters, line breaks or directional marks.'],
      [{ poll: { answers, correct: [3] } }, 'Q?', 'request_json.poll.correct names answer 3; the poll has 2 answers, counted from 1.'],
      [{ poll: { answers, correct: [0] } }, 'Q?', 'request_json.poll.correct.0:'],
      [{ poll: { answers: ['a', 'b', 'c'], correct: [1, 2] } }, 'Q?', 'request_json.poll.correct names several answers: add "multiple":true, or name one.'],
      [{ poll: { answers, correct: [1, 2], multiple: true } }, 'Q?', 'request_json.poll.correct names every answer: a quiz needs at least one wrong answer.'],
      [{ poll: { answers, solution: 'Because.' } }, 'Q?', 'request_json.poll.solution explains the correct answer of a quiz: add "correct", for example [1].'],
      [{ poll: { answers, correct: [1], solution: 's'.repeat(201) } }, 'Q?', 'The explanation of a quiz is up to 200 characters with at most 2 line breaks.'],
      [{ poll: { answers, close_in: '1h', close_at: '2026-12-05T09:00:00Z' } }, 'Q?', 'request_json.poll takes one of "close_in" (a delay such as "1h") or "close_at" (a date-time), not both.'],
      [{ poll: { answers, close_in: '2 hours' } }, 'Q?', 'request_json.poll.close_in is a delay in lowercase units: "30m", "2h", "3d" or "1w".'],
      [{ poll: { answers, close_in: '9w' } }, 'Q?', 'A poll closes by timer between 5 seconds and 30 d 10 h after it is sent; this one would close after 63 d.'],
      [{ poll: { answers, close_in: '31d' } }, 'Q?', 'this one would close after 31 d.'],
      [{ poll: { answers, close_at: '2026-11-30T11:00:00Z' } }, 'Q?', 'after it is sent; this one would close 1 h before that.'],
      [{ poll: { answers, close_at: '2026-11-30T12:00:03Z' } }, 'Q?', 'this one would close after 3 s.'],
      [{ poll: { answers, countries: ['de'] } }, 'Q?', 'request_json.poll.countries.0: expected a two-letter country code in capitals, such as "DE".'],
      [{ poll: { answers, countries: ['DE', 'ZZ'] } }, 'Q?', 'request_json.poll.countries: "ZZ" is not a country code of ISO 3166-1, such as "DE".'],
      [{ poll: { answers, countries: ['XX'] } }, 'Q?', 'request_json.poll.countries: "XX" is not a country code of ISO 3166-1, such as "DE".'],
      [{ poll: { answers } }, 'Ship' + OVERRIDE + 'it?', 'The question of a poll takes no control characters or directional marks.'],
      [{ poll: { answers } }, ZERO_WIDTH + ZERO_WIDTH, 'The question of a poll has no visible character.'],
      [{ poll: { answers, correct: [1], solution: 'Because' + OVERRIDE + '.' } }, 'Q?', 'The explanation of a quiz takes no control characters or directional marks.'],
      [{ poll: { answers, public_voters: true } }, 'Q?', 'A poll in a channel is anonymous: Telegram shows no voters there. Omit public_voters.'],
      // Voters add answers only where their names show, so never in a channel and never to a quiz: no answer sends the model to a key the next one refuses.
      [{ poll: { answers, open_answers: true } }, 'Q?', 'Voters cannot add answers to a poll in a channel: it is anonymous. Omit open_answers.'],
      [{ poll: { answers, open_answers: true, public_voters: true } }, 'Q?', 'Voters cannot add answers to a poll in a channel: it is anonymous. Omit open_answers and public_voters.'],
      // A code that only looks like one of ISO 3166-1 is none, whatever name the runtime has for it.
      [{ poll: { answers, countries: ['UK'] } }, 'Q?', 'request_json.poll.countries: "UK" is not a country code of ISO 3166-1, such as "DE" (the United Kingdom is "GB").'],
      [{ poll: { answers, countries: ['EU'] } }, 'Q?', '"EU" is not a country code of ISO 3166-1'],
      [{ poll: { answers, countries: ['SU'] } }, 'Q?', '"SU" is not a country code of ISO 3166-1'],
      [{ poll: { answers, countries: ['XK'] } }, 'Q?', '"XK" is not a country code of ISO 3166-1'],
      [{ poll: { answers: ['Yes', ZERO_WIDTH] } }, 'Q?', 'request_json.poll.answers.1 has no visible character.'],
      [{ poll: { answers } }, String.fromCodePoint(0xe0041, 0xe0042), 'The question of a poll has no visible character.'],
      // The spelling of another API: every unknown key is named at once, with the keys that exist.
      [{ poll: { question: 'Q?', options: ['a', 'b'] } }, undefined, 'request_json.poll: unknown key "question", "options". Keys: answers, multiple, public_voters, correct, solution, description, media, solution_media, answer_media, open_answers, revoting_disabled, shuffle, hide_results, subscribers_only, countries, close_in, close_at. The question of a poll is the "content" of the request.'],
      // An error in the Markdown of the explanation says that it is there, not in the question.
      [{ poll: { answers, correct: [1], solution: '```js\nnever closed' } }, 'Q?', 'request_json.poll.solution: Markup error at line 1, column 1: This code fence is never closed'],
      [{ poll: { answers, open_answers: true, public_voters: true, correct: [1] } }, 'Q?', 'request_json.poll.open_answers does not apply to a quiz. Omit it, or omit "correct".'],
      [{ poll: { answers, votes: 1 } }, 'Q?', 'request_json.poll: unknown key "votes".'],
      [{ poll: { answers }, format: 'html' }, 'Q?', 'request_json.format does not apply to "kind":"poll".'],
      [{ poll: { answers }, media: 'as_0123456789ab' }, 'Q?', 'request_json.media does not apply to "kind":"poll".'],
      [{ poll: { answers }, link_preview: 'auto' }, 'Q?', 'request_json.link_preview does not apply to "kind":"poll".'],
      [{ poll: { answers }, dice: DIE }, 'Q?', 'request_json names "poll" and "dice": a message is one of them.'],
      [{ kind: 'poll' }, 'Q?', '"kind":"poll" needs "poll", for example {"answers":["Yes","No"]}.'],
      [{ kind: 'text', poll: { answers } }, 'Q?', 'request_json.poll belongs to "kind":"poll".'],
    ];
    for (const [request, content, message] of cases) expect(await refusal(request, content), json(request)).toContain(message);
    writePrivateMode(gw.storage, 'user_a', 'agent', 'send');
    expect(await refusal({ poll: { answers, subscribers_only: true }, verify: 'receipt_only' }, 'Q?', '@ann_user')).toContain('subscribers_only applies to a poll in a channel: there only those who have been subscribers for more than 24 hours vote.');
    expect(await refusal({ poll: { answers, subscribers_only: true } }, 'Q?', '@fixture_group')).toContain('subscribers_only applies to a poll in a channel');
    expect(await refusal({ poll: { answers, countries: ['DE'] } }, 'Q?', '@fixture_group')).toContain('countries applies to a poll in a channel.');
    // In a group the names of voters can show, so the refusal asks for them.
    expect(await refusal({ poll: { answers, open_answers: true } }, 'Q?', '@fixture_group')).toContain('request_json.poll.open_answers needs "public_voters":true: voters cannot add answers to an anonymous poll.');
    // A byte-order mark is blank space and an invisible character at once: it is counted once.
    expect((await prepare({ poll: { answers } }, 'a' + String.fromCharCode(0xfeff, 0xfeff) + 'b')).structured).toMatchObject({ state: 'prepared' });
    // All 249 codes of ISO 3166-1 are countries.
    expect((await prepare({ poll: { answers, countries: ['GB', 'AX', 'ZW', 'SS', 'BQ', 'TL'] } }, 'Countries?')).text).toContain('only voters from United Kingdom (GB), ');
    expect(callsOf('messages.Send')).toHaveLength(0);
  });

  it('takes the limits from the configuration of the account and translates a refusal of Telegram', async () => {
    config = [{ key: 'poll_answers_max', value: 3 }, { key: 'poll_close_period_max', value: 600 }, { key: 'poll_countries_max', value: 1 }];
    expect(await refusal({ poll: { answers: ['a', 'b', 'c', 'd'] } }, 'Q?')).toContain('This account may give a poll up to 3 answers; the request has 4.');
    expect(await refusal({ poll: { answers: ['a', 'b'], close_in: '30m' } }, 'Q?')).toContain('between 5 seconds and 10 min after it is sent; this one would close after 30 min.');
    expect(await refusal({ poll: { answers: ['a', 'b'], countries: ['DE', 'AT'] } }, 'Q?')).toContain('A poll may be limited to at most 1 country; the request names 2.');
    const facts = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: '{"kind":"poll"}' });
    expect(facts.text).toContain('kind=poll: one message with a poll or a quiz.');
    expect(facts.text).toContain('Poll limits: up to 3 answers, a closing timer of up to 10 min, countries to limit voters to: up to 1 (Telegram configuration of this account).');
    expect(facts.text).not.toContain('Text limit:');

    const reply = await prepare({ poll: { answers: ['a', 'b'], correct: [1], multiple: true } }, 'Q?');
    gw.tg.on('messages.SendMedia', () => { throw new GatewayError('TELEGRAM_ERROR', 'Telegram refused: QUIZ_MULTIPLE_INVALID', { telegramCode: 'QUIZ_MULTIPLE_INVALID' }); });
    const refused = await confirm(reply);
    expect(refused.text).toContain('Nothing was sent: Telegram does not accept a quiz with several answers per voter here. Name one correct answer and leave "multiple" out. (Telegram: QUIZ_MULTIPLE_INVALID)');
    expect(sendStore().get(intentOf(reply))!.state).toBe('not_sent');
  });

  it('reports a poll that came back different', async () => {
    gw.tg.on('messages.SendMedia', req => deliver(req, message => {
      const poll = (message.media as Api.MessageMediaPoll).poll;
      poll.answers[1]!.text.text = 'Nope';
      poll.publicVoters = true;
      poll.closePeriod = 60;
    }));
    const reply = await prepare({ poll: { answers: ['Yes', 'No'], close_in: '1h' } }, 'Ship it?');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['answers', 'public_voters', 'close_in'] });
    gw.tg.on('messages.SendMedia', req => deliver(req, message => {
      const media = message.media as Api.MessageMediaPoll;
      media.results.results![0]!.correct = true;
      media.results.results![1]!.correct = undefined;
      media.results.solution = 'Another explanation';
    }));
    const quiz = await prepare({ poll: { answers: ['3', '4'], correct: [2], solution: 'Four.' } }, 'What is 2 + 2?');
    expect((await confirm(quiz)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['correct', 'solution'] });
    gw.tg.on('messages.SendMedia', req => deliver(req, message => { message.media = undefined; }));
    expect((await confirm(await prepare({ poll: { answers: ['Yes', 'No'] } }, 'Third?'))).structured).toMatchObject({ differences: ['poll'] });
  });

  it('sends custom emoji in the question and answers from a Premium account, and a place or a link where Telegram shows one', async () => {
    gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium: true }]);
    const reply = await prepare({ poll: { answers: ['![👍](tg://emoji?id=5368324170671202286) Yes', 'No', 'Maybe'], media: { location: { lat: 52.52, lon: 13.405 } },
      answer_media: [{ link: 'https://example.com/a' }, { location: { lat: 48.8584, lon: 2.2945, title: 'Tower', address: '5 Avenue' } }, null] } }, 'Best ![⭐](tg://emoji?id=5368324170671202287)?');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Answers, 3: 1. "<tg-emoji emoji-id=BS"5368324170671202286BS">👍</tg-emoji> Yes"  2. "No"  3. "Maybe"'.replaceAll('BS', String.fromCharCode(92)));
    expect(reply.text).toContain('Shown with the poll: the location 52.520000, 13.405000.');
    expect(reply.text).toContain('Shown with answer 1: the link "https://example.com/a".');
    expect(reply.text).toContain('Shown with answer 2: the venue "Tower", "5 Avenue", at 48.858400, 2.294500.');
    expect(reply.text).toContain('Custom emoji show as HTML tags here; only an account with Telegram Premium sends them.');
    expect(reply.text).toMatch(/Question, 7 characters, with its custom emoji as HTML tags\. It is everything between the lines <<<([0-9a-f]{6}) and \1>>>:\n<<<\1\nBest <tg-emoji emoji-id="5368324170671202287">⭐<\/tg-emoji>\?\n\1>>>/);
    expect(reply.text).not.toContain('is not applied');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', differences: [] });
    const media = sent().media as Api.InputMediaPoll;
    expect(media.poll.question).toMatchObject({ text: 'Best ⭐?', entities: [{ className: 'MessageEntityCustomEmoji', offset: 5, length: 1 }] });
    expect(media.poll.answers.map(answer => [answer.text.text, answer.text.entities.length, (answer as Api.InputPollAnswer).media?.className])).toEqual([
      ['👍 Yes', 1, 'InputMediaWebPage'], ['No', 0, 'InputMediaVenue'], ['Maybe', 0, undefined]]);
    expect(media.attachedMedia).toMatchObject({ className: 'InputMediaGeoPoint', geoPoint: { lat: 52.52, long: 13.405 } });

    // What did not arrive as approved is named.
    gw.tg.on('messages.SendMedia', req => deliver(req, message => {
      const poll = message.media as Api.MessageMediaPoll;
      poll.poll.question.entities = [];
      (poll.poll.answers[1] as { media?: unknown }).media = new Api.MessageMediaGeo({ geo: new Api.GeoPoint({ lat: 10, long: 10, accessHash: bigInt(1) }) });
    }));
    const again = await prepare({ poll: { answers: ['A', 'B'], answer_media: [null, { location: { lat: 48.8584, lon: 2.2945, title: 'Tower', address: '5 Avenue' } }] } }, 'Where ![⭐](tg://emoji?id=5368324170671202287)?');
    expect((await confirm(again)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['question', 'answer 2 media (another kind)'] });
  });

  it('counts custom emoji of several code units in UTF-16, and shows a venue with the explanation of a quiz', async () => {
    gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium: true }]);
    const reply = await prepare({ poll: { answers: ['Paris', 'Rome'], correct: [1], solution: 'It stands in **Paris**.',
      solution_media: { location: { lat: 48.8584, lon: 2.2945, title: 'Tower\u200B', address: '5 Avenue' } } } }, 'Q ![❤️](tg://emoji?id=5368324170671202286)![👍🏽](tg://emoji?id=5368324170671202287)?');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Shown with the explanation: the venue "Tower\u200B", "5 Avenue", at 48.858400, 2.294500.');
    expect(reply.text).toContain('U+200B');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', differences: [] });
    const media = sent().media as Api.InputMediaPoll;
    expect(media.poll.question.entities.map(entity => [entity.offset, entity.length])).toEqual([[2, 2], [4, 4]]);
    expect(media.solutionMedia).toMatchObject({ className: 'InputMediaVenue', title: 'Tower\u200B', address: '5 Avenue' });
  });

  it('refuses custom emoji without Premium, and an attachment of a poll that is neither one file, one place nor a link on an answer', async () => {
    expect(await refusal({ poll: { answers: ['![👍](tg://emoji?id=5368324170671202286)', 'No'] } }, 'Q?')).toContain('Only an account with Telegram Premium puts custom emoji in a poll');
    for (const [request, message] of [
      [{ poll: { answers: ['![x](tg://emoji?id=abc)', 'b'] } }, 'request_json.poll.answers.0: a custom emoji is written ![glyph](tg://emoji?id=...) with the decimal ID of its document'],
      [{ poll: { answers: ['![hello world](tg://emoji?id=5368324170671202286)', 'b'] } }, 'with one visible character as its glyph, the emoji shown where it cannot be; "hello world" is not one.'],
      [{ poll: { answers: ['![ ](tg://emoji?id=5368324170671202286)', 'b'] } }, '" " is not one.'],
      [{ poll: { answers: ['a', 'b'], media: { link: 'https://example.com' } } }, 'request_json.poll.media: Telegram shows a link on an answer only.'],
      [{ poll: { answers: ['a', 'b'], answer_media: [{ link: 'ftp://example.com' }, null] } }, 'request_json.poll.answer_media.0.link is an absolute HTTP or HTTPS address'],
      [{ poll: { answers: ['a', 'b'], media: { location: { lat: 1, lon: 1 }, as: 'photo' } } }, 'request_json.poll.media.as applies to a file; a place takes no options.'],
      [{ poll: { answers: ['a', 'b'], media: { media: 'as_0123456789ab', location: { lat: 1, lon: 1 } } } }, 'request_json.poll.media names "media" and "location"'],
      [{ poll: { answers: ['a', 'b'], media: {} } }, 'request_json.poll.media names nothing'],
      [{ poll: { answers: ['a', 'b'], media: { location: { lat: 1, lon: 1, title: 'T' } } } }, 'request_json.poll.media.location: a venue needs both "title" and "address".'],
      [{ poll: { answers: ['a', 'b'], answer_media: [{ location: { lat: 1, lon: 1, accuracy: 5 } }, null] } }, 'unknown key "accuracy"'],
    ] as Array<[Record<string, unknown>, string]>) expect(await refusal(request, 'Q?')).toContain(message);
    expect(callsOf('messages.SendMedia')).toHaveLength(0);
  });

  it('sends a description with a poll: the text of its message, shown and compared like any text', async () => {
    const reply = await prepare({ poll: { answers: ['Monday', 'Friday'], description: 'Vote by **Thursday**.\nDetails: [agenda](https://example.org/agenda)' } }, 'Which day suits the release?');
    expect(reply.isError, reply.text).toBe(false);
    // The question and the description stand between the markers, each as it will be shown; a line of the gateway opens the description.
    expect(reply.text).toMatch(/Question, 28 characters, as it is written, then the description shown with the poll\. They are everything between the lines <<<([0-9a-f]{6}) and \1>>>; the line "--- \1 description: \.\.\. ---" opens the description:\n<<<\1\nWhich day suits the release\?\n--- \1 description: 33 characters, 2 formatted ranges shown as HTML tags ---\nVote by <b>Thursday<\/b>\.\nDetails: <a href="https:\/\/example\.org\/agenda">agenda<\/a>\n\1>>>/);
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    expect(sent().message).toBe('Vote by Thursday.\nDetails: agenda');
    expect((sent().entities as Api.TypeMessageEntity[]).map(entity => [entity.className, entity.offset, entity.length])).toEqual([['MessageEntityBold', 8, 8], ['MessageEntityTextUrl', 27, 6]]);
    // A poll without a description sends no text, as before.
    await confirm(await prepare({ poll: { answers: ['Yes', 'No'] } }, 'Plain?'));
    expect(sent()).toMatchObject({ message: '' });
    expect(sent().entities).toBeUndefined();
    // The description is part of the request and of what is read back.
    expect((await prepare({ poll: { answers: ['Monday', 'Friday'], description: 'Vote by Wednesday.' } }, 'Which day suits the release?')).structured).toMatchObject({ state: 'prepared' });
    gw.tg.on('messages.SendMedia', req => deliver(req, message => { message.message = 'Vote by Friday.'; }));
    expect((await confirm(await prepare({ poll: { answers: ['Yes', 'No'], description: 'Vote by Thursday.' } }, 'Changed?'))).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['description'] });
    // Formatting of the description that got lost is named as such.
    gw.tg.on('messages.SendMedia', req => deliver(req, message => { message.entities = []; }));
    expect((await confirm(await prepare({ poll: { answers: ['Yes', 'No'], description: 'Vote by **Thursday**.' } }, 'Plain now?'))).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['description_formatting'] });
    gw.tg.on('messages.SendMedia', req => deliver(req));
    // The description is the text of a message that carries media: the caption limit of the account bounds it.
    expect((await prepare({ poll: { answers: ['Yes', 'No'], description: 'd'.repeat(1024) } }, 'As long as it gets?')).isError).toBe(false);
    expect(await refusal({ poll: { answers: ['Yes', 'No'], description: 'd'.repeat(1025) } }, 'Too long?')).toContain("The description of the poll is 1025 characters after its markup is read; this account's limit for it, the caption limit, is 1024.");
    config.push({ key: 'caption_length_limit_default', value: 200 });
    expect((await prepare({ poll: { answers: ['Yes', 'No'], description: `**${'d'.repeat(200)}**` } }, 'A shorter limit?')).isError).toBe(false);
    // The limit counts characters as a reader does: an emoji is one, though it takes two units of the text.
    expect((await prepare({ poll: { answers: ['Yes', 'No'], description: String.fromCodePoint(0x1f600).repeat(200) } }, 'Two hundred emoji?')).isError).toBe(false);
    expect(await refusal({ poll: { answers: ['Yes', 'No'], description: String.fromCodePoint(0x1f600).repeat(201) } }, 'One more?')).toContain('The description of the poll is 201 characters');
    expect(await refusal({ poll: { answers: ['Yes', 'No'], description: 'd'.repeat(201) } }, 'A shorter limit?')).toContain("The description of the poll is 201 characters after its markup is read; this account's limit for it, the caption limit, is 200.");
    config.pop();
    // Invisible characters in a description are named once, as the description's.
    const hidden = await prepare({ poll: { answers: ['Yes', 'No'], description: `Vote${String.fromCharCode(0x200b)} now.` } }, 'Hidden?');
    expect(hidden.text).toContain('Note: Description: Invisible characters');
    expect(hidden.text.match(/Invisible characters/g)).toHaveLength(1);
    // A description that shows nothing is refused, not dropped: the request would become another poll.
    for (const empty of ['   ', '\n\n', ` ${String.fromCharCode(0x200b)} `]) expect(await refusal({ poll: { answers: ['Yes', 'No'], description: empty } }, 'Nothing to show?'), JSON.stringify(empty)).toContain('request_json.poll.description is empty. Omit it.');
    expect(await refusal({ poll: { answers: ['Yes', 'No'], description: '```js\nnever closed' } }, 'Broken?')).toContain('request_json.poll.description: Markup error at line 1, column 1: This code fence is never closed');
    expect((await prepare({ poll: { answers: ['Yes', 'No'], description: ' Padded. ' } }, 'Padded?')).text).toContain('Note: Description: Whitespace at the start or end was dropped: Telegram does not keep it.');
  });

  it('queues a scheduled poll', async () => {
    const reply = await prepare({ poll: { answers: ['Yes', 'No'] }, schedule: { in: '3h' } }, 'Later?');
    expect(reply.text).toContain('Result: 1 entry in the Telegram schedule queue');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'scheduled_verified', namespace: 'scheduled' });
    expect(sent().scheduleDate).toBe(START / 1000 + 3 * 3600);
  });

  it('holds the timer of a scheduled poll to what Telegram keeps', async () => {
    const answers = ['Yes', 'No'];
    // The schedule date is 15:00: a poll cannot close before it is published, or in the same moment.
    expect(await refusal({ poll: { answers, close_at: '2026-11-30T14:00:00Z' }, schedule: { in: '3h' } }, 'Later?'))
      .toContain('A poll closes by timer between 5 seconds and 30 d 10 h after it is published; this one would close 1 h before that.');
    expect(await refusal({ poll: { answers, close_at: '2026-11-30T15:00:02Z' }, schedule: { in: '3h' } }, 'Later?')).toContain('this one would close after 2 s.');
    // Telegram counts the longest timer from the request and shortens a later closing date without a refusal: the gateway refuses it instead.
    expect(await refusal({ poll: { answers, close_at: '2027-01-02T00:00:00Z' }, schedule: { at: '2026-12-05T00:00:00Z' } }, 'Far?'))
      .toContain('Telegram closes a poll at most 30 d 10 h from now, also when it is scheduled, and would shorten this timer without saying so: this poll would close 32 d 12 h from now.');
    expect(await refusal({ poll: { answers, close_at: '2027-01-02T00:00:00Z' } }, 'Far, unscheduled?')).toContain('after it is sent; this one would close after 32 d 12 h.');
    const dated = await prepare({ poll: { answers, close_at: '2026-12-20T00:00:00Z' }, schedule: { at: '2026-12-05T00:00:00Z' } }, 'Within the month?');
    expect(dated.text).toContain('closes at 2026-12-20 00:00 UTC.');
    expect((await confirm(dated)).structured).toMatchObject({ state: 'scheduled_verified' });
    expect((sent().media as Api.InputMediaPoll).poll).toMatchObject({ closeDate: Date.UTC(2026, 11, 20) / 1000 });
    // A closing date Telegram shortened is reported, not passed as verified.
    gw.tg.on('messages.SendMedia', req => deliver(req, message => {
      const poll = (message.media as Api.MessageMediaPoll).poll;
      poll.closePeriod = 2_628_000;
      poll.closeDate = START / 1000 + 2_628_000;
    }));
    const shortened = await prepare({ poll: { answers, close_at: '2026-12-21T00:00:00Z' }, schedule: { at: '2026-12-05T00:00:00Z' } }, 'Shortened?');
    expect((await confirm(shortened)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['close_at'] });
    gw.tg.on('messages.SendMedia', req => deliver(req));
    // Telegram counts a delay from the request, so a poll queued for 15:00 with a delay of an hour would close at 13:00, before it
    // is published. The gateway sends the moment the timer ends instead: the schedule date plus the delay.
    const relative = await prepare({ poll: { answers, close_in: '1h' }, schedule: { in: '3h' } }, 'Relative?');
    expect(relative.text).toContain('Poll: poll, anonymous, one answer per voter, closes at 2026-11-30 16:00 UTC.');
    expect(relative.text).toContain('Note: close_in runs from the publication of a scheduled poll: it closes 1 h after 2026-11-30 15:00 UTC.');
    expect((await confirm(relative)).structured).toMatchObject({ state: 'scheduled_verified' });
    const timed = (sent().media as Api.InputMediaPoll).poll as Api.Poll;
    expect(timed.closeDate).toBe(START / 1000 + 4 * 3600);
    expect(timed.closePeriod).toBeUndefined();
    // The same request again is the same plan, and its delay is bounded like a closing date.
    expect((await prepare({ poll: { answers, close_in: '60m' }, schedule: { in: '3h' } }, 'Relative?')).text).toContain('Nothing new was prepared');
    expect(await refusal({ poll: { answers, close_in: '20d' }, schedule: { in: '20d' } }, 'Too long?')).toContain('this poll would close 40 d from now.');
    // A poll that is sent at once keeps its delay: Telegram counts it from the request, which is then the publication.
    await confirm(await prepare({ poll: { answers, close_in: '1h' } }, 'At once?'));
    expect((sent().media as Api.InputMediaPoll).poll).toMatchObject({ closePeriod: 3600 });
    const open = await prepare({ poll: { answers } }, 'Open?');
    expect(open.text).toContain('Poll: poll, anonymous, one answer per voter, open until it is closed by hand.');
  });

  it('asks a group whether the account may send a poll there', async () => {
    const answers = ['Yes', 'No'];
    const forbidden = 'Error: WRITE_FORBIDDEN\nThis group does not let the account send polls. An admin of the group can send one, or can allow polls to its members.';
    groupRights = { defaultBannedRights: { className: 'ChatBannedRights', sendPolls: true } };
    expect(await refusal({ poll: { answers } }, 'To all members?', '@fixture_group')).toContain(forbidden);
    groupRights = { defaultBannedRights: { className: 'ChatBannedRights', sendPolls: false }, bannedRights: { className: 'ChatBannedRights', sendPolls: true } };
    expect(await refusal({ poll: { answers } }, 'To this member?', '@fixture_group')).toContain(forbidden);
    // An admin and the creator send a poll whatever the members may do.
    groupRights = { defaultBannedRights: { className: 'ChatBannedRights', sendPolls: true }, adminRights: { className: 'ChatAdminRights' } };
    expect((await prepare({ poll: { answers } }, 'As an admin?', '@fixture_group')).structured).toMatchObject({ state: 'prepared' });
    groupRights = { defaultBannedRights: { className: 'ChatBannedRights', sendPolls: true }, creator: true };
    expect((await prepare({ poll: { answers } }, 'As the creator?', '@fixture_group')).structured).toMatchObject({ state: 'prepared' });
    // The right is read again at confirmation: a poll approved earlier is not sent into a group that has since forbidden it.
    groupRights = {};
    const reply = await prepare({ poll: { answers } }, 'Still allowed?', '@fixture_group');
    groupRights = { defaultBannedRights: { className: 'ChatBannedRights', sendPolls: true } };
    const done = await confirm(reply);
    expect(done.text).toContain('This group does not let the account send polls.');
    expect(sendStore().get(intentOf(reply))!.state).toBe('not_sent');
    expect(callsOf('messages.Send')).toHaveLength(0);
    // A channel is covered by the posting right, and a contact or a dice by the right to send messages.
    const before = callsOf('channels.GetChannels').length;
    await prepare({ poll: { answers } }, 'In the channel?');
    await prepare({ dice: DIE }, undefined, '@fixture_group');
    expect(callsOf('channels.GetChannels')).toHaveLength(before);
  });

  it('reads the right to send polls for every kind of group, and says it before anything is prepared', async () => {
    const answers = ['Yes', 'No'];
    const ban = { className: 'ChatBannedRights', sendPolls: true };
    const facts = async (chat: string) => (await agent.call('tg_send', { op: 'capabilities', chat, request_json: '{"kind":"poll"}' })).text;
    groupRights = { defaultBannedRights: ban };
    expect(await facts('@fixture_group')).toContain('Polls: refused, this group does not let the account send polls (Telegram group rights).');
    groupRights = {};
    expect(await facts('@fixture_group')).toContain('Polls: allowed for this account (Telegram group rights).');
    // A channel is covered by its posting right.
    expect(await facts('@fixture_channel')).not.toContain('Polls:');

    // A basic group has no username; its rights are read with another call.
    const basic = String(-BASIC);
    groupRights = { defaultBannedRights: ban };
    expect(await refusal({ poll: { answers } }, 'Basic?', basic)).toContain('This group does not let the account send polls.');
    expect(callsOf('messages.GetChats')).toHaveLength(1);
    groupRights = { defaultBannedRights: ban, creator: true };
    const allowed = await prepare({ poll: { answers, public_voters: true, open_answers: true } }, 'Basic, as its creator?', basic);
    expect(allowed.isError, allowed.text).toBe(false);
    expect((await confirm(allowed)).structured).toMatchObject({ state: 'verified', differences: [] });
    groupRights = { deactivated: true, migratedTo: { className: 'InputChannel', channelId: bigInt(900), accessHash: bigInt(1) } };
    expect(await refusal({ poll: { answers } }, 'Upgraded?', basic)).toContain('This group became a supergroup. Send the poll to the supergroup.');
    groupRights = { left: true };
    expect(await refusal({ poll: { answers } }, 'Left?', basic)).toContain('The account is no longer in this group.');

    // A reply that does not show the group, or shows another chat first, decides nothing in favour of the poll.
    groupRights = {};
    gw.tg.on('channels.GetChannels', () => ({ chats: [], users: [] }));
    expect(await refusal({ poll: { answers } }, 'Not shown?', '@fixture_group')).toContain('Telegram does not show this group to the account, so a poll cannot be sent there.');
    gw.tg.on('channels.GetChannels', () => ({ chats: [{ className: 'ChannelForbidden', id: BigInt(GROUP), accessHash: 1n, title: 'Hidden', megagroup: true }], users: [] }));
    expect(await refusal({ poll: { answers } }, 'Forbidden?', '@fixture_group')).toContain('Telegram does not show this group to the account');
    gw.tg.on('channels.GetChannels', () => ({ chats: [{ ...rawChannel(601, { megagroup: true, broadcast: false }), creator: true }, { ...group(), defaultBannedRights: ban }], users: [] }));
    expect(await refusal({ poll: { answers } }, 'Another chat first?', '@fixture_group')).toContain('This group does not let the account send polls.');
    // A lookup that fails keeps its code and its wait.
    gw.tg.on('channels.GetChannels', () => { throw new GatewayError('FLOOD_WAIT', 'Telegram asks to wait 20 seconds.', { retryAfter: 20 }); });
    const waiting = await prepare({ poll: { answers } }, 'Wait?', '@fixture_group');
    expect(waiting.isError).toBe(true);
    expect(waiting.text).toContain('FLOOD_WAIT');
    expect(waiting.text).toContain('retry_after: 20');
  });

  it('leaves a poll in a private chat to Telegram and explains its refusal', async () => {
    writePrivateMode(gw.storage, 'user_a', 'agent', 'open');
    const answers = ['Yes', 'No'];
    const lookups = () => callsOf('channels.GetChannels').length + callsOf('messages.GetChats').length;
    for (const chat of ['@ann_user', '@some_bot']) {
      const reply = await prepare({ poll: { answers }, verify: 'receipt_only' }, `A poll for ${chat}?`, chat);
      expect(reply.isError, reply.text).toBe(false);
      expect(reply.text).toContain('Result: 1 message with a poll.');
    }
    // No right exists to read for a person, and no fact about one is claimed.
    expect(lookups()).toBe(0);
    expect((await agent.call('tg_send', { op: 'capabilities', chat: '@ann_user', request_json: '{"kind":"poll"}' })).text).not.toContain('Polls:');
    const reply = await prepare({ poll: { answers }, verify: 'receipt_only' }, 'Refused by Telegram?', '@ann_user');
    gw.tg.on('messages.SendMedia', () => { throw new GatewayError('TELEGRAM_ERROR', 'Telegram refused: MEDIA_INVALID', { telegramCode: 'MEDIA_INVALID' }); });
    expect((await confirm(reply)).text).toContain('Nothing was sent: Telegram does not accept this poll in this chat. (Telegram: MEDIA_INVALID)');
    expect(sendStore().get(intentOf(reply))).toMatchObject({ state: 'not_sent' });
  });

  it('compares what only the delivered poll can show', async () => {
    // Voters may add answers to a poll that lets them: the approved ones still come first.
    const added = (message: Api.Message) => {
      const poll = (message.media as Api.MessageMediaPoll).poll;
      poll.answers.push(new Api.PollAnswer({ text: new Api.TextWithEntities({ text: 'Maybe', entities: [] }), option: Buffer.from('9') }));
    };
    gw.tg.on('messages.SendMedia', req => deliver(req, added));
    expect((await confirm(await prepare({ poll: { answers: ['Yes', 'No'], open_answers: true, public_voters: true } }, 'Open list?', '@fixture_group'))).structured).toMatchObject({ state: 'verified', differences: [] });
    expect((await confirm(await prepare({ poll: { answers: ['Yes', 'No'] } }, 'Closed list?', '@fixture_group'))).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['answers'] });
    // A poll without a timer that is already closed is not the approved poll; one with a timer closes by itself.
    const closed = (message: Api.Message) => { (message.media as Api.MessageMediaPoll).poll.closed = true; };
    gw.tg.on('messages.SendMedia', req => deliver(req, closed));
    expect((await confirm(await prepare({ poll: { answers: ['Yes', 'No'] } }, 'Closed?'))).structured).toMatchObject({ differences: ['closed'] });
    expect((await confirm(await prepare({ poll: { answers: ['Yes', 'No'], close_in: '1h' } }, 'Closed by timer?'))).structured).toMatchObject({ state: 'verified' });
    // A timer Telegram added to a poll that asked for none.
    gw.tg.on('messages.SendMedia', req => deliver(req, message => { (message.media as Api.MessageMediaPoll).poll.closeDate = START / 1000 + 60; }));
    expect((await confirm(await prepare({ poll: { answers: ['Yes', 'No'] } }, 'Timer added?'))).structured).toMatchObject({ differences: ['close_in'] });
    // The explanation with its formatting lost, and an explanation Telegram does not return to this reader.
    gw.tg.on('messages.SendMedia', req => deliver(req, message => { (message.media as Api.MessageMediaPoll).results.solutionEntities = undefined; }));
    const quiz = { answers: ['3', '4'], correct: [2], solution: 'It is **four**.' };
    expect((await confirm(await prepare({ poll: quiz }, 'Formatting lost?'))).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['solution_formatting'] });
    gw.tg.on('messages.SendMedia', req => deliver(req, message => {
      const results = (message.media as Api.MessageMediaPoll).results as unknown as Record<string, unknown>;
      results.solution = null; results.solutionEntities = null; results.results = null;
    }));
    expect((await confirm(await prepare({ poll: quiz }, 'Key not returned?'))).structured).toMatchObject({ state: 'verified', differences: [] });
    // Results that mark no answer do not show the key: that is "not returned", not "wrong".
    gw.tg.on('messages.SendMedia', req => deliver(req, message => {
      for (const voters of (message.media as Api.MessageMediaPoll).results.results ?? []) voters.correct = false;
    }));
    expect((await confirm(await prepare({ poll: quiz }, 'Key not shown?'))).structured).toMatchObject({ state: 'verified', differences: [] });
    // A link Telegram marks by itself in the explanation is not formatting of the author; a range of an unknown kind is a difference.
    const linked = { answers: ['3', '4'], correct: [2], solution: 'See https://example.org/why' };
    gw.tg.on('messages.SendMedia', req => deliver(req, message => {
      (message.media as Api.MessageMediaPoll).results.solutionEntities = [new Api.MessageEntityUrl({ offset: 4, length: 23 })];
    }));
    expect((await confirm(await prepare({ poll: linked }, 'Automatic link?'))).structured).toMatchObject({ state: 'verified', differences: [] });
    gw.tg.on('messages.SendMedia', req => deliver(req, message => {
      (message.media as Api.MessageMediaPoll).results.solutionEntities = [new Api.MessageEntityBold({ offset: 0, length: 3 })];
    }));
    expect((await confirm(await prepare({ poll: linked }, 'Bold added?'))).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['solution_formatting'] });
  });
});

describe('a contact, a location and a dice', () => {
  it('shares a contact as written', async () => {
    const reply = await prepare({ contact: { phone: '+1 (555) 010-0', first_name: ' Ann ', last_name: 'Lee' } }, undefined, '@fixture_group');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Result: 1 message with a contact.');
    expect(reply.text).toContain('Contact: first name "Ann", last name "Lee", phone +15550100. The message shares these details as written.');
    expect(reply.text).toContain('Note: Whitespace at the start or end of the first name was dropped.');
    expect(reply.text).toContain('Options: none.');
    expect(reply.text).not.toContain('<<<');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect(sent().media).toMatchObject({ className: 'InputMediaContact', phoneNumber: '+15550100', firstName: 'Ann', lastName: 'Lee', vcard: '' });
    // The same contact spelled another way is the same request.
    expect((await prepare({ contact: { phone: '+15550100', first_name: 'Ann', last_name: ' Lee' } }, undefined, '@fixture_group')).text).toContain('Nothing new was prepared');
    // Another contact does not look like this one: the two names are shown apart.
    const joined = await prepare({ contact: { phone: '+15550100', first_name: 'Ann Lee' } }, undefined, '@fixture_group');
    expect(joined.text).toContain('Contact: first name "Ann Lee", no last name, phone +15550100.');
    expect(await refusal({ contact: { phone: '+15550100', first_name: ZERO_WIDTH } }, undefined, '@fixture_group')).toContain('request_json.contact.first_name has no visible character.');
    for (const [request, message] of [
      [{ contact: { phone: 'call me', first_name: 'Ann' } }, 'request_json.contact.phone: expected a phone number in international form with its plus sign, such as "+15550100".'],
      [{ contact: { phone: '15550100', first_name: 'Ann' } }, 'request_json.contact.phone: expected a phone number in international form with its plus sign'],
      [{ contact: { phone: '+12', first_name: 'Ann' } }, 'request_json.contact.phone: expected a phone number'],
      [{ contact: { phone: '+15550100' } }, 'request_json.contact.first_name:'],
      [{ contact: { phone: '+15550100', first_name: 'Ann' + String.fromCharCode(10) + 'To: @other' } }, 'request_json.contact.first_name is one line without control characters'],
      [{ contact: { phone: '+15550100', first_name: 'Ann', email: 'a@example.org' } }, 'request_json.contact: unknown key "email".'],
    ] as Array<[Record<string, unknown>, string]>) expect(await refusal(request, undefined, '@fixture_group')).toContain(message);
    expect(await refusal({ contact: { phone: '+15550100', first_name: 'Ann' } }, 'Call her', '@fixture_group')).toContain('A contact carries no text. Omit content.');
    gw.tg.on('messages.SendMedia', req => deliver(req, message => { (message.media as Api.MessageMediaContact).lastName = 'Li'; }));
    const other = await prepare({ contact: { phone: '+15550101', first_name: 'Bo', last_name: 'Lee' } }, undefined, '@fixture_group');
    expect((await confirm(other)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['last_name'] });
  });

  it('sends a point, a venue and a live location that the gateway never moves', async () => {
    const point = await prepare({ location: { lat: 52.520008, lon: 13.404954, accuracy: 50 } });
    expect(point.text).toContain('Location: 52.520008, 13.404954 (accuracy 50 m).');
    expect((await confirm(point)).structured).toMatchObject({ state: 'verified' });
    expect(sent().media).toMatchObject({ className: 'InputMediaGeoPoint', geoPoint: { lat: 52.520008, long: 13.404954, accuracyRadius: 50 } });

    const venue = await prepare({ location: { lat: 52.52, lon: 13.405, title: 'Office "North"', address: '1 Main Street' } });
    expect(venue.text).toContain('Venue: "Office \\"North\\"", "1 Main Street", at 52.520000, 13.405000.');
    expect((await confirm(venue)).structured).toMatchObject({ state: 'verified' });
    expect(sent().media).toMatchObject({ className: 'InputMediaVenue', title: 'Office "North"', address: '1 Main Street' });

    const live = await prepare({ location: { lat: 48.8584, lon: 2.2945, live_for: '8h', heading: 90, proximity_radius: 200 } });
    expect(live.text).toContain('Live location: 48.858400, 2.294500, shown as live for 8 h, heading 90 degrees, proximity alert at 200 m. It stays where it was sent until tg_edit_post op=live_location moves or stops it.');
    expect((await confirm(live)).structured).toMatchObject({ state: 'verified' });
    expect(sent().media).toMatchObject({ className: 'InputMediaGeoLive', period: 28_800, heading: 90, proximityNotificationRadius: 200 });

    const forever = await prepare({ location: { lat: 48.8584, lon: 2.2945, live_for: 'forever' } });
    expect(forever.text).toContain('Live location: 48.858400, 2.294500, shown as live until it is stopped.');
    expect((await confirm(forever)).structured).toMatchObject({ state: 'verified' });
    expect(sent().media).toMatchObject({ className: 'InputMediaGeoLive', period: 0x7fffffff });

    for (const [request, message] of [
      [{ location: { lat: 1, lon: 1, live_for: 'always' } }, 'request_json.location.live_for is "forever" or a delay in lowercase units'],
      [{ location: { lat: 91, lon: 0 } }, 'request_json.location.lat:'], [{ location: { lat: 0, lon: 181 } }, 'request_json.location.lon:'],
      [{ location: { lat: 1, lon: 1, title: 'Office' } }, 'request_json.location: a venue needs both "title" and "address".'],
      [{ location: { lat: 1, lon: 1, title: 'Office', address: 'Street', live_for: '1h' } }, 'request_json.location: a live location has no title or address.'],
      [{ location: { lat: 1, lon: 1, heading: 90 } }, 'heading and proximity_radius apply to a live location; add "live_for", for example "1h".'],
      [{ location: { lat: 1, lon: 1, live_for: '2d' } }, 'A live location is shown for 1 min to 1 d, or "forever" until it is stopped; live_for asks for 2 d.'],
      [{ location: { lat: 1, lon: 1, live_for: '1h' }, schedule: { in: '3h' } }, 'A live location cannot be scheduled.'],
      [{ location: { lat: 1, lon: 1, altitude: 5 } }, 'request_json.location: unknown key "altitude".'],
    ] as Array<[Record<string, unknown>, string]>) expect(await refusal(request)).toContain(message);
    gw.tg.on('messages.SendMedia', req => deliver(req, message => { ((message.media as Api.MessageMediaGeo).geo as Api.GeoPoint).lat = 10; }));
    expect((await confirm(await prepare({ location: { lat: 40.7128, lon: -74.006 } }))).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['coordinates'] });
    // Telegram keeps a point on its own grid, a meter or two from where it was sent; a point further away is another place.
    const moved = (meters: number) => (message: Api.Message) => { ((message.media as Api.MessageMediaGeo).geo as Api.GeoPoint).lat += meters / 111_195; };
    gw.tg.on('messages.SendMedia', req => deliver(req, moved(2)));
    expect((await confirm(await prepare({ location: { lat: 59.9343, lon: 30.3351 } }))).structured).toMatchObject({ state: 'verified', differences: [] });
    gw.tg.on('messages.SendMedia', req => deliver(req, moved(8)));
    expect((await confirm(await prepare({ location: { lat: 59.9343, lon: 30.3351, accuracy: 10 } }))).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['coordinates'] });
    gw.tg.on('messages.SendMedia', req => deliver(req, message => { (message.media as Api.MessageMediaGeo).geo = new Api.GeoPointEmpty(); }));
    expect((await confirm(await prepare({ location: { lat: 10, lon: 20 } }))).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['coordinates'] });
    // The accuracy radius is compared on its own.
    gw.tg.on('messages.SendMedia', req => deliver(req, message => { ((message.media as Api.MessageMediaGeo).geo as Api.GeoPoint).accuracyRadius = 1500; }));
    expect((await confirm(await prepare({ location: { lat: 35.6762, lon: 139.6503, accuracy: 10 } }))).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['accuracy'] });
    // Two points on either side of the 180th meridian are neighbours.
    gw.tg.on('messages.SendMedia', req => deliver(req, message => { ((message.media as Api.MessageMediaGeo).geo as Api.GeoPoint).long = -179.99999; }));
    expect((await confirm(await prepare({ location: { lat: 0, lon: 180 } }))).structured).toMatchObject({ state: 'verified' });
  });

  it('rolls a dice Telegram offers and reports the value', async () => {
    const reply = await prepare({ dice: DIE }, undefined, '@fixture_group');
    expect(reply.text).toContain(`Dice: ${DIE}. Telegram rolls the value when the message is sent; it is not known before.`);
    const done = await confirm(reply);
    expect(done.structured).toMatchObject({ state: 'verified', dice_value: 4 });
    expect(done.text).toContain('was read back and matches the approved plan. The dice shows 4.');
    expect(sent().media).toMatchObject({ className: 'InputMediaDice', emoticon: DIE });
    expect(await refusal({ dice: String.fromCodePoint(0x1f600) }, undefined, '@fixture_group')).toContain(`Telegram rolls these: ${DIE} ${DART}. "dice" is one of them.`);
    expect(await refusal({ dice: DIE }, 'Roll!', '@fixture_group')).toContain('A dice carries no text. Omit content.');
    const facts = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_group', request_json: '{"kind":"dice"}' });
    expect(facts.text).toContain(`Dice this account may roll: ${DIE} ${DART} (Telegram configuration of this account).`);
    // A dice sent again is a new roll only with a key of its own.
    expect((await prepare({ dice: DIE }, undefined, '@fixture_group')).text).toContain('Nothing new was prepared');
    expect((await prepare({ dice: DIE, idempotency_key: 'second-roll' }, undefined, '@fixture_group')).structured).toMatchObject({ state: 'prepared' });
  });

  it('shows the vCard of a contact in full before approval and compares it afterwards', async () => {
    const lines = ['BEGIN:VCARD', 'VERSION:3.0', 'FN:Ann Lee', 'TEL;TYPE=CELL:+15550100', 'URL:https://example.org/ann', 'NOTE:Call after <b>six</b>', 'END:VCARD'];
    const written = lines.join('\r\n');
    const card = lines.join('\n');
    const reply = await prepare({ contact: { phone: '+15550100', first_name: 'Ann', vcard: written } }, undefined, '@fixture_group');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Contact: first name "Ann", no last name, phone +15550100. The message shares these details as written, with the vCard shown below.');
    expect(reply.text).toContain(`vCard of the contact, ${card.length} characters, as it is written. It is everything between the lines <<<`);
    // Everything the message would carry stands in the preview, as it is written.
    expect(/<<<([0-9a-f]{6})\n([\s\S]*)\n\1>>>/.exec(reply.text)![2]).toBe(card);
    // The same card with another kind of line break is the same request.
    expect((await prepare({ contact: { phone: '+1 555 0100', first_name: 'Ann', vcard: card } }, undefined, '@fixture_group')).text).toContain('Nothing new was prepared');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect(sent().media).toMatchObject({ className: 'InputMediaContact', vcard: card });

    gw.tg.on('messages.SendMedia', req => deliver(req, message => { (message.media as Api.MessageMediaContact).vcard = card.replace('example.org', 'example.net'); }));
    const changed = await prepare({ contact: { phone: '+15550102', first_name: 'Bo', vcard: card } }, undefined, '@fixture_group');
    expect((await confirm(changed)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['vcard'] });
    // The longest card the request takes, in characters of three bytes each, still stands on the page that carries the approval.
    const long = await prepare({ contact: { phone: '+15550103', first_name: 'Cy', vcard: String.fromCharCode(0x4e2d).repeat(2048) } }, undefined, '@fixture_group');
    expect(long.isError, long.text).toBe(false);
    expect(long.structured).toMatchObject({ pages: 1, approval_id: expect.any(String) });
    expect(await refusal({ contact: { phone: '+15550104', first_name: 'Di', vcard: 'N'.repeat(2049) } }, undefined, '@fixture_group')).toContain('request_json.contact.vcard:');
    expect(await refusal({ contact: { phone: '+15550100', first_name: 'Ann', vcard: 'BEGIN:VCARD' + String.fromCharCode(7) } }, undefined, '@fixture_group'))
      .toContain('request_json.contact.vcard is text with line breaks, without other control characters.');
  });

  it('names invisible characters in a question, an answer, a name and an address', async () => {
    const note = (count: number) => `Note: Invisible characters are kept as written: U+200B x${count}.`;
    expect((await prepare({ poll: { answers: ['Yes', 'No' + ZERO_WIDTH] } }, 'Ship' + ZERO_WIDTH + 'it?')).text).toContain(note(2));
    expect((await prepare({ contact: { phone: '+15550100', first_name: 'Ann' + ZERO_WIDTH, last_name: 'Lee' } }, undefined, '@fixture_group')).text).toContain(note(1));
    expect((await prepare({ location: { lat: 1, lon: 2, title: 'Office' + ZERO_WIDTH, address: ZERO_WIDTH + '1 Main Street' } })).text).toContain(note(2));
    expect((await prepare({ poll: { answers: ['Yes', 'No'] } }, 'Nothing hidden?')).text).not.toContain('Invisible characters');
    // What was changed before the preview is said: blank space dropped, and markup a question does not take.
    const changed = await prepare({ poll: { answers: ['Yes ', '**No**', '_Maybe_'], correct: [1], solution: ' Because. ' } }, ' Is it **bold**? ');
    expect(changed.text).toContain('Note: Whitespace at the start or end of the question was dropped.');
    expect(changed.text).toContain('Note: Whitespace at the start or end of answer 1 was dropped.');
    expect(changed.text).toContain('Note: Whitespace at the start or end of the explanation was dropped.');
    expect(changed.text).toContain('Note: Markup in the question is not applied: a poll question is sent as written, with custom emoji only.');
    expect(changed.text).toContain('Note: Markup in answer 2, 3 is not applied: an answer is sent as written, with custom emoji only.');
    expect(changed.text).toContain('Answers, 3: 1. "Yes"  2. "**No**"  3. "_Maybe_"');
    const venue = await prepare({ location: { lat: 3, lon: 4, title: ' Office ', address: '1 Main Street ' } });
    expect(venue.text).toContain('Note: Whitespace at the start or end of the title was dropped.');
    expect(venue.text).toContain('Note: Whitespace at the start or end of the address was dropped.');
    expect(await refusal({ location: { lat: 3, lon: 4, title: ZERO_WIDTH, address: 'x' } })).toContain('request_json.location.title has no visible character.');
    expect(changed.text).toMatch(/<<<([0-9a-f]{6})\nIs it \*\*bold\*\*\?\n\1>>>/);
  });

  it('asks Telegram for limits only where a kind has them', async () => {
    expect((await confirm(await prepare({ contact: { phone: '+15550100', first_name: 'Ann' } }, undefined, '@fixture_group'))).structured).toMatchObject({ state: 'verified' });
    expect((await confirm(await prepare({ location: { lat: 52.52, lon: 13.405 } }, undefined, '@fixture_group'))).structured).toMatchObject({ state: 'verified' });
    expect(callsOf('help.GetAppConfig')).toHaveLength(0);
    await prepare({ dice: DIE }, undefined, '@fixture_group');
    expect(callsOf('help.GetAppConfig')).toHaveLength(1);
    // A refusal of Telegram is explained for these kinds; what it says of a text stays as it was.
    gw.tg.on('messages.SendMedia', () => { throw new GatewayError('TELEGRAM_ERROR', 'Telegram refused: MEDIA_INVALID', { telegramCode: 'MEDIA_INVALID' }); });
    const failing = await prepare({ location: { lat: 1, lon: 2 } }, undefined, '@fixture_group');
    const refused = await confirm(failing);
    expect(sendStore().get(intentOf(failing))).toMatchObject({ state: 'not_sent' });
    expect(refused.text).toContain('Nothing was sent: Telegram does not accept this location in this chat. (Telegram: MEDIA_INVALID)');
    expect(callsOf('help.GetAppConfig')).toHaveLength(1);
  });

  it('sends a dice in the spelling Telegram lists and reports the value without a read-back', async () => {
    dice = [DIE, BALL];
    // The ball is listed without the selector of the emoji form; a keyboard writes it with one.
    const reply = await prepare({ dice: BALL + EMOJI_FORM }, undefined, '@fixture_group');
    expect(reply.text).toContain(`Dice: ${BALL}. Telegram rolls`);
    expect((await prepare({ dice: BALL }, undefined, '@fixture_group')).text).toContain('Nothing new was prepared');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', dice_value: 4 });
    expect((sent().media as Api.InputMediaDice).emoticon).toBe(BALL);
    // Telegram answers with the spelling it keeps; either spelling is the approved dice.
    gw.tg.on('messages.SendMedia', req => deliver(req, message => { (message.media as Api.MessageMediaDice).emoticon = BALL + EMOJI_FORM; }));
    expect((await confirm(await prepare({ dice: BALL, idempotency_key: 'again' }, undefined, '@fixture_group'))).structured).toMatchObject({ state: 'verified' });
    gw.tg.on('messages.SendMedia', req => deliver(req, message => { (message.media as Api.MessageMediaDice).emoticon = DART; }));
    expect((await confirm(await prepare({ dice: BALL, idempotency_key: 'other' }, undefined, '@fixture_group'))).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['dice'] });
    // Without a read-back the value comes from the acknowledgement of Telegram.
    gw.tg.on('messages.SendMedia', req => deliver(req));
    const receipt = await confirm(await prepare({ dice: DIE, verify: 'receipt_only' }, undefined, '@fixture_group'));
    expect(receipt.structured).toMatchObject({ state: 'acknowledged_unverified', dice_value: 4 });
    expect(receipt.text).toContain('read-back was not requested (receipt only). Do not send it again. The dice shows 4.');
    expect(callsOf('channels.GetMessages').filter(call => (call.request as { id: Array<{ id: number }> }).id.some(item => item.id === receipt.structured!.message_id))).toHaveLength(0);
    // A queued dice has not rolled yet.
    const queued = await confirm(await prepare({ dice: DIE, schedule: { in: '3h' } }, undefined, '@fixture_group'));
    expect(queued.structured).toMatchObject({ state: 'scheduled_verified' });
    expect(queued.structured!.dice_value).toBeUndefined();
  });

  it('reads a message again with op=status when the first read failed', async () => {
    const read = (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [channel(), group()], users: [] });
    gw.tg.on('channels.GetMessages', () => { throw new GatewayError('UNAVAILABLE', 'Telegram is unavailable.'); });
    const poll = await prepare({ poll: { answers: ['Yes', 'No'], close_in: '1m', open_answers: true, public_voters: true } }, 'Late?', '@fixture_group');
    const first = await confirm(poll);
    expect(first.structured).toMatchObject({ state: 'acknowledged_unverified' });
    expect(first.text).toContain('the read-back failed (UNAVAILABLE)');
    const roll = await prepare({ dice: DIE }, undefined, '@fixture_group');
    // The value a dice rolled is known from the acknowledgement although the message could not be read.
    expect((await confirm(roll)).structured).toMatchObject({ state: 'acknowledged_unverified', dice_value: 4 });
    // By the time of the next read the timer has run out and a voter has added an answer: the poll is still the approved one.
    clock += 10 * 60_000;
    const media = posts.get(first.structured!.message_id as number)!.media as Api.MessageMediaPoll;
    media.poll.closed = true;
    media.poll.answers.push(new Api.PollAnswer({ text: new Api.TextWithEntities({ text: 'Maybe', entities: [] }), option: Buffer.from('9') }));
    gw.tg.on('channels.GetMessages', read);
    expect((await status(poll)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect((await status(roll)).structured).toMatchObject({ state: 'verified', dice_value: 4 });
  });

  it('passes on a refusal of the configuration only to the kinds that need it, and explains what Telegram refuses', async () => {
    gw.tg.on('help.GetAppConfig', () => { throw new GatewayError('FLOOD_WAIT', 'Telegram asks to wait 30 seconds.', { retryAfter: 30 }); });
    const waiting = await prepare({ poll: { answers: ['Yes', 'No'] } }, 'Q?');
    expect(waiting.isError).toBe(true);
    expect(waiting.text).toContain('FLOOD_WAIT');
    expect(waiting.text).toContain('retry_after: 30');
    expect((await prepare({ dice: DIE }, undefined, '@fixture_group')).text).toContain('FLOOD_WAIT');
    expect(callsOf('help.GetAppConfig')).toHaveLength(2);
    // A contact and a location never ask for the configuration.
    expect((await prepare({ location: { lat: 1, lon: 2 } })).structured).toMatchObject({ state: 'prepared' });
    expect((await prepare({ contact: { phone: '+15550100', first_name: 'Ann' } })).structured).toMatchObject({ state: 'prepared' });
    expect(callsOf('help.GetAppConfig')).toHaveLength(2);

    const cases: Array<[Record<string, unknown>, string | undefined, string, string]> = [
      [{ poll: { answers: ['Yes', 'No'] } }, 'One?', 'CHAT_SEND_POLL_FORBIDDEN', 'This chat does not let the account send polls.'],
      [{ poll: { answers: ['Yes', 'No'] } }, 'Two?', 'POLL_ANSWERS_INVALID', 'Telegram does not accept this number of answers for the poll.'],
      [{ poll: { answers: ['Yes', 'No'] } }, 'Three?', 'POLL_OPTION_DUPLICATE', 'Telegram found two equal answers in the poll.'],
      [{ poll: { answers: ['Yes', 'No'] } }, 'Four?', 'ANONYMOUS_OPEN_INVALID', 'Voters cannot add answers to an anonymous poll. Omit open_answers.'],
      [{ contact: { phone: '+15550109', first_name: 'Ann' } }, undefined, 'PHONE_NUMBER_INVALID', 'Telegram does not accept this phone number for a contact.'],
      [{ location: { lat: 3, lon: 4 } }, undefined, 'MEDIA_INVALID', 'Telegram does not accept this location in this chat.'],
      [{ dice: DIE }, undefined, 'MEDIA_INVALID', 'Telegram does not accept this dice in this chat.'],
    ];
    gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject', value: [] } }));
    for (const [request, content, code, meaning] of cases) {
      const reply = await prepare(request, content);
      expect(reply.isError, reply.text).toBe(false);
      gw.tg.on('messages.SendMedia', () => { throw new GatewayError('TELEGRAM_ERROR', `Telegram refused: ${code}`, { telegramCode: code }); });
      expect((await confirm(reply)).text, code).toContain(`Nothing was sent: ${meaning} (Telegram: ${code})`);
      expect(sendStore().get(intentOf(reply))).toMatchObject({ state: 'not_sent' });
    }
    // A code the gateway has no better words for is passed on as Telegram gave it.
    const other = await prepare({ location: { lat: 5, lon: 6 } });
    gw.tg.on('messages.SendMedia', () => { throw new GatewayError('TELEGRAM_ERROR', 'Telegram refused: CHAT_RESTRICTED', { telegramCode: 'CHAT_RESTRICTED' }); });
    const passed = await confirm(other);
    expect(passed.text).toContain('Telegram refused: CHAT_RESTRICTED');
    expect(passed.text).not.toContain('(Telegram: CHAT_RESTRICTED)');
    // Without the keys in the configuration the documented defaults of Telegram apply: ten answers and a timer of ten minutes.
    expect(await refusal({ poll: { answers: Array.from({ length: 11 }, (_, i) => `a${i}`) } }, 'Defaults?')).toContain('This account may give a poll up to 10 answers; the request has 11.');
    expect(await refusal({ poll: { answers: ['Yes', 'No'], close_in: '11m' } }, 'Defaults?')).toContain('between 5 seconds and 10 min after it is sent; this one would close after 11 min.');
    // A limit that is not a number refuses the request that depends on it, and nothing else.
    const malformed = (key: string) => gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject', value: [{ key, value: { className: 'JsonNumber', value: 1.5 } }] } }));
    malformed('poll_close_period_max');
    expect(await refusal({ poll: { answers: ['Yes', 'No'], close_in: '5m' } }, 'With a timer?')).toContain('Invalid Telegram configuration for poll_close_period_max.');
    expect((await prepare({ poll: { answers: ['Yes', 'No'] } }, 'Without a timer?')).structured).toMatchObject({ state: 'prepared' });
    expect((await prepare({ dice: DIE }, undefined, '@fixture_group')).structured).toMatchObject({ state: 'prepared' });
    expect((await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_group', request_json: '{"kind":"dice"}' })).text).toContain('Dice this account may roll:');
    expect((await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: '{"kind":"poll"}' })).text)
      .toContain('Poll limits: up to 10 answers, a closing timer of up to an unknown length, countries to limit voters to: up to 12 (Telegram configuration of this account).');
    malformed('poll_countries_max');
    expect(await refusal({ poll: { answers: ['Yes', 'No'], countries: ['DE'] } }, 'With countries?')).toContain('Invalid Telegram configuration for poll_countries_max.');
    expect((await prepare({ poll: { answers: ['Yes', 'No'], close_in: '5m' } }, 'No countries?')).structured).toMatchObject({ state: 'prepared' });
    malformed('poll_answers_max');
    expect(await refusal({ poll: { answers: ['Yes', 'No'] } }, 'Any poll?')).toContain('Invalid Telegram configuration for poll_answers_max.');
    expect((await prepare({ location: { lat: 7, lon: 8 } })).structured).toMatchObject({ state: 'prepared' });
  });

  it('serves a reference for every kind whose example the gateway accepts as written', async () => {
    for (const kind of ['poll', 'contact', 'location', 'dice']) {
      const reference = await agent.call('tg_send', { op: 'capabilities', request_json: json({ kind }) });
      expect(reference.text, kind).toContain(`kind=${kind}: one message`);
      const example = JSON.parse(/^Example: (.*)$/m.exec(reference.text)![1]!) as { chat: string; content?: string; request_json: string };
      const reply = await prepare(JSON.parse(example.request_json) as Record<string, unknown>, example.content, '@fixture_group');
      expect(reply.isError, `${kind}: ${reply.text}`).toBe(false);
      expect(reply.structured).toMatchObject({ kind });
    }
    expect(gw.tg.calls.filter(call => call.className === 'messages.SendMedia')).toHaveLength(0);
  });
});
