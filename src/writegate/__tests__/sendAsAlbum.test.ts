import { createHash, randomBytes } from 'node:crypto';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rawChannel } from '../../__tests__/helpers/fakeTg.js';
import { makeTestGateway, type TestClient, type TestGateway, type ToolReply } from '../../__tests__/helpers/gateway.js';
import { png } from '../../__tests__/helpers/mediaFiles.js';
import { sniffMedia } from '../../services/mediaSniff.js';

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

const channel = () => rawChannel(CHANNEL, { username: 'fixture_channel', title: 'Fixture Group', megagroup: true, broadcast: false });
const mine = () => rawChannel(800, { username: 'mychannel', title: 'My Channel' });
const channelPeer = () => new Api.PeerChannel({ channelId: bigInt(CHANNEL) });
const json = (value: unknown) => JSON.stringify(value);
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const assets = () => gw.services.writeGate.assets;

async function stage(data: Buffer, filename: string): Promise<string> {
  const id = (await assets().begin('user_a', 'agent', { filename, bytes: data.length, sha256: sha(data) })).record.id;
  for (let offset = 0; offset < data.length; offset += assets().policy.chunkBytes) await assets().append('user_a', id, offset, data.subarray(offset, offset + assets().policy.chunkBytes));
  await assets().finalize('user_a', id);
  return id;
}
/** Files that differ in their bytes, so each is an asset of its own. */
const photo = (name: string, w = 800, h = 600) => stage(Buffer.concat([png(w, h), randomBytes(600)]), name);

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
      out: true, fromId: req.sendAs ? new Api.PeerChannel({ channelId: bigInt(req.sendAs.channelId) }) : new Api.PeerUser({ userId: bigInt(1001) }), silent: req.silent, media, groupedId: group,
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
  gw = makeTestGateway({ now: () => clock });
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
  gw.tg.on('channels.GetChannels', () => ({ chats: [channel()] }));
  gw.tg.on('channels.GetSendAs', () => ({ className: 'channels.SendAsPeers', peers: [new Api.SendAsPeer({ peer: new Api.PeerUser({ userId: bigInt(1001) }) }), new Api.SendAsPeer({ peer: new Api.PeerChannel({ channelId: bigInt(800) }) })], chats: [mine()], users: [] }));
  gw.tg.on('messages.SendMedia', (req: any) => deliverOne(req));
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
const sent = () => gw.tg.last('messages.SendMultiMedia').request;

function deliverOne(req: any) {
  const id = nextId++;
  // A contact comes back as Telegram stores it.
  const kept = req.media.className === 'InputMediaContact' ? new Api.MessageMediaContact({ phoneNumber: req.media.phoneNumber, firstName: req.media.firstName,
    lastName: req.media.lastName ?? '', vcard: req.media.vcard ?? '', userId: bigInt(0) }) : undefined;
  const message = new Api.Message({ id, peerId: channelPeer(), date: Math.floor(clock / 1000), message: req.message ?? '', entities: req.entities ?? [], out: true,
    fromId: req.sendAs ? new Api.PeerChannel({ channelId: bigInt(req.sendAs.channelId) }) : new Api.PeerUser({ userId: bigInt(1001) }), silent: req.silent, media: kept });
  posts.set(id, message);
  return { className: 'Updates', chats: [], users: [], updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId }, { className: 'UpdateNewChannelMessage', message }] };
}

describe('an album and other kinds sent as a channel', () => {
  it('sends every item of an album as the channel and reads each back', async () => {
    const reply = await prepare({ album: [await photo('a.png'), await photo('b.png')], send_as: '@mychannel' }, 'Caption');
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('From: @mychannel (channel, ID -1000000000800), written by');
    const done = await confirm(reply);
    expect(done.structured, done.text).toMatchObject({ state: 'verified' });
    expect((sent() as any).sendAs).toMatchObject({ className: 'InputPeerChannel' });
    // An item that arrives from the account is a difference of that item.
    const again = await prepare({ album: [await photo('c.png'), await photo('d.png')], send_as: '@mychannel' }, 'Caption');
    gw.tg.on('messages.SendMultiMedia', req => deliverAlbum(req, messages => { messages[1]!.fromId = new Api.PeerUser({ userId: bigInt(1001) }); }));
    expect((await confirm(again)).structured).toMatchObject({ state: 'acknowledged_unverified' });
  });

  it('refuses a sender denied after the preview before any file is uploaded', async () => {
    const reply = await prepare({ album: [await photo('g.png'), await photo('h.png')], send_as: '@mychannel' }, 'Caption');
    gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: '-1000000000800', effect: 'deny' });
    expect((await confirm(reply)).isError).toBe(true);
    expect(gw.tg.calls.filter(call => /^upload\.|UploadMedia|SendMultiMedia/.test(call.className))).toHaveLength(0);
  });

  it('sends a contact as the channel', async () => {
    const reply = await prepare({ contact: { phone: '+15550100', first_name: 'Ann' }, send_as: '@mychannel' });
    expect(reply.isError, reply.text).toBe(false);
    expect(reply.text).toContain('From: @mychannel (channel, ID -1000000000800), written by');
    expect((await confirm(reply)).structured).toMatchObject({ state: 'verified' });
    expect((gw.tg.last('messages.SendMedia').request as any).sendAs).toMatchObject({ className: 'InputPeerChannel' });
  });
});
