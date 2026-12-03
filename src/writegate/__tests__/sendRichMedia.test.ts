import { createHash, randomBytes } from 'node:crypto';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rawChannel } from '../../__tests__/helpers/fakeTg.js';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { gif, mp3, mp4, opus, png } from '../../__tests__/helpers/mediaFiles.js';
import { keptMapSize } from '../../services/richMessage.js';

const CHANNEL = 500;
const ALL = ['core', 'write'];
const START = Date.UTC(2026, 11, 3, 12, 0, 0);

let gw: TestGateway;
let agent: TestClient;
let clock: number;
let posts: Map<number, Api.Message>;
let uploaded: Map<string, Buffer[]>;
/** Media Telegram stored for an uploaded file, by the ID it gave it. */
let stored: Map<string, Api.TypeMessageMedia>;
let nextId: number;
let nextMedia: number;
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
  const message = msg({ id, peerId: new Api.PeerChannel({ channelId: bigInt(CHANNEL) }), date: Math.floor(clock / 1000), message: '', out: true, post: true, silent: req.silent, richMessage: rich });
  posts.set(id, message);
  return { className: 'Updates', chats: [], users: [], updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId }, { className: 'UpdateNewChannelMessage', message }] };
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
  nextId = 100;
  nextMedia = 9000;
  server = rich => rich;
  config = [{ key: 'rich_message_posting', value: new Api.JsonString({ value: 'premium' }) }];
  gw = makeTestGateway({ now: () => clock });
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
  });

  it('refuses before approval a file that is not one Telegram shows in a rich message', async () => {
    const file = await chart();
    const song = await stage(mp3(100, { id3: 130 }), 'song.mp3');
    expect(await refused(prepare({ kind: 'rich' }, `See ![x](${file})`))).toContain('A file of a rich message stands on a line of its own: ![caption](as_...), not inside other words.');
    expect(await refused(prepare({ kind: 'rich' }, `![x](${file})\n\n![y](${file})`))).toContain(`The rich message names asset ${file} twice.`);
    expect(await refused(prepare({ kind: 'rich' }, '![x](as_00000000000f)'))).toMatch(/as_00000000000f/);
    expect(await refused(prepare({ rich: { blocks: [{ type: 'media', media: song, spoiler: true }] } }))).toContain(`File 1 of the message (${song}): spoiler applies to a photo, video or animation.`);
    expect(await refused(prepare({ rich: { blocks: [{ type: 'media', media: song, as: 'photo' }] } })))
      .toContain(`File 1 of the message (${song}): "as":"photo" needs a JPEG or PNG image; asset ${song} is MP3. Use "as":"document" to send the file as it is.`);
    // A file of rich Markdown is shown as what it holds: a refusal that names "as" says how to write it with one.
    expect(await refused(prepare({ kind: 'rich' }, `![x](${song})\n\n![y](${await stage(mp4({ video: [0, 0], seconds: 3 }), 'bare.mp4')})`)))
      .toMatch(/File 2 of the message \(as_[0-9a-f]{12}\): The file does not state its width, height\. A file of a rich message takes them from the file: send it with "as":"document", or a file that states them\. A file shown as something else is written as \{"type":"media","media":"as_[0-9a-f]{12}","as":"document"\} in ::: json or in rich\.blocks\./);
    config.push({ key: 'rich_message_max_media', value: new Api.JsonNumber({ value: 1 }) });
    const other = await chart('other.png');
    expect(await refused(prepare({ kind: 'rich' }, `![x](${file})\n\n![y](${other})`))).toContain('The rich message has 2 photos, videos, audio files and documents; this account\'s limit is 1 (Telegram configuration).');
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
  });

  it('refuses a file in a collage that is not a photo, video or GIF', async () => {
    const photo = await chart();
    const song = await stage(mp3(100, { id3: 140 }), 'song.mp3');
    expect(await refused(prepare({ kind: 'rich' }, `::: slideshow\n![](${photo})\n![](${song})\n:::`)))
      .toContain(`File 2 of the message (${song}): A slideshow shows photos, videos and GIFs; this file is an audio file. Put it after the slideshow as a block of its own.`);
  });

  it('is one request for the same files staged again', async () => {
    const bytes = Buffer.concat([png(1200, 800), randomBytes(600)]);
    const first = await stage(bytes, 'chart.png');
    const reply = await prepare({ kind: 'rich' }, `![x](${first})`);
    expect(reply.isError, reply.text).toBe(false);
    const again = await prepare({ kind: 'rich' }, `![x](${first})`);
    expect(again.structured).toMatchObject({ intent_id: reply.structured!.intent_id });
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
    expect(read.text).toContain('tg_get_media downloads the files of this rich message; file=N takes the Nth one shown.');
    const thumbs = await agent.call('tg_get_media', { chat: '@fixture_channel', id });
    expect(thumbs.isError, thumbs.text).toBe(false);
    expect(thumbs.text).toContain(`Media of message #${id} in @fixture_channel: 2 file(s) of the 3 its rich message shows`);
    expect(thumbs.text).toMatch(new RegExp(`#${id} file 1 \\| photo \\| thumb \\| 4 B \\| .*${id}-1-thumb\\.jpg\\n#${id} file 2 \\| photo \\| thumb`));
    expect(thumbs.text).toContain(`#${id} file 3 skipped: no preview available; size=full downloads the file`);
    expect(downloadMedia.mock.calls.map(call => (call[0] as Api.Photo).className)).toEqual(['Photo', 'Photo']);

    const full = await agent.call('tg_get_media', { chat: '@fixture_channel', id, file: 3, size: 'full' });
    expect(full.isError, full.text).toBe(false);
    expect(full.text).toContain(`Media of message #${id} in @fixture_channel: 1 file(s)\n#${id} file 3 | audio | full | 4 B | `);
    expect(full.text).toMatch(new RegExp(`${id}-3-full\\.mp3`));
    expect(downloadMedia.mock.calls[2]![0]).toBeInstanceOf(Api.Document);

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
  });
});
