import { createHash, randomBytes } from 'node:crypto';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rawChannel } from '../../__tests__/helpers/fakeTg.js';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { FakeWeb } from '../../__tests__/helpers/fakeWeb.js';
import { gif, mp3, mp4, png } from '../../__tests__/helpers/mediaFiles.js';
import { classifyError, GatewayError } from '../../core/errors.js';
import { mediaSpec, PART_BYTES } from '../../services/sendMedia.js';

const CHANNEL = 500;
const CHANNEL_KEY = '-1000000000500';
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 10, 30, 12, 0, 0);

let gw: TestGateway;
let agent: TestClient;
let clock: number;
let posts: Map<number, Api.Message>;
let uploaded: Map<string, Buffer[]>;
/** Media Telegram stored for an uploaded file, by the ID it gave it. */
let stored: Map<string, Api.MessageMediaPhoto | Api.MessageMediaDocument>;
/** The digest of the bytes each stored file was made of, by the ID Telegram gave it. */
let origin: Map<string, string>;
let nextId: number;
let nextMedia: number;
/** Keys of Telegram's configuration for the account. */
let config: Array<[string, number]>;
let web: FakeWeb;

const channel = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel' });
const channelPeer = () => new Api.PeerChannel({ channelId: bigInt(CHANNEL) });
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
/** Files that differ in their bytes, so each is an asset of its own. Every picture has one shape: only its identity tells it apart. */
const picture = (name: string, w = 800, h = 600) => stage(Buffer.concat([png(w, h), randomBytes(600)]), name);
const clip = (name: string, seconds = 12) => stage(Buffer.concat([mp4({ video: [1280, 720], audio: true, seconds }), randomBytes(600)]), name);
const bytesOf = (file: { id: { toString(): string } }) => Buffer.concat(uploaded.get(file.id.toString()) ?? []);

/** A photo as Telegram stores it. The double keeps every picture at four to three, whatever was uploaded. */
const photoOf = (id: ReturnType<typeof bigInt>) => new Api.Photo({ id, accessHash: bigInt(7), fileReference: Buffer.from('ref'), date: 1, dcId: 2, sizes: [new Api.PhotoSize({ type: 'x', w: 400, h: 300, size: 100 })] });
const documentOf = (id: ReturnType<typeof bigInt>, media: any, size: number) => new Api.Document({ id, accessHash: bigInt(7), fileReference: Buffer.from('ref'), date: 1, dcId: 2, mimeType: media.mimeType, size: bigInt(size), attributes: media.attributes });

/** What Telegram keeps for an uploaded file before any message uses it. */
function keep(media: any): Api.TypeMessageMedia {
  const bytes = bytesOf(media.file);
  const id = bigInt(nextMedia++);
  const kept = media.className === 'InputMediaUploadedPhoto' ? new Api.MessageMediaPhoto({ photo: photoOf(id) })
    : new Api.MessageMediaDocument({ document: documentOf(id, media, bytes.length), video: true });
  stored.set(id.toString(), kept);
  origin.set(id.toString(), sha(bytes));
  return kept;
}
const coverOf = (input: any): Api.TypePhoto | undefined => (input ? (stored.get(input.id.toString()) as Api.MessageMediaPhoto | undefined)?.photo : undefined);

/** The media of a delivered message, built from the request and from what was stored for the files it names. */
function shown(media: any): Api.TypeMessageMedia {
  if (media.className === 'InputMediaUploadedPhoto') {
    const moving = media.video ? (stored.get(media.video.id.toString()) as Api.MessageMediaDocument | undefined)?.document : undefined;
    return new Api.MessageMediaPhoto({ photo: photoOf(bigInt(nextMedia++)), spoiler: media.spoiler, ...(media.livePhoto && moving ? { livePhoto: true, video: moving } : {}) });
  }
  if (media.className === 'InputMediaUploadedDocument') {
    return new Api.MessageMediaDocument({ document: documentOf(bigInt(nextMedia++), media, bytesOf(media.file).length), video: true, spoiler: media.spoiler, videoCover: coverOf(media.videoCover), videoTimestamp: media.videoTimestamp });
  }
  const kept = stored.get(media.id.id.toString())!;
  // A stored photo is a Live Photo in the message only when the message names its moving part.
  const moving = media.livePhoto && media.video ? (stored.get(media.video.id.toString()) as Api.MessageMediaDocument | undefined)?.document : undefined;
  return kept.className === 'MessageMediaPhoto' ? new Api.MessageMediaPhoto({ photo: kept.photo, spoiler: media.spoiler, ...(moving ? { livePhoto: true, video: moving } : {}) })
    : new Api.MessageMediaDocument({ document: kept.document, video: true, spoiler: media.spoiler, videoCover: coverOf(media.videoCover), videoTimestamp: media.videoTimestamp });
}

function deliver(req: any, change: (media: any, message: Api.Message) => void = () => undefined) {
  const id = nextId++;
  const media = shown(req.media);
  const message = new Api.Message({ id, peerId: channelPeer(), date: Math.floor(clock / 1000), message: req.message, entities: req.entities ?? [], out: true, post: true, silent: req.silent, media });
  change(media, message);
  posts.set(id, message);
  return { className: 'Updates', chats: [], users: [], updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId }, { className: 'UpdateNewChannelMessage', message }] };
}

function deliverAlbum(req: any, change: (messages: Api.Message[]) => void = () => undefined) {
  const group = bigInt(777000 + nextId);
  const messages: Api.Message[] = req.multiMedia.map((single: any) => new Api.Message({ id: nextId++, peerId: channelPeer(), date: Math.floor(clock / 1000), message: single.message, entities: single.entities ?? [],
    out: true, post: true, silent: req.silent, media: shown(single.media), groupedId: group }));
  change(messages);
  for (const message of messages) posts.set(message.id, message);
  return { className: 'Updates', chats: [], users: [], updates: messages.flatMap((message, index) => [{ className: 'UpdateMessageID', id: message.id, randomId: req.multiMedia[index].randomId }, { className: 'UpdateNewChannelMessage', message }]) };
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
  uploaded = new Map();
  stored = new Map();
  origin = new Map();
  nextId = 100;
  nextMedia = 9000;
  config = [];
  web = new FakeWeb();
  gw = makeTestGateway({ now: () => clock, openUrl: web.open });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  gw.tg.on('contacts.ResolveUsername', () => ({ peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [channel()], users: [] }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject', value: config.map(([key, value]) => ({ key, value: { className: 'JsonNumber', value } })) } }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium: false }]);
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('upload.SaveFilePart', savePart);
  gw.tg.on('upload.SaveBigFilePart', savePart);
  gw.tg.on('messages.UploadMedia', (req: { media: unknown }) => keep(req.media));
  gw.tg.on('messages.SendMedia', req => deliver(req));
  gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req));
  gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [channel()], users: [] }));
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
  vi.restoreAllMocks();
});

const prepare = (request: Record<string, unknown>, content?: string) =>
  agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', ...(content !== undefined ? { content } : {}), request_json: json(request) });
const confirm = (reply: ToolReply, action?: string) => agent.call('tg_confirm', { approval_id: reply.structured!.approval_id, ...(action ? { action } : {}) });
const status = (reply: ToolReply) => agent.call('tg_send', { op: 'status', request_json: json({ intent_id: reply.structured!.intent_id }) });
const sent = () => gw.tg.last('messages.SendMedia').request;
const sends = () => callsOf('messages.SendMedia').length + callsOf('messages.SendMultiMedia').length;
const refusal = async (request: Record<string, unknown>, content?: string): Promise<string> => {
  const reply = await prepare(request, content);
  expect(reply.isError, json(request) + ' ' + reply.text).toBe(true);
  return reply.text;
};
/** Telegram's answer that a file reference of the request expired, classified as the account lane classifies it. */
const expired = () => classifyError(Object.assign(new Error('400: FILE_REFERENCE_EXPIRED'), { errorMessage: 'FILE_REFERENCE_EXPIRED', code: 400 }), { write: true });
const outcome = async (request: Record<string, unknown>, content: string, change: (media: any) => void) => {
  gw.tg.on('messages.SendMedia', req => deliver(req, change));
  const done = await confirm(await prepare(request, content));
  gw.tg.on('messages.SendMedia', req => deliver(req));
  return done;
};

describe('the cover and the starting second of a video', () => {
  it('stores the cover first, names it in the one request that sends the video, and compares both afterwards', async () => {
    const [video, cover] = [await clip('talk.mp4'), await picture('cover.png')];
    const reply = await prepare({ media: video, cover, start_at: 5 }, 'The **talk**.');
    expect(reply.isError, reply.text).toBe(false);
    // The cover is content like the video: it is named with its own digest, and both files are uploaded only after confirmation.
    expect(reply.text).toMatch(/Attachment: video, "talk\.mp4", [^\n]*12 s, starts to play at second 5, SHA-256 [0-9a-f]{16}, asset as_[0-9a-f]{12}; cover shown before it plays: "cover\.png", [^\n]*image\/png, 800x600, SHA-256 [0-9a-f]{16}, asset as_[0-9a-f]{12}\. The files are uploaded to Telegram only after confirmation\./);
    expect(callsOf('upload.')).toHaveLength(0);
    expect(assets().status('user_a', cover).holders).toEqual([reply.structured!.intent_id]);
    expect(assets().status('user_a', video).holders).toEqual([reply.structured!.intent_id]);

    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    // One file is stored without a message, the cover, and it is the photo the video names.
    expect(callsOf('messages.UploadMedia')).toHaveLength(1);
    expect(gw.tg.last('messages.UploadMedia').request.media.className).toBe('InputMediaUploadedPhoto');
    expect(gw.tg.last('messages.UploadMedia').options).toMatchObject({ expectedTelegramUserId: '1001', waitBudgetMs: 360_000 });
    expect(sends()).toBe(1);
    expect(sent().media).toMatchObject({ className: 'InputMediaUploadedDocument', videoTimestamp: 5, videoCover: { className: 'InputPhoto' } });
    expect(origin.get(sent().media.videoCover.id.toString())).toBe(digestOf(cover));
    expect(sha(bytesOf(sent().media.file))).toBe(digestOf(video));
    // What Telegram stored for the cover is journaled before the video is sent, with the progress of the upload.
    expect(sendStore().steps(String(done.structured!.intent_id))[0]!.evidence).toEqual({ companions: { cover: 'photo:9000' }, uploaded_parts: 2, parts: 2 });
    expect(assets().status('user_a', cover).holders).toEqual([]);

    // The same request is the same message; another cover, another second or no cover is another one.
    expect((await prepare({ media: video, cover, start_at: 5 }, 'The **talk**.')).text).toContain('Nothing new was prepared');
    const digests = new Set([done.structured!.digest]);
    for (const other of [{ media: video, cover: await picture('cover.png'), start_at: 5 }, { media: video, cover, start_at: 6 }, { media: video, cover }, { media: video, start_at: 5 }, { media: video }]) {
      const again = await prepare(other, 'The **talk**.');
      expect(again.structured, json(other)).toMatchObject({ state: 'prepared' });
      digests.add(again.structured!.digest);
      await confirm(again, 'reject');
    }
    expect(digests.size).toBe(6);
    // The same pictures staged under other handles are the same cover.
    const bytes = Buffer.concat([png(800, 600), randomBytes(50)]);
    const first = await stage(bytes, 'frame.png');
    const original = await prepare({ media: video, cover: first }, 'Handles.');
    await confirm(original, 'reject');
    await assets().abort('user_a', first);
    const second = await stage(bytes, 'frame.png');
    expect(second).not.toBe(first);
    expect((await prepare({ media: video, cover: second }, 'Handles.')).structured).toMatchObject({ digest: original.structured!.digest });
  });

  it('reports a cover that is missing, not approved, another picture or of another shape, and a starting second that differs', async () => {
    const [video, cover] = [await clip('talk.mp4'), await picture('cover.png')];
    const covered = { media: video, cover, start_at: 5 };
    expect((await outcome(covered, 'Lost cover.', media => { media.videoCover = undefined; })).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['cover (missing)'] });
    expect((await outcome({ media: video }, 'A cover nobody approved.', media => { media.videoCover = photoOf(bigInt(1)); })).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['cover (not approved)'] });
    // Another photo of the same shape: only what Telegram stored for the cover tells.
    const other = await outcome(covered, 'Another cover.', media => { media.videoCover = photoOf(bigInt(1)); });
    expect(other.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['cover (another file)'] });
    // A later status call reads the journal of the plan: it reports the same, and "verified" once the cover is the stored one.
    expect((await status(other)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['cover (another file)'] });
    const delivered = posts.get(Number(other.structured!.message_id))!.media as Api.MessageMediaDocument;
    delivered.videoCover = ([...stored.values()].reverse().find(kept => kept.className === 'MessageMediaPhoto') as Api.MessageMediaPhoto).photo;
    expect((await status(other)).structured).toMatchObject({ state: 'verified', differences: [] });
    // A square cover that Telegram shows at four to three is not the approved picture.
    expect((await outcome({ media: video, cover: await picture('square.png', 600, 600) }, 'Another shape.', () => undefined)).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['cover (proportions)'] });
    expect((await outcome(covered, 'Another second.', media => { media.videoTimestamp = 7; })).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['start_at'] });
    expect((await outcome(covered, 'No second.', media => { media.videoTimestamp = undefined; })).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['start_at'] });
    expect((await outcome({ media: video }, 'A second nobody approved.', media => { media.videoTimestamp = 3; })).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['start_at'] });
    // A video without a starting second may come back with zero: that is none.
    expect((await outcome({ media: video }, 'Zero.', media => { media.videoTimestamp = 0; })).structured).toMatchObject({ state: 'verified', differences: [] });
  });

  it('gives a video of an album its cover: stored before the video, named when the video is stored and again in the album', async () => {
    const [first, video, cover] = [await picture('first.png'), await clip('second.mp4'), await picture('cover.png')];
    const reply = await prepare({ album: [first, { media: video, cover, start_at: 3 }] }, 'Two views');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toMatch(/2\. video, "second\.mp4", [^\n]*starts to play at second 3, [^\n]*; cover shown before it plays: "cover\.png", /);
    expect(reply.text).toContain('Attachments: 2, shown in this order. The files are uploaded to Telegram only after confirmation');
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    // Three files are stored in this order: the photo, the cover, then the video, which names the cover.
    const kinds = callsOf('messages.UploadMedia').map(call => [call.request.media.className, origin.get([...stored.keys()][callsOf('messages.UploadMedia').indexOf(call)]!)]);
    expect(kinds).toEqual([['InputMediaUploadedPhoto', digestOf(first)], ['InputMediaUploadedPhoto', digestOf(cover)], ['InputMediaUploadedDocument', digestOf(video)]]);
    expect(callsOf('messages.UploadMedia')[2]!.request.media).toMatchObject({ videoTimestamp: 3, videoCover: { className: 'InputPhoto' } });
    const album = gw.tg.last('messages.SendMultiMedia').request.multiMedia;
    expect(album[0].media.videoCover).toBeUndefined();
    expect(album[1].media).toMatchObject({ className: 'InputMediaDocument', videoTimestamp: 3 });
    expect(origin.get(album[1].media.videoCover.id.toString())).toBe(digestOf(cover));
    // The stored cover is journaled on the step of its item.
    const steps = sendStore().steps(String(done.structured!.intent_id));
    expect(steps[0]!.evidence).toEqual({ uploaded_parts: 3, parts: 3 });
    expect(steps[1]!.evidence).toEqual({ companions: { cover: 'photo:9001' } });
    // A cover that is lost on the way is a difference of its item.
    gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req, messages => { (messages[1]!.media as Api.MessageMediaDocument).videoCover = undefined; }));
    const lost = await confirm(await prepare({ album: [await picture('a.png'), { media: await clip('b.mp4'), cover: await picture('c.png') }] }, 'Lost'));
    expect(lost.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['item 2: cover (missing)'] });
    // A staged file is attached once in an album, whatever its role.
    expect(await refusal({ album: [first, { media: video, cover: first }] })).toContain(`request_json.album.1: asset ${first} is already named by item 1. A staged file is attached once; for the same picture in two places, stage a copy of it under another name.`);
    expect(await refusal({ album: [{ media: await clip('x.mp4'), cover }, { media: video, cover }] })).toContain(`request_json.album.1: asset ${cover} is already named by item 1.`);
    expect(await refusal({ album: [{ media: first, cover }, video] })).toContain('Item 1: cover is the picture shown for "as":"video" before it plays; this file is sent as a photo. Omit "cover".');
    expect(await refusal({ album: [first, video], cover })).toContain('request_json.cover describes one file: in an album it goes into the item');
  });

  it('refuses a cover or a starting second where a video has none, with what would work', async () => {
    const [video, cover, still] = [await clip('talk.mp4'), await picture('cover.png'), await picture('still.png')];
    expect(await refusal({ media: still, cover })).toContain('cover is the picture shown for "as":"video" before it plays; this file is sent as a photo. Omit "cover".');
    expect(await refusal({ media: video, as: 'document', cover })).toContain('this file is sent as a document. Omit "cover".');
    expect(await refusal({ media: await stage(gif(3), 'loop.gif'), start_at: 1 })).toContain('start_at is a moment of "as":"video"; this file is sent as an animation. Omit "start_at".');
    // The second lies inside the video.
    expect(await refusal({ media: video, start_at: 12 })).toContain('start_at is a second inside the video, from 1 to 11; this video lasts 12 s.');
    expect((await prepare({ media: video, start_at: 11 })).isError).toBe(false);
    expect(await refusal({ media: video, start_at: 0 })).toContain('request_json.start_at:');
    // The cover is a picture, and a file of its own.
    expect(await refusal({ media: video, cover: await clip('other.mp4') })).toMatch(/The cover: it has to be a JPEG or PNG image; asset as_[0-9a-f]{12} is MP4\. A cover is a JPEG or PNG picture\./);
    expect(await refusal({ media: video, cover: video })).toContain(`request_json names asset ${video} twice: the file itself and its cover are two staged files.`);
    expect(await refusal({ media: video, cover: 'as_000000000000' })).toMatch(/NOT_FOUND|not found/i);
    // Neither belongs to a text or to a file of a poll.
    expect(await refusal({ cover }, 'Only text')).toContain('request_json.cover belongs to "kind":"media".');
    expect(await refusal({ poll: { answers: ['Yes', 'No'], media: { media: video, cover } } }, 'Poll?')).toContain('request_json.poll.media: unknown key "cover". Keys: media, location, link, as, filename, mime, title, performer, width, height, duration.');
    expect(sends()).toBe(0);
    expect(callsOf('upload.')).toHaveLength(0);
  });

  it('sends nothing when the cover cannot be stored as a photo, was replaced, or access is lost between the two files', async () => {
    const [video, cover] = [await clip('talk.mp4'), await picture('cover.png')];
    // Telegram decides what an upload becomes: a cover it kept as a file is no cover.
    gw.tg.on('messages.UploadMedia', () => new Api.MessageMediaDocument({ document: new Api.Document({ id: bigInt(1), accessHash: bigInt(1), fileReference: Buffer.from('r'), date: 1, dcId: 2, mimeType: 'image/png', size: bigInt(10), attributes: [] }) }));
    expect((await confirm(await prepare({ media: video, cover }, 'As a file?'))).text).toContain('The cover: Telegram stored this file as a file, not as the approved photo. Nothing was sent. Use another file for it.');
    expect(sends()).toBe(0);
    gw.tg.on('messages.UploadMedia', (req: { media: unknown }) => keep(req.media));
    // The record of the cover names other bytes than the approved ones: refused before anything is uploaded.
    const second = await prepare({ media: video, cover }, 'Replaced?');
    const uploads = callsOf('upload.').length;
    const resolve = assets().resolve.bind(assets());
    const changed = vi.spyOn(assets(), 'resolve').mockImplementation((...args: Parameters<typeof resolve>) => resolve(...args).map(record => (record.id === cover ? { ...record, sha256: 'f'.repeat(64) } : record)));
    expect((await confirm(second)).text).toContain('The cover: the staged file is not the approved one. Prepare the request again.');
    changed.mockRestore();
    expect(callsOf('upload.')).toHaveLength(uploads);
    // The grant is taken back once the cover is stored: the video is not uploaded.
    const third = await prepare({ media: await clip('other.mp4'), cover: await picture('other.png') }, 'Revoked?');
    gw.tg.on('messages.UploadMedia', (req: { media: unknown }) => { gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: CHANNEL_KEY, effect: 'deny' }); return keep(req.media); });
    const parts = callsOf('upload.').length;
    expect((await confirm(third)).text).toContain('Error: ACCESS_DENIED');
    expect(callsOf('upload.')).toHaveLength(parts + 1);
    expect(sends()).toBe(0);
  });
});

describe('a second file of an attachment', () => {
  /** A size as the preview writes it. */
  const sized = (asset: string): string => { const bytes = assets().status('user_a', asset).record.bytes; return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`; };

  it('is named exactly: its own name, size and digest, quoted so that a name cannot end the line', async () => {
    const video = await clip('talk.mp4');
    const cover = await picture('co"ver.png');
    const reply = await prepare({ media: video, cover });
    expect(reply.text).toContain(`; cover shown before it plays: "co\\"ver.png", ${sized(cover)}, image/png, 800x600, SHA-256 ${digestOf(cover).slice(0, 16)}, asset ${cover}. The files are uploaded`);
    expect(digestOf(cover)).not.toBe(digestOf(video));
    const moving = await clip('mo"ving.mp4', 3);
    const still = await picture('still.png');
    const live = await prepare({ media: still, motion: moving });
    expect(live.text).toContain(`; a Live Photo, moving by "mo\\"ving.mp4", ${sized(moving)}, video/mp4, 1280x720, 3 s, SHA-256 ${digestOf(moving).slice(0, 16)}, asset ${moving}. The files are uploaded`);
    // Invisible characters in the name of a second file are named as those of that file.
    const hidden = await picture(`co${String.fromCharCode(0x200b)}ver.png`);
    expect((await prepare({ media: await clip('other.mp4'), cover: hidden })).text).toContain('Note: In the file name of the cover: Invisible characters');
    expect((await prepare({ media: await picture('s.png'), motion: await clip(`mo${String.fromCharCode(0x200b)}ving.mp4`, 3) })).text).toContain('Note: In the file name of the moving part: Invisible characters');
    expect((await prepare({ album: [await picture('a.png'), { media: await clip('b.mp4'), cover: await picture(`c${String.fromCharCode(0x200b)}.png`) }] })).text).toContain('Note: Item 2: in the file name of the cover: Invisible characters');
    // The reference of the kind names the keys, so that a model that read it can write them.
    expect((await agent.call('tg_send', { op: 'capabilities', request_json: json({ kind: 'media' }) })).text)
      .toContain('cover: asset ID of a JPEG or PNG shown for a video before it plays. start_at: the second at which a video starts to play. motion: asset ID of an MP4 or MOV that makes a photo a Live Photo.');
    expect((await agent.call('tg_send', { op: 'capabilities', request_json: json({ kind: 'album' }) })).text).toContain('width, height, duration, cover, start_at, motion, meaning what they mean in kind=media.');
  });

  it('leads no refusal to another refusal', async () => {
    const [video, cover, still, moving] = [await clip('talk.mp4'), await picture('cover.png'), await picture('still.png'), await clip('moving.mp4', 3)];
    // The moving part of a Live Photo in an album belongs to its item, which takes it.
    expect(await refusal({ album: [still, await picture('b.png')], motion: moving })).toContain('request_json.motion describes one file: in an album it goes into the item, for example {"media":"as_...","motion":...}.');
    const pointed = await prepare({ album: [{ media: still, motion: moving }, await picture('b.png')] });
    expect(pointed.isError, pointed.text).toBe(false);
    await confirm(pointed, 'reject');
    // The upload helper returns the same asset for the same bytes under the same name, so a second use needs a copy under another name.
    expect(await refusal({ album: [{ media: video, cover }, { media: await clip('second.mp4'), cover }] }))
      .toContain(`request_json.album.1: asset ${cover} is already named by item 1. A staged file is attached once; for the same picture in two places, stage a copy of it under another name.`);
    // One item that names a file twice is told so, not that another item named it.
    expect(await refusal({ album: [still, { media: video, cover: video }] })).toContain(`request_json.album.1 names asset ${video} twice: the file itself and its cover are two staged files.`);
    expect(await refusal({ media: still, cover, motion: cover })).toContain(`request_json names asset ${cover} twice: its cover and its moving part are two staged files.`);
    // A video of a second has no second to start at; a file that states no size is told that first.
    expect(await refusal({ media: await clip('blink.mp4', 1), start_at: 1 })).toContain('This video lasts 1 s: it is too short for a starting second. Omit "start_at".');
    expect(await refusal({ media: await stage(mp4({ video: [0, 0], seconds: 5 }), 'raw.mp4'), start_at: 3 })).toContain('The file does not state its width, height.');
    expect(await refusal({ media: video, start_at: 1.5 })).toContain('request_json.start_at:');
    expect(await refusal({ media: video, start_at: 604_801 })).toContain('request_json.start_at:');
    // The largest second the request can name is accepted for a video that long.
    expect((await prepare({ media: await clip('week.mp4', 604_801), start_at: 604_800 })).text).toContain('starts to play at second 604800');
    // Each key says what the file is sent as, in words a reader uses.
    expect(await refusal({ media: await stage(mp3(100, { id3: 300 }), 'tune.mp3'), cover })).toContain('this file is sent as an audio file. Omit "cover".');
    expect(await refusal({ media: await stage(mp4({ video: [480, 480], seconds: 4 }), 'loop.mp4'), as: 'animation', cover })).toContain('this file is sent as an animation. Omit "cover".');
    expect(await refusal({ media: await stage(mp4({ video: [480, 480], seconds: 4 }), 'note.mp4'), as: 'video_note', start_at: 1 })).toContain('start_at is a moment of "as":"video"; this file is sent as a video note. Omit "start_at".');
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8X'), Buffer.alloc(4), Buffer.from([0, 0, 0, 0]), Buffer.from([255, 1, 0]), Buffer.from([255, 1, 0])]);
    expect(await refusal({ media: await stage(webp, 'face.webp'), as: 'sticker', motion: moving })).toContain('this file is sent as a sticker. Omit "motion".');
    // A moving part that lasts no time moves nothing; a refusal about a second file of an album names its item.
    expect(await refusal({ media: still, motion: await clip('frozen.mp4', 0) })).toContain('The moving part of the Live Photo: the video states a length of 0 s. A Live Photo moves by a video of a second or more.');
    expect(await refusal({ album: [still, { media: video, cover: moving }] })).toMatch(/Item 2: The cover: it has to be a JPEG or PNG image; asset as_[0-9a-f]{12} is MP4\. A cover is a JPEG or PNG picture\./);
    // A second file is measured against the upload limit of the account like the first.
    config.push(['upload_max_fileparts_default', 2]);
    const heavy = await stage(Buffer.concat([png(800, 600), randomBytes(2 * PART_BYTES + 100)]), 'heavy.png');
    expect(await refusal({ media: video, cover: heavy })).toContain(`The cover has ${assets().status('user_a', heavy).record.bytes} bytes; this account may upload up to ${2 * PART_BYTES} bytes (Telegram Premium doubles that).`);
    expect(sends()).toBe(0);
    expect(callsOf('upload.')).toHaveLength(0);
  });

  it('takes no self-destruct timer with a moving part, also where a timer is allowed', async () => {
    const record = assets().status('user_a', await picture('still.png')).record;
    const inPrivate = { privateChat: true, caption: false };
    expect(mediaSpec(record, { ttl_seconds: 5 }, inPrivate).spec.ttl_seconds).toBe(5);
    expect(() => mediaSpec(record, { motion: 'as_0123456789ab', ttl_seconds: 5 }, inPrivate)).toThrow('A Live Photo takes no ttl_seconds. Omit one of "motion" and "ttl_seconds".');
  });

  it('says which file Telegram refused, and keeps what was stored when the outcome of the send is not known', async () => {
    const [video, cover] = [await clip('talk.mp4'), await picture('cover.png')];
    gw.tg.on('messages.UploadMedia', () => { throw new GatewayError('TELEGRAM_ERROR', 'Telegram answered PHOTO_INVALID_DIMENSIONS.', { telegramCode: 'PHOTO_INVALID_DIMENSIONS' }); });
    expect((await confirm(await prepare({ media: video, cover }, 'Refused?'))).text).toContain('The cover: Telegram answered PHOTO_INVALID_DIMENSIONS.');
    gw.tg.on('messages.UploadMedia', () => null);
    expect((await confirm(await prepare({ media: video, cover }, 'Nothing came back?'))).text).toContain('The cover: Telegram did not return the file it stored. Nothing was sent.');
    // In an album the item is named too, at confirmation as at preparation.
    let stores = 0;
    gw.tg.on('messages.UploadMedia', (req: { media: unknown }) => (++stores === 2
      ? new Api.MessageMediaDocument({ document: new Api.Document({ id: bigInt(1), accessHash: bigInt(1), fileReference: Buffer.from('r'), date: 1, dcId: 2, mimeType: 'image/png', size: bigInt(10), attributes: [] }) }) : keep(req.media)));
    expect((await confirm(await prepare({ album: [await picture('a.png'), { media: await clip('b.mp4'), cover: await picture('c.png') }] }, 'In an album?'))).text)
      .toContain('Item 2: The cover: Telegram stored this file as a file, not as the approved photo. Nothing was sent. Use another file for it.');
    expect(sends()).toBe(0);
    // Telegram answers nothing definite to the send: the step keeps what was stored for the cover next to the outcome.
    gw.tg.on('messages.UploadMedia', (req: { media: unknown }) => keep(req.media));
    gw.tg.on('messages.SendMedia', () => { throw new Error('the connection was lost'); });
    const lost = await prepare({ media: await clip('other.mp4'), cover: await picture('other.png') }, 'Lost?');
    await confirm(lost);
    expect((await status(lost)).structured).toMatchObject({ state: 'unknown' });
    expect(sendStore().steps(String(lost.structured!.intent_id))[0]).toMatchObject({ state: 'unknown', evidence: { companions: { cover: expect.stringMatching(/^photo:\d+$/) }, code: 'UNAVAILABLE', duplicate: false } });
  });

  it('takes FILE_REFERENCE_EXPIRED on the video that names its stored cover as a refusal: sent once, nothing sent, prepared again from the same files', async () => {
    const [video, cover] = [await clip('talk.mp4'), await picture('cover.png')];
    const reply = await prepare({ media: video, cover }, 'Expired?');
    // The send names the cover by the reference Telegram gave it a moment before; Telegram answers that the reference expired, as teleproto reports it.
    gw.tg.on('messages.SendMedia', () => { throw expired(); });
    const done = await confirm(reply);
    expect(done.isError).toBe(true);
    expect(done.text).toContain('Nothing was sent: Telegram error: FILE_REFERENCE_EXPIRED');
    expect(callsOf('messages.SendMedia')).toHaveLength(1);
    expect(sent().media.videoCover.fileReference).toEqual(Buffer.from('ref'));
    const intent = String(reply.structured!.intent_id);
    expect(sendStore().get(intent)!.state).toBe('not_sent');
    expect(sendStore().steps(intent)[0]).toMatchObject({ state: 'not_sent', evidence: { code: 'TELEGRAM_ERROR', telegram_code: 'FILE_REFERENCE_EXPIRED' } });
    expect((await status(reply)).structured).toMatchObject({ state: 'not_sent' });
    expect(gw.services.writeGate.store.writesSince('agent', 'send', 0)).toBe(0);
    // Nothing reached the chat and the plan let its files go: the same request is a fresh plan, which stores the cover anew and sends once.
    gw.tg.on('messages.SendMedia', req => deliver(req));
    const again = await prepare({ media: video, cover }, 'Expired?');
    expect(again.structured).toMatchObject({ state: 'prepared' });
    expect(again.structured!.intent_id).not.toBe(intent);
    expect((await confirm(again)).text).toContain('verified');
    expect(callsOf('messages.SendMedia')).toHaveLength(2);
    expect(callsOf('messages.UploadMedia')).toHaveLength(2);
    expect(gw.services.writeGate.store.writesSince('agent', 'send', 0)).toBe(1);
  });

  it('compares the cover of each album item with what was stored for that item, and knows a request by the content of both files', async () => {
    const [first, video, cover] = [await picture('first.png'), await clip('second.mp4'), await picture('cover.png')];
    // Another photo of the same shape on the second item: only the note of that item tells.
    gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req, messages => { (messages[1]!.media as Api.MessageMediaDocument).videoCover = photoOf(bigInt(1)); }));
    expect((await confirm(await prepare({ album: [first, { media: video, cover, start_at: 3 }] }, 'Another cover'))).structured)
      .toMatchObject({ state: 'acknowledged_unverified', differences: ['item 2: cover (another file)'] });
    gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req));
    // The same album again is the same request; another cover or another second is another one.
    const album = (extra: Record<string, unknown>) => prepare({ album: [first, { media: video, ...extra }] }, 'Two views');
    const base = await album({ cover, start_at: 3 });
    expect(base.structured).toMatchObject({ state: 'prepared' });
    expect((await album({ cover, start_at: 3 })).text).toContain('Nothing new was prepared');
    await confirm(base, 'reject');
    for (const other of [{ cover: await picture('cover.png'), start_at: 3 }, { cover, start_at: 4 }, { cover }, { start_at: 3 }]) {
      const again = await album(other);
      expect(again.structured, json(other)).toMatchObject({ state: 'prepared' });
      expect(again.structured!.intent_id).not.toBe(base.structured!.intent_id);
      await confirm(again, 'reject');
    }
    // Another moving part is another Live Photo.
    const still = await picture('still.png');
    const live = await prepare({ media: still, motion: await clip('m1.mp4', 3) }, 'Live');
    const other = await prepare({ media: still, motion: await clip('m2.mp4', 3) }, 'Live');
    expect(other.structured).toMatchObject({ state: 'prepared' });
    expect(other.structured!.intent_id).not.toBe(live.structured!.intent_id);
    // The same bytes staged again under another handle are the same request: a delivered message is not sent a second time.
    const bytes = Buffer.concat([png(800, 600), randomBytes(50)]);
    const staged = await stage(bytes, 'frame.png');
    const clipId = await clip('talk.mp4');
    expect((await confirm(await prepare({ media: clipId, cover: staged }, 'Once.'))).structured).toMatchObject({ state: 'verified' });
    await assets().abort('user_a', staged);
    const again = await stage(bytes, 'frame.png');
    expect(again).not.toBe(staged);
    expect((await prepare({ media: clipId, cover: again }, 'Once.')).text).toContain('Nothing new was prepared');
  });
});

describe('a Live Photo', () => {
  it('stores the moving part first and sends the photo with it, and compares it afterwards', async () => {
    const [still, moving] = [await picture('still.png'), await clip('moving.mp4', 3)];
    const reply = await prepare({ media: still, motion: moving }, 'It **moves**.');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toMatch(/Attachment: photo, "still\.png", [^\n]*; a Live Photo, moving by "moving\.mp4", [^\n]*video\/mp4, 1280x720, 3 s, SHA-256 [0-9a-f]{16}, asset as_[0-9a-f]{12}\. The files are uploaded to Telegram only after confirmation\./);
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    expect(callsOf('messages.UploadMedia')).toHaveLength(1);
    // The moving part is stored as a video also when it has no sound, and the photo names that stored file.
    expect(gw.tg.last('messages.UploadMedia').request.media).toMatchObject({ className: 'InputMediaUploadedDocument', nosoundVideo: true });
    expect(sent().media).toMatchObject({ className: 'InputMediaUploadedPhoto', livePhoto: true, video: { className: 'InputDocument' } });
    expect(origin.get(sent().media.video.id.toString())).toBe(digestOf(moving));
    expect(sha(bytesOf(sent().media.file))).toBe(digestOf(still));
    expect(sendStore().steps(String(done.structured!.intent_id))[0]!.evidence).toMatchObject({ companions: { motion: 'document:9000' } });
    // A photo without a moving part is sent as before: nothing is stored ahead of it.
    expect((await confirm(await prepare({ media: await picture('plain.png') }, 'Plain.'))).structured).toMatchObject({ state: 'verified' });
    expect(callsOf('messages.UploadMedia')).toHaveLength(1);
    expect(sent().media.livePhoto).toBeUndefined();

    // A still photo instead of the Live Photo, a moving part nobody approved, and another stored video are differences.
    const live = { media: await picture('s2.png'), motion: await clip('m2.mp4', 3) };
    expect((await outcome(live, 'Still only.', media => { media.livePhoto = false; media.video = undefined; })).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['motion (missing)'] });
    // A video the message carries without marking itself a Live Photo is not a moving part.
    expect((await outcome({ media: await picture('s5.png'), motion: await clip('m5.mp4', 3) }, 'Not marked.', media => { media.livePhoto = false; })).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['motion (missing)'] });
    const other = documentOf(bigInt(5), { mimeType: 'video/mp4', attributes: [] }, 10);
    expect((await outcome({ media: await picture('s3.png') }, 'Moves by itself.', media => { media.livePhoto = true; media.video = other; })).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['motion (not approved)'] });
    expect((await outcome({ media: await picture('s4.png'), motion: await clip('m4.mp4', 3) }, 'Another video.', media => { media.video = other; })).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['motion (another file)'] });
  });

  it('is an item of an album: stored with its moving part, named with it in the album, and compared as an item', async () => {
    const [still, moving, other, video] = [await picture('still.png'), await clip('moving.mp4', 3), await picture('b.png'), await clip('talk.mp4')];
    const reply = await prepare({ album: [{ media: still, motion: moving, caption: 'It moves.' }, other, video] });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toMatch(/\n1\. photo, "still\.png", [^\n]*; a Live Photo, moving by "moving\.mp4", [^\n]*3 s, SHA-256/);
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    // The moving part is stored first, then the photo that names it, then the other items.
    const uploads = callsOf('messages.UploadMedia').map(call => call.request.media);
    expect(uploads.map(media => media.className)).toEqual(['InputMediaUploadedDocument', 'InputMediaUploadedPhoto', 'InputMediaUploadedPhoto', 'InputMediaUploadedDocument']);
    expect(uploads[1]).toMatchObject({ livePhoto: true, video: { className: 'InputDocument' } });
    expect(uploads[2].livePhoto).toBeUndefined();
    const items = gw.tg.last('messages.SendMultiMedia').request.multiMedia.map((single: any) => single.media);
    expect(items[0]).toMatchObject({ className: 'InputMediaPhoto', livePhoto: true, video: { className: 'InputDocument' } });
    expect(origin.get(items[0].video.id.toString())).toBe(digestOf(moving));
    expect(items[1].livePhoto).toBeUndefined();
    expect(items[2].livePhoto).toBeUndefined();
    expect(sendStore().steps(String(done.structured!.intent_id)).map(step => step.evidence?.companions ?? null)).toEqual([{ motion: 'document:9000' }, null, null]);

    // An item Telegram sent still, or with another moving part, is a difference of that item.
    const otherVideo = documentOf(bigInt(5), { mimeType: 'video/mp4', attributes: [] }, 10);
    for (const [change, difference] of [[(media: any) => { media.livePhoto = false; media.video = undefined; }, 'motion (missing)'], [(media: any) => { media.video = otherVideo; }, 'motion (another file)']] as const) {
      gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req, messages => change(messages[0]!.media)));
      const again = await confirm(await prepare({ album: [{ media: await picture(`s${difference.length}.png`), motion: await clip(`m${difference.length}.mp4`, 3) }, await picture(`o${difference.length}.png`)] }));
      expect(again.structured, again.text).toMatchObject({ state: 'acknowledged_unverified' });
      expect(again.text).toContain(difference);
    }
  });

  it('takes the moving part by URL, and a refusal that names its staged file names the URL too', async () => {
    const still = await picture('still.png');
    const moving = Buffer.concat([mp4({ video: [1280, 720], audio: true, seconds: 3 }), randomBytes(600)]);
    web.file('https://cdn.example/live/moving.mp4', moving, { 'content-type': 'video/mp4' });
    const reply = await prepare({ media: still, motion: 'https://cdn.example/live/moving.mp4' }, 'It **moves**.');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Note: The gateway downloaded request_json.motion from https://cdn.example/live/moving.mp4: staged as asset as_');
    expect(reply.text).toMatch(/a Live Photo, moving by "moving\.mp4", [^\n]*video\/mp4, 1280x720, 3 s/);
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified', differences: [] });
    expect(origin.get(sent().media.video.id.toString())).toBe(sha(moving));
    // The file at the URL is a picture: the refusal names the asset it was staged as and where it came from.
    web.file('https://cdn.example/live/frame.png', Buffer.concat([png(400, 300), randomBytes(300)]), { 'content-type': 'image/png' });
    expect(await refusal({ media: still, motion: 'https://cdn.example/live/frame.png' }))
      .toMatch(/The moving part of the Live Photo: it has to be an MP4 or MOV file with a video track; asset as_[0-9a-f]{12} \(downloaded from https:\/\/cdn\.example\/live\/frame\.png\) is PNG\./);
  });

  it('refuses a moving part where it makes no Live Photo', async () => {
    const [still, moving, video] = [await picture('still.png'), await clip('moving.mp4', 3), await clip('talk.mp4')];
    expect(await refusal({ media: video, motion: moving })).toContain('motion is the moving part of a Live Photo, which is "as":"photo"; this file is sent as a video. Omit "motion".');
    expect(await refusal({ media: still, as: 'document', motion: moving })).toContain('this file is sent as a document. Omit "motion".');
    expect(await refusal({ media: still, motion: await picture('other.png') })).toMatch(/The moving part of the Live Photo: it has to be an MP4 or MOV file with a video track; asset as_[0-9a-f]{12} is PNG\. A Live Photo moves by an MP4 or MOV file that states its size and length\./);
    expect(await refusal({ media: still, motion: still })).toContain(`request_json names asset ${still} twice: the file itself and its moving part are two staged files.`);
    // In an album too, only a photo moves.
    expect(await refusal({ album: [{ media: video, motion: moving }, await picture('b.png')] })).toContain('motion is the moving part of a Live Photo, which is "as":"photo"; this file is sent as a video. Omit "motion".');
    expect(await refusal({ album: [{ media: still, as: 'document', motion: moving }, { media: await picture('b.png'), as: 'document' }] })).toContain('this file is sent as a document. Omit "motion".');
    expect(await refusal({ album: [{ media: still, motion: still }, await picture('b.png')] })).toContain(`request_json.album.0 names asset ${still} twice: the file itself and its moving part are two staged files.`);
    expect(await refusal({ album: [{ media: still, motion: await picture('other.png') }, await picture('b.png')] })).toMatch(/Item 1: The moving part of the Live Photo: it has to be an MP4 or MOV file with a video track/);
    expect(await refusal({ poll: { answers: ['Yes', 'No'], media: { media: still, motion: moving } } }, 'Poll?')).toContain('request_json.poll.media: unknown key "motion".');
    expect(sends()).toBe(0);
  });
});
