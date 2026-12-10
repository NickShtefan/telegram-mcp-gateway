import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rawChannel } from '../../__tests__/helpers/fakeTg.js';
import { FakeWeb } from '../../__tests__/helpers/fakeWeb.js';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { gif, mp3, mp4, png } from '../../__tests__/helpers/mediaFiles.js';
import { storedSpecial } from '../../__tests__/helpers/specialMedia.js';
import { PART_BYTES } from '../../services/sendMedia.js';

const CHANNEL = 500;
const GROUP = 600;
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 10, 30, 12, 0, 0);

let gw: TestGateway;
let agent: TestClient;
let clock: number;
let posts: Map<number, Api.Message>;
let queue: Map<number, Api.Message>;
let uploaded: Map<string, Buffer[]>;
/** Media Telegram stored for an uploaded file, by the ID it gave it. */
let stored: Map<string, Api.TypeMessageMedia>;
/** The digest of the bytes each stored file was made of, by the ID Telegram gave it. */
let origin: Map<string, string>;
let nextId: number;
let nextMedia: number;
let web: FakeWeb;
/** Keys of Telegram's configuration for the account. A text stands for a value that is no number. */
let config: Array<[string, number | string]>;
/** What Telegram says about the group for this account: nothing means an ordinary member of a group that forbids nothing. */
let groupRights: Record<string, unknown>;

const channel = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel' });
const group = () => rawChannel(GROUP, { username: 'fixture_group', title: 'Fixture Group', megagroup: true, broadcast: false });
const json = (value: unknown) => JSON.stringify(value);
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const assets = () => gw.services.writeGate.assets;
const sendStore = () => gw.services.writeGate.sendStore;
const callsOf = (prefix: string) => gw.tg.calls.filter(c => c.className.startsWith(prefix));
const digestOf = (asset: string): string => assets().status('user_a', asset).record.sha256;

async function stage(data: Buffer, filename: string): Promise<string> {
  const id = (await assets().begin('user_a', 'agent', { filename, bytes: data.length, sha256: sha(data) })).record.id;
  for (let offset = 0; offset < data.length; offset += assets().policy.chunkBytes) await assets().append('user_a', id, offset, data.subarray(offset, offset + assets().policy.chunkBytes));
  await assets().finalize('user_a', id);
  return id;
}
/** Files that differ in their bytes, so each is an asset of its own. All photos have one shape: only their identity tells them apart. */
const photo = (name: string) => stage(Buffer.concat([png(800, 600), randomBytes(600)]), name);
const report = (name: string) => stage(Buffer.from('%PDF-1.7\n' + randomBytes(40).toString('hex')), name);
const song = (name: string) => stage(mp3(100, { id3: 100 + Math.floor(Math.random() * 900) }), name);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8X'), Buffer.alloc(4), Buffer.from([0, 0, 0, 0]), Buffer.from([255, 1, 0]), Buffer.from([255, 1, 0])]);

/** What Telegram keeps for an uploaded file before any message uses it. */
function keep(media: any): Api.TypeMessageMedia {
  const bytes = Buffer.concat(uploaded.get(media.file.id.toString()) ?? []);
  const id = bigInt(nextMedia++);
  const kept = media.className === 'InputMediaUploadedPhoto'
    ? new Api.MessageMediaPhoto({ photo: new Api.Photo({ id, accessHash: bigInt(7), fileReference: Buffer.from('ref'), date: 1, dcId: 2, sizes: [new Api.PhotoSize({ type: 'x', w: 400, h: 300, size: 100 })] }) })
    : new Api.MessageMediaDocument({ document: new Api.Document({ id, accessHash: bigInt(7), fileReference: Buffer.from('ref'), date: 1, dcId: 2,
      mimeType: media.mimeType, size: bigInt(bytes.length), attributes: media.attributes }) });
  stored.set(id.toString(), kept);
  origin.set(id.toString(), sha(bytes));
  return kept;
}

/** A file as a message shows it: what Telegram stored under the ID the request names, under the spoiler the request asked for. */
function held(input: any): Api.TypeMessageMedia | undefined {
  const kept = input ? stored.get(input.id.id.toString()) : undefined;
  if (!kept) return undefined;
  return kept.className === 'MessageMediaPhoto' ? new Api.MessageMediaPhoto({ photo: kept.photo, spoiler: input.spoiler })
    : new Api.MessageMediaDocument({ document: (kept as Api.MessageMediaDocument).document, spoiler: input.spoiler });
}

/** The poll Telegram stores, with each file in the place the request attached it to. */
function deliver(req: any, change: (media: Api.MessageMediaPoll) => void = () => undefined) {
  const id = nextId++;
  const scheduled = req.scheduleDate !== undefined;
  const media = storedSpecial(req.media, Math.floor(clock / 1000)) as Api.MessageMediaPoll;
  // A file stands where it was attached; a place or a link is stored as Telegram stores it.
  const shown = (input: any, place: Api.TypeMessageMedia | null | undefined) => (input?.id ? held(input) : place ?? undefined);
  (media as { attachedMedia?: Api.TypeMessageMedia }).attachedMedia = shown(req.media.attachedMedia, media.attachedMedia);
  (media.results as { solutionMedia?: Api.TypeMessageMedia }).solutionMedia = shown(req.media.solutionMedia, media.results.solutionMedia);
  media.poll.answers.forEach((answer, index) => { (answer as { media?: Api.TypeMessageMedia }).media = shown(req.media.poll.answers[index].media, (answer as { media?: Api.TypeMessageMedia | null }).media); });
  change(media);
  const message = new Api.Message({ id, peerId: new Api.PeerChannel({ channelId: bigInt(CHANNEL) }), date: scheduled ? req.scheduleDate : Math.floor(clock / 1000),
    message: req.message, entities: req.entities, out: true, post: true, silent: req.silent, media });
  (scheduled ? queue : posts).set(id, message);
  return { className: 'Updates', chats: [], users: [], updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId }, { className: scheduled ? 'UpdateNewScheduledMessage' : 'UpdateNewChannelMessage', message }] };
}

const savePart = (req: { fileId: { toString(): string }; filePart: number; bytes: Buffer }) => {
  const parts = uploaded.get(req.fileId.toString()) ?? [];
  parts[req.filePart] = Buffer.from(req.bytes);
  uploaded.set(req.fileId.toString(), parts);
  return true;
};

beforeEach(async () => {
  clock = START;
  posts = new Map();
  queue = new Map();
  uploaded = new Map();
  stored = new Map();
  origin = new Map();
  nextId = 100;
  nextMedia = 9000;
  config = [['poll_answers_max', 12], ['poll_close_period_max', 2_628_000], ['poll_countries_max', 12]];
  groupRights = {};
  web = new FakeWeb();
  gw = makeTestGateway({ now: () => clock, openUrl: web.open });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  gw.tg.on('contacts.ResolveUsername', (req: { username: string }) => (req.username === 'fixture_group'
    ? { peer: { className: 'PeerChannel', channelId: BigInt(GROUP) }, chats: [group()], users: [] }
    : { peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [channel()], users: [] }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject', value: config.map(([key, value]) => ({ key, value: { className: typeof value === 'number' ? 'JsonNumber' : 'JsonString', value } })) } }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium: false }]);
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('channels.GetChannels', () => ({ chats: [{ ...group(), ...groupRights }], users: [] }));
  gw.tg.on('upload.SaveFilePart', savePart);
  gw.tg.on('upload.SaveBigFilePart', savePart);
  gw.tg.on('messages.UploadMedia', (req: { media: unknown }) => keep(req.media));
  gw.tg.on('messages.SendMedia', req => deliver(req));
  gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [channel()], users: [] }));
  gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => ({ messages: req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : [])), chats: [channel()], users: [] }));
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
  vi.restoreAllMocks();
});

const prepare = (poll: Record<string, unknown>, content = 'Which cover do we print?', extra: Record<string, unknown> = {}, chat = '@fixture_channel') =>
  agent.call('tg_send', { op: 'prepare', chat, content, request_json: json({ poll, ...extra }) });
const confirm = (reply: ToolReply, action?: string) => agent.call('tg_confirm', { approval_id: reply.structured!.approval_id, ...(action ? { action } : {}) });
const status = (reply: ToolReply) => agent.call('tg_send', { op: 'status', request_json: json({ intent_id: reply.structured!.intent_id }) });
const sent = () => gw.tg.last('messages.SendMedia').request;
const sends = () => callsOf('messages.SendMedia').length;
const refusal = async (poll: Record<string, unknown>, extra: Record<string, unknown> = {}, chat?: string): Promise<string> => {
  const reply = await prepare(poll, undefined, extra, chat);
  expect(reply.isError, json(poll) + ' ' + reply.text).toBe(true);
  return reply.text;
};
/** The bytes a file named in the send request was made of. */
const madeOf = (input: any): string | undefined => origin.get(input.id.id.toString());
const A = ['Yes', 'No'];

describe('files of a poll', () => {
  it('attaches each file to its place, uploads nothing before confirmation, and compares each file afterwards', async () => {
    const [cover, proof, second, fourth] = [await photo('cover.png'), await photo('proof.png'), await photo('second.png'), await photo('fourth.png')];
    const reply = await prepare({ answers: ['1', '2', '3', '4', '5'], correct: [2], solution: 'See it.', media: cover, solution_media: proof,
      answer_media: [null, second, null, { media: fourth, as: 'photo' }, null], description: 'Pick **one**.' });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.structured).toMatchObject({ kind: 'poll', pages: 1 });
    // Every file is named with its digest in the place it is attached to.
    expect(reply.text).toMatch(/File shown with the poll: photo, "cover\.png", [^\n]*SHA-256 [0-9a-f]{16}, asset as_[0-9a-f]{12}\./);
    expect(reply.text).toMatch(/File shown with the explanation: photo, "proof\.png", [^\n]*\./);
    expect(reply.text).toMatch(/File of answer 2: photo, "second\.png", [^\n]*\./);
    expect(reply.text).toMatch(/File of answer 4: photo, "fourth\.png", [^\n]*\./);
    expect(reply.text).not.toContain('spoiler');
    expect(reply.text).not.toMatch(/File of answer [135]/);
    expect(reply.text).toContain('The files of the poll are uploaded to Telegram only after confirmation.');
    expect(callsOf('upload.')).toHaveLength(0);
    expect(callsOf('messages.UploadMedia')).toHaveLength(0);

    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    // Each file is stored by Telegram without a message, then named by its ID in the one request that sends the poll.
    expect(callsOf('messages.UploadMedia')).toHaveLength(4);
    expect(sends()).toBe(1);
    const media = sent().media as Api.InputMediaPoll;
    // Four pictures of one shape: each stands where it was approved, told apart by the bytes it was made of.
    expect(madeOf(media.attachedMedia)).toBe(digestOf(cover));
    expect(madeOf(media.solutionMedia)).toBe(digestOf(proof));
    const answers = (media.poll as Api.Poll).answers as unknown as Array<{ text: { text: string }; media?: Api.InputMediaPhoto }>;
    expect(answers.map(answer => (answer.media ? [madeOf(answer.media), answer.media.spoiler ?? null] : null)))
      .toEqual([null, [digestOf(second), null], null, [digestOf(fourth), null], null]);
    expect(sent().message).toBe('Pick one.');
    // A finished transfer is not thrown away for a busy minute of the account queue: every request after an upload may wait for the next one.
    for (const call of callsOf('messages.UploadMedia')) expect(call.options).toMatchObject({ expectedTelegramUserId: '1001', waitBudgetMs: 360_000 });
    expect(gw.tg.last('messages.SendMedia').options).toMatchObject({ write: true, singleAttempt: true, waitBudgetMs: 360_000 });
    // What Telegram stored for each place is journaled before the poll is sent.
    expect(sendStore().steps(String(done.structured!.intent_id))[0]!.evidence).toEqual({ uploaded_parts: 4, parts: 4, poll_files: { media: 'photo:9000', solution: 'photo:9001', answers: [null, 'photo:9002', null, 'photo:9003', null] } });
    // A poll without files waits like any message.
    await confirm(await prepare({ answers: A }, 'No files?'));
    expect(gw.tg.last('messages.SendMedia').options?.waitBudgetMs).toBeUndefined();
    expect(callsOf('messages.UploadMedia')).toHaveLength(4);
  });

  it('sends a file, a place and a link side by side: only the file is uploaded, each stands in its place', async () => {
    const second = await photo('second.png');
    const reply = await prepare({ answers: ['1', '2', '3'], media: { location: { lat: 52.52, lon: 13.405 } },
      answer_media: [second, { link: 'https://example.com/a' }, { location: { lat: 48.8584, lon: 2.2945, title: 'Tower', address: '5 Avenue' } }] });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toMatch(/File of answer 1: photo, "second\.png", [^\n]*\./);
    expect(reply.text).toContain('Shown with answer 2: the link "https://example.com/a".');
    expect(reply.text).toContain('Shown with the poll: the location 52.520000, 13.405000.');
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    expect(callsOf('messages.UploadMedia')).toHaveLength(1);
    const media = sent().media as Api.InputMediaPoll;
    expect(media.attachedMedia?.className).toBe('InputMediaGeoPoint');
    const answers = (media.poll as Api.Poll).answers as unknown as Array<{ media?: Api.TypeInputMedia }>;
    expect(madeOf(answers[0]!.media)).toBe(digestOf(second));
    expect(answers.slice(1).map(answer => answer.media?.className)).toEqual(['InputMediaWebPage', 'InputMediaVenue']);
  });

  it('holds its files from preparation until the plan can no longer run', async () => {
    const [cover, pick] = [await photo('cover.png'), await photo('pick.png')];
    const reply = await prepare({ answers: A, media: cover, answer_media: [null, pick] }, 'Held?');
    const intent = String(reply.structured!.intent_id);
    expect(assets().status('user_a', cover).holders).toEqual([intent]);
    expect(assets().status('user_a', pick).holders).toEqual([intent]);
    const abort = await agent.call('tg_send', { op: 'upload_abort', request_json: json({ asset_id: pick }) });
    expect(abort.text).toContain('Error: ASSET_IN_USE');
    expect(abort.text).toContain(`Asset ${pick} is held by 1 plan(s) that can still run.`);
    await confirm(reply, 'reject');
    expect(assets().status('user_a', cover).holders).toEqual([]);
    expect(assets().status('user_a', pick).holders).toEqual([]);
    // A delivered poll releases its files and keeps them for an hour, like any delivered attachment.
    const again = await prepare({ answers: A, media: cover, answer_media: [null, pick] }, 'Held?');
    expect(assets().status('user_a', pick).holders).toEqual([String(again.structured!.intent_id)]);
    expect((await confirm(again)).structured).toMatchObject({ state: 'verified' });
    expect(assets().status('user_a', pick).holders).toEqual([]);
    expect(assets().status('user_a', pick).record.expiresAt - clock).toBe(3_600_000);
    expect(assets().status('user_a', cover).record.expiresAt - clock).toBe(3_600_000);
  });

  it('knows a file by its bytes, not by the handle it was staged under', async () => {
    const bytes = Buffer.concat([png(800, 600), randomBytes(50)]);
    const first = await stage(bytes, 'cover.png');
    const original = await prepare({ answers: A, media: first }, 'Same?');
    expect((await confirm(original)).structured).toMatchObject({ state: 'verified' });
    await assets().abort('user_a', first);
    const second = await stage(bytes, 'cover.png');
    expect(second).not.toBe(first);
    // The same bytes under another handle are the same request, and a fresh plan of them has the same digest.
    expect((await prepare({ answers: A, media: second }, 'Same?')).text).toContain('Nothing new was prepared');
    const fresh = await prepare({ answers: A, media: second }, 'Same?', { idempotency_key: 'once-more' });
    expect(fresh.structured).toMatchObject({ state: 'prepared', digest: original.structured!.digest });
    // Other bytes under the same name are another request, and so is the same file in another place.
    const other = await stage(Buffer.concat([png(800, 600), randomBytes(50)]), 'cover.png');
    const changed = await prepare({ answers: A, media: other }, 'Same?');
    expect(changed.structured).toMatchObject({ state: 'prepared' });
    expect(changed.structured!.digest).not.toBe(original.structured!.digest);
    await confirm(fresh, 'reject');
    const moved = await prepare({ answers: A, answer_media: [second, null] }, 'Same?');
    expect(moved.structured).toMatchObject({ state: 'prepared' });
    expect(moved.structured!.digest).not.toBe(original.structured!.digest);
  });

  it('reads every file back in its place, by what Telegram stored for it', async () => {
    const differences = async (poll: Record<string, unknown>, content: string, change: (media: Api.MessageMediaPoll) => void): Promise<ToolReply> => {
      gw.tg.on('messages.SendMedia', req => deliver(req, change));
      return confirm(await prepare(poll, content));
    };
    const [cover, pick, other] = [await photo('cover.png'), await photo('pick.png'), await photo('other.png')];
    // The poll arrives without its file, or with a file on an answer that nobody attached.
    expect((await differences({ answers: A, media: other }, 'Lost?', media => { (media as { attachedMedia?: unknown }).attachedMedia = undefined; })).structured)
      .toMatchObject({ state: 'acknowledged_unverified', differences: ['media (missing)'] });
    expect((await differences({ answers: A }, 'Added?', media => { (media.poll.answers[1] as { media?: unknown }).media = [...stored.values()][0]; })).structured)
      .toMatchObject({ state: 'acknowledged_unverified', differences: ['answer 2 media (not approved)'] });
    // A file that arrives as another kind of file than the approved one.
    const paper = await report('paper.pdf');
    expect((await differences({ answers: A, media: { media: paper, as: 'document' } }, 'Another kind?', media => { (media as { attachedMedia?: unknown }).attachedMedia = [...stored.values()][0]; })).structured)
      .toMatchObject({ state: 'acknowledged_unverified', differences: ['media (another kind)'] });
    // A file is compared like a single attachment: what differs about it is named with its place.
    expect((await differences({ answers: A, answer_media: [null, pick] }, 'Hidden?', media => { ((media.poll.answers[1] as { media?: { spoiler?: boolean } }).media!).spoiler = true; })).structured)
      .toMatchObject({ state: 'acknowledged_unverified', differences: ['answer 2 media (spoiler)'] });
    // Two pictures of one shape that changed places: only what Telegram stored for each place tells.
    const swap = (media: Api.MessageMediaPoll): void => {
      const first = media.poll.answers[0] as { media?: unknown };
      const attached = media as { attachedMedia?: unknown };
      [attached.attachedMedia, first.media] = [first.media, attached.attachedMedia];
    };
    const swapped = await differences({ answers: A, media: cover, answer_media: [pick, null] }, 'Swapped?', swap);
    expect(swapped.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['media (another file)', 'answer 1 media (another file)'] });
    // A later status call reads the journal of the plan: it reports the same, and "verified" once the files stand where they belong.
    expect((await status(swapped)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['media (another file)', 'answer 1 media (another file)'] });
    swap(posts.get(Number(swapped.structured!.message_id))!.media as Api.MessageMediaPoll);
    expect((await status(swapped)).structured).toMatchObject({ state: 'verified', differences: [] });
    // The same between two later answers: every answer is compared with what was stored for that very answer.
    const [second, fourth] = [await photo('second.png'), await photo('fourth.png')];
    const later = (media: Api.MessageMediaPoll): void => {
      const [a, b] = [media.poll.answers[1] as { media?: unknown }, media.poll.answers[3] as { media?: unknown }];
      [a.media, b.media] = [b.media, a.media];
    };
    expect((await differences({ answers: ['1', '2', '3', '4', '5'], answer_media: [null, second, null, fourth, null] }, 'Later answers?', later)).structured)
      .toMatchObject({ state: 'acknowledged_unverified', differences: ['answer 2 media (another file)', 'answer 4 media (another file)'] });
    // Two documents of one name, size and type are told apart the same way.
    const sheet = (): Promise<string> => stage(Buffer.from('%PDF-1.7\n' + randomBytes(40).toString('hex')), `sheet-${randomBytes(4).toString('hex')}.pdf`);
    const twins = { media: { media: await sheet(), as: 'document', filename: 'sheet.pdf' }, solution_media: { media: await sheet(), as: 'document', filename: 'sheet.pdf' } };
    expect((await differences({ answers: A, correct: [1], solution: 'See it.', ...twins }, 'Documents?', media => {
      const [attached, results] = [media as { attachedMedia?: unknown }, media.results as { solutionMedia?: unknown }];
      [attached.attachedMedia, results.solutionMedia] = [results.solutionMedia, attached.attachedMedia];
    })).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['media (another file)', 'solution_media (another file)'] });
    // A poll in the schedule queue is compared like a published one.
    gw.tg.on('messages.SendMedia', req => deliver(req, swap));
    const queued = await confirm(await prepare({ answers: A, media: cover, answer_media: [pick, null] }, 'Queued and swapped?', { schedule: { in: '3h' } }));
    expect(queued.structured).toMatchObject({ namespace: 'scheduled', differences: ['media (another file)', 'answer 1 media (another file)'] });
    expect(queued.structured!.state).not.toBe('scheduled_verified');
    // A place that Telegram answers as empty is a place without a file.
    expect((await differences({ answers: A }, 'Empty?', media => {
      (media as { attachedMedia?: unknown }).attachedMedia = new Api.MessageMediaEmpty();
      (media.results as { solutionMedia?: unknown }).solutionMedia = null;
      media.poll.answers.forEach(answer => { (answer as { media?: unknown }).media = null; });
    })).structured).toMatchObject({ state: 'verified', differences: [] });
  });

  it('compares the file of the explanation whenever Telegram shows the explanation', async () => {
    const [proof, sheet, cover] = [await report('proof.pdf'), await photo('sheet.png'), await photo('cover.png')];
    const quiz = await prepare({ answers: ['3', '4'], correct: [2], solution: 'See the proof.', solution_media: { media: proof, as: 'document' }, media: sheet }, 'What is 2 + 2?');
    expect(quiz.isError, quiz.text).toBe(false);
    expect(quiz.text).toMatch(/File shown with the explanation: document, "proof\.pdf", [^\n]*\./);
    expect((await confirm(quiz)).structured).toMatchObject({ state: 'verified', differences: [] });
    expect(madeOf((sent().media as Api.InputMediaPoll).solutionMedia)).toBe(digestOf(proof));
    expect(((sent().media as Api.InputMediaPoll).solutionMedia as Api.InputMediaDocument).className).toBe('InputMediaDocument');

    const outcome = async (poll: Record<string, unknown>, content: string, change: (media: Api.MessageMediaPoll) => void) => {
      gw.tg.on('messages.SendMedia', req => deliver(req, change));
      return (await confirm(await prepare(poll, content))).structured;
    };
    const results = (media: Api.MessageMediaPoll) => media.results as { solutionMedia?: unknown; solution?: unknown; solutionEntities?: unknown; results?: unknown };
    const explained = { answers: ['3', '4'], correct: [2], solution: 'See the proof.' };
    // The explanation came back and its file did not: the file is missing.
    expect(await outcome({ ...explained, solution_media: cover }, 'Lost proof?', media => { results(media).solutionMedia = undefined; }))
      .toMatchObject({ state: 'acknowledged_unverified', differences: ['solution_media (missing)'] });
    // The key came back without the explanation and without the file: still the view of the author.
    expect(await outcome({ answers: ['3', '4'], correct: [2], solution_media: cover }, 'Key only?', media => { results(media).solutionMedia = undefined; }))
      .toMatchObject({ state: 'acknowledged_unverified', differences: ['solution_media (missing)'] });
    // The explanation came back without the key and without the file: the view of the author all the same.
    expect(await outcome({ ...explained, solution_media: cover }, 'Explanation only?', media => { Object.assign(results(media), { solutionMedia: undefined, results: null }); }))
      .toMatchObject({ state: 'acknowledged_unverified', differences: ['solution_media (missing)'] });
    // A file on the explanation that nobody approved.
    expect(await outcome(explained, 'Added proof?', media => { results(media).solutionMedia = [...stored.values()][0]; }))
      .toMatchObject({ state: 'acknowledged_unverified', differences: ['solution_media (not approved)'] });
    // Another stored file than the one that was uploaded for the explanation.
    expect(await outcome({ ...explained, solution_media: cover, media: sheet }, 'Other proof?', media => { results(media).solutionMedia = (media as { attachedMedia?: unknown }).attachedMedia; }))
      .toMatchObject({ state: 'acknowledged_unverified', differences: ['solution_media (another file)'] });
    // A reader who is shown neither the key nor the explanation is not shown its file: that is not a difference.
    expect(await outcome({ ...explained, solution_media: cover }, 'Reduced view?', media => { Object.assign(results(media), { solutionMedia: undefined, solution: null, solutionEntities: null, results: null }); }))
      .toMatchObject({ state: 'verified', differences: [] });
  });

  it('sends nothing when a file cannot be stored as approved, access is revoked or the owner stops the upload', async () => {
    const picture = await photo('picture.png');
    // Telegram decides what an upload becomes: a photo it kept as a file stops the poll before it is sent.
    gw.tg.on('messages.UploadMedia', () => new Api.MessageMediaDocument({ document: new Api.Document({ id: bigInt(1), accessHash: bigInt(1), fileReference: Buffer.from('r'), date: 1, dcId: 2, mimeType: 'image/png', size: bigInt(10), attributes: [] }) }));
    const refused = await confirm(await prepare({ answers: A, media: picture }, 'As a photo?'));
    expect(refused.text).toContain('The file of the poll: Telegram stored this file as a file, not as the approved photo. Nothing was sent. Give the file another "as".');
    // An answer takes no file as it is, so the advice names no other presentation.
    expect((await confirm(await prepare({ answers: A, answer_media: [null, picture] }, 'On an answer?'))).text).toContain('The file of answer 2: Telegram stored this file as a file, not as the approved photo. Nothing was sent. Use another file for this answer.');
    gw.tg.on('messages.UploadMedia', () => new Api.MessageMediaEmpty());
    expect((await confirm(await prepare({ answers: A, answer_media: [null, picture] }, 'Nothing stored?'))).text).toContain('The file of answer 2: Telegram did not return the file it stored. Nothing was sent.');
    expect(sends()).toBe(0);

    // A staged file that is no longer the approved one stops the poll before anything is uploaded, whichever place it has.
    gw.tg.on('messages.UploadMedia', (req: { media: unknown }) => keep(req.media));
    const [kept, replaced] = [await photo('kept.png'), await photo('replaced.png')];
    const tampered = await prepare({ answers: A, media: kept, answer_media: [null, replaced] }, 'Replaced?');
    const uploads = callsOf('upload.').length;
    // The record of the second file names other bytes than the approved ones.
    const resolve = assets().resolve.bind(assets());
    const changed = vi.spyOn(assets(), 'resolve').mockImplementation((...args: Parameters<typeof resolve>) => resolve(...args).map((record, index) => (index === 1 ? { ...record, sha256: 'f'.repeat(64) } : record)));
    expect((await confirm(tampered)).text).toContain('The file of answer 2: the staged file is not the approved one. Prepare the request again.');
    changed.mockRestore();
    expect(callsOf('upload.')).toHaveLength(uploads);
    // Bytes that changed on disk under an unchanged record are found when the file is read for its upload: the first file went out, the poll did not.
    const [first, second] = [await photo('first.png'), await photo('second.png')];
    const forged = await prepare({ answers: A, media: first, answer_media: [null, second] }, 'Forged?');
    writeFileSync(join(gw.home, 'staging', `${second}.bin`), Buffer.concat([png(800, 600), randomBytes(700)]));
    expect((await confirm(forged)).text).toContain(`The staged file of asset ${second} is not the approved one. Nothing was sent.`);
    expect(sends()).toBe(0);

    // The grant is revoked while the bytes of the first file travel: Telegram is not asked to store that file, nor any later one.
    gw.tg.on('messages.UploadMedia', (req: { media: unknown }) => keep(req.media));
    const before = callsOf('messages.UploadMedia').length;
    gw.tg.on('upload.SaveFilePart', (req: Parameters<typeof savePart>[0]) => {
      gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: '-1000000000500', effect: 'deny' });
      return savePart(req);
    });
    const revoked = await prepare({ answers: A, media: await photo('a.png'), answer_media: [await photo('b.png'), null] }, 'Revoked?');
    expect((await confirm(revoked)).text).toContain('Error: ACCESS_DENIED');
    expect(callsOf('messages.UploadMedia')).toHaveLength(before);
    expect(sends()).toBe(0);
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: '-1000000000500', effect: 'allow' });
    expect((await status(revoked)).structured).toMatchObject({ state: 'not_sent', code: 'ACCESS_DENIED' });

    // The owner rejects while the bytes travel: the upload stops before Telegram stores the file.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    gw.tg.on('upload.SaveFilePart', async (req: Parameters<typeof savePart>[0]) => { await gate; return savePart(req); });
    gw.services.writeGate.sendPlans.confirmWaitMs = 40;
    const stopped = await prepare({ answers: A, media: await photo('c.png') }, 'Stopped?');
    expect((await confirm(stopped)).text).toContain('Confirmed and still running');
    expect((await confirm(stopped, 'reject')).text).toContain('The upload is being stopped and no message is sent');
    release();
    await vi.waitFor(async () => expect((await status(stopped)).structured).toMatchObject({ state: 'not_sent' }));
    expect(callsOf('messages.UploadMedia')).toHaveLength(before);
    expect(sends()).toBe(0);
  });

  it('refuses a file where a poll cannot take it, with the place and a way that works', async () => {
    const [picture, tune, paper] = [await photo('picture.png'), await song('tune.mp3'), await report('paper.pdf')];
    expect(await refusal({ answers: A, solution_media: picture })).toContain('request_json.poll.solution_media is shown with the explanation of a quiz: add "correct", for example [1].');
    expect(await refusal({ answers: A, answer_media: [picture] })).toContain('request_json.poll.answer_media lists one entry per answer, null for an answer without a file: the poll has 2 answers and the list 1 entries.');
    expect(await refusal({ answers: A, answer_media: [null, null] })).toContain('request_json.poll.answer_media names no file, place or link. Omit it.');
    expect(await refusal({ answers: A, media: picture, answer_media: [picture, null] })).toContain(`request_json.poll names asset ${picture} twice. A staged file is attached once; for the same picture in two places, stage a copy of it under another name.`);
    expect(await refusal({ answers: A, media: { media: picture, caption: 'x' } })).toContain('request_json.poll.media: unknown key "caption". Keys: media, location, link, as, filename, mime, title, performer, width, height, duration.');
    // Telegram dropped the spoiler of every file of a poll in the test channel: one that would be lost is not approved.
    expect(await refusal({ answers: A, media: { media: picture, spoiler: true } })).toContain('request_json.poll.media: unknown key "spoiler". Keys: media, location, link, as, filename, mime, title, performer, width, height, duration. Telegram shows the files of a poll openly: it keeps no spoiler there.');
    expect(await refusal({ answers: A, answer_media: [null, { media: picture, spoiler: false }] })).toContain('request_json.poll.answer_media.1: unknown key "spoiler". Keys: media, location, link, as, filename, mime, title, performer, width, height, duration. Telegram shows the files of a poll openly');
    expect(await refusal({ answers: A, correct: [1], solution_media: { media: picture, caption: 'x' } })).toContain('request_json.poll.solution_media: unknown key "caption". Keys: media, location, link, as, filename, mime, title, performer, width, height, duration.');
    // Names and tags of a file are checked where they are written.
    expect(await refusal({ answers: A, media: { media: paper, as: 'document', filename: 'a/b.pdf' } })).toContain('request_json.poll.media.filename is a file name without path separators.');
    expect(await refusal({ answers: A, correct: [1], solution_media: { media: tune, title: 'A\nB' } })).toContain('request_json.poll.solution_media.title is one line without control characters, line breaks or directional marks.');
    expect(await refusal({ answers: A, answer_media: [null, { media: picture, filename: '..' }] })).toContain('request_json.poll.answer_media.1.filename is a single file name of up to 255 bytes.');
    expect(await refusal({ answers: A, media: { media: picture, as: 'voice' } })).toContain('request_json.poll.media.as:');
    expect(await refusal({ answers: A, media: 'as_000000000000' })).toMatch(/NOT_FOUND|not found|no staged/i);
    // A file named beside the poll is pointed to its place inside it. A key that no file of a poll takes is not sent there.
    expect(await refusal({ answers: A }, { filename: 'x.png' })).toContain('request_json.filename does not apply to "kind":"poll". The files of a poll are given inside it');
    expect(await refusal({ answers: A }, { spoiler: true })).toContain('request_json.spoiler does not apply to "kind":"poll". Telegram shows the files of a poll openly: it keeps no spoiler there.');
    for (const stray of [{ ttl_seconds: 5 }, { caption_above: true }]) expect(await refusal({ answers: A }, stray), json(stray)).not.toContain('given inside it');
    expect(await refusal({ answers: A }, { media: picture })).toContain('request_json.media does not apply to "kind":"poll". The files of a poll are given inside it, as poll.media, poll.solution_media and poll.answer_media, each an asset ID or an object with the options of that file.');
    // An answer takes a picture or a sticker; the poll and its explanation take no sticker.
    expect(await refusal({ answers: A, answer_media: [tune, null] })).toContain('The file of answer 1 is an audio file; an answer takes photo, video, animation or sticker.');
    const asDocument = await refusal({ answers: A, answer_media: [null, { media: paper, as: 'document' }] });
    expect(asDocument).toContain('The file of answer 2 is a document; an answer takes photo, video, animation or sticker.');
    expect(asDocument).not.toContain('sticker"}');
    // The rule is applied to every file, not to the first one.
    expect(await refusal({ answers: A, answer_media: [picture, tune] })).toContain('The file of answer 2 is an audio file; an answer takes photo, video, animation or sticker.');
    const wave = await stage(Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08]), randomBytes(3000)]), 'wave.tgs');
    expect(await refusal({ answers: A, media: { media: wave, as: 'sticker' } })).toContain('The file of the poll is a sticker; a poll and its explanation take photo, video, animation, audio or document.');
    expect(await refusal({ answers: A, correct: [1], solution_media: { media: wave, as: 'sticker' } })).toContain('The file of the explanation is a sticker; a poll and its explanation take photo, video, animation, audio or document.');
    const sticker = await prepare({ answers: A, answer_media: [{ media: wave, as: 'sticker' }, null] }, 'A sticker on an answer?');
    expect(sticker.text).toMatch(/File of answer 1: sticker, "wave\.tgs", [^\n]*application\/x-tgsticker/);
    await confirm(sticker, 'reject');
    // A WebP is a document until the request says it is a sticker: the refusal says so.
    expect(await refusal({ answers: A, answer_media: [await stage(WEBP, 'face.webp'), null] })).toMatch(/The file of answer 1 is a document; an answer takes photo, video, animation or sticker\. Write the entry as \{"media":"as_[0-9a-f]{12}","as":"sticker"\}\./);
    // A presentation the file cannot have is refused with the file it is about. The advice fits the place: an answer takes no document.
    expect(await refusal({ answers: A, media: { media: paper, as: 'photo' } })).toContain(`The file of the poll: "as":"photo" needs a JPEG or PNG image; asset ${paper} is PDF. Use "as":"document" to send the file as it is.`);
    expect(await refusal({ answers: A, correct: [1], solution_media: { media: paper, as: 'photo' } })).toContain(`The file of the explanation: "as":"photo" needs a JPEG or PNG image; asset ${paper} is PDF. Use "as":"document" to send the file as it is.`);
    const onAnswer = await refusal({ answers: A, answer_media: [null, { media: paper, as: 'photo' }] });
    expect(onAnswer).toContain(`The file of answer 2: "as":"photo" needs a JPEG or PNG image; asset ${paper} is PDF. An answer takes a photo, video, animation or sticker.`);
    expect(onAnswer).not.toContain('"as":"document"');
    // Options of a file stand in the object of that file, not beside the poll.
    const bare = await stage(mp4({ video: [0, 0], seconds: 5 }), 'raw.mp4');
    expect(await refusal({ answers: A, media: bare })).toContain(`The file of the poll: The file does not state its width, height. Add "width", "height" to the object of this file, {"media":"${bare}", ...}.`);
    expect((await prepare({ answers: A, media: { media: bare, width: 640, height: 360 } }, 'Sized?')).isError).toBe(false);
    // An option that fits no file of an answer is answered with what to do there, not with a presentation an answer cannot have.
    expect(await refusal({ answers: A, answer_media: [{ media: picture, filename: 'x.png' }, null] })).toContain('The file of answer 1: A photo keeps no file name. Omit "filename".');
    expect(await refusal({ answers: A, answer_media: [{ media: picture, mime: 'image/png' }, null] })).toContain('The file of answer 1: mime does not apply to the file of an answer: its type is taken from the file. Omit "mime".');
    expect(await refusal({ answers: A, answer_media: [{ media: picture, title: 'T' }, null] })).toContain('The file of answer 1: title and performer do not apply to the file of an answer. Omit them.');
    expect(await refusal({ answers: A, answer_media: [{ media: picture, duration: 3 }, null] })).toContain('The file of answer 1: duration applies to a video or animation.');
    expect(await refusal({ answers: A, media: { media: picture, width: 10, height: 10 } })).toContain('The file of the poll: width and height apply to a video or animation.');
    expect(await refusal({ answers: A, media: { media: picture, filename: 'x.png' } })).toContain('The file of the poll: A photo keeps no file name. Use "as":"document" to keep one.');
    expect(sends()).toBe(0);
    expect(callsOf('upload.')).toHaveLength(0);
  });

  it('leaves time for the upload: a schedule, a closing date and the size of a file', async () => {
    const picture = await photo('picture.png');
    // A scheduled poll with files leaves time for their upload, like any message with a file.
    expect(await refusal({ answers: A, media: picture }, { schedule: { in: '1m' } })).toContain('The upload of this file takes about 1 minutes after confirmation. Schedule the message at least 3 minutes ahead.');
    const later = await prepare({ answers: A, media: picture, close_in: '10m' }, 'Later?', { schedule: { in: '3h' } });
    expect(later.isError, later.text).toBe(false);
    expect((await confirm(later)).structured).toMatchObject({ state: 'scheduled_verified', differences: [] });
    expect(sent()).toMatchObject({ scheduleDate: START / 1000 + 3 * 3600 });
    expect((sent().media.poll as Api.Poll).closeDate).toBe(START / 1000 + 3 * 3600 + 600);

    // A closing date inside the time of the upload would send the poll closed.
    const at = (seconds: number) => new Date(START + seconds * 1000).toISOString().replace('.000', '');
    expect(await refusal({ answers: A, media: picture, close_at: at(30) }))
      .toContain('The upload of this file takes about 1 minute after confirmation, and the poll has to be open when it is sent. Give a close_at at least 2 minutes ahead, or use close_in, which counts from the moment the poll is sent.');
    expect(await refusal({ answers: A, media: picture, close_at: at(64) })).toContain('The upload of this file takes about 1 minute after confirmation');
    const edge = await prepare({ answers: A, media: picture, close_at: at(65) }, 'On the edge?');
    expect(edge.isError, edge.text).toBe(false);
    await confirm(edge, 'reject');
    // Without a file the same closing date is fine: nothing stands between confirmation and the request.
    const quick = await prepare({ answers: A, close_at: at(30) }, 'Quick?');
    expect(quick.isError, quick.text).toBe(false);
    await confirm(quick, 'reject');
    // The upload took longer than expected: the closing date is checked again when the request leaves, and nothing is sent.
    const timed = await prepare({ answers: A, media: picture, close_at: at(120) }, 'Timed?');
    expect(timed.isError, timed.text).toBe(false);
    const before = sends();
    gw.tg.on('upload.SaveFilePart', (req: Parameters<typeof savePart>[0]) => { clock += 10 * 60_000; return savePart(req); });
    const late = await confirm(timed);
    expect(late.text).toContain('The poll would close 8 min before it is sent: its closing date came too near while the files were uploaded. Prepare it again with a later close_at, or with close_in.');
    expect(sends()).toBe(before);
    expect((await status(timed)).structured).toMatchObject({ state: 'not_sent', code: 'INVALID_ARGUMENT' });
    clock = START;
    // The poll has to be open for 5 seconds when it leaves: with 4 left it is not sent, with 5 it is.
    gw.tg.on('upload.SaveFilePart', (req: Parameters<typeof savePart>[0]) => { clock += 116_000; return savePart(req); });
    expect((await confirm(await prepare({ answers: A, media: picture, close_at: at(120) }, 'Four seconds?'))).text).toContain('The poll would close 4 s after it is sent: its closing date came too near while the files were uploaded.');
    expect(sends()).toBe(before);
    clock = START;
    gw.tg.on('upload.SaveFilePart', (req: Parameters<typeof savePart>[0]) => { clock += 115_000; return savePart(req); });
    expect((await confirm(await prepare({ answers: A, media: picture, close_at: at(120) }, 'Five seconds?'))).structured).toMatchObject({ state: 'verified' });
    expect(sends()).toBe(before + 1);
    gw.tg.on('upload.SaveFilePart', savePart);
    clock = START;
    // An approval that waited too long is refused before the upload, not after it.
    const waited = await prepare({ answers: A, media: picture, close_at: at(600) }, 'Waited?');
    clock += 570_000;
    const parts = callsOf('upload.').length;
    expect((await confirm(waited)).text).toContain('The upload of this file takes about 1 minute after confirmation, and the poll has to be open when it is sent.');
    expect(callsOf('upload.')).toHaveLength(parts);
    expect(sends()).toBe(before + 1);
    clock = START;
    // A poll without files that ran out of time on its way says so in its own words.
    const plain = await prepare({ answers: A, close_at: at(60) }, 'No files, late?');
    const invoke = gw.tg.invoke.bind(gw.tg);
    gw.tg.invoke = ((id: string, request: { className?: string }, options: never) => { if (request.className === 'messages.SendMedia') clock += 58_000; return invoke(id, request as never, options); }) as typeof gw.tg.invoke;
    expect((await confirm(plain)).text).toContain('The poll would close 2 s after it is sent: its closing date came too near before the request left.');
    gw.tg.invoke = invoke;
    expect(sends()).toBe(before + 1);
    clock = START;

    // A file larger than the account may upload is refused before approval.
    config.push(['upload_max_fileparts_default', 2], ['upload_max_fileparts_premium', 4]);
    const big = await stage(Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(3 * PART_BYTES)]), 'big.pdf');
    expect(await refusal({ answers: A, media: { media: big, as: 'document' } }))
      .toContain(`The file of the poll has ${3 * PART_BYTES + 9} bytes; this account may upload up to ${2 * PART_BYTES} bytes (Telegram Premium doubles that).`);
    // Every file is measured, not the first one.
    expect(await refusal({ answers: A, correct: [1], media: picture, solution_media: { media: big, as: 'document' } })).toContain(`The file of the explanation has ${3 * PART_BYTES + 9} bytes;`);
  });

  it('asks a group whether the account may send each kind of file there', async () => {
    const [picture, paper] = [await photo('picture.png'), await report('paper.pdf')];
    const toGroup = (poll: Record<string, unknown>) => prepare(poll, 'In the group?', {}, '@fixture_group');
    groupRights = { defaultBannedRights: { className: 'ChatBannedRights', sendPhotos: true } };
    const forbidden = await toGroup({ answers: A, media: picture });
    expect(forbidden.text).toContain('Error: WRITE_FORBIDDEN\nThe file of the poll is a photo, and this group does not let the account send one. Leave the file out, or ask an admin of the group to send the poll.');
    expect((await toGroup({ answers: A, answer_media: [null, picture] })).text).toContain('The file of answer 2 is a photo, and this group does not let the account send one.');
    // Another kind of file is not touched by that ban, and the ban of this member alone counts like the ban of all.
    const allowed = await toGroup({ answers: A, media: { media: paper, as: 'document' } });
    expect(allowed.isError, allowed.text).toBe(false);
    await confirm(allowed, 'reject');
    groupRights = { defaultBannedRights: { className: 'ChatBannedRights' }, bannedRights: { className: 'ChatBannedRights', sendDocs: true } };
    expect((await toGroup({ answers: A, media: { media: paper, as: 'document' } })).text).toContain('The file of the poll is a document, and this group does not let the account send one.');
    // Each kind of file has a right of its own, and every file of the poll is asked about.
    const clip = await stage(Buffer.concat([mp4({ video: [1280, 720], audio: true, seconds: 12 }), randomBytes(600)]), 'clip.mp4');
    const loop = await stage(gif(3), 'loop.gif');
    const tune = await song('tune.mp3');
    const wave = await stage(Buffer.concat([Buffer.from([0x1f, 0x8b, 0x08]), randomBytes(3000)]), 'wave.tgs');
    const kinds: Array<[string, Record<string, unknown>, string]> = [
      ['sendVideos', { answers: A, media: clip }, 'The file of the poll is a video, and this group'],
      ['sendGifs', { answers: A, answer_media: [loop, null] }, 'The file of answer 1 is an animation, and this group'],
      ['sendAudios', { answers: A, media: tune }, 'The file of the poll is an audio file, and this group'],
      ['sendStickers', { answers: A, answer_media: [null, { media: wave, as: 'sticker' }] }, 'The file of answer 2 is a sticker, and this group'],
      ['sendDocs', { answers: A, correct: [1], media: picture, solution_media: { media: paper, as: 'document' } }, 'The file of the explanation is a document, and this group'],
    ];
    for (const [right, poll, refusalText] of kinds) {
      groupRights = { defaultBannedRights: { className: 'ChatBannedRights', [right]: true } };
      expect((await toGroup(poll)).text, right).toContain(refusalText);
      // The same poll is fine where only another kind of file is forbidden.
      groupRights = { defaultBannedRights: { className: 'ChatBannedRights', ...Object.fromEntries(['sendPhotos', 'sendVideos', 'sendGifs', 'sendAudios', 'sendDocs', 'sendStickers'].filter(name => name !== right && !(right === 'sendDocs' && name === 'sendPhotos')).map(name => [name, true])) } };
      const other = await toGroup(poll);
      expect(other.isError, right + ' ' + other.text).toBe(false);
      await confirm(other, 'reject');
    }
    // The reference of the kind names the forbidden files for that group in advance.
    groupRights = { defaultBannedRights: { className: 'ChatBannedRights', sendPhotos: true, sendDocs: true } };
    const facts = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_group', request_json: json({ kind: 'poll' }) });
    expect(facts.text).toContain('Polls: allowed for this account (Telegram group rights). Files this group forbids in a poll: photo, document.');
    groupRights = {};
    expect((await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_group', request_json: json({ kind: 'poll' }) })).text).not.toContain('forbids');
    // An admin sends whatever the members may not.
    groupRights = { defaultBannedRights: { className: 'ChatBannedRights', sendPhotos: true, sendDocs: true }, adminRights: { className: 'ChatAdminRights' } };
    expect((await toGroup({ answers: A, media: picture })).isError).toBe(false);
    expect(sends()).toBe(0);
    expect(callsOf('upload.')).toHaveLength(0);
  });

  it('notes what it adjusted about a file, and states the limits of a destination', async () => {
    // An Ogg stream of an unknown codec has no length the gateway can read.
    const odd = await stage(Buffer.concat([Buffer.from('OggS'), Buffer.alloc(60)]), 'odd.ogg');
    const noted = await prepare({ answers: A, media: odd }, 'Noted?');
    expect(noted.text).toContain('Note: The file of the poll: The file does not state its length, so players show 0:00. Add "duration" in seconds to set it.');
    expect(noted.text).toContain('The file of the poll is uploaded to Telegram only after confirmation.');
    // A dice has neither a text nor a file: its reference states no limit of either.
    expect((await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: json({ kind: 'dice' }) })).text).not.toMatch(/Caption limit|Description limit|Upload limit/);
    const limits = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: json({ kind: 'poll' }) });
    expect(limits.text).toContain('Description limit, the caption limit: 1024 characters (Telegram configuration of this account).');
    expect(limits.text).toMatch(/Upload limit: \d+ bytes per file \(Telegram\), \d+ bytes per staged file and \d+ bytes staged per profile \(gateway owner settings\)\./);
    expect(limits.text).toContain('A poll with attachments cannot be closed by tg_edit_post or forwarded by this gateway.');
    const index = (await agent.call('tg_send', { op: 'capabilities' })).text;
    expect(index).toContain('it prints one asset ID (as_...) per file. An https URL of a file stands in place of an ID.');
    gw.config.urlFiles = false;
    const off = (await agent.call('tg_send', { op: 'capabilities' })).text;
    expect(off).toContain('it prints one asset ID (as_...) per file. Files by URL are off on this gateway (owner setting TG_MCP_URL_FILES).');
    expect(off).not.toContain('https://a.example');
    expect(off).toContain('- media: {"media":"as_1a2b3c4d5e6f"}; content is the caption');
    expect(off).not.toContain('An https URL');
    gw.config.urlFiles = true;
    // Invisible characters in the name of a file are named with the place of the file.
    const hidden = await stage(Buffer.concat([png(800, 600), randomBytes(20)]), `co${String.fromCharCode(0x200b)}ver.png`);
    expect((await prepare({ answers: A, answer_media: [null, hidden] }, 'Hidden?')).text).toContain('Note: The file of answer 2, in the file name or audio tags: Invisible characters');
  });

  it('asks Telegram for the caption and upload limits only when a poll needs them, and for the configuration once', async () => {
    const reads = () => ['help.GetConfig', 'users.GetUsers', 'help.GetAppConfig'].map(name => callsOf(name).length);
    // A poll without a description and without files needs the limits of polls only.
    const plain = await prepare({ answers: A }, 'Plain?');
    expect(reads()).toEqual([0, 0, 1]);
    await confirm(plain, 'reject');
    // A description or a file adds the caption and upload limits, from the same reading of the configuration.
    const described = await prepare({ answers: A, description: 'With a description.' }, 'Described?');
    expect(reads()).toEqual([1, 1, 2]);
    expect((await confirm(described)).structured).toMatchObject({ state: 'verified' });
    expect(reads()).toEqual([2, 2, 3]);
    await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: json({ kind: 'poll' }) });
    expect(reads()).toEqual([3, 3, 4]);
    // An unknown user in a description is refused before approval, like in any text.
    expect((await prepare({ answers: A, description: 'Ask [Ann](tg://user?id=777).' }, 'Mention?')).text).toContain('User 777 is not known to this account. Resolve them with tg_resolve first, then prepare again.');
    // A caption limit that is no number refuses a description, not a poll without one; the reference then leaves the limit out.
    config.push(['caption_length_limit_default', 'many']);
    expect((await prepare({ answers: A, description: 'With a description.' }, 'No limit?')).text).toContain('Error: UNAVAILABLE');
    const without = await prepare({ answers: A }, 'Still plain?');
    expect(without.isError, without.text).toBe(false);
    const reference = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: json({ kind: 'poll' }) });
    expect(reference.isError, reference.text).toBe(false);
    expect(reference.text).toContain('Poll limits: up to 12 answers');
    expect(reference.text).not.toContain('Description limit');
  });
});

describe('files of a poll named by URL', () => {
  it('downloads each at preparation and attaches it to its place, beside staged files', async () => {
    const cover = Buffer.concat([png(800, 600), randomBytes(600)]);
    const answer = Buffer.concat([png(800, 600), randomBytes(600)]);
    web.file('https://cdn.example/cover.png', cover, { 'content-type': 'image/png' });
    web.file('https://cdn.example/answers/2', answer, { 'content-type': 'image/png' });
    const staged = await photo('fourth.png');
    const reply = await prepare({ answers: ['1', '2', '3', '4'], media: 'https://cdn.example/cover.png', answer_media: [null, 'https://cdn.example/answers/2', null, { media: staged, as: 'photo' }] });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toMatch(/Note: The gateway downloaded request_json\.poll\.media from https:\/\/\S+: staged as asset as_[0-9a-f]{12}\./);
    expect(reply.text).toMatch(/Note: The gateway downloaded request_json\.poll\.answer_media\.1 from https:\/\/\S+: staged as asset as_[0-9a-f]{12}\./);
    expect(reply.text).toContain(`SHA-256 ${sha(cover).slice(0, 16)}`);
    expect(reply.text).toContain(`SHA-256 ${sha(answer).slice(0, 16)}`);
    expect(reply.text).toMatch(/File shown with the poll: photo, "cover\.png", /);
    // A name without an extension takes the one of the type the server declares.
    expect(reply.text).toMatch(/File of answer 2: photo, "2\.png", /);
    expect(reply.text).toMatch(/File of answer 4: photo, "fourth\.png", /);
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    expect(madeOf((sent().media as Api.InputMediaPoll).attachedMedia)).toBe(sha(cover));
  });

  it('names the place of a URL it refuses', async () => {
    expect(await refusal({ answers: A, solution_media: 'http://cdn.example/a.png' })).toContain('request_json.poll.solution_media.media: the gateway downloads a file only over https');
    expect(await refusal({ answers: A, answer_media: [{ media: 'https://10.0.0.5/a.png' }, null] })).toContain('request_json.poll.answer_media.0.media: the URL names a host that is not on the public internet.');
    // A poll refused for how it is written downloads nothing.
    web.file('https://cdn.example/p/cover.png', Buffer.concat([png(400, 300), randomBytes(100)]), { 'content-type': 'image/png' });
    const media = 'https://cdn.example/p/cover.png';
    expect(await refusal({ answers: A, media, close_in: 'next week' })).toContain('request_json.poll.close_in');
    expect(await refusal({ answers: A, media, close_at: 'Friday noon' })).toContain('request_json.poll.close_at is a date-time');
    expect((await prepare({ answers: A, media }, 'Which\rcover?')).text).toContain('The question contains a carriage return');
    expect(await refusal({ answers: A, media, correct: [1], solution: '   ' })).toContain('request_json.poll.solution');
    // So does one refused for its texts or for the chat it goes to, which needs no limit of Telegram and no time.
    expect((await prepare({ answers: A, media }, 'Q'.repeat(301))).text).toContain('The question of a poll is 1 to 255 characters; this one has 301.');
    expect((await prepare({ answers: A, media }, `Which ${String.fromCharCode(0x202e)}cover?`)).text).toContain('The question of a poll takes no control characters or directional marks.');
    expect(await refusal({ answers: ['Yes', String.fromCharCode(0x200b)], media })).toContain('request_json.poll.answers.1 has no visible character.');
    expect(await refusal({ answers: A, media, correct: [1], solution: 'w'.repeat(251) })).toContain('The explanation of a quiz is up to');
    expect(await refusal({ answers: A, media, countries: ['ZZ'] })).toContain('"ZZ" is not a country code');
    expect(await refusal({ answers: A, media, public_voters: true })).toContain('A poll in a channel is anonymous');
    expect(await refusal({ answers: A, media, open_answers: true, public_voters: true })).toContain('Voters cannot add answers to a poll in a channel');
    expect(await refusal({ answers: A, media, subscribers_only: true }, {}, '@fixture_group')).toContain('subscribers_only applies to a poll in a channel');
    // So does a file of the poll with an option its presentation cannot have.
    expect(await refusal({ answers: A, media: { media, as: 'photo', title: 'Cover' } })).toContain('The file of the poll: title and performer apply to "as":"audio".');
    expect(await refusal({ answers: A, answer_media: [null, { media, as: 'photo', duration: 3 }] })).toContain('The file of answer 2: duration applies to a video or animation.');
    expect(web.opened).toEqual([]);
  });

  it('refuses two places that came to name one file through a URL', async () => {
    const picture = Buffer.concat([png(400, 300), randomBytes(200)]);
    web.file('https://a.example/x/pic.png', picture, { 'content-type': 'image/png' });
    web.file('https://b.example/y/pic.png', picture, { 'content-type': 'image/png' });
    expect(await refusal({ answers: A, media: 'https://a.example/x/pic.png', answer_media: [null, 'https://b.example/y/pic.png'] }))
      .toMatch(/request_json\.poll\.answer_media\.1: the file at https:\/\/b\.example\/y\/pic\.png is the same file as poll\.media, the file at https:\/\/a\.example\/x\/pic\.png: the same bytes under the same name, staged once as asset as_[0-9a-f]{12}\./);
  });
});
