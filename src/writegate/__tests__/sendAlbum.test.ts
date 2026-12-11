import { createHash, randomBytes } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rawChannel } from '../../__tests__/helpers/fakeTg.js';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { FakeWeb } from '../../__tests__/helpers/fakeWeb.js';
import { gif, jpeg, mp3, mp4, opus, png } from '../../__tests__/helpers/mediaFiles.js';
import { classifyError, GatewayError } from '../../core/errors.js';
import { sniffMedia } from '../../services/mediaSniff.js';
import { PART_BYTES } from '../../services/sendMedia.js';

const CHANNEL = 500;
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
let nextId: number;
let nextMedia: number;
let web: FakeWeb;

const channel = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel' });
const channelPeer = () => new Api.PeerChannel({ channelId: bigInt(CHANNEL) });
const json = (value: unknown) => JSON.stringify(value);
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const assets = () => gw.services.writeGate.assets;
const sendStore = () => gw.services.writeGate.sendStore;
const callsOf = (prefix: string) => gw.tg.calls.filter(c => c.className.startsWith(prefix));

async function stage(data: Buffer, filename: string): Promise<string> {
  const id = (await assets().begin('user_a', 'agent', { filename, bytes: data.length, sha256: sha(data) })).record.id;
  for (let offset = 0; offset < data.length; offset += assets().policy.chunkBytes) await assets().append('user_a', id, offset, data.subarray(offset, offset + assets().policy.chunkBytes));
  await assets().finalize('user_a', id);
  return id;
}
/** Files that differ in their bytes, so each is an asset of its own. */
const photo = (name: string, w = 800, h = 600) => stage(Buffer.concat([png(w, h), randomBytes(600)]), name);
const picture = (name: string) => stage(Buffer.concat([jpeg(1280, 720), randomBytes(600)]), name);
const clip = (name: string) => stage(Buffer.concat([mp4({ video: [1280, 720], audio: true, seconds: 12 }), randomBytes(600)]), name);
const report = (name: string) => stage(Buffer.from('%PDF-1.7\n' + randomBytes(40).toString('hex')), name);
const song = (name: string) => stage(mp3(100, { id3: 100 + Math.floor(Math.random() * 900) }), name);

/** What Telegram keeps for an uploaded file before any message uses it. */
async function keep(media: any): Promise<Api.TypeMessageMedia> {
  const bytes = Buffer.concat(uploaded.get(media.file.id.toString()) ?? []);
  const id = bigInt(nextMedia++);
  let kept: Api.TypeMessageMedia;
  if (media.className === 'InputMediaUploadedPhoto') {
    const { width = 100, height = 100 } = await sniffMedia(async (offset, length) => bytes.subarray(offset, offset + length), bytes.length);
    kept = new Api.MessageMediaPhoto({ photo: new Api.Photo({ id, accessHash: bigInt(7), fileReference: Buffer.from('ref'), date: 1, dcId: 2,
      sizes: [new Api.PhotoSize({ type: 'x', w: Math.round(width / 2), h: Math.round(height / 2), size: 100 })] }) });
  } else {
    let attributes = media.attributes as Api.TypeDocumentAttribute[];
    const video = attributes.find(a => a.className === 'DocumentAttributeVideo');
    // Telegram turns a video file without an audio track into a GIF animation unless the request says it is a video.
    if (video && media.nosoundVideo !== true && (await sniffMedia(async (offset, length) => bytes.subarray(offset, offset + length), bytes.length)).hasAudio !== true) {
      attributes = [...attributes, new Api.DocumentAttributeAnimated()];
    }
    kept = new Api.MessageMediaDocument({ document: new Api.Document({ id, accessHash: bigInt(7), fileReference: Buffer.from('ref'), date: 1, dcId: 2,
      mimeType: media.mimeType, size: bigInt(bytes.length), attributes }) });
  }
  stored.set(id.toString(), kept);
  return kept;
}

/** Telegram's answer to an album: one message per item, sharing a group, in the order of the request. */
function deliverAlbum(req: any, change: (messages: Api.Message[], updates: any[]) => void = () => undefined) {
  const scheduled = req.scheduleDate !== undefined;
  const group = bigInt(777000 + nextId);
  const messages: Api.Message[] = [];
  const updates: any[] = [];
  for (const single of req.multiMedia) {
    const id = nextId++;
    const kept = stored.get(single.media.id.id.toString())!;
    const media = kept.className === 'MessageMediaPhoto' ? new Api.MessageMediaPhoto({ photo: kept.photo, spoiler: single.media.spoiler })
      : new Api.MessageMediaDocument({ document: (kept as Api.MessageMediaDocument).document, spoiler: single.media.spoiler });
    const message = new Api.Message({ id, peerId: channelPeer(), date: scheduled ? req.scheduleDate : Math.floor(clock / 1000), message: single.message, entities: single.entities ?? [],
      out: true, post: true, silent: req.silent, media, groupedId: group,
      ...(req.replyTo ? { replyTo: new Api.MessageReplyHeader({ replyToMsgId: req.replyTo.replyToMsgId,
        ...(req.replyTo.quoteText !== undefined ? { quote: true, quoteText: req.replyTo.quoteText, quoteOffset: req.replyTo.quoteOffset, quoteEntities: req.replyTo.quoteEntities } : {}) }) } : {}) });
    // The caption position is a property of a message that has a caption.
    (message as { invertMedia?: boolean }).invertMedia = single.message !== '' ? req.invertMedia : undefined;
    messages.push(message);
    updates.push({ className: 'UpdateMessageID', id, randomId: single.randomId }, { className: scheduled ? 'UpdateNewScheduledMessage' : 'UpdateNewChannelMessage', message });
  }
  change(messages, updates);
  for (const message of messages) (scheduled ? queue : posts).set(message.id, message);
  return { className: 'Updates', chats: [], users: [], updates };
}

beforeEach(async () => {
  clock = START;
  posts = new Map();
  queue = new Map();
  uploaded = new Map();
  stored = new Map();
  nextId = 100;
  nextMedia = 9000;
  web = new FakeWeb();
  gw = makeTestGateway({ now: () => clock, openUrl: web.open });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  gw.tg.on('contacts.ResolveUsername', () => ({ peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [channel()], users: [] }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject', value: [] } }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium: false }]);
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  const savePart = (req: { fileId: { toString(): string }; filePart: number; bytes: Buffer }) => {
    const parts = uploaded.get(req.fileId.toString()) ?? [];
    parts[req.filePart] = Buffer.from(req.bytes);
    uploaded.set(req.fileId.toString(), parts);
    return true;
  };
  gw.tg.on('upload.SaveFilePart', savePart);
  gw.tg.on('upload.SaveBigFilePart', savePart);
  gw.tg.on('messages.UploadMedia', (req: { media: unknown }) => keep(req.media));
  gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req));
  gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [channel()], users: [] }));
  gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => ({ messages: req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : [])), chats: [channel()], users: [] }));
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
  vi.restoreAllMocks();
});

const prepare = (request: Record<string, unknown>, content?: string) =>
  agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', ...(content !== undefined ? { content } : {}), request_json: json(request) });
const confirm = (reply: ToolReply) => agent.call('tg_confirm', { approval_id: reply.structured!.approval_id });
const intentOf = (reply: ToolReply) => String(reply.structured!.intent_id);
const status = (reply: ToolReply) => agent.call('tg_send', { op: 'status', request_json: json({ intent_id: intentOf(reply) }) });
const sent = () => gw.tg.last('messages.SendMultiMedia').request;
const refusal = async (request: Record<string, unknown>, content?: string): Promise<string> => {
  const reply = await prepare(request, content);
  expect(reply.isError, json(request) + ' ' + reply.text).toBe(true);
  return reply.text;
};

describe('an album of photos and a video', () => {
  it('previews every item, uploads nothing before confirmation, then sends one group and verifies each message', async () => {
    const items = [await photo('one.png'), await clip('two.mp4'), await picture('three.jpg')];
    const reply = await prepare({ album: items, silent: true }, '**Three views**\nSource: [report](https://example.org/report)');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.structured).toMatchObject({ operation: 'prepare', contract_version: 1, kind: 'album', pages: 1, all_pages_issued: true });
    expect(reply.text).toContain('When: immediately after confirmation. Result: 1 album of 3 messages, each with its own ID.');
    expect(reply.text).toContain('Attachments: 3, shown in this order. The files are uploaded to Telegram only after confirmation.');
    expect(reply.text).toMatch(/\n1\. photo, "one\.png", .*image\/png, 800x600, .*asset as_[0-9a-f]{12}\n2\. video, "two\.mp4", .*video\/mp4, 1280x720, 12 s, .*\n3\. photo, "three\.jpg", .*image\/jpeg, 1280x720, /);
    // Where the caption will show is said before the owner approves.
    expect(reply.text).toContain('Note: One item has a caption: Telegram shows it under the whole album.');
    expect(reply.text).toMatch(/Captions of 1 of 3 items\. They are everything between the lines <<<([0-9a-f]{6}) and \1>>>; a line "--- \1 item N: \.\.\. ---" opens the caption of item N and says whether it is shown with HTML tags or as it is written:\n<<<\1\n--- \1 item 1: 26 characters, 2 formatted ranges shown as HTML tags ---\n<b>Three views<\/b>\nSource: <a href="https:\/\/example\.org\/report">report<\/a>\n\1>>>/);
    expect(callsOf('upload.')).toHaveLength(0);
    expect(callsOf('messages.')).toHaveLength(0);

    // The plan holds every file: none can be removed beneath a preview the owner may still approve.
    for (const asset of items) expect((await agent.call('tg_send', { op: 'upload_abort', request_json: json({ asset_id: asset }) })).text).toContain('Error: ASSET_IN_USE');

    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.text).toContain('verified. Album of 3 messages 100, 101, 102 https://t.me/fixture_channel/100 was read back and matches the approved plan.');
    expect(done.structured).toMatchObject({ state: 'verified', message_id: 100, message_ids: [100, 101, 102], namespace: 'published', differences: [],
      link: 'https://t.me/fixture_channel/100', links: ['https://t.me/fixture_channel/100', 'https://t.me/fixture_channel/101', 'https://t.me/fixture_channel/102'] });

    // One request for the whole album: an item per file, each with its own journaled request ID, the caption on the first.
    expect(callsOf('messages.SendMultiMedia')).toHaveLength(1);
    expect(gw.tg.last('messages.SendMultiMedia').options).toMatchObject({ write: true, singleAttempt: true, expectedTelegramUserId: '1001' });
    const singles = sent().multiMedia as Array<{ media: any; randomId: { toString(): string }; message: string; entities?: Api.TypeMessageEntity[] }>;
    expect(sent()).toMatchObject({ silent: true });
    expect(singles.map(single => single.media.className)).toEqual(['InputMediaPhoto', 'InputMediaDocument', 'InputMediaPhoto']);
    expect(singles.map(single => single.message)).toEqual(['Three views\nSource: report', '', '']);
    expect(singles[0]!.entities!.map(entity => entity.className)).toEqual(['MessageEntityBold', 'MessageEntityTextUrl']);
    const journal = sendStore().steps(intentOf(reply));
    expect(journal.map(step => [step.member, step.state, step.messageId])).toEqual([[0, 'verified', 100], [1, 'verified', 101], [2, 'verified', 102]]);
    expect(singles.map(single => single.randomId.toString())).toEqual(journal.map(step => step.randomId));
    expect(new Set(journal.map(step => step.randomId)).size).toBe(3);
    // Each file went up as its own upload and was stored by Telegram before the album named it; neither step sends a message.
    expect(callsOf('messages.UploadMedia').map(call => call.request.media.className)).toEqual(['InputMediaUploadedPhoto', 'InputMediaUploadedDocument', 'InputMediaUploadedPhoto']);
    expect(callsOf('messages.UploadMedia').every(call => call.options?.write !== true && call.options?.expectedTelegramUserId === '1001')).toBe(true);
    expect(uploaded.size).toBe(3);
    // Three messages count as three writes of the day.
    expect(gw.services.writeGate.store.writesSince('agent', 'send', 0)).toBe(3);
    // The same request again is the same plan, not a second album.
    expect((await prepare({ album: items, silent: true }, '**Three views**\nSource: [report](https://example.org/report)')).text).toContain('Nothing new was prepared');
    expect(callsOf('messages.SendMultiMedia')).toHaveLength(1);
  });

  it('accepts 2 to 10 items and refuses fewer or more', async () => {
    const pictures: string[] = [];
    for (let i = 0; i < 11; i++) pictures.push(await photo(`p${i}.png`));
    expect(await refusal({ album: pictures.slice(0, 1) })).toContain('request_json.album: an album has 2 to 10 items.');
    expect(await refusal({ album: pictures })).toContain('request_json.album: an album has 2 to 10 items.');
    expect(await refusal({ kind: 'album' })).toContain('"kind":"album" needs "album": 2 to 10 asset IDs');
    const two = await prepare({ album: pictures.slice(0, 2) });
    expect(two.text).toContain('Result: 1 album of 2 messages');
    expect(two.text).toContain('No captions.');
    expect((await confirm(two)).structured).toMatchObject({ state: 'verified', message_ids: [100, 101] });
    const ten = await prepare({ album: pictures.slice(1, 11) });
    expect((await confirm(ten)).structured).toMatchObject({ state: 'verified', message_ids: [102, 103, 104, 105, 106, 107, 108, 109, 110, 111] });
    expect(sent().multiMedia).toHaveLength(10);
  });

  it('keeps the approved order and treats another order as another album', async () => {
    const [a, b, c] = [await photo('a.png'), await photo('b.png'), await photo('c.png')];
    const first = await prepare({ album: [a, b, c] });
    const other = await prepare({ album: [c, b, a] });
    expect(intentOf(other)).not.toBe(intentOf(first));
    expect(other.structured!.digest).not.toBe(first.structured!.digest);
    await confirm(other);
    // The files were stored in the order of the plan and the album names them in that order.
    const order = callsOf('messages.UploadMedia').map(call => call.request.media.file.name);
    expect(order).toEqual(['c.png', 'b.png', 'a.png']);
    expect(await refusal({ album: [a, b, a] })).toContain(`request_json.album.2: asset ${a} is already item 1. Each item is a file of its own.`);
  });
});

describe('items of an album named by URL', () => {
  const ONE = 'https://a.example/x/one.png';
  it('downloads each item, sends the downloaded bytes, and refuses two items that came to name one file', async () => {
    const first = Buffer.concat([png(800, 600), randomBytes(600)]);
    const second = Buffer.concat([jpeg(1280, 720), randomBytes(600)]);
    web.file(ONE, first, { 'content-type': 'image/png' });
    web.file('https://b.example/y/two.jpg', second, { 'content-type': 'image/jpeg' });
    const kept = await photo('three.png');
    const reply = await prepare({ album: [ONE, { media: 'https://b.example/y/two.jpg', caption: 'Two' }, kept] });
    expect(reply.isError, reply.text).toBe(false);
    const asset = /The gateway downloaded request_json\.album\.0\.media from https:\/\/a\.example\/x\/one\.png: staged as asset (as_[0-9a-f]{12})\./.exec(reply.text)![1]!;
    expect(reply.text).toContain('Note: The gateway downloaded request_json.album.1.media from https://b.example/y/two.jpg: staged as asset as_');
    // The line of each item gives the size and SHA-256 of what was downloaded.
    expect(reply.text).toContain(`, SHA-256 ${sha(second).slice(0, 16)}, asset `);
    expect(reply.text).toMatch(/\n1\. photo, "one\.png", .*\n2\. photo, "two\.jpg", .*\n3\. photo, "three\.png", /);
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified' });
    expect([...uploaded.values()].map(parts => sha(Buffer.concat(parts)))).toEqual(expect.arrayContaining([sha(first), sha(second)]));

    // The same address twice is refused as it is written, before any download.
    const opened = web.opened.length;
    expect(await refusal({ album: [ONE, ONE] })).toContain(`request_json.album.1: the file at ${ONE} is already item 1. Each item is a file of its own.`);
    expect(web.opened).toHaveLength(opened);
    // The same bytes under the same name from another address, or named by their asset ID, are the file the first item is.
    web.file('https://mirror.example/z/one.png', first, { 'content-type': 'image/png' });
    expect(await refusal({ album: [ONE, 'https://mirror.example/z/one.png'] })).toContain(`request_json.album.1.media: the file at https://mirror.example/z/one.png is the same file as `
      + `album.0.media, the file at ${ONE}: the same bytes under the same name, staged once as asset ${asset}. A staged file is attached once; for the same picture in two places, stage a copy of it under another name.`);
    expect(await refusal({ album: [asset, 'https://mirror.example/z/one.png'] })).toContain(`request_json.album.1.media: the file at https://mirror.example/z/one.png is the same file as album.0.media, asset ${asset}:`);
    expect(callsOf('messages.SendMultiMedia')).toHaveLength(1);
  });
});

describe('what may share an album', () => {
  it('groups photos with videos, documents with documents and audio with audio', async () => {
    const [image, pdf, other, tune, more] = [await photo('p.png'), await report('a.pdf'), await report('b.pdf'), await song('one.mp3'), await song('two.mp3')];
    const files = await prepare({ album: [pdf, other, { media: image, as: 'document' }] }, 'Reports');
    expect(files.isError, files.text).toBe(false);
    expect(files.text).toContain('Note: Each file of this album is shown with its own caption below it.');
    expect((await confirm(files)).structured).toMatchObject({ state: 'verified', message_ids: [100, 101, 102] });
    expect((sent().multiMedia as any[]).map(single => single.media.className)).toEqual(['InputMediaDocument', 'InputMediaDocument', 'InputMediaDocument']);
    const music = await prepare({ album: [{ media: tune, title: 'First', performer: 'Band' }, more] });
    expect(music.text).toMatch(/1\. audio, "one\.mp3", .*title "First", performer "Band"/);
    expect((await confirm(music)).structured).toMatchObject({ state: 'verified' });

    const rule = 'An album takes photos and videos together, or only documents, or only audio files.';
    expect(await refusal({ album: [image, pdf] })).toContain(`Item 1 is a photo and item 2 is a document. ${rule}`);
    expect(await refusal({ album: [pdf, tune] })).toContain(`Item 1 is a document and item 2 is an audio file. ${rule}`);
    // What Telegram shows on its own cannot be an album item.
    const loop = await stage(gif(3), 'loop.gif');
    expect(await refusal({ album: [image, loop] })).toContain(`Item 2 is an animation. ${rule} Send an animation on its own, or give the item "as":"document" for an album of files.`);
    expect(await refusal({ album: [tune, { media: await stage(opus(5), 'v.ogg'), as: 'voice' }] })).toContain('request_json.album.1.as:');
    // A refusal about one file names its item.
    expect(await refusal({ album: [image, { media: pdf, as: 'photo' }] })).toContain(`Item 2: "as":"photo" needs a JPEG or PNG image; asset ${pdf} is PDF.`);
    expect(await refusal({ album: [image, { media: await photo('q.png'), filename: 'x.png' }] })).toContain('Item 2: A photo keeps no file name.');
    // The refusals above reached Telegram with nothing: two albums were sent, and only their files were uploaded.
    expect(callsOf('messages.SendMultiMedia')).toHaveLength(2);
    expect(callsOf('messages.UploadMedia')).toHaveLength(5);
  });

  it('keeps the keys of one file inside its item', async () => {
    const [a, b] = [await photo('a.png'), await photo('b.png')];
    expect(await refusal({ album: [a, b], spoiler: true })).toContain('request_json.spoiler describes one file: in an album it goes into the item, for example {"media":"as_...","spoiler":...}.');
    expect(await refusal({ album: [a, b], media: a })).toContain('request_json.media describes one file: in an album it goes into the item');
    // Neither answer sends the model to a place where the key is refused again.
    expect(await refusal({ album: [a, b], ttl_seconds: 5 })).toContain('An album has no ttl_seconds: a self-destruct timer applies to one photo or video sent on its own.');
    expect(await refusal({ album: [a, { media: b, ttl_seconds: 5 }] }))
      .toContain('request_json.album.1: unknown key "ttl_seconds". Keys: media, as, caption, entities, spoiler, filename, mime, title, performer, width, height, duration, cover, motion, start_at.');
    expect(await refusal({ album: [a, { media: b, text: 'Second' }] })).toContain('unknown key "text". Keys: media, as, caption,');
    expect(await refusal({ album: [a, b], link_preview: 'auto' })).toContain('An album carries no link card. Omit link_preview.');
    expect(await refusal({ kind: 'media', album: [a, b] })).toContain('request_json.album belongs to "kind":"album".');
    expect(await refusal({ album: [a, 42] })).toContain('request_json.album.1:');
    const spoiled = await prepare({ album: [a, { media: b, spoiler: true }] });
    expect(spoiled.text).toMatch(/2\. photo, "b\.png", .*hidden behind a spoiler/);
    expect((await confirm(spoiled)).structured).toMatchObject({ state: 'verified' });
    expect((sent().multiMedia as any[]).map(single => single.media.spoiler)).toEqual([undefined, true]);
  });
});

describe('captions of an album', () => {
  it('sends a caption per item and says how Telegram will show them', async () => {
    const [a, b, c] = [await photo('a.png'), await photo('b.png'), await photo('c.png')];
    const reply = await prepare({ album: [{ media: a, caption: '**First** view' }, b, { media: c, caption: 'Third, with a [link](https://example.org/)' }] });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Note: 2 items have captions: Telegram shows none under the album, each one appears when its item is opened.');
    expect(reply.text).toMatch(/Captions of 2 of 3 items\..*\n<<<([0-9a-f]{6})\n--- \1 item 1: 10 characters, 1 formatted ranges shown as HTML tags ---\n<b>First<\/b> view\n--- \1 item 3: 18 characters, 1 formatted ranges shown as HTML tags ---\nThird, with a <a href="https:\/\/example\.org\/">link<\/a>\n\1>>>/s);
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified' });
    const singles = sent().multiMedia as Array<{ message: string; entities?: Api.TypeMessageEntity[] }>;
    expect(singles.map(single => single.message)).toEqual(['First view', '', 'Third, with a link']);
    expect(singles.map(single => (single.entities ?? []).map(entity => entity.className))).toEqual([['MessageEntityBold'], [], ['MessageEntityTextUrl']]);

    // The caption of the first item comes from content or from the item, never from both.
    expect(await refusal({ album: [{ media: a, caption: 'In the item' }, b], silent: true }, 'In content')).toContain('"content" is the caption of the first album item. Give that caption either in content or in the item, not in both.');
    // Explicit ranges belong to the caption they are counted in.
    const plain = await prepare({ format: 'plain', album: [a, { media: b, caption: 'Bold start', entities: [{ type: 'bold', offset: 0, length: 4 }] }], silent: true });
    expect(plain.isError, plain.text).toBe(false);
    expect(plain.text).toContain('--- ');
    expect(plain.text).toContain('<b>Bold</b> start');
    expect(await refusal({ album: [a, { media: b, caption: 'x', entities: [{ type: 'bold', offset: 0, length: 1 }] }] })).toContain('request_json.album.1.entities needs "format":"plain".');
    // The caption of the first item may stand in content, and its ranges then stand in the item.
    const first = await prepare({ format: 'plain', album: [{ media: a, entities: [{ type: 'bold', offset: 0, length: 4 }] }, b], clear_draft: true }, 'Bold start');
    expect(first.isError, first.text).toBe(false);
    expect(first.text).toMatch(/item 1: 10 characters, 1 formatted ranges shown as HTML tags ---\n<b>Bold<\/b> start/);
    expect(await refusal({ format: 'plain', album: [a, { media: b, entities: [{ type: 'bold', offset: 0, length: 1 }] }] })).toContain('request_json.album.1.entities needs a "caption" in the same item.');
    expect(await refusal({ format: 'plain', album: [{ media: a, entities: [{ type: 'bold', offset: 0, length: 1 }] }, b] })).toContain('request_json.album.0.entities needs a caption.');
    expect(await refusal({ format: 'plain', album: [a, b], entities: [{ type: 'bold', offset: 0, length: 1 }] }, 'x')).toContain('request_json.entities describes one caption');
    expect(await refusal({ format: 'plain', album: [a, { media: b, caption: 'abc', entities: [{ type: 'bold', offset: 2, length: 9 }] }] }))
      .toContain('request_json.album.1.entities.0: the range ends at 11, beyond the text of 3 UTF-16 units.');
    // The caption limit of the account holds for every item.
    expect(await refusal({ album: [a, { media: b, caption: 'x'.repeat(1025) }], clear_draft: true })).toContain("Item 2: The caption is 1025 characters; this account's caption limit is 1024.");
  });

  it('places the caption above a visual album only', async () => {
    const [a, b] = [await photo('a.png'), await photo('b.png')];
    const message = 'caption_above applies to an album of photos and videos that has a caption.';
    expect(await refusal({ album: [a, b], caption_above: true })).toContain(message);
    expect(await refusal({ album: [await report('a.pdf'), await report('b.pdf')], caption_above: true }, 'Files')).toContain(message);
    const above = await prepare({ album: [a, b], caption_above: true }, 'Above');
    expect(above.text).toContain('Options: caption above the attachment.');
    expect((await confirm(above)).structured).toMatchObject({ state: 'verified' });
    expect(sent().invertMedia).toBe(true);
  });
});

describe('what comes back from Telegram', () => {
  it('reports an item that differs, a broken group and a changed order', async () => {
    const make = async () => prepare({ album: [await photo('a.png'), await photo('b.png'), await photo('c.png')] }, `Caption ${nextId}`);
    gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req, messages => { messages[1]!.message = 'someone else wrote this'; }));
    expect((await confirm(await make())).structured).toMatchObject({ state: 'acknowledged_unverified', message_ids: [100, 101, 102], differences: ['item 2: text'] });
    gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req, messages => { messages[2]!.groupedId = bigInt(5); }));
    expect((await confirm(await make())).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['grouping'] });
    gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req, messages => { for (const message of messages) message.groupedId = undefined; }));
    expect((await confirm(await make())).structured).toMatchObject({ differences: ['grouping'] });
    gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req, (messages, updates) => {
      // The IDs come back attached to the items in another order.
      const ids = updates.filter(update => update.className === 'UpdateMessageID');
      [ids[0].id, ids[2].id] = [ids[2].id, ids[0].id];
      [messages[0]!.media, messages[2]!.media] = [messages[2]!.media, messages[0]!.media];
    }));
    const swapped = await confirm(await make());
    expect(swapped.structured).toMatchObject({ state: 'acknowledged_unverified' });
    expect(swapped.structured!.differences).toContain('order');
    expect(swapped.text).toContain('Do not send it again.');
    gw.tg.on('messages.SendMultiMedia', req => { const reply = deliverAlbum(req); posts.delete(nextId - 2); return reply; });
    // A message that is gone by the time of the read is named by its item.
    expect((await confirm(await make())).structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['item 2: not found'] });
  });

  it('says partial when Telegram names only some of the messages, and never sends again', async () => {
    gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req, (_messages, updates) => {
      const at = updates.findIndex(update => update.className === 'UpdateMessageID' && update.id === 101);
      updates.splice(at, 2);
    }));
    const files = ['a.png', 'b.png', 'c.png'].map(name => ({ name, bytes: Buffer.concat([png(800, 600), randomBytes(600)]) }));
    const stageAll = async () => { const ids: string[] = []; for (const file of files) ids.push(await stage(file.bytes, file.name)); return ids; };
    const items = await stageAll();
    const reply = await prepare({ album: items }, 'Partly');
    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.structured).toMatchObject({ state: 'partial', message_ids: [100, null, 102], missing_items: [2], differences: [] });
    expect(done.text).toContain('partial. Telegram returned message IDs 100, none, 102 https://t.me/fixture_channel/100 and none for item 2; the delivered items match the approved plan. '
      + 'Check the chat for the missing item before sending anything; the gateway will not resend it.');
    expect(sendStore().steps(intentOf(reply)).map(step => [step.state, step.messageId])).toEqual([['acknowledged', 100], ['acknowledged', null], ['acknowledged', 102]]);
    // All three count against the day: the missing one may exist.
    expect(gw.services.writeGate.store.writesSince('agent', 'send', 0)).toBe(3);
    expect((await status(reply)).structured).toMatchObject({ state: 'partial' });
    const again = await prepare({ album: items }, 'Partly');
    expect(again.text).toContain('Nothing new was prepared');
    expect(again.text).toContain('add "idempotency_key" with a new value');
    // The used approval cannot run the album a second time either.
    const second = await confirm(reply);
    expect(second.text).toContain('Nothing was done by this call.');
    expect(second.structured).toMatchObject({ state: 'partial' });
    // An item of unknown fate keeps the record matching beyond the day, like an unknown outcome: two days later
    // the staged files have lapsed, the same files are staged anew, and the request is still the same album.
    clock += 49 * 3_600_000;
    await assets().sweep();
    const restaged = await stageAll();
    expect(restaged).not.toEqual(items);
    expect((await prepare({ album: restaged }, 'Partly')).text).toContain('Nothing new was prepared');
    expect(callsOf('messages.SendMultiMedia')).toHaveLength(1);
    // The links stand in the order of the IDs: the item without an ID has none.
    expect(done.structured!.links).toEqual(['https://t.me/fixture_channel/100', null, 'https://t.me/fixture_channel/102']);
  });

  it('queues a scheduled album and reads its entries back', async () => {
    const reply = await prepare({ album: [await photo('a.png'), await clip('b.mp4')], schedule: { in: '3h' } }, 'Later');
    expect(reply.text).toContain('Result: 2 entries in the Telegram schedule queue, published together as one album at that time.');
    const done = await confirm(reply);
    expect(done.structured).toMatchObject({ state: 'scheduled_verified', message_ids: [100, 101], namespace: 'scheduled' });
    expect(done.text).toContain('scheduled_verified. Queue entries 100, 101 for 2026-11-30 15:00 UTC match the approved plan. They are not published yet; queue IDs are not post IDs.');
    expect(done.structured!.link).toBeUndefined();
    expect(sent().scheduleDate).toBe(START / 1000 + 3 * 3600);
  });
});

describe('what can go wrong on the way', () => {
  it('sends nothing when a file fails to upload or to be stored, and the album can be prepared again', async () => {
    const items = [await photo('a.png'), await stage(randomBytes(3 * PART_BYTES), 'big.png'), await photo('c.png')];
    const request = { album: items.map(media => ({ media, as: 'document' })) };
    const big = await prepare(request);
    let parts = 0;
    gw.tg.on('upload.SaveFilePart', () => { if (++parts === 3) throw new GatewayError('FLOOD_WAIT', 'wait', { retryAfter: 9 }); return true; });
    const failed = await confirm(big);
    expect(failed.text).toContain('Error: FLOOD_WAIT');
    expect(failed.text).toContain('retry_after: 9');
    expect(callsOf('messages.SendMultiMedia')).toHaveLength(0);
    expect(sendStore().steps(intentOf(big)).map(step => step.state)).toEqual(['not_sent', 'not_sent', 'not_sent']);
    expect(gw.services.writeGate.store.writesSince('agent', 'send', 0)).toBe(0);
    // Nothing reached the chat, so the same album gets a fresh plan and approval.
    const retry = await prepare(request);
    expect(retry.structured).toMatchObject({ state: 'prepared' });
    expect(intentOf(retry)).not.toBe(intentOf(big));

    gw.tg.on('upload.SaveFilePart', (req: { fileId: { toString(): string }; filePart: number; bytes: Buffer }) => {
      const list = uploaded.get(req.fileId.toString()) ?? [];
      list[req.filePart] = Buffer.from(req.bytes);
      uploaded.set(req.fileId.toString(), list);
      return true;
    });
    gw.tg.on('messages.UploadMedia', () => { throw new GatewayError('TELEGRAM_ERROR', 'Telegram refused the media.', { telegramCode: 'MEDIA_INVALID' }); });
    const pictures = await prepare({ album: [await photo('d.png'), await photo('e.png')] });
    const refused = await confirm(pictures);
    expect(refused.text).toContain('Nothing was sent: Telegram refused the media.');
    expect(callsOf('messages.SendMultiMedia')).toHaveLength(0);
    expect(sendStore().get(intentOf(pictures))!.state).toBe('not_sent');
  });

  it('keeps a lost reply unknown for every item and settles an interrupted album from its journal', async () => {
    const reply = await prepare({ album: [await photo('a.png'), await photo('b.png')] });
    gw.tg.on('messages.SendMultiMedia', () => { throw new GatewayError('TIMEOUT', 'timed out', { outcomeUnknown: true }); });
    expect((await confirm(reply)).text).toContain('outcome: unknown');
    expect(sendStore().steps(intentOf(reply)).map(step => step.state)).toEqual(['unknown', 'unknown']);
    // Both messages may exist: both count against the day.
    expect(gw.services.writeGate.store.writesSince('agent', 'send', 0)).toBe(2);

    const plans = gw.services.writeGate.sendPlans;
    const interrupted = async (mutate: (id: string) => void) => {
      const next = await prepare({ album: [await photo('x.png'), await photo('y.png')] }, `Run ${nextId++}`);
      sendStore().transition(intentOf(next), ['prepared'], 'executing');
      mutate(intentOf(next));
      plans.recover();
      return sendStore().get(intentOf(next))!;
    };
    expect(await interrupted(() => undefined)).toMatchObject({ state: 'not_sent' });
    expect(await interrupted(id => { sendStore().updateStep(id, 0, 0, { state: 'submitting' }); sendStore().updateStep(id, 0, 1, { state: 'submitting' }); })).toMatchObject({ state: 'unknown' });
    const delivered = await interrupted(id => {
      sendStore().updateStep(id, 0, 0, { state: 'acknowledged', messageId: 300, namespace: 'published' });
      sendStore().updateStep(id, 0, 1, { state: 'acknowledged', messageId: 301, namespace: 'published' });
    });
    expect(delivered).toMatchObject({ state: 'acknowledged_unverified', result: { message_id: 300, message_ids: [300, 301], namespace: 'published' } });
  });

  it('counts upload progress over all files and stops when the owner rejects the album', async () => {
    const reply = await prepare({ album: [{ media: await stage(randomBytes(12 * PART_BYTES), 'a.bin'), as: 'document' }, { media: await stage(randomBytes(12 * PART_BYTES), 'b.bin'), as: 'document' }] });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let seen = 0;
    let arrive!: () => void;
    const reached = new Promise<void>(resolve => { arrive = resolve; });
    gw.tg.on('upload.SaveFilePart', async (req: { fileId: { toString(): string }; filePart: number; bytes: Buffer }) => {
      // The pause falls into the second file.
      if (++seen === 17) { arrive(); await gate; }
      const list = uploaded.get(req.fileId.toString()) ?? [];
      list[req.filePart] = Buffer.from(req.bytes);
      uploaded.set(req.fileId.toString(), list);
      return true;
    });
    gw.services.writeGate.sendPlans.confirmWaitMs = 40;
    const early = await confirm(reply);
    expect(early.text).toContain('Confirmed and still running');
    // The count is read once the upload has reached its pause, however fast or slow this machine is.
    await reached;
    expect((await status(reply)).text).toContain('uploaded 16 of 24 file parts, about 1 min left');
    const stopped = await agent.call('tg_confirm', { approval_id: reply.structured!.approval_id, action: 'reject' });
    expect(stopped.text).toContain('The upload is being stopped and no message is sent');
    release();
    await vi.waitFor(async () => expect((await status(reply)).structured).toMatchObject({ state: 'not_sent', code: 'EDIT_CONFLICT' }), { timeout: 5000 });
    expect(callsOf('messages.SendMultiMedia')).toHaveLength(0);
    expect(sendStore().steps(intentOf(reply)).map(step => step.state)).toEqual(['not_sent', 'not_sent']);
  });
});

describe('the album reference', () => {
  it('is served on demand and names the limits of the account', async () => {
    const index = await agent.call('tg_send', { op: 'capabilities' });
    expect(index.text).toContain('- album: {"album":["as_1a2b3c4d5e6f","https://a.example/2.jpg"]}');
    expect(index.text).not.toContain('kind=album:');
    const reference = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: '{"kind":"album"}' });
    expect(reference.text).toContain('kind=album: 2 to 10 staged files as one grouped post.');
    expect(reference.text).toContain('Caption limit: 1024 characters');
    expect(reference.text).toContain('"request_json":"{\\"album\\":[\\"as_1a2b3c4d5e6f\\",\\"as_2b3c4d5e6f7a\\",{\\"media\\":\\"as_3c4d5e6f7a8b\\",\\"spoiler\\":true}]}"');
    // The example of the reference is a request the gateway accepts as written.
    const example = /"request_json":"(.*)"\}$/m.exec(reference.text)![1]!.replace(/\\"/g, '"');
    const [a, b, c] = [await photo('a.png'), await photo('b.png'), await photo('c.png')];
    const request = example.replace('as_1a2b3c4d5e6f', a).replace('as_2b3c4d5e6f7a', b).replace('as_3c4d5e6f7a8b', c);
    const reply = await agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', content: '**Three charts**', request_json: request });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.structured).toMatchObject({ kind: 'album' });
  });
});

describe('review cases', () => {
  const fail = (code: string, extra: Record<string, unknown> = {}) => new GatewayError(code as never, `Telegram answered ${code}.`, extra);
  const three = async () => [await photo('a.png'), await photo('b.png'), await photo('c.png')];

  it('shows whether a caption is formatted or written with literal tags', async () => {
    const [a, b] = [await photo('a.png'), await photo('b.png')];
    const literal = await prepare({ format: 'plain', album: [{ media: a, caption: '<b>Sale</b> ends today' }, b] });
    const formatted = await prepare({ album: [{ media: a, caption: '**Sale** ends today' }, b], silent: true });
    // The same characters appear between the markers; the line above them says which of the two they are.
    expect(literal.text).toMatch(/item 1: 22 characters, no formatting ---\n<b>Sale<\/b> ends today\n/);
    expect(formatted.text).toMatch(/item 1: 15 characters, 1 formatted ranges shown as HTML tags ---\n<b>Sale<\/b> ends today\n/);
    await confirm(literal);
    expect((sent().multiMedia as any[])[0]).toMatchObject({ message: '<b>Sale</b> ends today', entities: undefined });
  });

  it('names the caption a markup or mention error is in', async () => {
    const [a, b, c] = await three();
    expect(await refusal({ format: 'html', album: [a, b, { media: c, caption: '<b>never closed' }] })).toMatch(/Caption of item 3: .*<b>/);
    expect(await refusal({ album: [a, b, { media: c, caption: '[Ann](tg://user?id=777)' }] })).toContain('Item 3: User 777 is not known to this account.');
    expect(await refusal({ album: [a, { media: b, caption: 'x'.repeat(40_000) }, c] })).toContain('request_json.album.1.caption:');
  });

  it('keeps a video without sound a video and refuses an album when Telegram stored a file as something else', async () => {
    const mute = () => stage(Buffer.concat([mp4({ video: [640, 360], seconds: 8 }), randomBytes(300)]), 'screen.mp4');
    const reply = await prepare({ album: [await photo('a.png'), await mute()] });
    expect(reply.text).toMatch(/2\. video, "screen\.mp4"/);
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', differences: [] });
    // The store request says the file is a video; without that Telegram would have made it a GIF.
    expect(callsOf('messages.UploadMedia')[1]!.request.media.nosoundVideo).toBe(true);

    // Whatever the reason, a file that Telegram keeps as a GIF is not put into an album: the refusal comes before the album request.
    const second = await prepare({ album: [await photo('b.png'), await mute()] });
    gw.tg.on('messages.UploadMedia', async (req: { media: any }) => {
      const kept = await keep(req.media);
      if (kept.className === 'MessageMediaDocument') ((kept.document as Api.Document).attributes as Api.TypeDocumentAttribute[]).push(new Api.DocumentAttributeAnimated());
      return kept;
    });
    const refused = await confirm(second);
    expect(refused.text).toContain('Nothing was sent: Item 2: Telegram stored this file as a GIF animation, not as the approved video. Nothing was sent. Give the item another "as", or send the file on its own.');
    expect(callsOf('messages.SendMultiMedia')).toHaveLength(1);
    expect(sendStore().get(intentOf(second))!.state).toBe('not_sent');
  });

  it('counts the delivered messages and keeps their IDs when the journal cannot be written', async () => {
    const reply = await prepare({ album: await three() });
    const write = sendStore().updateSteps.bind(sendStore());
    vi.spyOn(sendStore(), 'updateSteps').mockImplementation((id, patches) => {
      if (patches.some(item => item.patch.state === 'acknowledged')) throw new Error('database is locked');
      write(id, patches);
    });
    const done = await confirm(reply);
    expect(done.isError).toBe(true);
    expect(done.text).toContain('Telegram accepted the message as ID 100, 101, 102, but the gateway could not');
    expect(done.text).toContain('Do not send it again');
    // The messages exist: they count against the day although their journal rows could not be written.
    expect(gw.services.writeGate.store.writesSince('agent', 'send', 0)).toBe(3);
    // The rows crossed the boundary together or not at all: none says another thing than its neighbours.
    expect(new Set(sendStore().steps(intentOf(reply)).map(step => step.state)).size).toBe(1);
    expect(callsOf('messages.SendMultiMedia')).toHaveLength(1);
    expect((await prepare({ album: (sendStore().get(intentOf(reply))!.plan as { items: Array<{ media: { asset: string } }> }).items.map(item => item.media.asset) })).text).toContain('Nothing new was prepared');
  });

  it('reads a journal that differs between items by what it proves', async () => {
    const reply = await prepare({ album: await three() }, 'Interrupted');
    sendStore().transition(intentOf(reply), ['prepared'], 'executing');
    sendStore().updateStep(intentOf(reply), 0, 0, { state: 'acknowledged', messageId: 300, namespace: 'published' });
    sendStore().updateStep(intentOf(reply), 0, 1, { state: 'submitting' });
    sendStore().updateStep(intentOf(reply), 0, 2, { state: 'submitting' });
    gw.services.writeGate.sendPlans.recover();
    // An ID that Telegram returned is never dropped, and the items without one are listed.
    expect(sendStore().get(intentOf(reply))).toMatchObject({ state: 'partial', result: { message_id: 300, message_ids: [300, null, null], missing_items: [2, 3], namespace: 'published' } });
    const text = (await status(reply)).text;
    expect(text).toContain('partial. Telegram returned message IDs 300, none, none');
    expect(text).toContain('none for item 2, 3');
  });

  it('reads the delivered items of a partial album again when the first read failed', async () => {
    gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req, (_messages, updates) => { updates.splice(updates.findIndex(update => update.className === 'UpdateMessageID' && update.id === 101), 2); }));
    const reply = await prepare({ album: await three() });
    gw.tg.on('channels.GetMessages', () => { throw fail('FLOOD_WAIT', { retryAfter: 20 }); });
    const done = await confirm(reply);
    expect(done.structured).toMatchObject({ state: 'partial', message_ids: [100, null, 102], missing_items: [2] });
    expect(done.text).toContain('the read-back failed (FLOOD_WAIT)');
    gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [channel()], users: [] }));
    const later = await status(reply);
    expect(later.structured).toMatchObject({ state: 'partial', differences: [] });
    expect(later.text).toContain('the delivered items match the approved plan');
    expect(later.text).not.toContain('FLOOD_WAIT');
  });

  it('describes a scheduled partial album as queue entries and keeps its record until the date', async () => {
    gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req, (_messages, updates) => { updates.splice(updates.findIndex(update => update.className === 'UpdateMessageID' && update.id === 101), 2); }));
    const reply = await prepare({ album: await three(), schedule: { in: '12w' } });
    const done = await confirm(reply);
    expect(done.structured).toMatchObject({ state: 'partial', namespace: 'scheduled', message_ids: [100, null, 102] });
    expect(done.text).toContain('partial. Telegram returned queue entry IDs 100, none, 102 and none for item 2');
    expect(done.text).toContain('Nothing is published yet and queue IDs are not post IDs: check the schedule queue of the chat for the missing item before sending anything');
    expect(done.structured!.links).toBeUndefined();
    // Housekeeping keeps the record of queue entries until their date, however long that is.
    expect(sendStore().get(intentOf(reply))!.keepUntil).toBe(START + 12 * 7 * 86_400_000);
    clock += 70 * 86_400_000;
    gw.services.writeGate.sendPlans.sweep();
    expect(sendStore().get(intentOf(reply))).not.toBeNull();
  });

  it('settles every outcome of the album request without sending twice', async () => {
    const run = async (handler: (req: any) => unknown, request: Record<string, unknown> = {}) => {
      gw.tg.on('messages.SendMultiMedia', handler);
      const before = callsOf('messages.SendMultiMedia').length;
      const reply = await prepare({ album: [await photo('a.png'), await photo('b.png')], ...request }, `Case ${nextId++}`);
      const done = await confirm(reply);
      expect(callsOf('messages.SendMultiMedia')).toHaveLength(before + 1);
      return { reply, done, steps: sendStore().steps(intentOf(reply)).map(step => step.state) };
    };
    const writes = () => gw.services.writeGate.store.writesSince('agent', 'send', 0);

    const duplicate = await run(() => { throw fail('TELEGRAM_ERROR', { telegramCode: 'RANDOM_ID_DUPLICATE' }); });
    expect(duplicate.steps).toEqual(['unknown', 'unknown']);
    expect(duplicate.done.text).toContain('outcome: unknown');
    expect(writes()).toBe(2);

    const flood = await run(() => { throw fail('FLOOD_WAIT', { retryAfter: 33 }); });
    expect(flood.steps).toEqual(['not_sent', 'not_sent']);
    expect(flood.done.text).toContain('retry_after: 33');
    expect(writes()).toBe(2);

    // A reply that names no message: accepted, counted, and never sent again.
    const nameless = await run(() => ({ className: 'Updates', chats: [], users: [], updates: [] }));
    expect(nameless.done.structured).toMatchObject({ state: 'acknowledged_unverified' });
    expect(nameless.done.text).toContain('Telegram acknowledged the request without returning a message ID. Do not send it again.');
    expect(writes()).toBe(4);

    // An unscheduled album that comes back as queue entries is being processed by Telegram.
    const processing = await run(req => deliverAlbum({ ...req, scheduleDate: Math.floor(clock / 1000) + 600 }, messages => {
      for (const message of messages) (message as { videoProcessingPending?: boolean }).videoProcessingPending = true;
    }));
    expect(processing.done.structured).toMatchObject({ state: 'acknowledged_unverified', namespace: 'scheduled' });
    expect(processing.done.text).toContain('Telegram is still processing the video');

    const receipt = await run(req => deliverAlbum(req), { verify: 'receipt_only' });
    expect(receipt.done.structured).toMatchObject({ state: 'acknowledged_unverified' });
    expect(receipt.done.text).toContain('read-back was not requested (receipt only)');

    posts.set(55, new Api.Message({ id: 55, peerId: channelPeer(), date: 1, message: 'earlier post', out: true, post: true }));
    const answer = await run(req => deliverAlbum(req), { reply_to: 55 });
    expect(answer.done.structured).toMatchObject({ state: 'verified' });
    expect(sent().replyTo).toMatchObject({ replyToMsgId: 55 });
  });

  it('takes FILE_REFERENCE_EXPIRED on the album as a refusal: sent once, nothing sent, prepared again from the same files', async () => {
    const items = [await photo('a.png'), await photo('b.png')];
    const reply = await prepare({ album: items }, 'Expired?');
    // The album names its files by the references Telegram gave them a moment before; Telegram answers that one expired, as teleproto reports it.
    gw.tg.on('messages.SendMultiMedia', () => {
      throw classifyError(Object.assign(new Error('400: FILE_REFERENCE_EXPIRED'), { errorMessage: 'FILE_REFERENCE_EXPIRED', code: 400 }), { write: true });
    });
    const done = await confirm(reply);
    expect(done.isError).toBe(true);
    expect(done.text).toContain('Nothing was sent: Telegram error: FILE_REFERENCE_EXPIRED');
    expect(callsOf('messages.SendMultiMedia')).toHaveLength(1);
    expect(sent().multiMedia.map((single: any) => single.media.id.fileReference)).toEqual([Buffer.from('ref'), Buffer.from('ref')]);
    expect(sendStore().get(intentOf(reply))!.state).toBe('not_sent');
    expect(sendStore().steps(intentOf(reply)).map(step => [step.state, step.evidence?.telegram_code])).toEqual([['not_sent', 'FILE_REFERENCE_EXPIRED'], ['not_sent', 'FILE_REFERENCE_EXPIRED']]);
    expect((await status(reply)).structured).toMatchObject({ state: 'not_sent' });
    expect(gw.services.writeGate.store.writesSince('agent', 'send', 0)).toBe(0);
    // Nothing reached the chat: the same album is a fresh plan, which stores its files anew and sends one group once.
    gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req));
    const again = await prepare({ album: items }, 'Expired?');
    expect(again.structured).toMatchObject({ state: 'prepared' });
    expect(intentOf(again)).not.toBe(intentOf(reply));
    expect((await confirm(again)).text).toContain('verified');
    expect(callsOf('messages.SendMultiMedia')).toHaveLength(2);
    expect(callsOf('messages.UploadMedia')).toHaveLength(4);
    expect(gw.services.writeGate.store.writesSince('agent', 'send', 0)).toBe(2);
  });

  it('follows an album Telegram is still processing to the posts Telegram names, item by item', async () => {
    // Telegram holds the whole album in the queue while it processes its video, and publishes it whole later.
    gw.tg.on('messages.SendMultiMedia', req => deliverAlbum({ ...req, scheduleDate: Math.floor(clock / 1000) + 600 }, messages => {
      (messages[1] as { videoProcessingPending?: boolean }).videoProcessingPending = true;
    }));
    const reply = await prepare({ album: [await photo('a.png'), await clip('b.mp4')] }, 'Processed');
    const done = await confirm(reply);
    expect(done.structured).toMatchObject({ state: 'acknowledged_unverified', namespace: 'scheduled', message_ids: [100, 101], processing_pending: true });
    const entries = sendStore().steps(intentOf(reply));
    expect(entries.map(step => step.evidence)).toEqual([expect.objectContaining({ processing: true }), expect.objectContaining({ processing: true, video_processing_pending: true })]);
    const publish = (entry: number, id: number) => {
      const message = queue.get(entry)!;
      queue.delete(entry);
      const post = new Api.Message({ ...message, id, date: Math.floor(clock / 1000) } as ConstructorParameters<typeof Api.Message>[0]);
      (post as { invertMedia?: boolean }).invertMedia = (message as { invertMedia?: boolean }).invertMedia;
      posts.set(id, post);
    };
    const observe = (pairs: Array<[number, number]>) => gw.services.writeGate.queuePublished.observe('agent', '1001', '-1000000000500', pairs.map(pair => pair[0]), pairs.map(pair => pair[1]));
    // Telegram's word for one item only: the album is neither taken for published nor read as a mix of spaces.
    publish(100, 300);
    observe([[100, 300]]);
    const half = await status(reply);
    // Each item is named in its own ID space: the post of the first, the entry the second still is.
    expect(half.structured).toMatchObject({ state: 'acknowledged_unverified', processing_pending: true, namespace: 'published', message_id: 300, message_ids: [300, null], queue_ids: [100, 101] });
    expect(half.text).toContain('Telegram accepted the album: item 1 message 300, item 2 queue entry 101; Telegram has published some items of the album and still holds the others in the queue while it processes their video.');
    // The word for the other: the album is read back as its posts, in item order.
    publish(101, 301);
    observe([[101, 301]]);
    const whole = await status(reply);
    expect(whole.structured).toMatchObject({ state: 'verified', message_ids: [300, 301], namespace: 'published', queue_ids: [100, 101], differences: [] });
    expect(whole.text).toContain('Telegram published them from queue entries 100, 101 and said so.');
    expect(callsOf('messages.SendMultiMedia')).toHaveLength(1);
  });

  /** Telegram publishes queue entry `entry` as post `id`, as it was sent, and says so on the connection of the account. */
  const publishEntry = (entry: number, id: number, tell = true) => {
    const message = queue.get(entry)!;
    queue.delete(entry);
    const post = new Api.Message({ ...message, id, date: Math.floor(clock / 1000) } as ConstructorParameters<typeof Api.Message>[0]);
    (post as { invertMedia?: boolean }).invertMedia = (message as { invertMedia?: boolean }).invertMedia;
    posts.set(id, post);
    if (tell) gw.queueUpdate('agent', '1001', new Api.UpdateDeleteScheduledMessages({ peer: channelPeer(), messages: [entry], sentMessages: [id] }));
  };
  /** Telegram holds the whole album in the queue while it processes its video. */
  const queueAlbum = () => gw.tg.on('messages.SendMultiMedia', req => deliverAlbum({ ...req, scheduleDate: Math.floor(clock / 1000) + 600 }, messages => {
    (messages[1] as { videoProcessingPending?: boolean }).videoProcessingPending = true;
  }));

  it('names each item of an album Telegram published in part in its own ID space, and waits for the rest', async () => {
    // Telegram publishes the photo at once and holds the video in the queue while it processes it.
    gw.tg.on('messages.SendMultiMedia', req => {
      const reply = deliverAlbum(req, (messages, updates) => {
        (messages[1] as { videoProcessingPending?: boolean }).videoProcessingPending = true;
        updates[3].className = 'UpdateNewScheduledMessage';
      });
      queue.set(101, posts.get(101)!);
      posts.delete(101);
      return reply;
    });
    const reply = await prepare({ album: [await photo('a.png'), await clip('b.mp4')] }, 'Mixed');
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'acknowledged_unverified', namespace: 'published', message_id: 100, message_ids: [100, null], queue_ids: [null, 101],
      processing_pending: true, video_processing_pending: true });
    expect(done.text).toContain('Telegram accepted the album: item 1 message 100, item 2 queue entry 101; Telegram has published some items of the album and still holds the others in the queue while it processes their video.');
    expect((await status(reply)).structured).toMatchObject({ processing_pending: true, message_ids: [100, null] });
    publishEntry(101, 301);
    const whole = await status(reply);
    expect(whole.structured, whole.text).toMatchObject({ state: 'verified', message_ids: [100, 301], namespace: 'published', queue_ids: [null, 101], differences: [] });
    for (const field of ['processing_pending', 'video_processing_pending', 'gone_items']) expect(whole.structured![field], field).toBeUndefined();
    expect(whole.text).toContain('Telegram published it from queue entry 101 and said so.');
    expect(callsOf('messages.SendMultiMedia')).toHaveLength(1);
  });

  it('reports an item whose entry left the queue without a word as gone, and reads back what Telegram published', async () => {
    queueAlbum();
    const reply = await prepare({ album: [await photo('a.png'), await clip('b.mp4')] }, 'Processed');
    await confirm(reply);
    publishEntry(100, 300);
    // The second entry leaves the queue, and Telegram's word for it does not come.
    publishEntry(101, 301, false);
    const gone = await status(reply);
    expect(gone.structured, gone.text).toMatchObject({ state: 'acknowledged_unverified', processing_done: true, gone_items: [2], message_ids: [300, null], queue_ids: [100, 101], differences: [] });
    expect(gone.structured!.processing_pending).toBeUndefined();
    expect(gone.text).toContain('Telegram accepted the album: item 1 message 300, item 2 queue entry 101 https://t.me/fixture_channel/300; The queue entry of item 2 is gone, '
      + 'and Telegram did not tell the gateway what it became');
    // The published item was read back; post 301, which nobody named, was not taken for the second one.
    expect(gw.tg.last('channels.GetMessages').request.id.map((item: { id: number }) => item.id)).toEqual([300]);
    expect(callsOf('messages.SendMultiMedia')).toHaveLength(1);
  });

  it('gives a request without read-back the posts of an album as Telegram names them, item by item', async () => {
    queueAlbum();
    const reply = await prepare({ album: [await photo('a.png'), await clip('b.mp4')], verify: 'receipt_only' }, 'Processed');
    await confirm(reply);
    publishEntry(100, 300);
    const half = await status(reply);
    expect(half.structured).toMatchObject({ state: 'acknowledged_unverified', processing_pending: true, message_ids: [300, null], queue_ids: [100, 101] });
    expect(half.text).toContain('With receipt_only nothing is read back');
    publishEntry(101, 301);
    const whole = await status(reply);
    expect(whole.structured).toMatchObject({ state: 'acknowledged_unverified', message_ids: [300, 301], namespace: 'published', queue_ids: [100, 101] });
    expect(whole.structured!.processing_pending).toBeUndefined();
    expect(whole.text).toContain('read-back was not requested (receipt only)');
    expect(callsOf('messages.GetScheduledMessages')).toHaveLength(0);
    expect(callsOf('channels.GetMessages')).toHaveLength(0);
  });

  it('answers with an album that quotes: the captions follow the quote, and every item carries it', async () => {
    posts.set(55, new Api.Message({ id: 55, peerId: channelPeer(), date: 1, message: 'An earlier post of the channel.', out: true, post: true }));
    const items = async () => [await photo('a.png'), { media: await photo('b.png'), caption: 'Second **view**' }];
    const reply = await prepare({ album: await items(), reply_to: 55, quote: 'earlier post' }, 'First view');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('reply to message 55 with a quote of it');
    // The quote opens the block between the markers; the captions follow under a line that names them.
    expect(reply.text).toMatch(/Captions of 2 of 2 items\. They follow the line "--- ([0-9a-f]{6}) captions ---" between the lines <<<\1 and \1>>>; a line "--- \1 item N: \.\.\. ---" opens the caption of item N/);
    expect(reply.text).toMatch(/<<<([0-9a-f]{6})\n--- \1 quote ---\nearlier post\n--- \1 captions ---\n--- \1 item 1: 10 characters, no formatting ---\nFirst view\n--- \1 item 2: 11 characters, 1 formatted ranges shown as HTML tags ---\nSecond <b>view<\/b>\n\1>>>/);
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified', differences: [] });
    // One reply header for the whole request: Telegram returned the quote on every item of such an album in the test channel.
    expect(sent().replyTo).toMatchObject({ replyToMsgId: 55, quoteText: 'earlier post', quoteOffset: 3 });
    // An item that comes back without the quote, or with other words, is a difference of that item.
    gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req, messages => { messages[1]!.replyTo = new Api.MessageReplyHeader({ replyToMsgId: 55 }); }));
    expect((await confirm(await prepare({ album: await items(), reply_to: 55, quote: 'earlier post' }, 'Lost on one item'))).structured)
      .toMatchObject({ state: 'acknowledged_unverified', differences: ['item 2: quote'] });
    // An album without captions that quotes shows the quote alone.
    gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req));
    const bare = await prepare({ album: [await photo('c.png'), await photo('d.png')], reply_to: 55, quote: 'earlier post' });
    expect(bare.text).toContain('No captions.');
    expect(bare.text).toMatch(/<<<([0-9a-f]{6})\n--- \1 quote ---\nearlier post\n\1>>>/);
  });

  it('stops between two files when the store step is refused, the grant is revoked or a staged file is gone', async () => {
    const pair = async () => [await photo('a.png'), await photo('b.png')];
    const before = () => callsOf('messages.SendMultiMedia').length;
    let stores = 0;
    gw.tg.on('messages.UploadMedia', async (req: { media: unknown }) => { if (++stores === 2) throw fail('FLOOD_WAIT', { retryAfter: 14 }); return keep(req.media); });
    const flooded = await confirm(await prepare({ album: await pair() }));
    expect(flooded.text).toContain('Error: FLOOD_WAIT');
    expect(flooded.text).toContain('retry_after: 14');
    expect(before()).toBe(0);

    stores = 0;
    gw.tg.on('messages.UploadMedia', async (req: { media: unknown }) => {
      if (++stores === 1) gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: '-1000000000500', effect: 'deny' });
      return keep(req.media);
    });
    const revoked = await confirm(await prepare({ album: await pair() }, 'Revoked midway'));
    expect(revoked.text).toContain('Error: ACCESS_DENIED');
    expect(stores).toBe(1);
    expect(before()).toBe(0);
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: '-1000000000500', effect: 'allow' });

    gw.tg.on('messages.UploadMedia', (req: { media: unknown }) => keep(req.media));
    const files = await pair();
    const gone = await prepare({ album: files }, 'One file gone');
    unlinkSync(join(gw.home, 'staging', `${files[1]}.bin`));
    const missing = await confirm(gone);
    expect(missing.text).toContain(`The staged file of asset ${files[1]} is gone. Nothing was sent.`);
    expect(missing.text).not.toContain(gw.home);
    expect(before()).toBe(0);
    expect(sendStore().steps(intentOf(gone)).map(step => step.state)).toEqual(['not_sent', 'not_sent']);
  });

  it('pages a long album preview without losing a caption and issues the approval with the last page', async () => {
    const items: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 10; i++) items.push({ media: await photo(`p${i}.png`), caption: `Подпись ${i + 1}: ` + 'ж'.repeat(990) });
    const first = await prepare({ album: items });
    expect(first.isError, first.text).toBe(false);
    const pages = Number(first.structured!.pages);
    expect(pages).toBeGreaterThan(1);
    expect(first.structured!.approval_id).toBeUndefined();
    let text = first.text;
    let last = first;
    for (let page = 1; page < pages; page++) {
      last = await agent.call('tg_send', { op: 'preview', request_json: json({ intent_id: intentOf(first), page }) });
      text += '\n' + last.text;
    }
    expect(last.structured!.approval_id).toMatch(/^ap_/);
    for (let i = 1; i <= 10; i++) expect(text, `item ${i}`).toMatch(new RegExp(`--- [0-9a-f]{6} item ${i}: \\d+ characters, no formatting ---\\nПодпись ${i}: ж`));
    expect(text.match(/ж/g)!.length).toBe(9900);
  });

  it('estimates the upload from the parts of every file', async () => {
    // Ten files of four parts and one byte are fifty parts: more than the queue uploads in a minute.
    const items: string[] = [];
    for (let i = 0; i < 10; i++) items.push(await stage(Buffer.concat([randomBytes(64), Buffer.alloc(4 * PART_BYTES - 63)]), `f${i}.bin`));
    const reply = await prepare({ album: items.map(media => ({ media, as: 'document' })) });
    expect(reply.text).toContain('When: after confirmation and the upload of the files, about 2 minutes.');
    expect(await refusal({ album: items.map(media => ({ media, as: 'document' })), schedule: { in: '2m' } })).toContain('The upload of these files takes about 2 minutes after confirmation. Schedule the message at least 4 minutes ahead.');
  }, 60_000);
});
