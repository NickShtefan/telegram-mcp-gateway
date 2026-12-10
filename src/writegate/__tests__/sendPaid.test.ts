import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rawChannel } from '../../__tests__/helpers/fakeTg.js';
import { FakeWeb } from '../../__tests__/helpers/fakeWeb.js';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { gif, jpeg, mp4 } from '../../__tests__/helpers/mediaFiles.js';
import { sniffMedia } from '../../services/mediaSniff.js';
import { normalizeMedia, type MediaDto, type MessageDto } from '../../services/messages.js';
import { formatMessage } from '../../mcp/format.js';
import { createEnvelope } from '../../policy/envelope.js';
import { GatewayError } from '../../core/errors.js';
import { queueEntry, type QueueMessage } from '../../services/queueEntry.js';
import { paidPlaceProblem } from '../../services/send.js';
import { specialRefusal } from '../../services/specialPayload.js';
import type { EntityRecord } from '../../storage/port.js';

const CHANNEL = 500;
const GROUP = 600;
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 11, 10, 12, 0, 0);

let gw: TestGateway;
let agent: TestClient;
let posts: Map<number, Api.Message>;
/** The schedule queue of the channel. */
let queue: Map<number, Api.Message>;
let web: FakeWeb;
let uploaded: Map<string, Buffer[]>;
/** Media Telegram stored for an uploaded file, by the ID it gave it. */
let stored: Map<string, Api.TypeMessageMedia>;
let nextId: number;
let nextMedia: number;
/** Whether Telegram allows paid posts in the channel now. */
let allowed: boolean;
/** The Stars of the app configuration that bound a price, or undefined for Telegram's default. */
let priceMax: number | undefined;
/** How the delivered post shows its files to this account: whole, or as the previews of a reader who has not paid. */
let shownAs: 'whole' | 'preview';
/** A change Telegram makes to the post it stores, to test the read-back. */
let tamper: (media: Api.MessageMediaPaidMedia) => void;

const channel = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel' });
const group = () => rawChannel(GROUP, { username: 'fixture_group', title: 'Fixture Group', broadcast: false, megagroup: true });
const channelPeer = () => new Api.PeerChannel({ channelId: bigInt(CHANNEL) });
const json = (value: unknown) => JSON.stringify(value);
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const assets = () => gw.services.writeGate.assets;
const callsOf = (prefix: string) => gw.tg.calls.filter(c => c.className.startsWith(prefix));

async function stage(data: Buffer, filename: string): Promise<string> {
  const id = (await assets().begin('user_a', 'agent', { filename, bytes: data.length, sha256: sha(data) })).record.id;
  for (let offset = 0; offset < data.length; offset += assets().policy.chunkBytes) await assets().append('user_a', id, offset, data.subarray(offset, offset + assets().policy.chunkBytes));
  await assets().finalize('user_a', id);
  return id;
}
const picture = (name: string) => stage(Buffer.concat([jpeg(1280, 720), randomBytes(600)]), name);
const clip = (name: string) => stage(Buffer.concat([mp4({ video: [1280, 720], audio: true, seconds: 12 }), randomBytes(600)]), name);
const report = (name: string) => stage(Buffer.from('%PDF-1.7\n' + randomBytes(40).toString('hex')), name);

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
    kept = new Api.MessageMediaDocument({ document: new Api.Document({ id, accessHash: bigInt(7), fileReference: Buffer.from('ref'), date: 1, dcId: 2,
      mimeType: media.mimeType, size: bigInt(bytes.length), attributes: media.attributes }) });
  }
  stored.set(id.toString(), kept);
  return kept;
}

/** Telegram's answer to a paid post: one message that shows the stored files, whole to the poster or as previews. */
function deliverPaid(req: any) {
  const id = nextId++;
  const files = (req.media.extendedMedia as Array<{ id: { id: { toString(): string } } }>).map(input => stored.get(input.id.id.toString())!);
  const extendedMedia = files.map(file => {
    if (shownAs === 'whole') return new Api.MessageExtendedMedia({ media: file });
    const video = file.className === 'MessageMediaDocument' ? ((file.document as Api.Document).attributes.find(a => a.className === 'DocumentAttributeVideo') as Api.DocumentAttributeVideo) : undefined;
    return new Api.MessageExtendedMediaPreview({ w: video?.w ?? 1280, h: video?.h ?? 720, ...(video ? { videoDuration: video.duration } : {}) });
  });
  const media = new Api.MessageMediaPaidMedia({ starsAmount: bigInt(req.media.starsAmount.toString()), extendedMedia });
  tamper(media);
  const scheduled = req.scheduleDate !== undefined;
  const message = new Api.Message({ id, peerId: channelPeer(), date: scheduled ? req.scheduleDate : Math.floor(START / 1000), message: req.message, entities: req.entities ?? [], out: true, post: true, media });
  Object.assign(message, { invertMedia: req.invertMedia, silent: req.silent, scheduleRepeatPeriod: req.scheduleRepeatPeriod });
  (scheduled ? queue : posts).set(id, message);
  return { className: 'Updates', chats: [], users: [], updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId },
    { className: scheduled ? 'UpdateNewScheduledMessage' : 'UpdateNewChannelMessage', message }] };
}

beforeEach(async () => {
  posts = new Map();
  queue = new Map();
  uploaded = new Map();
  stored = new Map();
  nextId = 100;
  nextMedia = 9000;
  allowed = true;
  priceMax = undefined;
  shownAs = 'whole';
  tamper = () => undefined;
  web = new FakeWeb();
  gw = makeTestGateway({ now: () => START, openUrl: web.open });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  gw.tg.on('contacts.ResolveUsername', (req: { username: string }) => (req.username === 'fixture_group'
    ? { peer: { className: 'PeerChannel', channelId: BigInt(GROUP) }, chats: [group()], users: [] }
    : { peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [channel()], users: [] }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject',
    value: priceMax === undefined ? [] : [{ className: 'JsonObjectValue', key: 'stars_paid_post_amount_max', value: { className: 'JsonNumber', value: priceMax } }] } }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium: false }]);
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('channels.GetFullChannel', () => ({ fullChat: { className: 'ChannelFull', id: bigInt(CHANNEL), paidMediaAllowed: allowed }, chats: [channel()], users: [] }));
  const savePart = (req: { fileId: { toString(): string }; filePart: number; bytes: Buffer }) => {
    const parts = uploaded.get(req.fileId.toString()) ?? [];
    parts[req.filePart] = Buffer.from(req.bytes);
    uploaded.set(req.fileId.toString(), parts);
    return true;
  };
  gw.tg.on('upload.SaveFilePart', savePart);
  gw.tg.on('upload.SaveBigFilePart', savePart);
  gw.tg.on('messages.UploadMedia', (req: { media: unknown }) => keep(req.media));
  gw.tg.on('messages.SendMedia', req => deliverPaid(req));
  gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [channel()], users: [] }));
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
const sent = () => gw.tg.last('messages.SendMedia').request;
const refusal = async (request: Record<string, unknown>, content?: string, chat?: string): Promise<string> => {
  const reply = await prepare(request, content, chat);
  expect(reply.isError, json(request) + ' ' + reply.text).toBe(true);
  return reply.text;
};

describe('a paid post of a channel', () => {
  it('states the sale price apart from the cost of sending, uploads after confirmation and sends one paid message', async () => {
    const photo = await picture('scene.jpg');
    const reply = await prepare({ media: photo, price_stars: 25 }, '**Behind the scenes**');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.structured).toMatchObject({ operation: 'prepare', kind: 'paid' });
    expect(reply.text).toContain('Result: 1 paid post with 1 file.');
    expect(reply.text).toContain('Price: a reader pays 25 Stars to open the file; until then Telegram shows it blurred. Sending the post costs this account no Stars.');
    expect(reply.text).toMatch(/Attachments: 1\. The file is uploaded to Telegram only after confirmation\.\n1\. photo, "scene\.jpg", /);
    expect(reply.text).toContain('caption below the attachment');
    expect(reply.text).toMatch(/Caption, 17 characters, 1 formatted ranges shown as HTML tags\./);
    // Nothing reaches Telegram before the owner approves, but the channel was asked whether it takes paid posts.
    expect(callsOf('upload.')).toHaveLength(0);
    expect(callsOf('messages.')).toHaveLength(0);
    expect(callsOf('channels.GetFullChannel')).toHaveLength(1);

    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.structured).toMatchObject({ state: 'verified', message_id: 100, differences: [] });
    // The file was stored first, then named in one paid message with the price and the caption.
    expect(callsOf('messages.UploadMedia').map(call => call.request.media.className)).toEqual(['InputMediaUploadedPhoto']);
    expect(callsOf('messages.SendMedia')).toHaveLength(1);
    expect(sent().media.className).toBe('InputMediaPaidMedia');
    expect(sent().media.starsAmount.toString()).toBe('25');
    expect(sent().media.extendedMedia.map((media: any) => media.className)).toEqual(['InputMediaPhoto']);
    expect(sent().message).toBe('Behind the scenes');
    expect(sent().entities.map((entity: Api.TypeMessageEntity) => entity.className)).toEqual(['MessageEntityBold']);
    // The read-back compared the file with the photo Telegram stored for it.
    expect(gw.services.writeGate.sendStore.steps(intentOf(reply))[0]!.evidence).toMatchObject({ paid_files: ['photo:9000'] });
  });

  it('sends photos and a video as one paid message with one caption and one ID', async () => {
    const items = [await picture('one.jpg'), await clip('two.mp4')];
    const reply = await prepare({ album: items, price_stars: 40, caption_above: true }, 'Two views');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Result: 1 paid post with 2 files.');
    expect(reply.text).toContain('Price: a reader pays 40 Stars to open the files; until then Telegram shows them blurred.');
    expect(reply.text).toMatch(/Attachments: 2, shown in this order\. The files are uploaded to Telegram only after confirmation\.\n1\. photo, "one\.jpg", .*\n2\. video, "two\.mp4", /);
    expect(reply.text).toContain('caption above the attachment');
    const done = await confirm(reply);
    expect(done.structured).toMatchObject({ state: 'verified', message_id: 100, differences: [] });
    expect(done.structured!.message_ids).toBeUndefined();
    expect(callsOf('messages.SendMultiMedia')).toHaveLength(0);
    expect(sent().media.extendedMedia.map((media: any) => media.className)).toEqual(['InputMediaPhoto', 'InputMediaDocument']);
    expect(sent()).toMatchObject({ message: 'Two views', invertMedia: true });
    expect(gw.services.writeGate.sendStore.steps(intentOf(reply)).map(step => [step.member, step.state, step.messageId])).toEqual([[0, 'verified', 100]]);
    // One post is one write of the day.
    expect(gw.services.writeGate.store.writesSince('agent', 'send', 0)).toBe(1);
  });

  it('verifies a post Telegram shows as previews, and names a price or file that differs', async () => {
    shownAs = 'preview';
    const items = [await picture('one.jpg'), await clip('two.mp4')];
    const quiet = await confirm(await prepare({ album: items, price_stars: 5 }));
    expect(quiet.structured).toMatchObject({ state: 'verified', differences: [] });

    tamper = media => { media.starsAmount = bigInt(6); media.extendedMedia = [media.extendedMedia[1]!, media.extendedMedia[0]!]; };
    const changed = await confirm(await prepare({ album: items, price_stars: 5, idempotency_key: 'again' }));
    expect(changed.structured).toMatchObject({ state: 'acknowledged_unverified' });
    expect(changed.structured!.differences).toEqual(['price', 'item 1: presentation', 'item 2: presentation']);

    shownAs = 'whole';
    tamper = media => { media.extendedMedia = media.extendedMedia.slice(0, 1); };
    const short = await confirm(await prepare({ album: items, price_stars: 5, idempotency_key: 'third' }));
    expect(short.structured!.differences).toEqual(['items']);
  });

  it('treats another price as another request', async () => {
    const photo = await picture('scene.jpg');
    const first = await prepare({ media: photo, price_stars: 25 });
    expect((await prepare({ media: photo, price_stars: 25 })).text).toContain('Nothing new was prepared');
    const other = await prepare({ media: photo, price_stars: 30 });
    expect(other.isError, other.text).toBe(false);
    expect(intentOf(other)).not.toBe(intentOf(first));
    // The same file without a price is a plain photo, another request again.
    const plain = await prepare({ media: photo });
    expect(plain.structured).toMatchObject({ kind: 'media' });
  });

  it('refuses what Telegram does not take in a paid post before anything is uploaded', async () => {
    const photo = await picture('scene.jpg');
    const video = await clip('two.mp4');
    expect(await refusal({ media: await report('notes.pdf'), price_stars: 5 })).toContain('The file is a document. A paid post holds photos and videos: send it as "photo" or "video", or omit "price_stars".');
    expect(await refusal({ media: photo, price_stars: 5, spoiler: true })).toContain('request_json.spoiler: the files of a paid post stay hidden until a reader pays');
    expect(await refusal({ album: [photo, { media: video, spoiler: true }], price_stars: 5 })).toContain('request_json.album.1.spoiler: the files of a paid post');
    expect(await refusal({ media: photo, price_stars: 5, ttl_seconds: 10 })).toContain('A paid post stays until it is deleted: it takes no ttl_seconds.');
    expect(await refusal({ media: video, price_stars: 5, cover: photo })).toContain('request_json.cover: a paid post holds plain photos and videos');
    expect(await refusal({ album: [photo, { media: video, caption: 'second' }], price_stars: 5 })).toContain('request_json.album.1.caption: a paid post is one message with one caption.');
    expect(await refusal({ media: photo, price_stars: 0 })).toContain('request_json.price_stars');
    expect(await refusal({ media: photo, price_stars: 2.5 })).toContain('a whole number of Stars, 1 to 1000000');
    expect(await refusal({ price_stars: 5 }, 'Just words')).toContain('request_json.price_stars is the price of the photos and videos of a channel post: it goes with "media" or "album".');
    expect(await refusal({ media: photo, star_count: 5 })).toContain('"star_count" is a name of the Bot API: here, "price_stars"');
    expect(await refusal({ parts: [{ text: 'one' }, { media: photo, price_stars: 5 }] })).toContain('request_json.parts.1.price_stars: a paid post is sent with a request of its own');
    expect(await refusal({ parts: [{ text: 'one' }, { text: 'two' }], price_stars: 5 })).toContain('request_json.price_stars: a paid post is sent with a request of its own');
    expect(await refusal({ media: photo, price_stars: 5 }, undefined, '@fixture_group')).toContain('Telegram sells photos and videos in the posts of a channel, and this message goes to a group.');
    expect(callsOf('upload.')).toHaveLength(0);
  });

  it('refuses a channel that does not take paid posts and a price above the limit of the account, before approval and at confirmation', async () => {
    const photo = await picture('scene.jpg');
    allowed = false;
    expect(await refusal({ media: photo, price_stars: 5 })).toContain('Telegram does not allow paid photos and videos in this channel now. Send the files without "price_stars"');
    allowed = true;
    priceMax = 100;
    expect(await refusal({ media: photo, price_stars: 150 })).toContain('Readers pay at most 100 Stars for a paid post (Telegram\'s limit for this account), and "price_stars" is 150.');

    // The channel is asked again at confirmation: a setting changed meanwhile stops the post before its file is uploaded.
    const reply = await prepare({ media: photo, price_stars: 50 });
    expect(reply.isError, reply.text).toBe(false);
    allowed = false;
    const done = await confirm(reply);
    expect(done.isError).toBe(true);
    expect(done.text).toContain('Telegram does not allow paid photos and videos in this channel now.');
    expect(callsOf('upload.')).toHaveLength(0);
    expect(callsOf('messages.SendMedia')).toHaveLength(0);
  });

  it('schedules a paid post that repeats, reads it back in the queue and shows its price and files when it is cancelled', async () => {
    // Telegram repeats a scheduled message only for an account with Premium.
    gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium: true }]);
    const photo = await picture('scene.jpg');
    const reply = await prepare({ media: photo, price_stars: 3, schedule: { in: '2h', repeat: '1d' } }, 'Daily scene');
    expect(reply.isError, reply.text).toBe(false);
    const done = await confirm(reply);
    expect(done.structured).toMatchObject({ state: 'scheduled_verified', namespace: 'scheduled', differences: [] });
    expect(sent()).toMatchObject({ scheduleDate: Math.floor(START / 1000) + 7200, scheduleRepeatPeriod: 86_400 });
    expect(sent().media.className).toBe('InputMediaPaidMedia');
    const cancel = await agent.call('tg_send', { op: 'cancel_scheduled', request_json: json({ intent_id: intentOf(reply) }) });
    expect(cancel.isError, cancel.text).toBe(false);
    expect(cancel.text).toContain('repeats every 1 d (86400 seconds), so cancelling it ends the whole series, paid post, a reader pays 3 Stars to open its file, file 1: photo');
    expect(cancel.text).not.toContain('cannot be shown by this build');
  });

  it('names another stored file in the read-back', async () => {
    tamper = media => {
      const photo = ((media.extendedMedia[0] as Api.MessageExtendedMedia).media as Api.MessageMediaPhoto).photo as Api.Photo;
      media.extendedMedia = [new Api.MessageExtendedMedia({ media: new Api.MessageMediaPhoto({ photo: new Api.Photo({ id: bigInt(77), accessHash: photo.accessHash,
        fileReference: photo.fileReference, date: photo.date, dcId: photo.dcId, sizes: photo.sizes }) }) })];
    };
    const done = await confirm(await prepare({ media: await picture('scene.jpg'), price_stars: 5 }));
    expect(done.structured).toMatchObject({ state: 'acknowledged_unverified' });
    expect(done.structured!.differences).toEqual(['item 1: another file']);
  });

  it('stops before sending when a staged file changed after approval, and keeps an unknown outcome with the files it stored', async () => {
    const image = Buffer.concat([jpeg(1280, 720), randomBytes(600)]);
    const asset = await stage(image, 'p.jpg');
    const reply = await prepare({ media: asset, price_stars: 5 });
    const forged = Buffer.from(image);
    forged[forged.length - 1] ^= 0xff;
    writeFileSync(join(gw.home, 'staging', `${asset}.bin`), forged);
    const failed = await confirm(reply);
    expect(failed.isError).toBe(true);
    expect(failed.text).toContain('EDIT_CONFLICT');
    expect(callsOf('messages.SendMedia')).toHaveLength(0);
    expect(gw.services.writeGate.sendStore.get(intentOf(reply))!.state).toBe('not_sent');

    // A reply that never came: the post may exist, its stored files are journaled for a later read-back, and it counts against the day.
    const lost = await prepare({ media: await picture('lost.jpg'), price_stars: 5 });
    gw.tg.on('messages.SendMedia', () => { throw new GatewayError('TIMEOUT', 'timed out', { outcomeUnknown: true }); });
    expect((await confirm(lost)).text).toContain('outcome: unknown');
    const [step] = gw.services.writeGate.sendStore.steps(intentOf(lost));
    expect(step).toMatchObject({ state: 'unknown', evidence: { paid_files: [expect.stringMatching(/^photo:\d+$/)] } });
    expect(gw.services.writeGate.store.writesSince('agent', 'send', 0)).toBe(1);
  });

  it('refuses a caption over the limit, a price next to "max_stars" and "kind":"paid", and names "price_stars" where "max_stars" spends nothing', async () => {
    const photo = await picture('scene.jpg');
    expect(await refusal({ media: photo, price_stars: 5 }, 'x'.repeat(1025))).toMatch(/caption/i);
    expect(await refusal({ media: photo, price_stars: 5, max_stars: 5 })).toContain('Sending a paid post costs this account nothing: "price_stars" is what a reader pays to open its files, and "max_stars" the most a request may spend.');
    expect(await refusal({ kind: 'paid', media: photo, price_stars: 5 })).toContain('A paid post is "kind":"media" or "album" with "price_stars"');
    const free = await prepare({ media: photo, max_stars: 5 });
    expect(free.isError, free.text).toBe(false);
    expect(free.text).toContain('To have readers pay to open the photos and videos of this post, "price_stars" sets their price.');
    // A reference asked for as "paid" or "price_stars" is the one of kind=media, with the facts of the channel.
    for (const kind of ['paid', 'price_stars']) {
      const reference = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: json({ kind }) });
      expect(reference.isError, reference.text).toBe(false);
      expect(reference.text).toContain('A paid post is "kind":"media" or "album" with "price_stars"');
      expect(reference.text).toContain('Paid posts: allowed in this channel (Telegram)');
    }
    expect(callsOf('upload.')).toHaveLength(0);
  });

  it('refuses a paid post outside a channel (a group before a file is downloaded), and a file that is no photo or video before the rules of an album', async () => {
    const url = 'https://a.example/x/one.jpg';
    web.file(url, Buffer.concat([jpeg(1280, 720), randomBytes(600)]), { 'content-type': 'image/jpeg' });
    expect(await refusal({ media: url, price_stars: 5 }, undefined, '@fixture_group')).toContain('this message goes to a group');
    expect(web.opened).toEqual([]);
    // A GIF is an animation, which an album takes only as a document: a paid post does not take it at all.
    const animated = await refusal({ album: [await picture('one.jpg'), await stage(Buffer.concat([gif(3), randomBytes(200)]), 'loop.gif')], price_stars: 5 });
    expect(animated).toContain('Item 2 is');
    expect(animated).toContain('A paid post holds photos and videos: send that item as "photo" or "video", or omit "price_stars".');
    expect(animated).not.toContain('"as":"document"');
    // The direct messages of a channel are a chat of their own, and comments go to its discussion group: neither sells files.
    const record = (kind: EntityRecord['kind'], meta: Record<string, unknown>) => ({ kind, meta }) as unknown as EntityRecord;
    expect(paidPlaceProblem(record('user', {}))).toContain('this message goes to a private chat');
    expect(paidPlaceProblem(record('channel', { monoforum: true }))).toContain('this message goes to the direct messages of a channel');
    expect(paidPlaceProblem(record('channel', { megagroup: true }))).toContain('this message goes to a group');
    expect(paidPlaceProblem(record('channel', { broadcast: true }))).toBeNull();
  });

  it('describes paid posts in the capabilities of a channel', async () => {
    priceMax = 2500;
    const media = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: json({ kind: 'media' }) });
    expect(media.text).toContain('price_stars: in a channel that allows paid posts, the Stars a reader pays to open a photo or video, blurred until then; sending is free.');
    expect(media.text).toContain('Paid posts: allowed in this channel (Telegram); "price_stars" from 1 to 2500 is what a reader pays to open the files.');
    allowed = false;
    const album = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: json({ kind: 'album' }) });
    expect(album.text).toContain('price_stars: as in kind=media; the album is then one paid message with one caption.');
    expect(album.text).toContain('Paid posts: Telegram does not allow them in this channel now.');
    // A failed reading leaves the line out, not the reference.
    gw.tg.on('channels.GetFullChannel', () => { throw new Error('400: CHANNEL_INVALID'); });
    const quiet = await agent.call('tg_send', { op: 'capabilities', chat: '@fixture_channel', request_json: json({ kind: 'media' }) });
    expect(quiet.isError).toBe(false);
    expect(quiet.text).not.toContain('Paid posts:');
  });
});

describe('reading a paid post', () => {
  it('names its files, its price and whether this account sees them', () => {
    const photo = new Api.MessageMediaPhoto({ photo: new Api.Photo({ id: bigInt(1), accessHash: bigInt(2), fileReference: Buffer.from('r'), date: 1, dcId: 2,
      sizes: [new Api.PhotoSize({ type: 'x', w: 640, h: 480, size: 10 })] }) });
    const open = normalizeMedia(new Api.MessageMediaPaidMedia({ starsAmount: bigInt(40), extendedMedia: [new Api.MessageExtendedMedia({ media: photo })] }));
    expect(open).toEqual({ kind: 'paid', downloadable: false, paid: { stars: 40, items: ['photo'], open: true } });
    const locked = normalizeMedia(new Api.MessageMediaPaidMedia({ starsAmount: bigInt(15), extendedMedia: [
      new Api.MessageExtendedMediaPreview({ w: 640, h: 480 }), new Api.MessageExtendedMediaPreview({ w: 1280, h: 720, videoDuration: 12 }),
      new Api.MessageExtendedMediaPreview({ w: 640, h: 480 })] }));
    expect(locked).toEqual({ kind: 'paid', downloadable: false, paid: { stars: 15, items: ['photo', 'video', 'photo'], open: false } });
    const message = (media: MediaDto | null): MessageDto => ({ id: 7, chatKey: '-1000000000500', date: Math.floor(START / 1000), editDate: null, text: '',
      author: { kind: 'channel', peerKey: '-1000000000500', name: 'Fixture', username: 'fixture_channel', bot: false }, views: null, forwards: null, replies: null,
      hasComments: false, reactions: [], media, groupedId: null, replyToId: null, topicId: null, forwardedFrom: null, hiddenLinks: [], service: null, pinned: false, out: false, buttons: [] });
    const line = (media: MediaDto | null) => formatMessage(message(media), { mode: 'brief', envelope: createEnvelope('abcd1234') }).split('\n')[0]!;
    expect(line(open)).toContain('[paid post: 1 photo, 40 Stars to open, open to this account]');
    expect(line(locked)).toContain('[paid post: 2 photos, 1 video, 15 Stars to open, not bought]');
  });

  it('shows a queued paid post with its files, and answers an edit of it with the way it is removed', () => {
    const photo = new Api.MessageMediaPhoto({ photo: new Api.Photo({ id: bigInt(1), accessHash: bigInt(2), fileReference: Buffer.from('r'), date: 1, dcId: 2, sizes: [] }) });
    const media = new Api.MessageMediaPaidMedia({ starsAmount: bigInt(1), extendedMedia: [new Api.MessageExtendedMedia({ media: photo }),
      new Api.MessageExtendedMediaPreview({ w: 1280, h: 720, videoDuration: 12 })] });
    const entry = queueEntry({ className: 'Message', id: 12, date: 1_900_000_000, message: 'Queued', post: true, out: true, media } as unknown as QueueMessage);
    expect(entry.facts).toContain('paid post, a reader pays 1 Star to open its 2 files, file 1: photo, file 2: a video shown blurred (1280x720), caption of 6 characters');
    const post = { className: 'Message', id: 12, media } as never;
    expect(specialRefusal(post, true)).toBe('A paid post is not edited by the gateway. A corrected one is scheduled with tg_send and "price_stars"; '
      + 'tg_send op=cancel_scheduled with chat and {"entries":[id]} removes this queue entry.');
    expect(specialRefusal(post)).toContain('tg_manage op=delete removes this one.');
  });
});
