import { createHash, randomBytes } from 'node:crypto';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PART_BYTES } from '../../services/sendMedia.js';
import { rawChannel } from '../../__tests__/helpers/fakeTg.js';
import { FakeWeb } from '../../__tests__/helpers/fakeWeb.js';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { gif, mp3, mp4, opus, png } from '../../__tests__/helpers/mediaFiles.js';
import { GatewayError } from '../../core/errors.js';
import { keptMapSize } from '../../services/richMessage.js';

const CHANNEL = 500;
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 11, 3, 12, 0, 0);

let gw: TestGateway;
let agent: TestClient;
let clock: number;
let posts: Map<number, Api.Message>;
/** The queue of scheduled messages of the channel. */
let queue: Map<number, Api.Message>;
let uploaded: Map<string, Buffer[]>;
/** Media Telegram stored for an uploaded file, by the ID it gave it. */
let stored: Map<string, Api.TypeMessageMedia>;
let nextId: number;
let nextMedia: number;
let web: FakeWeb;
let config: Array<{ key: string; value: Api.TypeJSONValue }>;
/** What the fake server does to a rich message it takes: by default nothing. */
let server: (rich: Api.RichMessage) => Api.RichMessage;

const channel = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Channel' });
const json = (value: unknown) => JSON.stringify(value);
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const assets = () => gw.services.writeGate.assets;
const callsOf = (name: string) => gw.tg.calls.filter(c => c.className === name);

async function stage(data: Buffer, filename: string): Promise<string> {
  const id = (await assets().begin('user_a', 'agent', { filename, bytes: data.length, sha256: sha(data) })).record.id;
  for (let offset = 0; offset < data.length; offset += assets().policy.chunkBytes) await assets().append('user_a', id, offset, data.subarray(offset, offset + assets().policy.chunkBytes));
  await assets().finalize('user_a', id);
  return id;
}
/** Files that differ in their bytes, so each is an asset of its own. */
const chart = (name = 'chart.png') => stage(Buffer.concat([png(1200, 800), randomBytes(600)]), name);

/** What Telegram keeps for an uploaded file before any message uses it. */
function keep(media: any): Api.TypeMessageMedia {
  const bytes = Buffer.concat(uploaded.get(media.file.id.toString()) ?? []);
  const id = bigInt(nextMedia++);
  const kept = media.className === 'InputMediaUploadedPhoto'
    ? new Api.MessageMediaPhoto({ photo: new Api.Photo({ id, accessHash: bigInt(7), fileReference: Buffer.from('ref'), date: 1, dcId: 2, sizes: [new Api.PhotoSize({ type: 'x', w: 1200, h: 800, size: 100 })] }) })
    : new Api.MessageMediaDocument({ document: new Api.Document({ id, accessHash: bigInt(7), fileReference: Buffer.from('ref'), date: 1, dcId: 2,
      mimeType: media.mimeType, size: bigInt(bytes.length), attributes: media.attributes }) });
  stored.set(id.toString(), kept);
  return kept;
}

/** A message as Telegram returns it. The types of teleproto do not name its rich message, which the library parses. */
const msg = (fields: Record<string, unknown>): Api.Message => new Api.Message(fields as unknown as ConstructorParameters<typeof Api.Message>[0]);

/** The rich message Telegram stores: the blocks as sent, with the photos and documents the request names. */
function deliver(req: any) {
  const id = nextId++;
  const input = req.richMessage as Api.InputRichMessage;
  const photos = (input.photos ?? []).map(photo => (stored.get((photo as Api.InputPhoto).id.toString()) as Api.MessageMediaPhoto).photo!);
  const documents = (input.documents ?? []).map(document => (stored.get((document as Api.InputDocument).id.toString()) as Api.MessageMediaDocument).document!);
  const rich = server(new Api.RichMessage({ rtl: input.rtl, blocks: input.blocks, photos, documents }));
  const scheduled = req.scheduleDate !== undefined;
  const message = msg({ id, peerId: new Api.PeerChannel({ channelId: bigInt(CHANNEL) }), date: scheduled ? req.scheduleDate : Math.floor(clock / 1000), message: '', out: true, post: true,
    silent: req.silent, fromScheduled: scheduled || undefined, richMessage: rich });
  (scheduled ? queue : posts).set(id, message);
  return { className: 'Updates', chats: [], users: [], updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId },
    { className: scheduled ? 'UpdateNewScheduledMessage' : 'UpdateNewChannelMessage', message }] };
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
  nextId = 100;
  nextMedia = 9000;
  server = rich => rich;
  config = [{ key: 'rich_message_posting', value: new Api.JsonString({ value: 'premium' }) }];
  web = new FakeWeb();
  gw = makeTestGateway({ now: () => clock, openUrl: web.open });
  gw.config.toolsets = ALL;
  agent = await gw.client('user_a', ALL, { structuredSends: true });
  gw.tg.on('contacts.ResolveUsername', () => ({ peer: { className: 'PeerChannel', channelId: BigInt(CHANNEL) }, chats: [channel()], users: [] }));
  gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
  gw.tg.on('help.GetAppConfig', () => new Api.help.AppConfig({ hash: 0, config: new Api.JsonObject({ value: config.map(e => new Api.JsonObjectValue(e)) }) }));
  gw.tg.on('channels.GetChannels', () => ({ chats: [channel()], users: [] }));
  gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium: true }]);
  gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
  gw.tg.on('upload.SaveFilePart', savePart);
  gw.tg.on('upload.SaveBigFilePart', savePart);
  gw.tg.on('messages.UploadMedia', (req: { media: unknown }) => keep(req.media));
  gw.tg.on('messages.SendMessage', req => deliver(req));
  gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [channel()], users: [] }));
  gw.tg.on('messages.GetScheduledMessages', (req: { id: number[] }) => ({ messages: req.id.flatMap(id => (queue.has(id) ? [queue.get(id)!] : [])), chats: [channel()], users: [] }));
});

afterEach(async () => {
  await agent.close();
  gw.cleanup();
});

const prepare = (request: Record<string, unknown>, content?: string) =>
  agent.call('tg_send', { op: 'prepare', chat: '@fixture_channel', ...(content !== undefined ? { content } : {}), request_json: json(request) });
const confirm = (reply: ToolReply) => agent.call('tg_confirm', { approval_id: reply.structured!.approval_id });
const sent = () => gw.tg.last('messages.SendMessage').request as { richMessage: Api.InputRichMessage };
const refused = async (reply: Promise<ToolReply>): Promise<string> => {
  const done = await reply;
  expect(done.isError, done.text).toBe(true);
  return done.text;
};

describe('a rich message with files', () => {
  it('previews its files, uploads them only after confirmation, names each in its block and verifies them', async () => {
    const first = await chart('market.png');
    const second = await chart('habits.png');
    const markdown = `# One year\n\nThe market fell.\n\n![Market vs **bot**](${first} "Data: exchange")\n\nHabits:\n![](${second})`;
    const reply = await prepare({ kind: 'rich' }, markdown);
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Result: 1 rich message with 2 files.');
    expect(reply.text).toContain('Rich message: 5 blocks (list items and table rows counted), nesting 3 deep, 58 characters of text, 2 files;');
    expect(reply.text).toContain('Files: 2, in the order of the message. The files are uploaded to Telegram only after confirmation.');
    expect(reply.text).toMatch(new RegExp(`\\n1\\. photo, "market\\.png", \\d+ B, image/png, 1200x800, Telegram recompresses photos, SHA-256 [0-9a-f]{16}, asset ${first}\\n2\\. photo, "habits\\.png"`));
    expect(reply.text).toContain(`\n![Market vs **bot**](${first} "Data: exchange")\n\nHabits:\n\n![](${second})\n`);
    expect(callsOf('upload.SaveFilePart')).toHaveLength(0);
    expect(callsOf('messages.UploadMedia')).toHaveLength(0);

    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.structured).toMatchObject({ state: 'verified', differences: [] });
    expect(callsOf('messages.UploadMedia').map(call => (call.request as { media: { className: string } }).media.className)).toEqual(['InputMediaUploadedPhoto', 'InputMediaUploadedPhoto']);
    const rich = sent().richMessage;
    expect(rich.photos!.map(photo => (photo as Api.InputPhoto).id.toString())).toEqual(['9000', '9001']);
    expect(rich.documents).toBeUndefined();
    expect(rich.blocks.map(block => block.className)).toEqual(['PageBlockHeading1', 'PageBlockParagraph', 'PageBlockPhoto', 'PageBlockParagraph', 'PageBlockPhoto']);
    expect(rich.blocks[2]).toMatchObject({ photoId: bigInt(9000), caption: { credit: { className: 'TextPlain', text: 'Data: exchange' } } });
    expect((rich.blocks[4] as Api.PageBlockPhoto).photoId.toString()).toBe('9001');
    // The plan holds its staged files: they cannot be removed while it waits.
    expect(gw.services.writeGate.sendStore.get(reply.structured!.intent_id as string)!.plan).toMatchObject({ files: [{ asset: first, as: 'photo' }, { asset: second, as: 'photo' }] });
  });

  it('shows each kind of file as what it holds, or as what the request names, and reads each back as that', async () => {
    const clip = await stage(mp4({ video: [640, 360], seconds: 4, audio: true }), 'clip.mp4');
    const loop = await stage(gif(3), 'loop.gif');
    const song = await stage(mp3(100, { id3: 120 }), 'song.mp3');
    const memo = await stage(opus(3), 'memo.ogg');
    const report = await stage(Buffer.concat([png(800, 600), randomBytes(64)]), 'report.png');
    const reply = await prepare({ rich: { blocks: [
      { type: 'media', media: clip, spoiler: true, caption: 'Clip' }, { type: 'media', media: loop }, { type: 'media', media: song, credit: 'Band' },
      { type: 'media', media: memo, as: 'voice' }, { type: 'media', media: report, as: 'document', caption: 'The original' }] } });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toMatch(/\n1\. video, "clip\.mp4".*hidden behind a spoiler.*\n2\. animation, "loop\.gif".*\n3\. audio, "song\.mp3".*\n4\. voice, "memo\.ogg".*\n5\. document, "report\.png".*original file, not recompressed/s);
    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.structured).toMatchObject({ state: 'verified', differences: [] });
    const rich = sent().richMessage;
    expect(rich.photos).toBeUndefined();
    expect(rich.documents).toHaveLength(5);
    expect(rich.blocks.map(block => block.className)).toEqual(['PageBlockVideo', 'PageBlockVideo', 'PageBlockAudio', 'PageBlockAudio', 'PageBlockDocument']);
    expect(rich.blocks[0]).toMatchObject({ spoiler: true });
    expect((rich.blocks[0] as Api.PageBlockVideo).autoplay).toBeUndefined();
    expect(rich.blocks[1]).toMatchObject({ autoplay: true, loop: true });
  });

  it('names a difference when Telegram shows another file, or the file as something else', async () => {
    const file = await chart();
    server = rich => new Api.RichMessage({ ...rich, blocks: [new Api.PageBlockPhoto({ photoId: bigInt(1), caption: (rich.blocks[0] as Api.PageBlockPhoto).caption })] });
    const done = await confirm(await prepare({ kind: 'rich' }, `![x](${file})`));
    expect(done.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['rich_content'] });
    // A GIF that Telegram keeps without playing by itself in a loop is shown as a video.
    server = rich => new Api.RichMessage({ ...rich, blocks: rich.blocks.map(block => (block instanceof Api.PageBlockVideo ? new Api.PageBlockVideo({ videoId: block.videoId, caption: block.caption }) : block)) });
    const still = await confirm(await prepare({ kind: 'rich' }, `![](${await stage(gif(2), 'loop.gif')})`));
    expect(still.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['rich_content'] });
  });

  it('refuses before approval a file that is not one Telegram shows in a rich message', async () => {
    const file = await chart();
    const song = await stage(mp3(100, { id3: 130 }), 'song.mp3');
    expect(await refused(prepare({ kind: 'rich' }, `See ![x](${file})`))).toContain('A file of a rich message stands on a line of its own: ![caption](as_...) or ![caption](https://...), not inside other words.');
    expect(await refused(prepare({ kind: 'rich' }, '![x](as_00000000000f)'))).toMatch(/as_00000000000f/);
    // In JSON a file is a block of its own: the refusal says so, not where a line of Markdown puts it.
    expect(await refused(prepare({ rich: { blocks: [{ type: 'paragraph', text: `![x](${file})` }] } })))
      .toContain('request_json.rich.blocks.0.text: Markup error at line 1, column 1: A file of a rich message is a block of its own: {"type":"media","media":"as_..."} or {"type":"media","media":"https://..."}.');
    expect(await refused(prepare({ rich: { blocks: [{ type: 'media', media: song, spoiler: true }] } }))).toContain(`File 1 of the message (${song}): spoiler applies to a photo, video or animation.`);
    expect(await refused(prepare({ rich: { blocks: [{ type: 'media', media: song, as: 'photo' }] } })))
      .toContain(`File 1 of the message (${song}): "as":"photo" needs a JPEG or PNG image; asset ${song} is MP3. Use "as":"document" to send the file as it is.`);
    // A file of rich Markdown is shown as what it holds: a refusal that names "as" says how to write it with one.
    expect(await refused(prepare({ kind: 'rich' }, `![x](${song})\n\n![y](${await stage(mp4({ video: [0, 0], seconds: 3 }), 'bare.mp4')})`)))
      .toMatch(/File 2 of the message \(as_[0-9a-f]{12}\): The file does not state its width, height\. A file of a rich message takes them from the file: send it with "as":"document", or a file that states them\. A file shown as something else is written as \{"type":"media","media":"as_[0-9a-f]{12}","as":"document"\} in ::: json or in rich\.blocks\./);
    config.push({ key: 'rich_message_max_media', value: new Api.JsonNumber({ value: 1 }) });
    const other = await chart('other.png');
    expect(await refused(prepare({ kind: 'rich' }, `![x](${file})\n\n![y](${other})`))).toContain('The rich message has 2 photos, videos, audio files and documents (a file in several places counted once); this account\'s limit is 1 (Telegram configuration).');
    // One file in two places, once without "as" and once with the presentation it has anyway, is one photo of the message.
    const twice = await prepare({ rich: { blocks: [{ type: 'media', media: file }, { type: 'media', media: file, as: 'photo' }] } });
    expect(twice.isError, twice.text).toBe(false);
    expect(twice.text).toContain('Files: 2, in the order of the message; 1 to upload, as a file that stands in several places is uploaded once.');
    expect(callsOf('upload.SaveFilePart')).toHaveLength(0);
  });

  it('sends a collage of its files and a map, and takes a point Telegram moved by its grid as the approved one', async () => {
    const first = await chart('a.png');
    const second = await chart('b.png');
    const clip = await stage(mp4({ video: [640, 360], seconds: 4 }), 'clip.mp4');
    // Telegram returns a map with the point it keeps, a little off the one sent.
    server = rich => new Api.RichMessage({ ...rich, blocks: rich.blocks.map(block => (block instanceof Api.InputPageBlockMap
      ? new Api.PageBlockMap({ geo: new Api.GeoPoint({ lat: 52.520003, long: 13.405004, accessHash: bigInt(3) }), zoom: block.zoom, w: block.w, h: block.h, caption: block.caption }) : block)) });
    const markdown = `::: collage | Before and after\n![](${first})\n![](${second})\n![](${clip})\n:::\n\n::: json\n{"type":"map","lat":52.52,"lon":13.405,"caption":"Office"}\n:::`;
    const reply = await prepare({ kind: 'rich' }, markdown);
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain(`\n::: collage | Before and after\n![](${first})\n\n![](${second})\n\n![](${clip})\n:::\n\n::: json\n{"type":"map","lat":52.52,"lon":13.405,"zoom":15,"width":800,"height":400,"caption":"Office"}\n:::\n`);
    expect(reply.text).not.toContain('Note: Map 1');
    expect(reply.text).toMatch(/\n1\. photo, "a\.png".*\n2\. photo, "b\.png".*\n3\. video, "clip\.mp4"/s);
    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.structured).toMatchObject({ state: 'verified', differences: [] });
    const rich = sent().richMessage;
    expect(rich.blocks.map(block => block.className)).toEqual(['PageBlockCollage', 'InputPageBlockMap']);
    expect((rich.blocks[0] as Api.PageBlockCollage).items.map(block => block.className)).toEqual(['PageBlockPhoto', 'PageBlockPhoto', 'PageBlockVideo']);
    expect(rich.photos).toHaveLength(2);
    expect(rich.documents).toHaveLength(1);
    // A point farther off than the grid explains is a difference.
    server = rich => new Api.RichMessage({ ...rich, blocks: rich.blocks.map(block => (block instanceof Api.InputPageBlockMap
      ? new Api.PageBlockMap({ geo: new Api.GeoPoint({ lat: 52.53, long: 13.405, accessHash: bigInt(3) }), zoom: block.zoom, w: block.w, h: block.h, caption: block.caption }) : block)) });
    const moved = await confirm(await prepare({ kind: 'rich' }, '::: json\n{"type":"map","lat":52.52,"lon":13.405,"caption":"Other"}\n:::'));
    expect(moved.structured).toMatchObject({ state: 'acknowledged_unverified', differences: ['rich_content'] });
    // Telegram redraws a narrow map at a size of its own: the preview says so, and read-back expects it.
    server = rich => new Api.RichMessage({ ...rich, blocks: rich.blocks.map(block => (block instanceof Api.InputPageBlockMap
      ? new Api.PageBlockMap({ geo: new Api.GeoPoint({ lat: block.geo.className === 'InputGeoPoint' ? block.geo.lat : 0, long: block.geo.className === 'InputGeoPoint' ? block.geo.long : 0, accessHash: bigInt(3) }),
        zoom: block.zoom, ...((size => ({ w: size.width, h: size.height }))(keptMapSize(block.w, block.h))), caption: block.caption }) : block)) });
    const narrow = await prepare({ rich: { blocks: [{ type: 'map', lat: 1, lon: 2, width: 640, height: 320 }] } });
    expect(narrow.text).toContain('Note: Map 1: Telegram draws a map at least 800 pixels wide and at most 800 high, so it shows this one at 800x400, not 640x320.');
    expect((await confirm(narrow)).structured).toMatchObject({ state: 'verified', differences: [] });
    const tall = await prepare({ rich: { blocks: [{ type: 'map', lat: 1, lon: 2, width: 2000, height: 1000 }] } });
    expect(tall.text).toContain('Note: Map 1: Telegram draws a map at least 800 pixels wide and at most 800 high, so it shows this one at 2000x800, not 2000x1000.');
  });

  it('uploads a file that stands in several places once, and names that one photo in each of its blocks', async () => {
    const file = await chart();
    const reply = await prepare({ kind: 'rich' }, `![Before](${file})\n\n::: collage | Again\n![](${file})\n:::`);
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('Rich message: 3 blocks (list items and table rows counted), nesting 2 deep, 11 characters of text, 2 files;');
    // The preview numbers the files by place, as refusals, a reading and tg_get_media do.
    expect(reply.text).toContain('Result: 1 rich message with 2 files.');
    expect(reply.text).toMatch(/Files: 2, in the order of the message; 1 to upload, as a file that stands in several places is uploaded once\. The file is uploaded to Telegram only after confirmation\.\n1\. photo, .*\n2\. the same file as 1\n/);
    const done = await confirm(reply);
    expect(done.structured).toMatchObject({ state: 'verified', differences: [] });
    expect(callsOf('messages.UploadMedia')).toHaveLength(1);
    const rich = sent().richMessage;
    expect(rich.photos).toHaveLength(1);
    expect((rich.blocks[0] as Api.PageBlockPhoto).photoId.toString()).toBe('9000');
    expect(((rich.blocks[1] as Api.PageBlockCollage).items[0] as Api.PageBlockPhoto).photoId.toString()).toBe('9000');
    // The same file shown as a photo and as a file is two files of the message, each uploaded once.
    const twice = await prepare({ rich: { blocks: [{ type: 'media', media: file }, { type: 'media', media: file, as: 'document' }, { type: 'media', media: file, as: 'photo' }] } });
    expect(twice.text).toMatch(/Files: 3, in the order of the message; 2 to upload, .*\n1\. photo, .*\n2\. document, .*\n3\. the same file as 1\n/);
    const both = await confirm(twice);
    expect(both.structured).toMatchObject({ state: 'verified', differences: [] });
    expect(callsOf('messages.UploadMedia')).toHaveLength(3);
    expect([sent().richMessage.photos?.length, sent().richMessage.documents?.length]).toEqual([1, 1]);
    // A reader counts its places, as file=N of tg_get_media does.
    gw.tg.on('messages.GetHistory', () => ({ messages: [...posts.values()].reverse(), chats: [channel()], users: [] }));
    expect((await agent.call('tg_read_history', { chat: '@fixture_channel', limit: 1 })).text).toMatch(/\| \[rich, 2 blocks, 2 media\]\n/);
  });

  it('sends nothing when a file is stored as something else, was replaced, or is over the upload limit at confirmation', async () => {
    const photo = await chart();
    // Telegram decides what an upload becomes: a photo it kept as a file is not the approved photo.
    gw.tg.on('messages.UploadMedia', () => new Api.MessageMediaDocument({ document: new Api.Document({ id: bigInt(1), accessHash: bigInt(1), fileReference: Buffer.from('r'), date: 1, dcId: 2, mimeType: 'image/png', size: bigInt(10), attributes: [] }) }));
    expect((await confirm(await prepare({ kind: 'rich' }, `![x](${photo})`))).text).toContain(`File 1 of the message (${photo}): Telegram stored this file as a file, not as the approved photo. Nothing was sent.`);
    expect(callsOf('messages.SendMessage')).toHaveLength(0);
    gw.tg.on('messages.UploadMedia', (req: { media: unknown }) => keep(req.media));
    // The record of the file names other bytes than the approved ones: refused before anything is uploaded.
    const second = await prepare({ kind: 'rich' }, `# Replaced?\n\n![x](${photo})`);
    const uploads = callsOf('upload.').length;
    const resolve = assets().resolve.bind(assets());
    const changed = vi.spyOn(assets(), 'resolve').mockImplementation((...args: Parameters<typeof resolve>) => resolve(...args).map(record => (record.id === photo ? { ...record, sha256: 'f'.repeat(64) } : record)));
    expect((await confirm(second)).text).toContain(`File 1 of the message (${photo}): the staged file is not the approved one. Prepare the request again.`);
    changed.mockRestore();
    // The upload limit of the account is read again at confirmation.
    const heavy = await stage(Buffer.concat([png(800, 600), randomBytes(2 * PART_BYTES + 100)]), 'heavy.png');
    const third = await prepare({ kind: 'rich' }, `![x](${heavy})`);
    expect(third.isError, third.text).toBe(false);
    config.push({ key: 'upload_max_fileparts_premium', value: new Api.JsonNumber({ value: 2 }) });
    expect((await confirm(third)).text).toContain(`File 1 of the message (${heavy}) has ${assets().status('user_a', heavy).record.bytes} bytes; this account may upload up to ${2 * PART_BYTES} bytes.`);
    expect(callsOf('upload.')).toHaveLength(uploads);
    expect(callsOf('messages.SendMessage')).toHaveLength(0);
  });

  it('queues a rich message with files after their upload and verifies it in the queue, and refuses a date the upload would miss', async () => {
    const photo = await chart();
    const reply = await prepare({ kind: 'rich', schedule: { in: '3h' } }, `## Later\n\n![x](${photo})`);
    expect(reply.isError, reply.text).toBe(false);
    expect((await confirm(reply)).structured).toMatchObject({ state: 'scheduled_verified', namespace: 'scheduled', differences: [] });
    expect(queue.size).toBe(1);
    // The files are uploaded between confirmation and the request: a date inside that time is refused before approval.
    const heavy = await stage(Buffer.concat([png(800, 600), randomBytes(150 * PART_BYTES)]), 'big.png');
    expect(await refused(prepare({ rich: { blocks: [{ type: 'media', media: heavy, as: 'document' }] }, schedule: { in: '4m' } })))
      .toMatch(/The upload of this file takes about 4 minutes after confirmation\. Schedule the message at least \d+ minutes ahead\./);
  });

  it('verifies a message it could not read at first from the files it recorded, when the owner asks for its status', async () => {
    const photo = await chart();
    const song = await stage(mp3(100, { id3: 150 }), 'song.mp3');
    let hidden = true;
    gw.tg.on('channels.GetMessages', (req: { id: Array<{ id: number }> }) => ({ messages: hidden ? [] : req.id.flatMap(i => (posts.has(i.id) ? [posts.get(i.id)!] : [])), chats: [channel()], users: [] }));
    const reply = await prepare({ kind: 'rich' }, `![x](${photo})\n\n![y](${song})`);
    expect((await confirm(reply)).structured).toMatchObject({ state: 'acknowledged_unverified' });
    hidden = false;
    const status = await agent.call('tg_send', { op: 'status', request_json: json({ intent_id: reply.structured!.intent_id }) });
    expect(status.structured).toMatchObject({ state: 'verified', differences: [] });
  });

  it('refuses a file in a collage that is not a photo, video or GIF', async () => {
    const photo = await chart();
    const song = await stage(mp3(100, { id3: 140 }), 'song.mp3');
    expect(await refused(prepare({ kind: 'rich' }, `::: slideshow\n![](${photo})\n![](${song})\n:::`)))
      .toContain(`File 2 of the message (${song}): A slideshow shows photos, videos and GIFs; this file is an audio file. Put it after the slideshow as a block of its own.`);
  });

  it('says when a file does not state its length, with advice a rich message can follow', async () => {
    const odd = await stage(Buffer.concat([Buffer.from('OggS'), Buffer.alloc(60)]), 'odd.ogg');
    const reply = await prepare({ kind: 'rich' }, `![x](${odd})`);
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain(`Note: File 1 of the message (${odd}): The file does not state its length, so players show 0:00. To show it, stage a file that states it.`);
  });

  it('is one request for the same files staged again', async () => {
    const bytes = Buffer.concat([png(1200, 800), randomBytes(600)]);
    const first = await stage(bytes, 'chart.png');
    const reply = await prepare({ kind: 'rich' }, `![x](${first})`);
    expect(reply.isError, reply.text).toBe(false);
    // Staged again, the same bytes under the same name are the same file.
    const restaged = await assets().begin('user_a', 'agent', { filename: 'chart.png', bytes: bytes.length, sha256: sha(bytes) });
    expect(restaged).toMatchObject({ reused: true, record: { id: first } });
    const again = await prepare({ kind: 'rich' }, `![x](${restaged.record.id})`);
    expect(again.structured).toMatchObject({ intent_id: reply.structured!.intent_id });
  });
});

describe('a rich message with files written in HTML', () => {
  it('shows each file as its tag says, with its caption and credit, and sends it as the same blocks', async () => {
    const photo = await chart('market.png');
    const clip = await stage(mp4({ video: [640, 360], seconds: 4, audio: true }), 'clip.mp4');
    const loop = await stage(gif(3), 'loop.gif');
    const memo = await stage(opus(3), 'memo.ogg');
    const song = await stage(mp3(100, { id3: 140 }), 'song.mp3');
    const report = await stage(Buffer.concat([png(800, 600), randomBytes(64)]), 'report.png');
    const reply = await prepare({ kind: 'rich', format: 'html' }, `<h1>One year</h1>
<figure><img src="${photo}"/><figcaption>Market vs <b>bot</b><cite>Data: exchange</cite></figcaption></figure>
<tg-collage><video src="${clip}" tg-spoiler></video><video src="${loop}"/></tg-collage>
<audio src="${memo}"/>
<audio src="${song}"></audio>
<figure><tg-document src="${report}"/><figcaption>The original</figcaption></figure>
<tg-map lat="41.9" long="12.5" zoom="14"/>`);
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toMatch(/\n1\. photo, "market\.png".*\n2\. video, "clip\.mp4".*hidden behind a spoiler.*\n3\. animation, "loop\.gif".*\n4\. voice, "memo\.ogg".*\n5\. audio, "song\.mp3".*\n6\. document, "report\.png"/s);
    expect(reply.text).toContain(`\n![Market vs **bot**](${photo} "Data: exchange")\n`);
    // An OGG file with Opus in <audio> is a voice message, as Telegram reads it, and the preview says so.
    expect(reply.text).toContain(`{"type":"media","media":"${memo}","as":"voice"}`);
    const done = await confirm(reply);
    expect(done.isError, done.text).toBe(false);
    expect(done.structured).toMatchObject({ state: 'verified', differences: [] });
    expect(sent().richMessage.blocks.map(block => block.className)).toEqual(['PageBlockHeading1', 'PageBlockPhoto', 'PageBlockCollage', 'PageBlockAudio', 'PageBlockAudio', 'PageBlockDocument', 'InputPageBlockMap']);
    expect((sent().richMessage.blocks[2] as Api.PageBlockCollage).items[1]).toMatchObject({ autoplay: true, loop: true });
  });

  it('refuses a file its tag does not show, saying which tag shows it', async () => {
    const photo = await chart();
    const loop = await stage(gif(2), 'loop.gif');
    const blob = await stage(randomBytes(4096), 'data.bin');
    const song = await stage(mp3(100, { id3: 150 }), 'song.mp3');
    const bare = await stage(mp4({ video: [0, 0], seconds: 3 }), 'bare.mp4');
    const html = (body: string) => prepare({ kind: 'rich', format: 'html' }, body);
    expect(await refused(html(`<img src="${loop}">`))).toContain(`File 1 of the message (${loop}): <img> shows a photo, and this file is an animation. Write it as <video src="${loop}">, or as <tg-document src="${loop}"> to send the file as it is.`);
    expect(await refused(html(`<p>x</p><video src="${photo}"/>`))).toContain(`File 1 of the message (${photo}): <video> shows a video or an animation, and this file is a photo. Write it as <img src="${photo}">, or as`);
    const memo = await stage(opus(3), 'memo.ogg');
    expect(await refused(html(`<img src="${memo}">`))).toContain(`<img> shows a photo, and this file is a voice message. Write it as <audio src="${memo}">, or as <tg-document src="${memo}"> to send the file as it is.`);
    // The tag is checked before what the file is shown with.
    expect(await refused(html(`<img src="${blob}" tg-spoiler>`))).toContain(`File 1 of the message (${blob}): <img> shows a photo, and this file is a document. Write it as <tg-document src="${blob}">.`);
    // A presentation chosen with as that the file cannot have: without as, the tag shows the file as what it holds.
    expect(await refused(html(`<video src="${loop}" as="video"/>`))).toContain(`Without as, <video src="${loop}"> shows this file as an animation.`);
    expect(await refused(html(`<audio src="${blob}"/>`))).toContain(`File 1 of the message (${blob}): <audio> shows an audio file or a voice message, and this file is a document. Write it as <tg-document src="${blob}">.`);
    // A refusal of the file itself speaks of tags and attributes, not of JSON.
    expect(await refused(html(`<audio src="${song}" as="voice"/>`))).toContain(`File 1 of the message (${song}): as="voice" needs an OGG file with Opus audio; asset ${song} is MP3. Write it as <tg-document src="${song}"> to send the file as it is.`);
    expect(await refused(html(`<video src="${bare}" as="video"/>`))).toContain(`A file of a rich message takes them from the file: send it as <tg-document src="${bare}">, or a file that states them.`);
    // A gallery holds photos, videos and GIFs: a file of another kind, or sent as it is, goes after it.
    expect(await refused(html(`<tg-collage><img src="${photo}"><video src="${bare}" as="animation"/></tg-collage>`)))
      .toContain(`File 2 of the message (${bare}): `);
    expect(await refused(html(`<tg-collage><img src="${photo}"><video src="${bare}" as="animation"/></tg-collage>`)))
      .toContain(`A file of a rich message takes them from the file: send it after the <tg-collage> as <tg-document src="${bare}">, or a file that states them.`);
    expect(await refused(html(`<tg-collage><img src="${photo}"><img src="${song}"></tg-collage>`))).toContain(`File 2 of the message (${song}): <img> shows a photo, and this file is an audio file. `
      + `A <tg-collage> holds photos, videos and GIFs: put this file after it as <audio src="${song}">.`);
    expect(await refused(html(`<tg-slideshow><img src="${photo}"><img src="${loop}"></tg-slideshow>`))).toContain(`File 2 of the message (${loop}): <img> shows a photo, and this file is an animation. Write it as <video src="${loop}">.`);
    expect(await refused(prepare({ rich: { blocks: [{ type: 'collage', items: [{ type: 'media', media: photo }, { type: 'media', media: bare, as: 'video' }] }] } })))
      .toContain('send it after the collage with "as":"document", or a file that states them.');
    expect(callsOf('upload.SaveFilePart')).toHaveLength(0);
  });

  it('decides the tag of a file before comparing the request with earlier ones', async () => {
    const loop = await stage(gif(2), 'loop.gif');
    const earlier = await prepare({ kind: 'rich' }, `# Loop\n\n![](${loop})`);
    expect(earlier.isError, earlier.text).toBe(false);
    // The same message in HTML is the same request; HTML the file does not fit is refused, whatever was prepared before.
    const same = await prepare({ kind: 'rich', format: 'html' }, `<h1>Loop</h1><video src="${loop}"/>`);
    expect(same.structured).toMatchObject({ intent_id: earlier.structured!.intent_id });
    expect(await refused(prepare({ kind: 'rich', format: 'html' }, `<h1>Loop</h1><img src="${loop}">`))).toContain(`<img> shows a photo, and this file is an animation.`);
    // as="audio" keeps an OGG with Opus as music.
    const memo = await stage(opus(3), 'memo.ogg');
    const music = await prepare({ kind: 'rich', format: 'html' }, `<h1>Tone</h1><audio src="${memo}" as="audio"/>`);
    expect(music.text).toMatch(/\n1\. audio, "memo\.ogg"/);
    expect(music.text).toContain(`{"type":"media","media":"${memo}","as":"audio"}`);
  });
});

describe('the files of a rich message a reader asks for', () => {
  it('downloads them in the order the message shows them, one by its number, and reads a long message whole first', async () => {
    const first = await chart('a.png');
    const second = await chart('b.png');
    const song = await stage(mp3(100, { id3: 120 }), 'song.mp3');
    const done = await confirm(await prepare({ kind: 'rich' }, `# Files\n\n::: collage | Two\n![](${first})\n![](${second})\n:::\n\n![Song](${song})`));
    expect(done.structured).toMatchObject({ state: 'verified' });
    const id = done.structured!.message_id as number;
    const downloadMedia = vi.fn(async (_media: unknown, _params?: unknown) => Buffer.from('DATA'));
    gw.tg.client = { downloadMedia } as never;
    gw.tg.on('messages.GetHistory', () => ({ messages: [...posts.values()].reverse(), chats: [channel()], users: [] }));

    const read = await agent.call('tg_get_message', { chat: '@fixture_channel', id });
    expect(read.text).toContain('tg_get_media downloads the files of this rich message; file=N takes the one numbered N.');
    const histories = callsOf('messages.GetHistory').length;
    const thumbs = await agent.call('tg_get_media', { chat: '@fixture_channel', id, size: 'thumb' });
    expect(thumbs.isError, thumbs.text).toBe(false);
    expect(thumbs.text).toContain(`Media of message #${id} in @fixture_channel: 2 file(s) of the 3 its rich message shows`);
    expect(thumbs.text).toMatch(new RegExp(`#${id} file 1 \\| photo \\| thumb \\| 4 B \\| .*${id}-\\d+-1-thumb\\.jpg\\n#${id} file 2 \\| photo \\| thumb`));
    expect(thumbs.text).toContain(`#${id} file 3 skipped: no preview available; size=full downloads the file`);
    expect(downloadMedia.mock.calls.map(call => (call[0] as Api.Photo).className)).toEqual(['Photo', 'Photo']);
    // The previews of its photos can come as images in the answer, from the files already saved.
    const inline = await agent.call('tg_get_media', { chat: '@fixture_channel', id, size: 'thumb', inline: true });
    expect(inline.images).toBe(2);
    expect(downloadMedia).toHaveBeenCalledTimes(2);

    // One file is read by its message alone, not by the album around it.
    const afterAll = callsOf('messages.GetHistory').length;
    expect(afterAll).toBeGreaterThan(histories);
    const full = await agent.call('tg_get_media', { chat: '@fixture_channel', id, file: 3, size: 'full' });
    expect(full.isError, full.text).toBe(false);
    expect(callsOf('messages.GetHistory')).toHaveLength(afterAll);
    expect(full.text).toContain(`Media of message #${id} in @fixture_channel: 1 file(s)\n#${id} file 3 | audio | full | 4 B | `);
    expect(full.text).toMatch(new RegExp(`${id}-\\d+-3-full\\.mp3`));
    expect(downloadMedia.mock.calls[2]![0]).toBeInstanceOf(Api.Document);
    // By default the photos come as previews and the song whole, from the files already saved.
    const auto = await agent.call('tg_get_media', { chat: '@fixture_channel', id });
    expect(auto.text).toContain('3 file(s) of the 3 its rich message shows');
    expect(auto.text).toMatch(new RegExp(`#${id} file 1 \\| photo \\| thumb[\\s\\S]*#${id} file 2 \\| photo \\| thumb[\\s\\S]*#${id} file 3 \\| audio \\| full`));
    expect(downloadMedia).toHaveBeenCalledTimes(3);

    expect(await refused(agent.call('tg_get_media', { chat: '@fixture_channel', id, file: 4 }))).toContain(`Message ${id} shows 3 files: "file" is from 1 to 3.`);
    posts.set(7, msg({ id: 7, peerId: new Api.PeerChannel({ channelId: bigInt(CHANNEL) }), date: 1, message: 'Plain words', post: true }));
    expect(await refused(agent.call('tg_get_media', { chat: '@fixture_channel', id: 7, file: 1 }))).toContain('Message 7 is not a rich message: "file" picks a file of a rich message. Omit it.');

    // Telegram returns the start of a long message: its files are numbered in the whole message, read first.
    const whole = posts.get(id)!;
    const rich = (whole as unknown as { richMessage: Api.RichMessage }).richMessage;
    posts.set(id, msg({ ...whole, richMessage: new Api.RichMessage({ ...rich, part: true, blocks: rich.blocks.slice(0, 1), photos: [], documents: [] }) }));
    gw.tg.on('messages.GetRichMessage', () => ({ messages: [whole], chats: [channel()], users: [] }));
    const last = await agent.call('tg_get_media', { chat: '@fixture_channel', id, file: 3, size: 'full' });
    expect(last.text).toContain(`#${id} file 3 | audio | full`);
    expect(callsOf('messages.GetRichMessage')).toHaveLength(1);
    // A wait Telegram asks for reaches the model with its time; another refusal says that only the start was read, and why.
    gw.tg.on('messages.GetRichMessage', () => { throw new GatewayError('FLOOD_WAIT', 'Telegram asks to wait 30 seconds.', { retryAfter: 30 }); });
    const waited = await agent.call('tg_get_media', { chat: '@fixture_channel', id, file: 3, size: 'full' });
    expect(waited.isError).toBe(true);
    expect(waited.text).toContain('FLOOD_WAIT');
    expect(waited.text).toContain('30');
    gw.tg.on('messages.GetRichMessage', () => { throw new GatewayError('UNAVAILABLE', 'Telegram did not answer.'); });
    expect(await refused(agent.call('tg_get_media', { chat: '@fixture_channel', id, file: 3 })))
      .toContain(`Telegram returned only the start of message ${id}, which shows 0 files; reading it whole failed: Telegram did not answer. Try again later.`);
    const start = await agent.call('tg_get_media', { chat: '@fixture_channel', id });
    expect(start.text).toContain('Nothing was downloaded.\nTelegram returned only the start of this rich message; reading it whole failed: Telegram did not answer.');
  });
});

describe('files of a rich message named by URL', () => {
  const photo = Buffer.concat([png(1200, 800), randomBytes(600)]);
  const song = mp3(100, { id3: 120 });

  it('downloads each URL once, in Markdown, HTML and JSON blocks alike, and sends the staged files', async () => {
    web.file('https://cdn.example/market.png', photo, { 'content-type': 'image/png' });
    web.file('https://cdn.example/a%20song', song, { 'content-type': 'audio/mpeg', 'content-disposition': 'attachment; filename="track.mp3"' });
    const markdown = '# One year\n\n![Market](https://cdn.example/market.png "Data: exchange")\n\nAgain:\n\n![](https://cdn.example/market.png)\n\n![Song](https://cdn.example/a%20song)';
    const reply = await prepare({ kind: 'rich' }, markdown);
    expect(reply.isError, reply.text).toBe(false);
    // A URL that stands in two places is downloaded once.
    expect(web.opened).toEqual(['https://cdn.example/market.png', 'https://cdn.example/a%20song']);
    const [market, track] = [...reply.text.matchAll(/staged as asset (as_[0-9a-f]{12})\./g)].map(found => found[1]!);
    expect(reply.text).toContain(`Note: The gateway downloaded file 1 of the rich message from https://cdn.example/market.png: staged as asset ${market}.`);
    expect(reply.text).toContain(`Note: The gateway downloaded file 3 of the rich message from https://cdn.example/a%20song: staged as asset ${track}.`);
    expect(reply.text).toContain(`SHA-256 ${sha(photo).slice(0, 16)}, asset ${market}`);
    expect(reply.text).toMatch(new RegExp(`\\n1\\. photo, "market\\.png".*asset ${market}\\n2\\. the same file as 1\\n3\\. audio, "track\\.mp3".*asset ${track}`));
    // The message is shown with its files named by their staged IDs, as it is approved.
    expect(reply.text).toContain(`![Market](${market} "Data: exchange")`);
    const done = await confirm(reply);
    expect(done.structured).toMatchObject({ state: 'verified', differences: [] });
    expect(sent().richMessage.blocks.map(block => block.className)).toEqual(['PageBlockHeading1', 'PageBlockPhoto', 'PageBlockParagraph', 'PageBlockPhoto', 'PageBlockAudio']);

    // The same message written in HTML or as JSON blocks is the same request: its files are the same bytes.
    web.opened.length = 0;
    const html = '<h1>One year</h1><figure><img src="https://cdn.example/market.png"><figcaption>Market<cite>Data: exchange</cite></figcaption></figure>'
      + '<p>Again:</p><img src="https://cdn.example/market.png"><figure><audio src="https://cdn.example/a%20song"></audio><figcaption>Song</figcaption></figure>';
    const again = await prepare({ kind: 'rich', format: 'html' }, html);
    expect(again.text, again.text).toContain('Nothing new was prepared');
    const blocks = await prepare({ rich: { blocks: [{ type: 'heading', text: 'One year' }, { type: 'media', media: 'https://cdn.example/market.png', caption: 'Market', credit: 'Data: exchange' },
      { type: 'paragraph', text: 'Again:' }, { type: 'media', media: 'https://cdn.example/market.png' }, { type: 'media', media: track, caption: 'Song' }] } });
    expect(blocks.text, blocks.text).toContain('Nothing new was prepared');
    expect(web.opened).toEqual(['https://cdn.example/market.png', 'https://cdn.example/a%20song', 'https://cdn.example/market.png']);
  });

  it('keeps the first page of the preview within its size when 20 long URLs on long hosts are named, each redirected', async () => {
    // Hosts of 240 characters: the end of each names its domain, and the preview shows that end.
    const host = (index: number, label: string) => `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${label}${index}.${'d'.repeat(40)}.example`;
    const urls = Array.from({ length: 20 }, (_, index) => `https://${host(index, 'cdn')}/${index}/${'p'.repeat(1_700)}.png`);
    urls.forEach((url, index) => {
      const target = `https://${host(index, 'files')}/${index}/${'q'.repeat(1_700)}.png`;
      web.answer(url, 302, { location: target });
      web.file(target, Buffer.concat([png(400, 300), randomBytes(100 + index)]), { 'content-type': 'image/png' });
    });
    const reply = await prepare({ rich: { blocks: urls.map(media => ({ type: 'media', media })) } });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text.match(/Note: The gateway downloaded file \d+ of the rich message from /g)).toHaveLength(20);
    const end = (label: string) => host(0, label).slice(-61);
    expect(end('cdn')).toMatch(/\.cdn0\.d+\.example$/);
    expect(reply.text).toContain(`Note: The gateway downloaded file 1 of the rich message from https://...${end('cdn')}/0/${'p'.repeat(34)}... (redirected to ...${end('files')}): staged as asset as_`);
    expect(Buffer.byteLength(reply.text)).toBeLessThanOrEqual(12 * 1024);
  });

  it('gives a header too long for one page pages of its own, each within the size, when the servers name the files at length', async () => {
    const host = (index: number) => `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.cdn${index}.${'d'.repeat(40)}.example`;
    const urls = Array.from({ length: 20 }, (_, index) => `https://${host(index)}/${index}/${'p'.repeat(1_700)}.png`);
    const name = (index: number) => `${'n'.repeat(240)}${String(index).padStart(2, '0')}.png`;
    urls.forEach((url, index) => web.file(url, Buffer.concat([png(400, 300), randomBytes(100 + index)]),
      { 'content-type': 'image/png', 'content-disposition': `attachment; filename="${name(index)}"` }));
    const first = await prepare({ rich: { blocks: urls.map(media => ({ type: 'media', media })) } });
    expect(first.isError, first.text).toBe(false);
    const intent = /intent (in_[0-9a-f]{12})/.exec(first.text)![1]!;
    const total = Number(/Page 1 of (\d+)\./.exec(first.text)![1]);
    expect(total).toBeGreaterThan(1);
    const pages = [first.text];
    for (let page = 1; page < total; page++) pages.push((await agent.call('tg_send', { op: 'preview', request_json: json({ intent_id: intent, page }) })).text);
    for (const page of pages) expect(Buffer.byteLength(page)).toBeLessThanOrEqual(12 * 1024);
    // Every statement of the gateway is on one of the pages: each file by its name and each download by its URL.
    const all = pages.join('\n');
    for (let index = 0; index < 20; index++) {
      expect(all).toContain(`${index + 1}. photo, "${name(index)}"`);
      expect(all).toContain(`Note: The gateway downloaded file ${index + 1} of the rich message from https://...`);
    }
    expect(pages[1]).toContain(`Preview of intent ${intent}, page 2 of ${total}. What the gateway states continues:`);
  });

  it('refuses a URL the gateway does not download, and more files by URL than one request may name', async () => {
    expect(await refused(prepare({ kind: 'rich' }, '![x](http://cdn.example/a.png)'))).toContain('The file http://cdn.example/a.png: the gateway downloads a file only over https');
    expect(await refused(prepare({ kind: 'rich', format: 'html' }, '<img src="https://localhost/a.png">'))).toContain('src: the URL names a host that is not on the public internet.');
    expect(await refused(prepare({ rich: { blocks: [{ type: 'media', media: 'https://t.me/fixture_channel/5' }] } }))).toContain('request_json.rich.blocks.0.media: a link to Telegram is not a file.');
    const many = Array.from({ length: 21 }, (_, index) => `![](https://cdn.example/${index}.png)`).join('\n\n');
    expect(await refused(prepare({ kind: 'rich' }, many))).toContain('This request names 21 files by URL; the gateway downloads up to 20 for one request. Stage the others with tg-mcp upload and name them by their asset IDs.');
    // A failed download names the file of the message it is about; nothing reached the web for the refused requests before it.
    expect(await refused(prepare({ kind: 'rich' }, 'Intro\n\n![](https://cdn.example/missing.png)'))).toContain('file 1 of the rich message: the file at https://cdn.example/missing.png could not be downloaded: the connection failed (ECONNREFUSED). It was not staged.');
    expect(web.opened).toEqual(['https://cdn.example/missing.png']);
  });

  it('refuses an option a block cannot have before it downloads the file', async () => {
    web.file('https://cdn.example/report.png', png(400, 300), { 'content-type': 'image/png' });
    expect(await refused(prepare({ rich: { blocks: [{ type: 'media', media: 'https://cdn.example/report.png', as: 'document', spoiler: true }] } })))
      .toContain('File 1 of the message (https://cdn.example/report.png): spoiler applies to a photo, video or animation.');
    expect(web.opened).toEqual([]);
  });
});

describe('a rich longread', () => {
  /** A paragraph of `count` sentences that name their section, so a block read back says where it stands. */
  const paragraph = (section: string, count: number) => Array.from({ length: count }, (_, index) => `${section} sentence ${index + 1} keeps the reader on the numbers of the quarter.`).join(' ');
  /** The text between the markers of each page, joined as the pages say: on a new line or in the same line. */
  function body(pages: string[]): string {
    const mark = /It is everything between the lines <<<([0-9a-f]{6}) and \1>>>/.exec(pages[0]!)![1]!;
    return pages.map(page => {
      const text = page.slice(page.indexOf(`<<<${mark}\n`) + mark.length + 4, page.indexOf(`\n${mark}>>>`));
      return text + (page.includes('The text continues on the next page, starting on a new line.') ? '\n' : '');
    }).join('');
  }

  it('is one rich message longer than the classic limit, with charts between its paragraphs, a table and footer links, verified after read-back', async () => {
    const prices = await chart('prices.png');
    const volumes = await chart('volumes.png');
    const shares = await chart('shares.png');
    const markdown = [
      '# Quarterly market review', paragraph('Intro', 30),
      '## Prices', paragraph('Prices', 30), `![Price index by month](${prices} "Data: exchange")`, paragraph('After prices', 30),
      '## Volumes', paragraph('Volumes', 30), `![Volume by venue](${volumes})`,
      '| Venue | Volume | Change |\n| --- | ---: | ---: |\n| North | 1200 | +4% |\n| South | 950 | -2% |',
      paragraph('Shares', 30), `![Share of trades](${shares} "Data: venues")`,
      '## Outlook', paragraph('Outlook', 30), '---',
      '::: footer\nSources: [exchange data](https://example.org/data), [the method](https://example.org/method) and [the desk](https://example.org/desk).\n:::',
    ].join('\n\n');

    const first = await prepare({ kind: 'rich' }, markdown);
    expect(first.isError, first.text).toBe(false);
    // One rich message, whose words are more than the 4096 characters of a classic message of this account.
    expect(first.text).toContain('Result: 1 rich message with 3 files.');
    const length = Number(/Rich message: \d+ blocks \(list items and table rows counted\), nesting \d+ deep, (\d+) characters of text, 3 files;/.exec(first.text)![1]);
    expect(length).toBeGreaterThan(4096);
    expect(gw.services.writeGate.sendStore.get(first.structured!.intent_id as string)!.plan).toMatchObject({ kind: 'rich',
      files: [{ asset: prices, as: 'photo' }, { asset: volumes, as: 'photo' }, { asset: shares, as: 'photo' }] });
    // The preview has pages: the approval comes with the last one, and the pages together show the whole message as it is sent.
    const total = Number(first.structured!.pages);
    expect(total).toBeGreaterThan(1);
    expect(first.structured!.approval_id).toBeUndefined();
    const pages = [first.text];
    let last = first;
    for (let page = 1; page < total; page++) {
      last = await agent.call('tg_send', { op: 'preview', request_json: json({ intent_id: first.structured!.intent_id, page }) });
      expect(last.isError, last.text).toBe(false);
      pages.push(last.text);
    }
    for (const page of pages) expect(Buffer.byteLength(page)).toBeLessThanOrEqual(12 * 1024);
    expect(body(pages)).toBe(markdown);
    expect(last.structured!.approval_id).toMatch(/^ap_/);
    expect(callsOf('messages.SendMessage')).toHaveLength(0);
    expect(callsOf('messages.UploadMedia')).toHaveLength(0);

    // Telegram returns only the start of a long message; the whole one is read again to verify it.
    let whole: Api.RichMessage | undefined;
    server = rich => { whole = rich; return new Api.RichMessage({ part: true, blocks: rich.blocks.slice(0, 3), photos: [], documents: [] }); };
    gw.tg.on('messages.GetRichMessage', (req: { id: number }) => ({ messages: [msg({ ...posts.get(req.id)!, richMessage: whole })], chats: [channel()], users: [] }));
    const done = await confirm(last);
    expect(done.isError, done.text).toBe(false);
    expect(done.structured).toMatchObject({ state: 'verified', differences: [] });
    expect(callsOf('messages.GetRichMessage')).toHaveLength(1);

    // Exactly one message went out, as one rich message: no album, no other kind of message, no second part.
    const sends = gw.tg.calls.filter(call => /^messages\.(Send|Forward)/.test(call.className));
    expect(sends.map(call => call.className)).toEqual(['messages.SendMessage']);
    expect(sends[0]!.request).toMatchObject({ message: '' });
    expect(sends[0]!.request.entities).toBeUndefined();
    expect(posts.size).toBe(1);
    expect(done.structured!.message_id).toBe([...posts.keys()][0]);
    expect(callsOf('messages.UploadMedia')).toHaveLength(3);

    // The charts stand between the paragraphs they were approved between, each naming its own photo.
    const rich = sent().richMessage;
    expect(rich.blocks.map(block => block.className)).toEqual(['PageBlockHeading1', 'PageBlockParagraph', 'PageBlockHeading2', 'PageBlockParagraph', 'PageBlockPhoto',
      'PageBlockParagraph', 'PageBlockHeading2', 'PageBlockParagraph', 'PageBlockPhoto', 'PageBlockTable', 'PageBlockParagraph', 'PageBlockPhoto', 'PageBlockHeading2',
      'PageBlockParagraph', 'PageBlockDivider', 'PageBlockFooter']);
    const words = (index: number) => ((rich.blocks[index] as Api.PageBlockParagraph).text as Api.TextPlain).text;
    expect([3, 5, 7, 10, 13].map(index => words(index).split(' sentence ')[0])).toEqual(['Prices', 'After prices', 'Volumes', 'Shares', 'Outlook']);
    expect(rich.photos!.map(photo => (photo as Api.InputPhoto).id.toString())).toEqual(['9000', '9001', '9002']);
    expect([4, 8, 11].map(index => (rich.blocks[index] as Api.PageBlockPhoto).photoId.toString())).toEqual(['9000', '9001', '9002']);
    expect(rich.blocks[4]).toMatchObject({ caption: { text: { text: 'Price index by month' }, credit: { text: 'Data: exchange' } } });
    expect(rich.blocks[11]).toMatchObject({ caption: { text: { text: 'Share of trades' }, credit: { text: 'Data: venues' } } });
    expect((rich.blocks[9] as Api.PageBlockTable).rows).toHaveLength(3);
    const footer = ((rich.blocks[15] as Api.PageBlockFooter).text as Api.TextConcat).texts.filter((text): text is Api.TextUrl => text instanceof Api.TextUrl);
    expect(footer.map(link => link.url)).toEqual(['https://example.org/data', 'https://example.org/method', 'https://example.org/desk']);
  });
});
