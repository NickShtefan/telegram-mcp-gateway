/** Standalone stdio fixture for the client scenario. All Telegram I/O is in memory. */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Api } from 'teleproto';
import bigInt from 'big-integer';
import { writeFileSync } from 'node:fs';
import { startHttpServer } from '../../transport/http.js';
import { createMcpServer } from '../../mcp/server.js';
import { rawChannel, rawMessage, rawUser } from './fakeTg.js';
import { FakeWeb } from './fakeWeb.js';
import { png } from './mediaFiles.js';
import { makeTestGateway } from './gateway.js';
import { GatewayError } from '../../core/errors.js';
import { storedSpecial } from './specialMedia.js';
import { forwardedMessage } from './forwarded.js';
import { cardUrls, httpUrl } from '../../services/webPreview.js';
import { keptMapSize, plainText } from '../../services/richMessage.js';
import { readQuotePieces, richQuoteText } from '../../services/richQuote.js';

/** The web of the fixture: a file a request names by URL is answered here, and every other address is refused. */
const web = new FakeWeb();
web.file('https://files.example/chart.png', png(1200, 800), { 'content-type': 'image/png' });
const gw = makeTestGateway({ openUrl: web.open });
/** The channel takes direct messages, which the account manages: they live in the supergroup 710, one thread per reader. */
const channel = rawChannel(500, { username: 'fixture_channel', broadcastMessagesAllowed: true, linkedMonoforumId: 710n,
  adminRights: { className: 'ChatAdminRights', postMessages: true, editMessages: true, manageDirectMessages: true } });
const directs = rawChannel(710, { broadcast: false, megagroup: true, monoforum: true, linkedMonoforumId: 500n, title: 'Fixture Channel' });
const reader = rawUser(1300, { username: 'fixture_reader', firstName: 'Reader' });
const readerPeer = () => new Api.PeerUser({ userId: bigInt(1300) });
/** The messages of the direct messages: a post the reader suggested to the channel for 10 Stars, and the reader's question after it. */
const directPosts = new Map<number, Record<string, unknown>>([
  [8999, { ...rawMessage(710, 8999, { message: 'Our review of release 1.2: fast, small and stable.' }), fromId: readerPeer(), savedPeerId: readerPeer(),
    suggestedPost: new Api.SuggestedPost({ price: new Api.StarsAmount({ amount: bigInt(10), nanos: 0 }) }) }],
  [9000, { ...rawMessage(710, 9000, { message: 'Hello! Does release 1.2 export to CSV?' }), fromId: readerPeer(), savedPeerId: readerPeer() }]]);
// The owner opened the conversation with this reader to the profile.
gw.storage.scopes.put({ userId: 'user_a', accountId: 'agent', target: 'fixture_reader', effect: 'allow' });
/**
 * A group where Telegram offers the account the fixture channel as a sender, and the messages written there. It is the discussion group
 * of the channel: post 42 has its copy there, which the comments of the post answer.
 */
const group = rawChannel(700, { username: 'fixture_group', title: 'Fixture Group', megagroup: true, broadcast: false });
const DISCUSSED = 42;
const ROOT = 4200;
const groupPosts = new Map<number, Record<string, unknown>>([[ROOT, rawMessage(700, ROOT, { message: 'Original fixture post', fwdFrom: { date: 1, savedFromMsgId: DISCUSSED } })]]);
const posts = new Map([[42, rawMessage(500, 42, { post: true, message: 'Original fixture post' })],
  [41, rawMessage(500, 41, { post: true, message: '  Read our channel 👩‍💻  ', entities: [
    new Api.MessageEntityTextUrl({ offset: 11, length: 7, url: 'https://t.me/fixture_old' }),
    new Api.MessageEntityBold({ offset: 11, length: 7 }),
  ] })], [40, rawMessage(500,40,{post:true,message:'Read alpha or beta.',entities:[
    new Api.MessageEntityTextUrl({offset:5,length:5,url:'https://example.org/first'}),
    new Api.MessageEntityTextUrl({offset:14,length:4,url:'https://example.org/second'}),
    new Api.MessageEntityBold({offset:14,length:4}),
  ]})]]);
const queue = rawMessage(500,32,{post:true,out:true,message:'Original fixture queue',date:Math.floor(Date.now()/1000)+7200});
posts.set(32,rawMessage(500,32,{post:true,message:'Published ID counterpart'}));
/** A long rich post: the chat returns its start, the heading and a paragraph; messages.getRichMessage returns it whole, with a list after them. */
const RICH_POST = 39;
const releaseNotes = (whole: boolean) => new Api.RichMessage({ photos: [], documents: [], part: whole ? undefined : true, blocks: [
  new Api.PageBlockHeading1({ text: new Api.TextPlain({ text: 'Release notes' }) }),
  new Api.PageBlockParagraph({ text: new Api.TextConcat({ texts: [new Api.TextPlain({ text: 'Faster ' }), new Api.TextBold({ text: new Api.TextPlain({ text: 'sync' }) }), new Api.TextPlain({ text: ' and dark theme.' })] }) }),
  ...(whole ? [new Api.PageBlockList({ items: ['Search in chats', 'Smaller downloads'].map(text => new Api.PageListItemText({ text: new Api.TextPlain({ text }) })) })] : []),
] });
posts.set(RICH_POST, rawMessage(500, RICH_POST, { post: true, message: '', richMessage: releaseNotes(false) }));
gw.tg.on('messages.GetRichMessage', req => ({ chats: [channel], users: [],
  messages: req.id === RICH_POST && String(req.peer?.channelId) === '500' ? [rawMessage(500, RICH_POST, { post: true, message: '', richMessage: releaseNotes(true) })] : [] }));
const poll = new Api.Poll({id:bigInt(333),creator:true,hash:bigInt.zero,
  question:new Api.TextWithEntities({text:'Fixture poll',entities:[]}),
  answers:['A','B'].map((text,index)=>new Api.PollAnswer({text:new Api.TextWithEntities({text,entities:[]}),option:Buffer.from([index])}))});
posts.set(33,rawMessage(500,33,{post:true,out:true,message:'',media:new Api.MessageMediaPoll({poll,results:new Api.PollResults({totalVoters:1})})}));
/** The schedule queue of the group: a reminder the owner scheduled in a Telegram app, outside the gateway. */
const groupQueue = new Map<number, Record<string, unknown>>([[5, { ...rawMessage(700, 5, { out: true, message: 'Reminder: bring snacks on Friday', date: Math.floor(Date.now() / 1000) + 86_400 }), fromId: new Api.PeerUser({ userId: bigInt(1001) }) }]]);
const inGroup = (peer: { channelId?: unknown } | undefined) => String(peer?.channelId) === '700';
gw.tg.on('messages.GetScheduledHistory',req=>(inGroup(req.peer) ? { messages: [...groupQueue.values()], chats: [group] } : {messages:[queue],chats:[channel]}));
/** Queue entries created through structured sends. Queue IDs are separate from published IDs. */
const scheduled = new Map<number, Record<string, unknown> | null>();
gw.tg.on('messages.GetScheduledMessages',req=>(inGroup(req.peer) ? { messages: req.id.flatMap((id: number) => (groupQueue.has(id) ? [groupQueue.get(id)] : [])), chats: [group] }
  : {messages:[...(req.id.includes(32)?[queue]:[]), ...req.id.flatMap((id: number)=>scheduled.get(id)?[scheduled.get(id)]:[])],chats:[channel]}));
// A removed entry keeps its place in the map: IDs are counted from its size and are never given out twice. What Telegram answers
// for an entry that is gone is not known; this double names only what it removed, and never publishes anything instead.
gw.tg.on('messages.DeleteScheduledMessages',req=>{
  if (inGroup(req.peer)) {
    const removed = req.id.filter((id: number) => groupQueue.delete(id));
    return { className: 'Updates', chats: [], users: [], updates: removed.length ? [new Api.UpdateDeleteScheduledMessages({ peer: new Api.PeerChannel({ channelId: bigInt(700) }), messages: removed })] : [] };
  }
  const named=req.id.filter((id: number)=>scheduled.get(id));
  for (const id of named) scheduled.set(id,null);
  return {className:'Updates',chats:[],users:[],updates:named.length?[new Api.UpdateDeleteScheduledMessages({peer:new Api.PeerChannel({channelId:bigInt(500)}),messages:named})]:[]};
});
gw.tg.on('updates.GetState',()=>({date:Math.floor(Date.now()/1000)}));
function fixturePhoto(id: number, spoiler = false) {
  return new Api.MessageMediaPhoto({spoiler,photo:new Api.Photo({ id:bigInt(id),accessHash:bigInt(1),
    fileReference:Buffer.from('fixture'),date:1,sizes:[],dcId:1 })});
}
for (const id of [35,36,38]) {
  posts.set(id,rawMessage(500,id,{post:true,message:id===35?'Album caption':'',media:fixturePhoto(id),
    groupedId:id===38?undefined:bigInt(350),entities:id===35?[new Api.MessageEntityBold({offset:0,length:5})]:[]}));
}
// A price list sent as a PDF file, with a preview of its first page: tg_get_media downloads it whole by default.
posts.set(34, rawMessage(500, 34, { post: true, message: 'Price list', media: new Api.MessageMediaDocument({ document: new Api.Document({ id: bigInt(34), accessHash: bigInt(1),
  fileReference: Buffer.from('fixture'), date: 1, mimeType: 'application/pdf', size: bigInt(300_000), dcId: 1,
  thumbs: [new Api.PhotoSize({ type: 'm', w: 320, h: 452, size: 20_000 })], attributes: [new Api.DocumentAttributeFilename({ fileName: 'price.pdf' })] }) }) }));
/** What the group said after the account last read it: the unread messages of the group. Marking the group read moves it. */
let groupRead = ROOT;
const hostPeer = () => new Api.PeerUser({ userId: bigInt(1301) });
const words = (text: string) => new Api.TextWithEntities({ text, entities: [] });
/** Older messages of the group, read before: a poll the account voted in, a venue, a reply that quotes and a forward of a post. */
const groupBefore = [
  { ...rawMessage(700, 4199, { message: '', media: new Api.MessageMediaPoll({
    poll: new Api.Poll({ id: bigInt(4199), hash: bigInt.zero, question: words('Which snack for Friday?'),
      answers: ['Chips', 'Fruit', 'Cake'].map((text, index) => new Api.PollAnswer({ text: words(text), option: Buffer.from([index]) })) }),
    results: new Api.PollResults({ totalVoters: 5, results: [1, 3, 1].map((voters, index) => new Api.PollAnswerVoters({ option: Buffer.from([index]), voters, chosen: index === 1 })) }) }) }), fromId: hostPeer() },
  { ...rawMessage(700, 4198, { message: '', media: new Api.MessageMediaVenue({ geo: new Api.GeoPoint({ lat: 52.52, long: 13.405, accessHash: bigInt(1) }),
    title: 'Cafe Fixture', address: '1 Main Street', provider: '', venueId: '', venueType: '' }) }), fromId: hostPeer() },
  { ...rawMessage(700, 4197, { message: 'Which one is the usual place?', replyTo: new Api.MessageReplyHeader({ replyToMsgId: 4196, quote: true, quoteText: 'the usual place' }) }), fromId: readerPeer() },
  { ...rawMessage(700, 4196, { message: 'Friday, 19:00 at the usual place.' }), fromId: hostPeer() },
  { ...rawMessage(700, 4195, { message: 'Original fixture post', fwdFrom: new Api.MessageFwdHeader({ date: 1, fromId: new Api.PeerChannel({ channelId: bigInt(500) }), channelPost: 42 }) }), fromId: hostPeer() },
  // A test the account sent earlier, which it may delete.
  { ...rawMessage(700, 4194, { message: 'Test, please ignore', out: true }), fromId: new Api.PeerUser({ userId: bigInt(1001) }) },
  // A message of the account with a typo, which it may edit.
  { ...rawMessage(700, 4193, { message: 'See you on Fridey!', out: true }), fromId: new Api.PeerUser({ userId: bigInt(1001) }) },
];
const groupChat = [
  { ...rawMessage(700, 4202, { message: 'Yes, 19:00 at the usual place.' }), fromId: hostPeer() },
  { ...rawMessage(700, 4201, { message: 'Is the meetup still on Friday?' }), fromId: readerPeer() },
  groupPosts.get(ROOT)!,
  ...groupBefore,
];
const host = rawUser(1301, { username: 'fixture_host', firstName: 'Host' });
const peerId = (peer: { channelId?: unknown } | undefined) => String(peer?.channelId);
gw.tg.on('messages.GetHistory', req => peerId(req.peer) === '700'
  ? { messages: groupChat.filter(m => (m as unknown as { id: number }).id > (req.minId ?? 0)), chats: [group, channel], users: [reader, host] }
  : { messages: [...posts.values()].filter(m => (m as { id: number }).id > (req.minId ?? 0)), chats: [channel] });
// The chats of the account, by which a model finds a chat by its title.
gw.tg.on('messages.GetDialogs', req => req.folderId === 1
  ? { className: 'messages.Dialogs', dialogs: [], messages: [], chats: [], users: [] }
  : { className: 'messages.Dialogs', chats: [channel, group], users: [],
    dialogs: [{ className: 'Dialog', peer: new Api.PeerChannel({ channelId: bigInt(700) }), topMessage: 4202, unreadCount: 2 },
      { className: 'Dialog', peer: new Api.PeerChannel({ channelId: bigInt(500) }), topMessage: 42, unreadCount: 0 }],
    messages: [groupChat[0], posts.get(42)] });
// A search by kind of message: the price list is the one document of the channel.
gw.tg.on('messages.Search', req => {
  const inGroup = peerId(req.peer) === '700';
  const kept = (inGroup ? groupChat : [...posts.values()]).filter(m => req.filter?.className === 'InputMessagesFilterDocument' ? !inGroup && (m as { id: number }).id === 34
    : String((m as { message?: string }).message ?? '').toLowerCase().includes(String(req.q).toLowerCase()));
  return { className: 'messages.Messages', messages: kept, chats: [inGroup ? group : channel], users: inGroup ? [reader, host] : [] };
});
// A search of the chats of the account by words: the posts of the channel and the messages of the group, newest first.
gw.tg.on('messages.SearchGlobal', req => {
  const q = String(req.q ?? '').toLowerCase();
  const has = (m: unknown) => q !== '' && String((m as { message?: string }).message ?? '').toLowerCase().includes(q);
  const found = [...(req.broadcastsOnly || req.usersOnly ? [] : groupChat.filter(has)), ...(req.groupsOnly || req.usersOnly ? [] : [...posts.values()].filter(has))]
    .sort((a, b) => (b as { date: number }).date - (a as { date: number }).date);
  return { className: 'messages.Messages', messages: found, chats: [channel, group], users: [reader, host] };
});
function fixtureCard(url: string, manual = false, forceSmallMedia = false, forceLargeMedia = false) {
  return new Api.MessageMediaWebPage({manual,forceSmallMedia,forceLargeMedia,webpage:new Api.WebPage({
    id:bigInt(40),hash:0,url,displayUrl:url,hasLargeMedia:true,
  })});
}
gw.tg.on('contacts.ResolveUsername', req => {
  if (req.username === 'fixture_group') return { peer: { channelId: 700n }, chats: [group] };
  if (req.username === 'fixture_reader') return { peer: { className: 'PeerUser', userId: 1300n }, chats: [], users: [reader] };
  if (req.username !== 'fixture_channel') throw new Error('Unknown fixture channel');
  return { peer: { channelId: 500n }, chats: [channel] };
});
gw.tg.on('channels.GetMessages', req => {
  const at = String(req.channel?.channelId);
  const held: Map<number, unknown> = at === '700' ? new Map([...groupBefore.map(m => [(m as unknown as { id: number }).id, m as unknown] as const), ...groupPosts]) : at === '710' ? directPosts : posts;
  // Telegram returns the chats and users the messages name: their authors and where a forward comes from.
  return { chats: at === '700' ? [group, channel] : [at === '710' ? directs : channel], users: [reader, host],
    messages: req.id.filter((item: { id: number }) => held.has(item.id)).map((item: { id: number }) => held.get(item.id)) };
});
gw.tg.on('messages.GetDiscussionMessage', req => {
  if (req.msgId !== DISCUSSED) throw new GatewayError('MESSAGE_NOT_FOUND', 'Telegram answered MSG_ID_INVALID.', { telegramCode: 'MSG_ID_INVALID' });
  return { messages: [groupPosts.get(ROOT)], chats: [group, channel], users: [] };
});
gw.tg.on('channels.GetSendAs', () => ({ className: 'channels.SendAsPeers', chats: [channel], users: [],
  peers: [new Api.SendAsPeer({ peer: new Api.PeerUser({ userId: bigInt(1001) }) }), new Api.SendAsPeer({ peer: new Api.PeerChannel({ channelId: bigInt(500) }) })] }));
gw.tg.on('channels.GetParticipant', () => ({ participant: { className: 'ChannelParticipantCreator' } }));
gw.tg.on('channels.GetFullChannel', req => ({ fullChat: { className: 'ChannelFull', id: BigInt(String(req.channel?.channelId)) },
  chats: String(req.channel?.channelId) === '500' ? [channel, directs] : [String(req.channel?.channelId) === '700' ? group : directs], users: [] }));
const thread = () => ({ className: 'MonoForumDialog', peer: readerPeer(), topMessage: Math.max(...directPosts.keys()), readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 1, unreadReactionsCount: 0 });
gw.tg.on('messages.GetSavedDialogs', () => ({ className: 'messages.SavedDialogs', dialogs: [thread()], messages: [directPosts.get(thread().topMessage)], chats: [directs], users: [reader] }));
gw.tg.on('messages.GetSavedDialogsByID', req => ({ className: 'messages.SavedDialogs',
  dialogs: req.ids.some((peer: { userId?: unknown }) => String(peer.userId) === '1300') ? [thread()] : [], messages: [], chats: [directs], users: [reader] }));
gw.tg.on('messages.GetSavedHistory', () => ({ className: 'messages.Messages', messages: [...directPosts.values()].reverse(), chats: [directs, channel], users: [reader] }));
gw.tg.on('help.GetConfig', () => ({ messageLengthMax: 4096, captionLengthMax: 1024 }));
function automaticFixtureCard(message: string, entities: Api.TypeMessageEntity[] = []) {
  const url = cardUrls({ message, entities })[0] ?? (httpUrl(message) ? message : undefined);
  return url ? fixtureCard(url) : new Api.MessageMediaEmpty();
}
gw.tg.on('messages.GetWebPagePreview', req => ({ media: automaticFixtureCard(req.message, req.entities) }));
/**
 * Blocks of a rich message as Telegram stores them, as the live channel showed: a table cell sent without text comes back with an empty
 * text, and a web address in the form of the URL standard.
 */
function storedBlocks<T>(node: T): T {
  if (Array.isArray(node)) return node.map(storedBlocks) as T;
  if (!node || typeof node !== 'object' || !('className' in node)) return node;
  const copy = Object.create(Object.getPrototypeOf(node)) as Record<string, unknown>;
  for (const [key, value] of Object.entries(node)) copy[key] = key === 'className' ? value : storedBlocks(value);
  if (copy.className === 'PageTableCell' && copy.text === undefined) copy.text = new Api.TextEmpty();
  if ((copy.className === 'TextUrl' || copy.className === 'InlineButtonTypeUrl') && typeof copy.url === 'string' && /^https?:\/\//.test(copy.url)) copy.url = new URL(copy.url).href;
  // A button to a profile comes back naming the user by ID.
  if (copy.className === 'InputInlineButtonTypeUserProfile') return new Api.InlineButtonTypeUserProfile({ userId: (copy.userId as { userId: bigInt.BigInteger }).userId }) as T;
  if (copy.className === 'InputPageBlockMap') {
    const geo = copy.geo as { lat: number; long: number };
    const size = keptMapSize(copy.w as number, copy.h as number);
    return new Api.PageBlockMap({ geo: new Api.GeoPoint({ lat: geo.lat, long: geo.long, accessHash: bigInt(1) }), zoom: copy.zoom as number, w: size.width, h: size.height,
      caption: copy.caption as Api.PageCaption }) as T;
  }
  return copy as T;
}
/**
 * The reply header Telegram stores for a request. A quote comes back only when the answered post holds the quoted words at the place
 * the request names: Telegram refuses any other quote.
 */
function replyHeader(replyTo: { replyToMsgId: number; topMsgId?: number; quoteText?: string; quoteOffset?: number; quoteEntities?: unknown; quoteRich?: unknown[] } | undefined, chat: string): { replyTo?: Record<string, unknown> } {
  if (!replyTo) return {};
  // A quote of a rich message is found in its texts joined by line breaks, whole as Telegram holds it, at the place the request names.
  if (replyTo.quoteRich !== undefined) {
    const texts = chat === '500' && replyTo.replyToMsgId === RICH_POST ? richQuoteText(releaseNotes(true), RICH_POST) : '';
    const words = readQuotePieces(replyTo.quoteRich).map(plainText).join('\n');
    const at = replyTo.quoteOffset ?? 0;
    if (replyTo.quoteText !== undefined || !words || texts.slice(at, at + words.length) !== words) throw new GatewayError('TELEGRAM_ERROR', 'Telegram answered QUOTE_TEXT_INVALID.', { telegramCode: 'QUOTE_TEXT_INVALID' });
    return { replyTo: { className: 'MessageReplyHeader', replyToMsgId: replyTo.replyToMsgId, ...(replyTo.topMsgId ? { replyToTopId: replyTo.topMsgId } : {}), quote: true, quoteRich: replyTo.quoteRich,
      quoteOffset: replyTo.quoteOffset } };
  }
  if (replyTo.quoteText === undefined) return { replyTo: { className: 'MessageReplyHeader', replyToMsgId: replyTo.replyToMsgId, ...(replyTo.topMsgId ? { replyToTopId: replyTo.topMsgId } : {}) } };
  const answered = String((posts.get(replyTo.replyToMsgId) as { message?: string } | undefined)?.message ?? '');
  const at = replyTo.quoteOffset ?? 0;
  if (answered.slice(at, at + replyTo.quoteText.length) !== replyTo.quoteText) throw new GatewayError('TELEGRAM_ERROR', 'Telegram answered QUOTE_TEXT_INVALID.', { telegramCode: 'QUOTE_TEXT_INVALID' });
  return { replyTo: { className: 'MessageReplyHeader', replyToMsgId: replyTo.replyToMsgId, quote: true, quoteText: replyTo.quoteText, quoteOffset: replyTo.quoteOffset, quoteEntities: replyTo.quoteEntities } };
}
/** The draft of the fixture channel for the account, as Telegram returns it in its dialog. */
let fixtureDraft: Api.DraftMessage | undefined;
gw.tg.on('messages.GetPeerDialogs', req => peerId(req.peers?.[0]?.peer) === '700'
  ? { dialogs: [{ className: 'Dialog', peer: new Api.PeerChannel({ channelId: bigInt(700) }), readInboxMaxId: groupRead, topMessage: 4202,
    unreadCount: groupChat.filter(m => (m as unknown as { id: number }).id > groupRead).length }], messages: [], chats: [group], users: [] }
  : { dialogs: [{ className: 'Dialog', peer: new Api.PeerChannel({ channelId: bigInt(500) }), readInboxMaxId: 42, unreadCount: 0, ...(fixtureDraft ? { draft: fixtureDraft } : {}) }],
    messages: [], chats: [channel], users: [] });
gw.tg.on('messages.SaveDraft', req => {
  fixtureDraft = req.message === '' ? undefined : new Api.DraftMessage({ message: req.message, entities: req.entities, noWebpage: req.noWebpage, date: Math.floor(Date.now() / 1000),
    ...(req.replyTo ? { replyTo: new Api.InputReplyToMessage({ replyToMsgId: req.replyTo.replyToMsgId }) } : {}) });
  return true;
});
/**
 * The private chat of the account with the reader, for the scenario of a message effect and of a story sent as a message: what the account
 * sent there, by ID, with the effect Telegram keeps.
 */
const dm = new Map<number, Record<string, unknown>>();
/** A message to the reader, stored as Telegram stores it in the private chat. */
function toReader(req: { message?: string; entities?: unknown; silent?: boolean; effect?: unknown; randomId: unknown; replyTo?: { replyToMsgId?: number } }, media?: unknown) {
  const id = 300 + dm.size;
  const stored = { ...rawMessage(0, id, { out: true, message: req.message ?? '', entities: req.entities, silent: req.silent, ...(media ? { media } : {}),
    ...(req.effect ? { effect: req.effect } : {}), ...(req.replyTo?.replyToMsgId ? { replyTo: { className: 'MessageReplyHeader', replyToMsgId: req.replyTo.replyToMsgId } } : {}) }),
    peerId: readerPeer(), fromId: new Api.PeerUser({ userId: bigInt(1001) }), date: Math.floor(Date.now() / 1000) };
  dm.set(id, stored);
  return { className: 'Updates', updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId }, { className: 'UpdateNewMessage', message: stored }] };
}
const toReaderPeer = (peer: { className?: string; userId?: unknown } | undefined) => peer?.className === 'InputPeerUser' && String(peer.userId) === '1300';
gw.tg.on('messages.GetMessages', req => ({ className: 'messages.Messages', chats: [channel], users: [reader],
  messages: req.id.filter((item: { id: number }) => dm.has(item.id)).map((item: { id: number }) => dm.get(item.id)) }));
/** The effects Telegram listed on 2026-12-09, in part: the free ones, then two that need Premium. */
gw.tg.on('messages.GetAvailableEffects', () => ({ className: 'messages.AvailableEffects', hash: 1839683073, documents: [],
  effects: [['5107584321108051014', '👍'], ['5104858069142078462', '👎'], ['5159385139981059251', '❤'], ['5104841245755180586', '🔥'], ['5046509860389126442', '🎉'], ['5046589136895476101', '💩'],
    ['5170169077011841524', '🥰', true], ['5159385139981059252', '❤', true]].map(([id, emoticon, paid]) => new Api.AvailableEffect({ id: bigInt(id as string), emoticon: emoticon as string,
    premiumRequired: paid === true || undefined, effectStickerId: bigInt(1) })) }));
/** Story 5 of the fixture channel: a photo with a caption, posted an hour before the fixture started and shown for a day. */
const storyPosted = Math.floor(Date.now() / 1000) - 3600;
gw.tg.on('stories.GetStoriesByID', req => ({ className: 'stories.Stories', count: 1, pinnedToTop: [], chats: [channel], users: [],
  stories: String(req.peer?.channelId) === '500' && req.id.includes(5) ? [new Api.StoryItem({ id: 5, date: storyPosted, expireDate: storyPosted + 21 * 3600,
    media: new Api.MessageMediaPhoto({ photo: new Api.Photo({ id: bigInt(7001), accessHash: bigInt(1), fileReference: Buffer.from('fixture'), date: 1, sizes: [], dcId: 1 }) }),
    caption: 'Spring sale: everything 20% off until Sunday', entities: [], public: true } as ConstructorParameters<typeof Api.StoryItem>[0])] : [] }));
/** The scenario of a rest sent after a stop: Telegram refuses this text once, as after too many requests, and takes it afterwards. */
let limited = false;
gw.tg.on('messages.SendMessage', req => {
  if (req.message === 'Changelog follows' && !limited) {
    limited = true;
    throw new GatewayError('FLOOD_WAIT', 'Too many requests.', { telegramCode: 'FLOOD_WAIT_5', retryAfter: 5 });
  }
  if (toReaderPeer(req.peer)) return toReader(req);
  // An answer in the direct messages stands in the thread of its reader and is signed with the channel.
  if (String(req.peer?.channelId) === '710') {
    const id = 9000 + directPosts.size;
    const named = req.replyTo?.monoforumPeerId;
    const stored = { ...rawMessage(710, id, { out: true, message: req.message, entities: req.entities, silent: req.silent,
      ...(req.replyTo?.replyToMsgId ? { replyTo: { className: 'MessageReplyHeader', replyToMsgId: req.replyTo.replyToMsgId } } : {}),
      fromId: named ? new Api.PeerChannel({ channelId: bigInt(500) }) : new Api.PeerUser({ userId: bigInt(1001) }) }),
      savedPeerId: named ? new Api.PeerUser({ userId: bigInt(String(named.userId)) }) : new Api.PeerUser({ userId: bigInt(1001) }),
      // A suggested post keeps its terms, waiting for the other side.
      ...(req.suggestedPost ? { suggestedPost: new Api.SuggestedPost({ price: req.suggestedPost.price, scheduleDate: req.suggestedPost.scheduleDate }) } : {}) };
    directPosts.set(id, stored);
    return { className: 'Updates', updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId }, { className: 'UpdateNewChannelMessage', message: stored }] };
  }
  // In the group the author is the account, or the channel the request names.
  if (String(req.peer?.channelId) === '700') {
    const id = 599 + groupPosts.size;
    const stored = rawMessage(700, id, { out: true, message: req.message, entities: req.entities, silent: req.silent, ...replyHeader(req.replyTo, String(req.peer?.channelId)),
      fromId: req.sendAs ? new Api.PeerChannel({ channelId: bigInt(req.sendAs.channelId) }) : new Api.PeerUser({ userId: bigInt(1001) }) });
    groupPosts.set(id, stored);
    return { className: 'Updates', updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId }, { className: 'UpdateNewChannelMessage', message: stored }] };
  }
  const id = 42 + posts.size + scheduled.size;
  // A rich message comes back with the blocks it was sent with, as Telegram stores them: a cell without text holds an empty text, a map
  // its point and the size Telegram draws it at, and the message carries the photos and documents its blocks name.
  const kept = (inputs: Array<{ id: unknown }> | undefined) => (inputs ?? []).map(input => storedFile(input)).map(media => (media as { photo?: unknown; document?: unknown } | undefined));
  const rich = req.richMessage ? { richMessage: new Api.RichMessage({ rtl: req.richMessage.rtl, blocks: storedBlocks(req.richMessage.blocks),
    photos: kept(req.richMessage.photos).flatMap(media => (media?.photo ? [media.photo as Api.Photo] : [])),
    documents: kept(req.richMessage.documents).flatMap(media => (media?.document ? [media.document as Api.Document] : [])) }) } : {};
  const stored = rawMessage(500, id, { post: true, out: true, message: req.message, entities: req.entities, silent: req.silent, ...rich,
    ...replyHeader(req.replyTo, String(req.peer?.channelId)),
    ...(req.scheduleDate ? { date: req.scheduleDate } : {}), ...(req.scheduleRepeatPeriod ? { scheduleRepeatPeriod: req.scheduleRepeatPeriod } : {}) });
  if (req.scheduleDate) {
    scheduled.set(id, stored);
    return { className: 'Updates', updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId }, { className: 'UpdateNewScheduledMessage', message: stored }] };
  }
  posts.set(id, stored);
  return { className: 'UpdateShortSentMessage', id };
});
/** Parts of files uploaded for structured media sends, by Telegram file ID. */
const uploads = new Map<string, Buffer[]>();
for (const method of ['upload.SaveFilePart', 'upload.SaveBigFilePart']) {
  gw.tg.on(method, req => {
    const parts = uploads.get(String(req.fileId)) ?? [];
    parts[req.filePart] = Buffer.from(req.bytes);
    uploads.set(String(req.fileId), parts);
    return true;
  });
}
/** What Telegram stores for a file uploaded without a message, by the ID it gives it: the files of a poll. */
const held = new Map<string, Api.MessageMediaPhoto | Api.MessageMediaDocument>();
gw.tg.on('messages.UploadMedia', req => {
  const id = bigInt(9000 + held.size);
  const size = Buffer.concat(uploads.get(String(req.media.file?.id)) ?? []).length;
  const kept = req.media.className === 'InputMediaUploadedPhoto'
    ? new Api.MessageMediaPhoto({ photo: new Api.Photo({ id, accessHash: bigInt(1), fileReference: Buffer.from('fixture'), date: 1, dcId: 1,
      sizes: [new Api.PhotoSize({ type: 'm', w: 320, h: 213, size: 4 }), new Api.PhotoSize({ type: 'x', w: 1200, h: 800, size: 4 })] }) })
    : new Api.MessageMediaDocument({ document: new Api.Document({ id, accessHash: bigInt(1), fileReference: Buffer.from('fixture'), date: 1, mimeType: req.media.mimeType, size: bigInt(size), dcId: 1, attributes: req.media.attributes }) });
  held.set(String(id), kept);
  return kept;
});
/** What Telegram stored for a photo or a document a request names by its ID: the cover of a video, the moving part of a Live Photo. */
const storedFile = (input: { id: unknown } | undefined): Api.MessageMediaPhoto | Api.MessageMediaDocument | undefined => (input ? held.get(String(input.id)) : undefined);
/** A stored file as a poll shows it, under the spoiler the request asked for. */
function shownFile(input: { id: { id: unknown }; spoiler?: boolean } | undefined): Api.TypeMessageMedia | undefined {
  const kept = input ? held.get(String(input.id.id)) : undefined;
  if (!kept) return undefined;
  return kept.className === 'MessageMediaPhoto' ? new Api.MessageMediaPhoto({ photo: kept.photo, spoiler: input!.spoiler }) : new Api.MessageMediaDocument({ document: kept.document, spoiler: input!.spoiler });
}
// The poll limits a user account has today; without them the documented defaults of ten answers and ten minutes would apply.
gw.tg.on('help.GetAppConfig', () => ({ className: 'help.AppConfig', hash: 0, config: { className: 'JsonObject', value: [
  ['poll_answers_max', 12], ['poll_close_period_max', 2_628_000], ['poll_countries_max', 12],
].map(([key, value]) => ({ key, value: { className: 'JsonNumber', value } })).concat([{ key: 'rich_message_posting', value: { className: 'JsonString', value: 'premium' } as never }]) } }));
/** The account has Telegram Premium only when the fixture is started with --premium, for the scenarios of a checklist and a rich message. */
const premium = process.argv.includes('--premium');
gw.tg.on('users.GetUsers', () => [{ className: 'User', id: bigInt(1001), premium }]);
gw.tg.on('messages.SendMedia', req => {
  // A story sent to the reader shows the story of its poster; a dice there is rolled.
  if (toReaderPeer(req.peer)) {
    return toReader(req, req.media.className === 'InputMediaStory' ? new Api.MessageMediaStory({ peer: new Api.PeerChannel({ channelId: bigInt(String(req.media.peer.channelId)) }), id: req.media.id })
      : storedSpecial(req.media, Math.floor(Date.now() / 1000)));
  }
  // A checklist, a poll and the other special kinds sent to the group stand there, written by the account.
  if (String(req.peer?.channelId) === '700') {
    const id = 599 + groupPosts.size;
    const stored = rawMessage(700, id, { out: true, message: req.message, silent: req.silent, ...replyHeader(req.replyTo, String(req.peer?.channelId)), fromId: new Api.PeerUser({ userId: bigInt(1001) }),
      media: storedSpecial(req.media, Math.floor(Date.now() / 1000)) });
    groupPosts.set(id, stored);
    return { className: 'Updates', updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId }, { className: 'UpdateNewChannelMessage', message: stored }] };
  }
  const id = 42 + posts.size + scheduled.size;
  const size = Buffer.concat(uploads.get(String(req.media.file?.id)) ?? []).length;
  // A link card is sent through the same method as a file: it comes back as the page, not as a document.
  // A poll, a contact, a location and a dice come back as Telegram stores them.
  const media = storedSpecial(req.media, Math.floor(Date.now() / 1000)) ?? (req.media.className === 'InputMediaWebPage'
    ? new Api.MessageMediaWebPage({ forceLargeMedia: req.media.forceLargeMedia, forceSmallMedia: req.media.forceSmallMedia,
      webpage: new Api.WebPage({ id: bigInt(id), url: req.media.url, displayUrl: req.media.url, hash: 0 }) })
    : req.media.className === 'InputMediaUploadedPhoto'
    // A photo that names a stored video is a Live Photo and keeps that video as its moving part.
    ? new Api.MessageMediaPhoto({ spoiler: req.media.spoiler, photo: new Api.Photo({ id: bigInt(id), accessHash: bigInt(1), fileReference: Buffer.from('fixture'), date: 1, sizes: [], dcId: 1 }),
      ...(req.media.livePhoto && storedFile(req.media.video)?.className === 'MessageMediaDocument' ? { livePhoto: true, video: (storedFile(req.media.video) as Api.MessageMediaDocument).document } : {}) })
    // A video keeps the stored photo it names as its cover, and the second it starts at.
    : new Api.MessageMediaDocument({ spoiler: req.media.spoiler, document: new Api.Document({ id: bigInt(id), accessHash: bigInt(1), fileReference: Buffer.from('fixture'),
      date: 1, mimeType: req.media.mimeType, size: bigInt(size), dcId: 1, attributes: req.media.attributes }),
      ...(storedFile(req.media.videoCover)?.className === 'MessageMediaPhoto' ? { videoCover: (storedFile(req.media.videoCover) as Api.MessageMediaPhoto).photo } : {}), videoTimestamp: req.media.videoTimestamp }));
  if (media.className === 'MessageMediaPoll') {
    // The files of a poll stand where the request attached them; a place or a link is stored as Telegram stores it.
    const shown = (input: { id?: { id: unknown } } | undefined, place: Api.TypeMessageMedia | undefined | null) => (input?.id ? shownFile(input as never) : place ?? undefined);
    (media as { attachedMedia?: Api.TypeMessageMedia }).attachedMedia = shown(req.media.attachedMedia, media.attachedMedia);
    (media.results as { solutionMedia?: Api.TypeMessageMedia }).solutionMedia = shown(req.media.solutionMedia, media.results.solutionMedia);
    media.poll.answers.forEach((answer, index) => { (answer as { media?: Api.TypeMessageMedia }).media = shown(req.media.poll.answers[index].media, (answer as { media?: Api.TypeMessageMedia | null }).media); });
  }
  // A video named long.mp4 is one Telegram still processes: it answers with an entry of the queue, publishes the post a few seconds
  // later and says so on the connection, as it does with sent_messages.
  const named = (req.media.attributes as Array<{ className?: string; fileName?: string }> | undefined)?.find(item => item.className === 'DocumentAttributeFilename')?.fileName;
  if (named === 'long.mp4' && !req.scheduleDate) {
    const fields = { post: true, out: true, message: req.message, entities: req.entities ?? [], silent: req.silent, media, invertMedia: req.invertMedia };
    const entry = rawMessage(500, id, { ...fields, date: Math.floor(Date.now() / 1000) + 3600, videoProcessingPending: true });
    scheduled.set(id, entry);
    setTimeout(() => {
      scheduled.set(id, null);
      const post = 42 + posts.size + scheduled.size;
      posts.set(post, rawMessage(500, post, { ...fields, date: Math.floor(Date.now() / 1000) }));
      gw.queueUpdate('agent', '1001', new Api.UpdateDeleteScheduledMessages({ peer: new Api.PeerChannel({ channelId: bigInt(500) }), messages: [id], sentMessages: [post] }));
    }, Number(process.env.FIXTURE_PROCESSING_MS ?? 4000)).unref();
    return { className: 'Updates', updates: [{ className: 'UpdateMessageID', id, randomId: req.randomId }, { className: 'UpdateNewScheduledMessage', message: entry }] };
  }
  // A live location runs from the moment it is sent.
  posts.set(id, rawMessage(500, id, { post: true, out: true, message: req.message, entities: req.entities ?? [], silent: req.silent, media, invertMedia: req.invertMedia, ...replyHeader(req.replyTo, String(req.peer?.channelId)),
    ...(media.className === 'MessageMediaGeoLive' ? { date: Math.floor(Date.now() / 1000) } : {}) }));
  return { className: 'UpdateShortSentMessage', id };
});
/**
 * An album of the channel, built from the files Telegram stored for it: one group, one message per item. A photo that names a stored
 * video again in the album is a Live Photo; the stored photo alone is sent still.
 */
gw.tg.on('messages.SendMultiMedia', req => {
  if (String(req.peer?.channelId) !== '500' || req.scheduleDate) throw new GatewayError('INVALID_ARGUMENT', 'The fixture takes albums in its channel, unscheduled.');
  const group = bigInt(777000 + posts.size);
  const updates: unknown[] = [];
  for (const single of req.multiMedia as Array<{ media: any; message: string; entities?: unknown[]; randomId: unknown }>) {
    const id = 42 + posts.size + scheduled.size;
    const kept = storedFile(single.media.id);
    const moving = single.media.livePhoto && storedFile(single.media.video)?.className === 'MessageMediaDocument' ? (storedFile(single.media.video) as Api.MessageMediaDocument).document : undefined;
    const media = kept?.className === 'MessageMediaPhoto' ? new Api.MessageMediaPhoto({ photo: kept.photo, spoiler: single.media.spoiler, ...(moving ? { livePhoto: true, video: moving } : {}) })
      : new Api.MessageMediaDocument({ document: (kept as Api.MessageMediaDocument).document, spoiler: single.media.spoiler,
        ...(storedFile(single.media.videoCover)?.className === 'MessageMediaPhoto' ? { videoCover: (storedFile(single.media.videoCover) as Api.MessageMediaPhoto).photo } : {}), videoTimestamp: single.media.videoTimestamp });
    const message = rawMessage(500, id, { post: true, out: true, message: single.message, entities: single.entities ?? [], silent: req.silent, media, groupedId: group,
      ...(single.message !== '' ? { invertMedia: req.invertMedia } : {}), ...replyHeader(req.replyTo, '500') });
    posts.set(id, message);
    updates.push({ className: 'UpdateMessageID', id, randomId: single.randomId }, { className: 'UpdateNewChannelMessage', message });
  }
  return { className: 'Updates', chats: [], users: [], updates };
});
/** The checklist of a message of the group, which Telegram changes in place when items are marked or added. */
const todoIn = (id: number): Api.MessageMediaToDo => {
  const media = groupPosts.get(id)?.media as Api.MessageMediaToDo | undefined;
  if (media?.className !== 'MessageMediaToDo') throw new GatewayError('INVALID_ARGUMENT', 'MESSAGE_ID_INVALID', { telegramCode: 'MESSAGE_ID_INVALID' });
  return media;
};
// An answer to a suggested post: the suggestion is approved or declined, with its terms.
gw.tg.on('messages.ToggleSuggestedPostApproval', req => {
  const held = directPosts.get(req.msgId) as { suggestedPost?: Api.SuggestedPost } | undefined;
  if (String(req.peer?.channelId) !== '710' || !held?.suggestedPost) throw new GatewayError('INVALID_ARGUMENT', 'Telegram answered MESSAGE_ID_INVALID.', { telegramCode: 'MESSAGE_ID_INVALID' });
  held.suggestedPost = new Api.SuggestedPost({ price: held.suggestedPost.price, scheduleDate: held.suggestedPost.scheduleDate ?? req.scheduleDate, ...(req.reject ? { rejected: true } : { accepted: true }) });
  return { className: 'Updates', updates: [], chats: [], users: [] };
});
gw.tg.on('messages.ToggleTodoCompleted', req => {
  const media = todoIn(req.msgId);
  const kept = (media.completions ?? []).filter(c => !req.incompleted.includes(c.id) && !req.completed.includes(c.id));
  media.completions = [...kept, ...req.completed.map((id: number) => new Api.TodoCompletion({ id, completedBy: new Api.PeerUser({ userId: bigInt(1001) }), date: Math.floor(Date.now() / 1000) }))];
  return { className: 'Updates', updates: [], chats: [], users: [] };
});
gw.tg.on('messages.AppendTodoList', req => {
  const media = todoIn(req.msgId);
  media.todo.list.push(...req.list.map((item: Api.TodoItem) => new Api.TodoItem({ id: item.id, title: item.title })));
  return { className: 'Updates', updates: [], chats: [], users: [] };
});
// A forward within the fixture channel: each source post becomes a new post that names its origin, unless it is a copy.
gw.tg.on('channels.GetChannels', req => ({ chats: [String(req.id?.[0]?.channelId) === '700' ? group : String(req.id?.[0]?.channelId) === '710' ? directs : channel], users: [] }));
gw.tg.on('messages.ForwardMessages', req => {
  const updates: unknown[] = [];
  // The posts of one album of the source form one new album.
  const groups = new Map<string, ReturnType<typeof bigInt>>();
  (req.id as number[]).forEach((source, index) => {
    const id = 42 + posts.size + scheduled.size;
    const original = posts.get(source) as unknown as Api.Message;
    const album = original.groupedId ? String(original.groupedId) : null;
    if (album && !groups.has(album)) groups.set(album, bigInt(9000 + id));
    const message = forwardedMessage(original, req,
      { id, peerId: new Api.PeerChannel({ channelId: bigInt(500) }), now: Math.floor(Date.now() / 1000), origin: new Api.PeerChannel({ channelId: bigInt(500) }), groupedId: album ? groups.get(album) : undefined });
    (req.scheduleDate ? scheduled : posts).set(id, message as never);
    updates.push({ className: 'UpdateMessageID', id, randomId: req.randomId[index] }, { className: req.scheduleDate ? 'UpdateNewScheduledMessage' : 'UpdateNewChannelMessage', message });
  });
  return { className: 'Updates', chats: [], users: [], updates };
});
gw.tg.on('messages.EditMessage', req => {
  if (req.scheduleDate && req.id===32) {
    queue.date=req.scheduleDate;
    // As the test channel showed: an entry keeps its repeat when the edit leaves it out or sends 0.
    if (req.scheduleRepeatPeriod) queue.scheduleRepeatPeriod=req.scheduleRepeatPeriod;
    if (req.message!==undefined) queue.message=req.message;
    if (req.entities!==undefined) queue.entities=req.entities;
    return {className:'Updates',updates:[]};
  }
  if (req.media?.className === 'InputMediaTodo') {
    // The author edits a checklist of the group: Telegram keeps the marks of the items that stay.
    const before = todoIn(req.id);
    const edited = storedSpecial(req.media, Math.floor(Date.now() / 1000)) as Api.MessageMediaToDo;
    const kept = new Set(edited.todo.list.map(item => item.id));
    groupPosts.get(req.id)!.media = new Api.MessageMediaToDo({ todo: edited.todo, completions: (before.completions ?? []).filter(done => kept.has(done.id)) });
    groupPosts.get(req.id)!.editDate = Math.floor(Date.now() / 1000);
    return { className: 'Updates', updates: [], chats: [], users: [] };
  }
  if (req.media?.className === 'InputMediaGeoLive') {
    // A live location of the channel, as the test channel showed: unsent settings are kept, an unsent accuracy is cleared, a stop ends it now.
    const post = posts.get(req.id)!;
    const was = post.media as Api.MessageMediaGeoLive;
    const now = Math.floor(Date.now() / 1000);
    const point = req.media.geoPoint as Api.InputGeoPoint;
    post.editDate = now;
    post.media = new Api.MessageMediaGeoLive({ geo: new Api.GeoPoint({ lat: point.lat, long: point.long, accessHash: bigInt(1), accuracyRadius: point.accuracyRadius }),
      heading: req.media.stopped ? was.heading : req.media.heading ?? was.heading,
      proximityNotificationRadius: req.media.stopped ? was.proximityNotificationRadius : req.media.proximityNotificationRadius === 0 ? undefined : req.media.proximityNotificationRadius ?? was.proximityNotificationRadius,
      period: req.media.stopped ? now - (post.date as number) : req.media.period ?? was.period });
    return { className: 'Updates', updates: [] };
  }
  if (String(req.peer?.channelId) === '700') {
    // A message of the account in the group: its text and formatting change.
    const own = groupBefore.find(m => (m as unknown as { id: number }).id === req.id) as Record<string, unknown> | undefined;
    if (!own) throw new Error('Unknown fixture group message');
    Object.assign(own, { message: req.message, entities: req.entities ?? [], editDate: Math.floor(Date.now() / 1000) });
    return { className: 'Updates', updates: [] };
  }
  if (req.media?.className==='InputMediaPoll' && req.id===33) {
    const original=posts.get(33)!.media as Api.MessageMediaPoll;
    posts.get(33)!.media=new Api.MessageMediaPoll({...original,poll:new Api.Poll({...poll,closed:true})});
    return {className:'Updates',updates:[]};
  }
  const post = posts.get(req.id);
  if (!post) throw new Error('Unknown fixture post');
  if (req.media?.className === 'InputMediaPhoto') {
    // A photo uploaded for the edit is stored as Telegram returned it from the upload; another is a photo of the fixture.
    const uploaded = held.get(String(req.media.id.id));
    post.media = uploaded?.className === 'MessageMediaPhoto' ? new Api.MessageMediaPhoto({ photo: uploaded.photo, spoiler: !!req.media.spoiler })
      : fixturePhoto(req.media.id.id.toJSNumber(),!!req.media.spoiler);
    return {className:'Updates',updates:[]};
  }
  post.message = req.message;
  post.entities = req.entities;
  if (req.noWebpage) post.media = undefined;
  else if (req.media?.className === 'InputMediaWebPage') {
    post.media = fixtureCard(req.media.url, true, req.media.forceSmallMedia, req.media.forceLargeMedia);
  } else post.media = automaticFixtureCard(req.message, req.entities);
  post.invertMedia = !!req.invertMedia;
  return { className: 'Updates', updates: [] };
});
// The group read, a vote in its poll, and a message of the account deleted from it.
gw.tg.on('channels.ReadHistory', req => {
  if (peerId(req.channel) === '700') groupRead = Math.max(groupRead, req.maxId);
  return true;
});
gw.tg.on('messages.SendVote', req => {
  const media = (groupBefore[0] as unknown as { media: Api.MessageMediaPoll }).media;
  const picked = new Set((req.options as Buffer[]).map(option => option.toString('hex')));
  for (const result of media.results.results ?? []) {
    const chosen = picked.has(Buffer.from(result.option).toString('hex'));
    if (result.chosen && !chosen) result.voters = (result.voters ?? 0) - 1;
    if (!result.chosen && chosen) result.voters = (result.voters ?? 0) + 1;
    result.chosen = chosen;
  }
  return { className: 'Updates', updates: [], chats: [], users: [] };
});
// A reaction is taken; the fixture keeps none.
gw.tg.on('messages.SendReaction', () => ({ className: 'Updates', updates: [], users: [], chats: [], date: 0, seq: 0 }));
gw.tg.on('channels.DeleteMessages', req => {
  for (const list of [groupBefore, groupChat]) {
    for (const id of req.id as number[]) {
      const at = list.findIndex(m => (m as unknown as { id: number }).id === id);
      if (peerId(req.channel) === '700' && at >= 0) list.splice(at, 1);
    }
  }
  return { className: 'messages.AffectedMessages', pts: 1, ptsCount: req.id.length };
});
// Downloads return a few bytes of a JPEG for any photo, preview or file.
gw.tg.client = { downloadMedia: async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]) } as never;
const options = { services: gw.services, toolsets: ['core', 'write'], log: gw.services.runtime.log, version: 'fixture' };
if (process.argv[2] === '--http-config') {
  // Two CLI invocations can share the synthetic approval store. Never load real gateway state.
  const server = await startHttpServer({ ...options, host: '127.0.0.1', port: 0 });
  const config = { mcpServers: { fixture: { type: 'http', url: `http://127.0.0.1:${server.port}/mcp`,
    headers: { Authorization: 'Bearer ' + gw.tokens.user_a } } } };
  writeFileSync(process.argv[3], JSON.stringify(config), { flag: 'wx', mode: 0o600 });
  process.once('SIGTERM', async () => { await server.close(); gw.cleanup(); });
} else {
  const { server } = createMcpServer({ ...options, principal: gw.services.access.principalOf('user_a') });
  server.server.onclose = () => gw.cleanup();
  await server.connect(new StdioServerTransport());
}
