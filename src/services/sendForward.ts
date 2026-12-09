/**
 * Messages that exist in one chat, sent on to another as forwards that show their origin or as copies
 * without it. The gateway writes nothing of its own here. It shows the owner every source message in
 * full, proves at confirmation that each is still what was shown, and compares what arrives with it.
 * A copy is Telegram's own forward without the origin line: content the source protects is never
 * read out and sent again as a new message.
 */
import type { Api } from 'teleproto';
import { sha256Hex } from '../core/crypto.js';
import { hidingCharacters } from '../policy/envelope.js';
import { normalizeButtons } from './buttons.js';
import { describeEntity, isAutomatic, type Span } from './postEntities.js';
import { renderHtml } from './sendMarkup.js';
import { shownEditDate } from './editDate.js';
import { canonicalJson, type ForwardItem, type ForwardPlan } from './sendPayload.js';

type Entity = { className?: string; offset?: number; length?: number; url?: unknown; userId?: unknown; documentId?: unknown; language?: unknown; collapsed?: unknown; date?: unknown };
type Text = { text?: string | null } | null | undefined;
type Peer = { className?: string; userId?: unknown; chatId?: unknown; channelId?: unknown } | null | undefined;
type Media = {
  className?: string; ttlSeconds?: unknown; spoiler?: unknown; attachedMedia?: unknown;
  /** A Live Photo and the video that moves it; the cover of a video and the second it starts at. */
  livePhoto?: unknown; video?: { id?: unknown; size?: unknown } | null | boolean; videoCover?: { id?: unknown } | null; videoTimestamp?: number | null;
  photo?: { id?: unknown } | null;
  document?: { id?: unknown; mimeType?: string; size?: unknown; attributes?: Array<{ className?: string; roundMessage?: unknown; voice?: unknown; fileName?: string }> } | null;
  poll?: { id?: unknown; quiz?: unknown; closed?: unknown; publicVoters?: unknown; multipleChoice?: unknown; question?: Text; answers?: Array<{ text?: Text; media?: unknown }> } | null;
  results?: { solution?: string | null; solutionEntities?: Entity[] | null; solutionMedia?: unknown } | null;
  webpage?: { className?: string; url?: string } | null;
  phoneNumber?: string; firstName?: string; lastName?: string; vcard?: string;
  geo?: { lat?: number; long?: number } | null; title?: string; address?: string; period?: number;
  emoticon?: string; value?: number;
} | null | undefined;
/** A message of the source or of the destination, as far as a forward looks at it. */
export interface ForwardedMessage {
  className?: string;
  id: number;
  date: number;
  editDate?: number | null;
  editHide?: boolean | null;
  message?: string | null;
  entities?: Entity[] | null;
  media?: Media;
  groupedId?: { toString(): string } | null;
  noforwards?: boolean | null;
  post?: boolean | null;
  out?: boolean | null;
  fromId?: Peer;
  postAuthor?: string | null;
  viaBotId?: unknown;
  fwdFrom?: { fromId?: Peer; fromName?: string | null; postAuthor?: string | null } | null;
  replyTo?: { className?: string; replyToMsgId?: number | null } | null;
  replyMarkup?: unknown;
  richMessage?: unknown;
}

/** A source message as the owner sees it: what the gateway states about it, on one line, and its own text in full. */
export interface SourceView { facts: string; text: string }
export interface SourceMessage {
  item: ForwardItem;
  view: SourceView;
  /** The text as it is written, for the notes about characters that do not show. */
  raw: string;
  /** A poll that shows who voted: a channel takes none. */
  publicPoll: boolean;
}

/** Longest line the gateway writes about one message, in bytes. A message that needs more cannot be shown and is not forwarded. */
const FACTS_BYTES = 4096;

/**
 * Characters that break a line, reorder it or do not show. In a value the gateway quotes they are written as
 * their code, so a name or a link target cannot be dressed up as another one.
 */
const DISGUISING = new Set([0x7f, 0x85, 0xad, 0x61c, 0x115f, 0x1160, 0x180e, 0x200b, 0x200c, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e,
  0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x2066, 0x2067, 0x2068, 0x2069, 0x3164, 0xfeff, 0xffa0]);
const disguises = (code: number): boolean => DISGUISING.has(code) || (code >= 0x80 && code <= 0x9f);
/** Line separators that the note about invisible characters does not name. */
const SEPARATORS = new Set([0x85, 0x2028, 0x2029]);

/** The line separators of a text by code and count, or null. A text of the source keeps them; the owner is told. */
export function breakingCharacters(text: string): string | null {
  const counts = new Map<string, number>();
  for (const character of text) {
    const code = character.codePointAt(0)!;
    if (SEPARATORS.has(code) && hidingCharacters(character).length === 0) { const name = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`; counts.set(name, (counts.get(name) ?? 0) + 1); }
  }
  return counts.size ? [...counts].map(([name, count]) => `${name} x${count}`).join(', ') : null;
}

/** A value of the source on a line the gateway writes: quoted, so that it can neither end the line nor change how it reads. */
export function quote(value: string | null | undefined): string {
  return [...JSON.stringify(value ?? '')].map(character => {
    const code = character.codePointAt(0)!;
    return disguises(code) ? `(U+${code.toString(16).toUpperCase().padStart(4, '0')})` : character;
  }).join('');
}

/** Digest of the formatting of a text: every range with its kind, place and target. Order does not matter. */
export function formatting(entities: Entity[] | null | undefined): string {
  const ranges = (entities ?? []).map(entity => [entity.className ?? '', entity.offset ?? 0, entity.length ?? 0,
    String(entity.url ?? entity.userId ?? entity.documentId ?? entity.language ?? entity.date ?? ''), entity.collapsed === true].join(':'));
  return sha256Hex(canonicalJson(ranges.sort()));
}

interface Attachment {
  /** What is attached, in a word, or null for a text message. A link card belongs to its text. */
  word: string | null;
  /** What identifies the attachment in a delivered message: the stored file, or the content of a poll, a contact or a place. */
  identity: string;
  /** What the owner is told about it. */
  facts: string[];
}

const place = (geo: { lat?: number; long?: number } | null | undefined): string => `${(geo?.lat ?? 0).toFixed(6)}, ${(geo?.long ?? 0).toFixed(6)}`;

/** The attachment of a message, or what it holds that this build cannot show for approval. */
export function attachmentOf(media: Media): Attachment | { unshown: string } {
  switch (media?.className) {
    case undefined: case 'MessageMediaEmpty': return { word: null, identity: '', facts: [] };
    // The card is made of a link in the text and may still be loading in the new message: it is shown, not compared.
    case 'MessageMediaWebPage': return { word: null, identity: '', facts: media.webpage?.url ? [`link card ${quote(media.webpage.url)}`] : [] };
    case 'MessageMediaPhoto': {
      // A Live Photo is a photo with a video that moves it: the video is content of its own, named and compared like the photo.
      const moving = media.livePhoto === true && media.video !== null && typeof media.video === 'object' ? media.video : null;
      return { word: moving ? 'Live Photo' : 'photo', identity: `photo:${String(media.photo?.id ?? '')}${moving ? `+motion:${String(moving.id ?? '')}` : ''}`,
        facts: [...(moving ? [`moving by a video of ${String(moving.size ?? 0)} bytes`] : []), ...(media.spoiler === true ? ['under a spoiler'] : [])] };
    }
    case 'MessageMediaDocument': {
      const attributes = media.document?.attributes ?? [];
      const has = (name: string) => attributes.find(attribute => attribute.className === name);
      const word = has('DocumentAttributeSticker') ? 'sticker'
        : has('DocumentAttributeVideo') ? (has('DocumentAttributeAnimated') ? 'animation' : has('DocumentAttributeVideo')!.roundMessage === true ? 'video note' : 'video')
          : has('DocumentAttributeAnimated') ? 'animation' : has('DocumentAttributeAudio') ? (has('DocumentAttributeAudio')!.voice === true ? 'voice message' : 'audio') : 'file';
      const name = has('DocumentAttributeFilename')?.fileName;
      // The cover of a video and the second it starts at belong to what the message shows: both are named and compared.
      const cover = media.videoCover ? `+cover:${String(media.videoCover.id ?? '')}` : '';
      const start = media.videoTimestamp ? `+start:${media.videoTimestamp}` : '';
      return { word, identity: `document:${String(media.document?.id ?? '')}${cover}${start}`,
        facts: [...(name ? [`named ${quote(name)}`] : []), `type ${quote(media.document?.mimeType ?? '')}`, `${String(media.document?.size ?? 0)} bytes`,
          ...(cover ? ['with a cover picture of its own'] : []), ...(start ? [`starts to play at second ${media.videoTimestamp}`] : []), ...(media.spoiler === true ? ['under a spoiler'] : [])] };
    }
    case 'MessageMediaPoll': {
      const poll = media.poll;
      const answers = (poll?.answers ?? []).map(answer => answer.text?.text ?? '');
      if (media.attachedMedia || media.results?.solutionMedia || (poll?.answers ?? []).some(answer => answer.media)) return { unshown: 'a poll with files, places or links attached to it' };
      const links = (media.results?.solutionEntities ?? []).flatMap(entity => (typeof entity.url === 'string' ? [quote(entity.url)] : []));
      return {
        word: poll?.quiz === true ? 'quiz' : 'poll',
        // A copy of a poll is a poll of its own: what it asks identifies it, not the number Telegram gave it.
        identity: `poll:${canonicalJson([poll?.question?.text ?? '', answers, poll?.quiz === true])}`,
        facts: [`question ${quote(poll?.question?.text)}`, `answers ${answers.map(quote).join(', ')}`,
          ...(poll?.multipleChoice === true ? ['several answers per voter'] : []), ...(poll?.publicVoters === true ? ['votes are public'] : []), ...(poll?.closed === true ? ['closed'] : []),
          ...(media.results?.solution ? [`explanation ${quote(media.results.solution)}${links.length ? ` with links to ${links.join(', ')}` : ''}`] : [])],
      };
    }
    case 'MessageMediaContact': {
      const fields = [media.firstName ?? '', media.lastName ?? '', media.phoneNumber ?? '', media.vcard ?? ''];
      return { word: 'contact', identity: `contact:${canonicalJson(fields)}`,
        facts: [`first name ${quote(fields[0])}`, `last name ${quote(fields[1])}`, `phone ${quote(fields[2])}`, ...(fields[3] ? [`vCard ${quote(fields[3])}`] : [])] };
    }
    case 'MessageMediaGeo': return { word: 'location', identity: `geo:${place(media.geo)}`, facts: [`at ${place(media.geo)}`] };
    case 'MessageMediaVenue': return { word: 'venue', identity: `venue:${canonicalJson([place(media.geo), media.title ?? '', media.address ?? ''])}`,
      facts: [quote(media.title), quote(media.address), `at ${place(media.geo)}`] };
    // A live location may arrive as the point it showed last.
    case 'MessageMediaGeoLive': return { word: 'live location', identity: `geo:${place(media.geo)}`, facts: [`at ${place(media.geo)}`, `live for ${media.period ?? 0} seconds from when it was sent`] };
    // A copy of a dice may be rolled anew.
    case 'MessageMediaDice': return { word: 'dice', identity: `dice:${media.emoticon ?? ''}`, facts: [`${quote(media.emoticon)} showing ${media.value ?? 0}`] };
    default: return { unshown: `content of the kind "${(media!.className ?? '').replace(/^MessageMedia/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()}"` };
  }
}

export const peerName = (peer: Peer): string | null => (peer?.channelId !== undefined ? `channel ${String(peer.channelId)}` : peer?.chatId !== undefined ? `group ${String(peer.chatId)}`
  : peer?.userId !== undefined ? `user ${String(peer.userId)}` : null);

/** Who wrote a message, which is whom the origin line of its forward names. A post of a channel is the channel's. */
function author(message: ForwardedMessage): string[] {
  const via = message.viaBotId !== undefined && message.viaBotId !== null ? [`sent through bot ${String(message.viaBotId)}`] : [];
  if (message.post === true) return [...(message.postAuthor ? [`signed ${quote(message.postAuthor)}`] : []), ...via];
  if (message.out === true) return ['written by the account itself', ...via];
  const from = peerName(message.fromId);
  return [from === null ? 'written by the other side of the chat' : from.startsWith('user') ? `written by ${from}` : `written in the name of ${from}`, ...(message.postAuthor ? [`signed ${quote(message.postAuthor)}`] : []), ...via];
}

/** Who a forwarded message names as its origin when the source message is itself a forward. */
export function firstSender(header: NonNullable<ForwardedMessage['fwdFrom']>): string {
  return [peerName(header.fromId) ?? (header.fromName ? `a sender shown as ${quote(header.fromName)}` : 'a hidden sender'), ...(header.postAuthor ? [`signed ${quote(header.postAuthor)}`] : [])].join(', ');
}

/** Ranges a stranger wrote can be shown as tags when they lie inside the text, sit properly inside each other and name nothing that disguises a line. */
export function showable(spans: Span[], units: number): boolean {
  const ends: number[] = [];
  for (const span of [...spans].sort((a, b) => a.offset - b.offset || b.length - a.length)) {
    const end = span.offset + span.length;
    if (span.length <= 0 || end > units) return false;
    while (ends.length && ends[ends.length - 1]! <= span.offset) ends.pop();
    if (ends.length && end > ends[ends.length - 1]!) return false;
    ends.push(end);
    for (const value of [span.url, span.language]) {
      if (value !== undefined && [...value].some(character => { const code = character.codePointAt(0)!; return code < 0x20 || disguises(code); })) return false;
    }
  }
  return true;
}

/**
 * A message of the source as an item of the plan and as it is shown to the owner, or the reason it cannot
 * be forwarded or copied. A copy that drops captions carries the attachment without its text. `listed`
 * are the IDs of the request in the order of the source chat; `where` is the public address of the
 * message, when it has one.
 */
export function sourceMessage(message: ForwardedMessage | undefined, id: number, plan: Pick<ForwardPlan, 'copy' | 'drop_captions'>, listed: number[],
  utc: (unix: number) => string, where: string | null): SourceMessage | string {
  if (!message || message.className === 'MessageEmpty') return `Message ${id} was not found in the source chat: it was deleted or the ID is wrong.`;
  if (message.className !== 'Message') return `Message ${id} of the source chat is a service note (someone joined, a pin, a call): it cannot be forwarded.`;
  if (message.noforwards === true) return `Message ${id} of the source chat has protected content: Telegram lets it be neither forwarded nor copied.`;
  if (message.media?.ttlSeconds) return `Message ${id} of the source chat is a self-destructing photo or video: it cannot be forwarded.`;
  // What arrives is compared with what was approved, and this build compares the text of a message, not the blocks of a rich one.
  if (message.richMessage !== undefined && message.richMessage !== null) {
    return `Message ${id} of the source chat is a rich message, which this build does not forward. tg_get_message shows it in the Markdown that tg_send "kind":"rich" sends.`;
  }
  const attached = attachmentOf(message.media);
  if ('unshown' in attached) return `Message ${id} of the source chat holds ${attached.unshown}, which this build cannot show for approval, so it does not forward it.`;
  const raw = message.message ?? '';
  const dropped = plan.drop_captions && attached.word !== null;
  const spans: Span[] = [];
  let unknown = 0;
  for (const entity of message.entities ?? []) {
    try { const span = describeEntity(entity as Api.TypeMessageEntity); if (!isAutomatic(span.type)) spans.push(span); } catch { unknown++; }
  }
  const tags = showable(spans, raw.length);
  const length = [...raw].length;
  const what = attached.word ? 'caption' : 'text';
  const buttons = normalizeButtons(message.replyMarkup).flat().map(button => `${quote(button.text)}${button.url ? ` to ${quote(button.url)}` : ''} (${button.kind})`);
  // Ranges that cannot be shown as tags are counted, and the targets of their links are listed with the words they hide behind.
  const links = tags ? [] : spans.flatMap(span => (span.url === undefined ? [] : [`${quote(raw.slice(span.offset, span.offset + span.length))} to ${quote(span.url)}`]));
  const answered = message.replyTo?.replyToMsgId;
  const reply = typeof answered === 'number' && answered !== id ? listed.indexOf(answered) : -1;
  // What the gateway states about the message. The public address is left out of the digest: it changes when the chat takes another name.
  const stated = [
    `${utc(message.date)} UTC`, attached.word ?? 'text', ...attached.facts, ...author(message),
    ...(message.groupedId ? ['part of an album'] : []),
    ...(message.fwdFrom ? [`itself a forward, first sent by ${firstSender(message.fwdFrom)}${plan.copy ? '' : ': the origin line names that sender'}`] : []),
    ...(reply >= 0 ? [`an answer to message ${answered} of this request`] : []),
    ...(buttons.length ? [`buttons of the source, which Telegram may leave out of a forward: ${buttons.join(', ')}`] : []),
    dropped ? (length ? `its caption of ${length} characters is dropped` : `no ${what}`)
      : length === 0 ? `no ${what}`
        : `${what} of ${length} characters, ${spans.length === 0 ? 'no formatting' : tags ? `${spans.length} formatted ranges shown as HTML tags`
          : `${spans.length} formatted ranges that overlap or reach beyond the text, not shown as tags${links.length ? `, with hidden links ${links.join(', ')}` : ''}`}`
          + `${unknown ? `, ${unknown} more of a kind this build cannot show` : ''}`,
  ].join(', ');
  const facts = `message ${id}${where ? ` ${where}` : ''}, ${stated}`;
  const size = Buffer.byteLength(facts);
  if (size > FACTS_BYTES) return `Message ${id} of the source chat carries names or fields too long to show on one line of the preview (${size} bytes), so this build does not forward it.`;
  const album = message.groupedId ? message.groupedId.toString() : null;
  const item: ForwardItem = {
    id,
    // Everything the owner is shown stands in the digest, with the last edit a person made: a source that changed in any of it is not the approved one.
    sha256: sha256Hex(canonicalJson({ id, stated, text: raw, formatting: formatting(message.entities), attachment: attached.identity, album, edited: shownEditDate(message) })),
    text_sha256: sha256Hex(dropped ? '' : raw), formatting: formatting(dropped ? [] : message.entities), attachment: attached.identity, album, reply: reply >= 0 ? reply : null,
  };
  return { item, raw: dropped ? '' : raw, publicPoll: message.media?.poll?.publicVoters === true,
    view: { facts, text: dropped || raw === '' ? '' : spans.length && tags ? renderHtml(raw, spans) : raw } };
}

/** The line of the preview that says what a forward does. */
export function describeForward(plan: ForwardPlan, source: string): string {
  const count = plan.items.length;
  const albums = new Set(plan.items.flatMap(item => (item.album ? [item.album] : []))).size;
  return `Forward: ${count} ${count === 1 ? 'message' : 'messages'} of ${source}, ${plan.copy ? `as ${count === 1 ? 'a copy' : 'copies'} without the line that names the origin`
    : `shown with the line that names the origin, which is the author of ${count === 1 ? 'the message' : 'each message'} as stated below, or the channel for a post of a channel`}`
    + `${plan.drop_captions ? ', captions of attachments dropped' : ''}. ${count === 1 ? 'It arrives' : 'They arrive in the order of the source chat,'} as ${count === 1 ? 'a message' : 'messages'} of ${count === 1 ? 'its' : 'their'} own`
    + `${albums ? `; ${albums === 1 ? 'the album stays an album' : `the ${albums} albums stay albums`}` : ''}.`;
}

/** Names of fields in which a delivered message differs from the source message it was made of. */
export function forwardDifferences(plan: ForwardPlan, item: ForwardItem, delivered: ForwardedMessage): string[] {
  const diff: string[] = [];
  if (sha256Hex(delivered.message ?? '') !== item.text_sha256) diff.push('text');
  else if (formatting(delivered.entities) !== item.formatting) diff.push('formatting');
  // The same stored file, or the same poll, contact or place, not merely something of the same kind.
  const attached = attachmentOf(delivered.media);
  if (('unshown' in attached ? 'unshown' : attached.identity) !== item.attachment) diff.push('attachment');
  // A forward names its origin; a copy does not.
  if ((delivered.fwdFrom !== undefined && delivered.fwdFrom !== null) === plan.copy) diff.push('origin');
  return diff;
}

/** What a refusal of Telegram means for a forward, where its code alone would not tell. */
const HINTS: Record<string, string> = {
  CHAT_FORWARDS_RESTRICTED: 'The source chat protects its content: Telegram lets its messages be neither forwarded nor copied.',
  MESSAGE_ID_INVALID: 'A source message no longer exists or cannot be forwarded.',
  MESSAGE_IDS_EMPTY: 'None of the source messages can be forwarded.',
  MEDIA_EMPTY: 'A source message holds an attachment that cannot be forwarded.',
  GROUPED_MEDIA_INVALID: 'Telegram does not accept this album as it was listed. List all messages of the album.',
  QUIZ_ANSWER_MISSING: 'A quiz can be sent as a copy only after the account has answered it. Forward it with its origin, or answer it first.',
  SCHEDULE_TOO_MUCH: 'The schedule queue of the destination is full.',
  SLOWMODE_MULTI_MSGS_DISABLED: 'The destination is in slow mode and takes one message at a time. Forward one message per request.',
  BROADCAST_PUBLIC_VOTERS_FORBIDDEN: 'A poll with public voters cannot be sent to a channel.',
};

export function forwardHint(telegramCode: string | undefined): string | undefined {
  if (!telegramCode) return undefined;
  if (/^CHAT_SEND_[A-Z_]+_FORBIDDEN$/.test(telegramCode)) return 'The destination does not let the account send this kind of content.';
  return HINTS[telegramCode];
}

/** A story as a message shows it: its caption as the preview shows it, what the gateway states about the rest, and the digest of its formatting. */
export interface StoryContent {
  /** The caption with its formatting as HTML tags, or as it is written when its ranges cannot be shown as tags. */
  shown: string;
  /** What the gateway states about the story besides its media and dates: its audience, origin, tappable areas, music and caption. */
  facts: string[];
  /** Digest of the formatting of the caption, with the target of every link and mention. */
  formatting: string;
}

type Area = { className?: string; url?: string; channelId?: unknown; msgId?: number; title?: string; address?: string | { street?: string } | null; geo?: { lat?: number; long?: number } | null;
  reaction?: { className?: string; emoticon?: string; documentId?: unknown } | null; emoji?: string; temperatureC?: number; slug?: string };
type Story = { caption?: string; entities?: Entity[]; public?: boolean; closeFriends?: boolean; contacts?: boolean; selectedContacts?: boolean;
  fwdFrom?: { from?: Peer; fromName?: string; storyId?: number; modified?: boolean } | null; mediaAreas?: Area[]; music?: unknown };

/** A tappable area a poster put on a story, as the owner is told about it. */
function area(item: Area): string {
  switch (item.className) {
    case 'MediaAreaUrl': return `a tappable link to ${quote(item.url)}`;
    case 'MediaAreaChannelPost': return `a tappable post, message ${item.msgId} of channel ${String(item.channelId)}`;
    case 'MediaAreaVenue': return `a tappable place ${quote(item.title)}${typeof item.address === 'string' && item.address ? `, ${quote(item.address)}` : ''}`;
    case 'MediaAreaGeoPoint': return `a tappable location ${place(item.geo)}`;
    case 'MediaAreaSuggestedReaction': return `a reaction button ${item.reaction?.className === 'ReactionEmoji' ? quote(item.reaction.emoticon) : 'with a custom emoji'}`;
    case 'MediaAreaWeather': return `the weather ${quote(item.emoji)} ${item.temperatureC ?? ''} °C`;
    case 'MediaAreaStarGift': return `a gift ${quote(item.slug)}`;
    default: return 'a tappable area of a kind this build cannot show';
  }
}

/** Who sees a story: its poster chooses, and a recipient outside that audience cannot open it. */
function audience(story: Story): string {
  const only = (who: string): string => `its poster shows it to ${who} only: a recipient outside them cannot open it`;
  return story.public === true ? 'shown to everyone' : story.closeFriends === true ? only('close friends') : story.contacts === true ? only('contacts')
    : story.selectedContacts === true ? only('people the poster selected') : 'its audience is not named by Telegram: a recipient outside it cannot open it';
}

/** What a message that shows a story carries, as the gateway states it. A poster writes all of it: names and targets are quoted. */
export function storyContent(story: Story): StoryContent {
  const raw = story.caption ?? '';
  const spans: Span[] = [];
  let unknown = 0;
  for (const entity of story.entities ?? []) {
    try { const span = describeEntity(entity as Api.TypeMessageEntity); if (!isAutomatic(span.type)) spans.push(span); } catch { unknown++; }
  }
  const tags = showable(spans, raw.length);
  // Ranges that cannot be shown as tags are counted, and the targets of their links are listed with the words they hide behind.
  const links = tags ? [] : spans.flatMap(span => (span.url === undefined ? [] : [`${quote(raw.slice(span.offset, span.offset + span.length))} to ${quote(span.url)}`]));
  const origin = story.fwdFrom;
  const facts = [
    audience(story),
    ...(origin ? [`a repost of ${origin.storyId !== undefined ? `story ${origin.storyId}` : 'a story'} first posted by ${peerName(origin.from)
      ?? (origin.fromName ? `a poster shown as ${quote(origin.fromName)}` : 'a hidden poster')}${origin.modified ? ', changed by whoever reposted it' : ''}`] : []),
    ...(story.mediaAreas ?? []).map(area),
    ...(story.music ? ['music its poster added'] : []),
    raw === '' ? 'no caption' : `caption of ${[...raw].length} characters, ${spans.length === 0 ? 'no formatting' : tags ? `${spans.length} formatted ranges shown as HTML tags`
      : `${spans.length} formatted ranges that overlap or reach beyond the text, not shown as tags${links.length ? `, with hidden links ${links.join(', ')}` : ''}`}`
      + `${unknown ? `, ${unknown} more of a kind this build cannot show` : ''}`,
  ];
  return { shown: spans.length && tags ? renderHtml(raw, spans) : raw, facts, formatting: formatting(story.entities) };
}
