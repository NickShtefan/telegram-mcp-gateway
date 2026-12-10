/**
 * Common message representation for all tools. Parse teleproto objects by
 * `className`, allowing plain objects in tests.
 */
import { parsePeerKey } from '../core/chatId.js';
import type { AccountIdentity } from '../core/clientPool.js';
import { peerKeyOfPeer } from '../core/entities.js';
import { normalizeReactions, type ReactionCount } from '../core/reactions.js';
import { normalizeButtons, type ButtonDto } from './buttons.js';
import { shownEditDate } from './editDate.js';
import { renderRich } from './richMarkdown.js';
import { messageLink } from './links.js';
import { canonicalText, plainText, readRich, readText, richFiles, type Block } from './richMessage.js';

export type AuthorKind = 'user' | 'channel' | 'chat' | 'anonymous';

export interface AuthorDto {
  kind: AuthorKind;
  peerKey: string | null;
  name: string | null;
  username: string | null;
  bot: boolean;
}

export type MediaKind =
  | 'photo'
  | 'video'
  | 'gif'
  | 'voice'
  | 'audio'
  | 'sticker'
  | 'document'
  | 'webpage'
  | 'poll'
  | 'checklist'
  | 'geo'
  | 'contact'
  | 'dice'
  | 'story'
  | 'paid'
  | 'other';

export interface MediaDto {
  kind: MediaKind;
  mime?: string;
  fileName?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  durationSec?: number;
  /** Link preview destination and page title. */
  url?: string;
  title?: string;
  /** Whether tg_get_media can download this media. */
  downloadable: boolean;
  /** The checklist of a message that holds one. */
  checklist?: ChecklistDto;
  poll?: PollDto;
  contact?: ContactDto;
  /** A location, a venue or a live location. */
  place?: PlaceDto;
  dice?: DiceDto;
  /** The story a message shows: its poster and its ID there. */
  story?: { peerKey: string; id: number };
  /**
   * A paid post: the Stars a reader pays to open its files, what each file is, and whether Telegram shows them to this account
   * (bought, or its own post) or only as a blurred preview.
   */
  paid?: { stars: number; items: MediaKind[]; open: boolean };
}

/**
 * One answer of a poll. `voters` is known only when Telegram returned the votes of each answer; `chosen` (this account voted for it)
 * and `correct` (the key of a quiz) may be known without them.
 */
export interface PollAnswerDto {
  text: string;
  voters: number | null;
  chosen: boolean;
  correct: boolean;
  /** The bytes Telegram names the answer by, in hex: a reply about an answer names it so. */
  option: string;
}
export interface PollDto {
  question: string;
  /** In the order Telegram shows them; their places from 1 name them. */
  answers: PollAnswerDto[];
  quiz: boolean;
  multiple: boolean;
  publicVoters: boolean;
  closed: boolean;
  /** When it closes by itself, while it is open. */
  closeDate: number | null;
  /** Voters may add answers of their own. */
  openAnswers: boolean;
  hiddenUntilClose: boolean;
  revoteDisabled: boolean;
  /** How many voted, when Telegram tells. */
  voters: number | null;
  /** Whether Telegram returned the votes of each answer: after this account voted, or once the poll is closed. */
  results: boolean;
  /** False when Telegram returned the results without saying which answers this account voted for. */
  ownVoteKnown: boolean;
  /** The explanation of a quiz, once Telegram shows it. */
  solution: string | null;
  /** What is attached that reads do not show, and where: "a photo on the poll", "a location on answer 2". */
  attachments: string[];
}

export interface ContactDto { firstName: string; lastName: string; phone: string; vcard: string; /** Peer key of the Telegram user, when the contact is one. */ userKey: string | null }

export interface PlaceDto {
  /** Null when Telegram sent no point. */
  lat: number | null;
  long: number | null;
  /** How precise the point is, in meters. */
  accuracy: number | null;
  /** A venue: its name and address. */
  title?: string;
  address?: string;
  /**
   * A live location: how long it is shared, in seconds from when it was sent (LIVE_FOREVER: until it is stopped), and when that ends,
   * when the time it was sent is known.
   */
  live?: { period: number; until: number | null };
}

export interface DiceDto { emoticon: string; value: number }

/** One item of a checklist: its ID, its title, and who marked it done and when, or null while it is not done. */
export interface ChecklistItemDto { id: number; title: string; done: { by: AuthorDto; date: number } | null }
export interface ChecklistDto {
  title: string;
  othersCanMark: boolean;
  othersCanAdd: boolean;
  /** In the order Telegram shows them; their places from 1 name them in op=checklist and checklist_item. */
  items: ChecklistItemDto[];
}

/** A rich message: blocks of headings, paragraphs, lists, tables and the like instead of a text. */
export interface RichDto {
  /** The document in the rich Markdown of tg_send kind=rich; what this build does not author is named in brackets. */
  markdown: string;
  /** Blocks at the top of the document. */
  blocks: number;
  /** The places of files in the message, in reading order: what file=N of tg_get_media counts. */
  media: number;
  /** The words of its first heading or paragraph. */
  title: string;
  rtl: boolean;
  /** Telegram returned only the start of a long message: tg_get_message reads it whole. */
  part: boolean;
}

export interface HiddenLinkDto {
  /** Visible words containing a hidden link. */
  text: string;
  url: string;
}

export interface ForwardDto {
  name: string | null;
  peerKey: string | null;
  /** @username of the chat or user first sent it, when it has one. */
  username?: string | null;
  postId: number | null;
  /** t.me link to the original post, when one exists: a post of a channel or supergroup. */
  link?: string | null;
}

export interface MessageDto {
  id: number;
  chatKey: string;
  /** Unix timestamp in seconds. */
  date: number;
  editDate: number | null;
  text: string;
  author: AuthorDto;
  views: number | null;
  forwards: number | null;
  /** Channel-post comment count or thread reply count. */
  replies: number | null;
  /** Whether comments are enabled on a channel post. */
  hasComments: boolean;
  reactions: ReactionCount[];
  media: MediaDto | null;
  /** Shared ID for messages in an album. */
  groupedId: string | null;
  replyToId: number | null;
  /** The chat of the message replied to, when it is another chat than this one. */
  replyToChat?: AuthorDto | null;
  /**
   * Words of the message replied to that come with the reply: a quote its author chose (`manual`), or words Telegram attached by
   * itself, as it does for a reply to a message of another chat.
   */
  quote?: { text: string; manual: boolean };
  /**
   * The part of the message replied to that the reply is about: an answer of its poll, by the bytes of the answer (`option` of
   * PollAnswerDto), or an item of its checklist, by the ID of the item. Neither is a place: only the message replied to turns it into one.
   */
  replyToPart?: { answer: string } | { item: number };
  /** Forum topic. */
  topicId: number | null;
  forwardedFrom: ForwardDto | null;
  /** Hidden hyperlinks with visible labels; explicit URLs remain in message text. */
  hiddenLinks: HiddenLinkDto[];
  /** Service-message action name, such as MessageActionChatAddUser. */
  service: string | null;
  pinned: boolean;
  out: boolean;
  /** Inline keyboard rows; empty when absent. */
  buttons: ButtonDto[][];
  /** The document of a rich message. */
  rich?: RichDto;
  /** The ID of the message effect Telegram plays when the message is opened, as tg_send takes it. */
  effect?: string;
  /**
   * A post suggested in the direct messages of a channel: the Stars offered (null for a price in TON, 0 for none), the time it is to be
   * published (null: when it is approved), and whether the other side approved or declined it.
   */
  suggestion?: SuggestionDto;
  /** A post of the channel published from a suggestion the channel was paid for, in Stars or in TON. */
  paidSuggestion?: 'stars' | 'ton';
  /** What a service message about a suggested post says. Present only for such a message. */
  suggestionEvent?: SuggestionEventDto;
}

export interface SuggestionDto { stars: number | null; at: number | null; state: 'pending' | 'approved' | 'declined' }
/**
 * A service message about a suggested post: approved (with its Stars and time; `balanceTooLow` when the payer lacks the Stars and the
 * post waits), declined (with the comment of the one who declined it), paid to the channel, or refunded to the payer.
 */
export interface SuggestionEventDto {
  kind: 'approved' | 'declined' | 'paid' | 'refunded';
  stars?: number | null;
  at?: number;
  balanceTooLow?: true;
  comment?: string;
  byPayer?: true;
}

/** Whole Stars of an amount Telegram gives, or null for an amount in TON or one that is no number. */
/** The Stars of an amount Telegram names, with a fraction of a Star where it has one; null for TON or an amount out of range. */
export function starsAmount(price: unknown): number | null {
  const p = price as { className?: string; amount?: unknown; nanos?: unknown } | null | undefined;
  if (p?.className !== 'StarsAmount') return null;
  const whole = Number(String(p.amount));
  const nanos = Number(p.nanos ?? 0);
  if (!Number.isSafeInteger(whole) || !Number.isFinite(nanos)) return null;
  return nanos === 0 ? whole : whole + nanos / 1e9;
}
const starsOf = starsAmount;

/** The suggestion of a message, as Telegram stores it. */
function suggestionOf(raw: unknown): SuggestionDto | null {
  const s = raw as { className?: string; price?: unknown; scheduleDate?: number; accepted?: boolean; rejected?: boolean } | null | undefined;
  if (s?.className !== 'SuggestedPost') return null;
  return { stars: s.price ? starsOf(s.price) : 0, at: typeof s.scheduleDate === 'number' ? s.scheduleDate : null,
    state: s.accepted ? 'approved' : s.rejected ? 'declined' : 'pending' };
}

/** What a service message about a suggested post says, or null for any other action. */
function suggestionEventOf(action: unknown): SuggestionEventDto | null {
  const a = action as { className?: string; rejected?: boolean; balanceTooLow?: boolean; rejectComment?: string; scheduleDate?: number; price?: unknown; payerInitiated?: boolean } | null | undefined;
  switch (a?.className) {
    case 'MessageActionSuggestedPostApproval':
      return a.rejected ? { kind: 'declined', ...(a.rejectComment ? { comment: a.rejectComment } : {}) }
        : { kind: 'approved', ...(a.price ? { stars: starsOf(a.price) } : {}), ...(typeof a.scheduleDate === 'number' ? { at: a.scheduleDate } : {}), ...(a.balanceTooLow ? { balanceTooLow: true as const } : {}) };
    case 'MessageActionSuggestedPostSuccess':
      return { kind: 'paid', stars: starsOf(a.price) };
    case 'MessageActionSuggestedPostRefund':
      return { kind: 'refunded', ...(a.payerInitiated ? { byPayer: true as const } : {}) };
    default:
      return null;
  }
}

interface RawUser {
  id?: unknown;
  username?: string | null;
  usernames?: Array<{ username?: string; active?: boolean }> | null;
  firstName?: string | null;
  lastName?: string | null;
  bot?: boolean;
  deleted?: boolean;
}

interface RawChat {
  id?: unknown;
  username?: string | null;
  usernames?: Array<{ username?: string; active?: boolean }> | null;
  title?: string | null;
}

export interface EntityIndex {
  /** Lookup by bare ID as a string. */
  users: Map<string, RawUser>;
  chats: Map<string, RawChat>;
}

/** Indexes Telegram response users and chats for author attribution. */
export function indexEntities(result: unknown): EntityIndex {
  const r = result as { users?: unknown; chats?: unknown } | null;
  const index: EntityIndex = { users: new Map(), chats: new Map() };
  if (!r || typeof r !== 'object') return index;
  if (Array.isArray(r.users)) {
    for (const u of r.users as RawUser[]) if (u && u.id !== undefined && u.id !== null) index.users.set(String(u.id), u);
  }
  if (Array.isArray(r.chats)) {
    for (const c of r.chats as RawChat[]) if (c && c.id !== undefined && c.id !== null) index.chats.set(String(c.id), c);
  }
  return index;
}

function activeUsername(e: { username?: string | null; usernames?: Array<{ username?: string; active?: boolean }> | null }): string | null {
  if (typeof e.username === 'string' && e.username) return e.username;
  const active = Array.isArray(e.usernames) ? e.usernames.find(u => u?.active && u.username) : undefined;
  return active?.username ?? null;
}

interface RawPeer {
  userId?: unknown;
  chatId?: unknown;
  channelId?: unknown;
}

/** Author from fromId: person, channel, or anonymous group administrator. */
function authorFromPeer(fromId: unknown, index: EntityIndex, postAuthor?: string | null): AuthorDto {
  const peer = fromId as RawPeer | null;
  if (peer && peer.userId !== undefined && peer.userId !== null) {
    const user = index.users.get(String(peer.userId));
    const name = user ? [user.firstName, user.lastName].filter(Boolean).join(' ').trim() : '';
    return {
      kind: 'user',
      peerKey: peerKeyOfPeer(peer),
      name: name || (user?.deleted ? 'Deleted Account' : null),
      username: user ? activeUsername(user) : null,
      bot: user?.bot === true,
    };
  }
  if (peer && (peer.channelId !== undefined || peer.chatId !== undefined)) {
    const raw = peer.channelId ?? peer.chatId;
    const chat = index.chats.get(String(raw));
    return {
      kind: peer.channelId !== undefined ? 'channel' : 'chat',
      peerKey: peerKeyOfPeer(peer),
      name: chat?.title ?? null,
      username: chat ? activeUsername(chat) : null,
      bot: false,
    };
  }
  return { kind: 'anonymous', peerKey: null, name: postAuthor ?? null, username: null, bot: false };
}

/**
 * Private-chat authors: Telegram omits fromId. The out flag identifies
 * account messages; other messages belong to the contact.
 */
function privateAuthor(out: boolean, chatKey: string, index: EntityIndex, self?: AccountIdentity): AuthorDto {
  if (!out) return authorFromPeer({ userId: chatKey }, index);
  if (!self) return { kind: 'user', peerKey: null, name: null, username: null, bot: false };
  const known = authorFromPeer({ userId: self.tgUserId }, index);
  return known.name || known.username ? known : { ...known, name: self.displayName, username: self.username };
}

interface RawAttribute {
  className?: string;
  fileName?: string;
  duration?: number;
  w?: number;
  h?: number;
  voice?: boolean;
}

interface RawText { text?: string }
interface RawGeo { className?: string; lat?: number; long?: number; accuracyRadius?: number }
interface RawPollAnswer { text?: RawText | null; option?: unknown; media?: { className?: string } | null }
interface RawPoll {
  question?: RawText | null;
  answers?: RawPollAnswer[] | null;
  closed?: boolean;
  publicVoters?: boolean;
  multipleChoice?: boolean;
  quiz?: boolean;
  openAnswers?: boolean;
  revotingDisabled?: boolean;
  hideResultsUntilClose?: boolean;
  closeDate?: number;
}
interface RawPollResults {
  min?: boolean;
  results?: Array<{ option?: unknown; voters?: number | null; chosen?: boolean; correct?: boolean }> | null;
  totalVoters?: number;
  solution?: string;
  solutionMedia?: { className?: string } | null;
}

interface RawMedia {
  className?: string;
  poll?: RawPoll | null;
  results?: RawPollResults | null;
  attachedMedia?: { className?: string } | null;
  geo?: RawGeo | null;
  title?: string;
  address?: string;
  period?: number;
  phoneNumber?: string;
  firstName?: string;
  lastName?: string;
  vcard?: string;
  userId?: unknown;
  emoticon?: string;
  value?: number;
  /** The poster and the ID of a story the message shows. */
  peer?: unknown;
  id?: number;
  todo?: { title?: { text?: string }; list?: Array<{ id?: number; title?: { text?: string } }>; othersCanAppend?: boolean; othersCanComplete?: boolean } | null;
  completions?: Array<{ id?: number; completedBy?: unknown; date?: number }> | null;
  photo?: { className?: string; sizes?: Array<{ w?: number; h?: number }> } | null;
  document?: { className?: string; mimeType?: string; size?: unknown; attributes?: RawAttribute[] } | null;
  webpage?: { className?: string; url?: string; title?: string; siteName?: string } | null;
  /** The price of a paid post and its files, whole or as previews. */
  starsAmount?: unknown;
  extendedMedia?: Array<{ className?: string; media?: unknown; videoDuration?: number | null } | null> | null;
}

/** The checklist of a message, with who marked its items: `index` names them from the users and chats of the same response. */
function normalizeChecklist(m: RawMedia, index: EntityIndex): ChecklistDto {
  const completions = new Map((m.completions ?? []).flatMap(c => (typeof c?.id === 'number' ? [[c.id, c] as const] : [])));
  return {
    title: m.todo?.title?.text ?? '',
    othersCanMark: m.todo?.othersCanComplete === true,
    othersCanAdd: m.todo?.othersCanAppend === true,
    items: (m.todo?.list ?? []).flatMap(item => {
      if (typeof item?.id !== 'number') return [];
      const done = completions.get(item.id);
      return [{ id: item.id, title: item.title?.text ?? '', done: done ? { by: authorFromPeer(done.completedBy ?? null, index), date: typeof done.date === 'number' ? done.date : 0 } : null }];
    }),
  };
}

/** The bytes that name an answer of a poll, as text: Telegram returns them as a Buffer, tests may give an array or a string. */
function optionKey(option: unknown): string {
  if (option instanceof Uint8Array) return Buffer.from(option).toString('hex');
  if (Array.isArray(option)) return Buffer.from(option as number[]).toString('hex');
  return typeof option === 'string' ? `s:${option}` : '';
}

/** What a poll may have attached, in words. */
function attachmentWord(media: { className?: string }): string {
  switch (media.className) {
    case 'MessageMediaPhoto': return 'a photo';
    case 'MessageMediaDocument': return 'a file';
    case 'MessageMediaGeo': case 'MessageMediaGeoLive': return 'a location';
    case 'MessageMediaVenue': return 'a venue';
    case 'MessageMediaWebPage': return 'a link';
    default: return 'an attachment';
  }
}

/** A poll with its results as far as Telegram returned them to this account. */
function normalizePoll(m: RawMedia): PollDto {
  const poll = m.poll ?? {};
  const results = m.results ?? {};
  const entries = Array.isArray(results.results) ? results.results : [];
  // An entry may carry no number: the votes of each answer are hidden, and only this account's choice or the key of a quiz is known.
  const counted = entries.some(result => typeof result?.voters === 'number');
  const byOption = new Map(entries.map(result => [optionKey(result?.option), result] as const));
  const answers = (poll.answers ?? []).map(answer => {
    const result = byOption.get(optionKey(answer?.option));
    return {
      text: answer?.text?.text ?? '',
      voters: counted ? (typeof result?.voters === 'number' ? result.voters : 0) : null,
      chosen: result?.chosen === true,
      correct: result?.correct === true,
      option: optionKey(answer?.option),
    };
  });
  const attachments = [...(m.attachedMedia ? [`${attachmentWord(m.attachedMedia)} on the poll`] : []),
    ...(results.solutionMedia ? [`${attachmentWord(results.solutionMedia)} on its explanation`] : []),
    ...(poll.answers ?? []).flatMap((answer, place) => (answer?.media ? [`${attachmentWord(answer.media)} on answer ${place + 1}`] : []))];
  return {
    question: poll.question?.text ?? '',
    answers,
    quiz: poll.quiz === true,
    multiple: poll.multipleChoice === true,
    publicVoters: poll.publicVoters === true,
    closed: poll.closed === true,
    closeDate: poll.closed !== true && typeof poll.closeDate === 'number' && poll.closeDate > 0 ? poll.closeDate : null,
    openAnswers: poll.openAnswers === true,
    hiddenUntilClose: poll.hideResultsUntilClose === true,
    revoteDisabled: poll.revotingDisabled === true,
    voters: typeof results.totalVoters === 'number' ? results.totalVoters : null,
    results: counted,
    ownVoteKnown: results.min !== true,
    solution: typeof results.solution === 'string' && results.solution !== '' ? results.solution : null,
    attachments,
  };
}

/** A live location shared without an end: Telegram's period for "until stopped". */
export const LIVE_FOREVER = 0x7fffffff;

/** A location, venue or live location. `sent` is when the message was sent, which a live location counts its period from. */
function normalizePlace(m: RawMedia, sent: number | null): PlaceDto {
  // GeoPointEmpty has no point.
  const point = m.geo && m.geo.className !== 'GeoPointEmpty' && Number.isFinite(m.geo.lat) && Number.isFinite(m.geo.long) ? m.geo : null;
  const place: PlaceDto = {
    lat: point ? point.lat! : null,
    long: point ? point.long! : null,
    accuracy: typeof point?.accuracyRadius === 'number' && point.accuracyRadius > 0 ? point.accuracyRadius : null,
  };
  if (m.className === 'MessageMediaVenue') return { ...place, title: m.title ?? '', address: m.address ?? '' };
  if (m.className === 'MessageMediaGeoLive') {
    const period = typeof m.period === 'number' && m.period > 0 ? m.period : 0;
    return { ...place, live: { period, until: period >= LIVE_FOREVER || !sent ? null : sent + period } };
  }
  return place;
}

export function normalizeMedia(media: unknown, index: EntityIndex = { users: new Map(), chats: new Map() }, sent: number | null = null): MediaDto | null {
  const m = media as RawMedia | null;
  if (!m || typeof m !== 'object' || !m.className || m.className === 'MessageMediaEmpty') return null;

  if (m.className === 'MessageMediaPhoto') {
    if (!m.photo || m.photo.className !== 'Photo') return { kind: 'photo', downloadable: false };
    const sizes = (m.photo.sizes ?? []).filter(s => typeof s.w === 'number' && typeof s.h === 'number');
    const largest = sizes.sort((a, b) => (b.w ?? 0) * (b.h ?? 0) - (a.w ?? 0) * (a.h ?? 0))[0];
    return { kind: 'photo', width: largest?.w, height: largest?.h, downloadable: true };
  }

  if (m.className === 'MessageMediaDocument') {
    const doc = m.document;
    if (!doc || doc.className !== 'Document') return { kind: 'document', downloadable: false };
    const attrs = doc.attributes ?? [];
    const has = (name: string): RawAttribute | undefined => attrs.find(a => a.className === name);
    const video = has('DocumentAttributeVideo');
    const audio = has('DocumentAttributeAudio');
    const fileName = has('DocumentAttributeFilename')?.fileName;
    const sizeBytes = doc.size !== undefined && doc.size !== null ? Number(doc.size) : undefined;

    let kind: MediaKind = 'document';
    if (has('DocumentAttributeSticker')) kind = 'sticker';
    else if (has('DocumentAttributeAnimated')) kind = 'gif';
    else if (video) kind = 'video';
    else if (audio) kind = audio.voice ? 'voice' : 'audio';

    return {
      kind,
      mime: doc.mimeType,
      fileName,
      sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : undefined,
      width: video?.w,
      height: video?.h,
      durationSec: video?.duration ?? audio?.duration,
      downloadable: true,
    };
  }

  if (m.className === 'MessageMediaWebPage') {
    if (!m.webpage || m.webpage.className !== 'WebPage') return null;
    return { kind: 'webpage', url: m.webpage.url, title: m.webpage.title ?? m.webpage.siteName, downloadable: false };
  }

  if (m.className === 'MessageMediaPoll') return { kind: 'poll', downloadable: false, poll: normalizePoll(m) };
  if (m.className === 'MessageMediaToDo') return { kind: 'checklist', downloadable: false, checklist: normalizeChecklist(m, index) };
  if (m.className === 'MessageMediaGeo' || m.className === 'MessageMediaGeoLive' || m.className === 'MessageMediaVenue') {
    return { kind: 'geo', downloadable: false, place: normalizePlace(m, sent) };
  }
  if (m.className === 'MessageMediaContact') {
    return { kind: 'contact', downloadable: false, contact: {
      firstName: m.firstName ?? '', lastName: m.lastName ?? '', phone: m.phoneNumber ?? '', vcard: m.vcard ?? '', userKey: peerKeyOfPeer({ userId: m.userId }),
    } };
  }
  if (m.className === 'MessageMediaStory') {
    const poster = peerKeyOfPeer(m.peer);
    return { kind: 'story', downloadable: false, ...(poster !== null && typeof m.id === 'number' ? { story: { peerKey: poster, id: m.id } } : {}) };
  }
  if (m.className === 'MessageMediaPaidMedia') {
    const extended = m.extendedMedia ?? [];
    // A file shown whole is what it is; a preview tells a video by its length.
    const items = extended.map((item): MediaKind => (item?.className === 'MessageExtendedMedia' ? normalizeMedia(item.media)?.kind ?? 'other'
      : item?.className === 'MessageExtendedMediaPreview' ? (typeof item.videoDuration === 'number' ? 'video' : 'photo') : 'other'));
    const stars = Number(String(m.starsAmount ?? ''));
    return { kind: 'paid', downloadable: false, paid: { stars: Number.isSafeInteger(stars) ? stars : 0, items,
      open: extended.length > 0 && extended.every(item => item?.className === 'MessageExtendedMedia') } };
  }
  if (m.className === 'MessageMediaDice') return { kind: 'dice', downloadable: false, dice: { emoticon: m.emoticon ?? '', value: typeof m.value === 'number' ? m.value : 0 } };
  return { kind: 'other', downloadable: false };
}

interface RawEntity {
  className?: string;
  offset?: number;
  length?: number;
  url?: string;
}

/** Extracts hidden-link destinations and labels from entities, deduplicating URLs. */
export function extractHiddenLinks(text: string, entities: unknown): HiddenLinkDto[] {
  if (!Array.isArray(entities)) return [];
  const links = new Map<string, HiddenLinkDto>();
  for (const e of entities as RawEntity[]) {
    if (!e || e.className !== 'MessageEntityTextUrl' || typeof e.url !== 'string' || !e.url || links.has(e.url)) continue;
    const anchor = typeof e.offset === 'number' && typeof e.length === 'number' ? text.slice(e.offset, e.offset + e.length).trim() : '';
    links.set(e.url, { text: anchor, url: e.url });
  }
  return [...links.values()];
}

interface RawMessage {
  className?: string;
  id?: number;
  peerId?: unknown;
  fromId?: unknown;
  date?: number;
  editDate?: number;
  editHide?: boolean;
  message?: string;
  entities?: unknown;
  media?: unknown;
  views?: number;
  forwards?: number;
  replies?: { replies?: number; comments?: boolean } | null;
  reactions?: unknown;
  groupedId?: unknown;
  effect?: { toString(): string } | null;
  replyTo?: {
    replyToMsgId?: number; replyToTopId?: number; forumTopic?: boolean; replyToPeerId?: unknown;
    quote?: boolean; quoteText?: string | null; quoteRich?: unknown[] | null; pollOption?: unknown; todoItemId?: number | null;
  } | null;
  fwdFrom?: { fromId?: unknown; fromName?: string; channelPost?: number; postAuthor?: string } | null;
  postAuthor?: string;
  post?: boolean;
  pinned?: boolean;
  out?: boolean;
  action?: { className?: string } | null;
  replyMarkup?: unknown;
  suggestedPost?: unknown;
  paidSuggestedPostStars?: boolean;
  paidSuggestedPostTon?: boolean;
}

/**
 * Converts teleproto messages to MessageDto; returns null for MessageEmpty or invalid input.
 * chatKeyFallback handles private messages without peerId.
 * self identifies the account reading the chat and attributes its outgoing messages.
 */
export function normalizeMessage(raw: unknown, index: EntityIndex, chatKeyFallback?: string, self?: AccountIdentity): MessageDto | null {
  const m = raw as RawMessage | null;
  if (!m || typeof m !== 'object' || typeof m.id !== 'number') return null;
  if (m.className !== 'Message' && m.className !== 'MessageService') return null;

  const chatKey = peerKeyOfPeer(m.peerId) ?? chatKeyFallback;
  if (!chatKey) return null;

  const text = typeof m.message === 'string' ? m.message : '';
  // Posts without fromId belong to the channel; private messages belong to one of the two participants.
  const author = m.fromId
    ? authorFromPeer(m.fromId, index, m.postAuthor)
    : m.post
      ? authorFromPeer(m.peerId, index, m.postAuthor)
      : parsePeerKey(chatKey).kind === 'user'
        ? privateAuthor(m.out === true, chatKey, index, self)
        : authorFromPeer(null, index, m.postAuthor);

  let topicId: number | null = null;
  if (m.replyTo?.forumTopic) {
    topicId = m.replyTo.replyToTopId ?? m.replyTo.replyToMsgId ?? null;
  }

  // A reply may answer a message of another chat: its ID then names a message there, not here.
  const replyPeer = m.replyTo?.replyToPeerId ? authorFromPeer(m.replyTo.replyToPeerId, index) : null;
  const replyToChat = replyPeer?.peerKey && replyPeer.peerKey !== chatKey ? replyPeer : null;

  // A quote of a rich message is its pieces, one per block it spans.
  const quoted = m.replyTo?.quoteText || (Array.isArray(m.replyTo?.quoteRich)
    ? m.replyTo.quoteRich.map(piece => plainText(canonicalText(readText(piece)))).filter(Boolean).join('\n') : '');
  const quote = quoted ? { text: quoted, manual: m.replyTo?.quote === true } : null;
  // The answer of a poll is named by bytes only its poll can turn into a place; the item of a checklist by its ID, which is no place either.
  const replyToPart = m.replyTo?.pollOption ? { answer: optionKey(m.replyTo.pollOption) }
    : typeof m.replyTo?.todoItemId === 'number' ? { item: m.replyTo.todoItemId } : null;

  const suggestion = suggestionOf(m.suggestedPost);
  const suggestionEvent = m.className === 'MessageService' ? suggestionEventOf(m.action) : null;

  let forwardedFrom: ForwardDto | null = null;
  if (m.fwdFrom) {
    const from = m.fwdFrom.fromId ? authorFromPeer(m.fwdFrom.fromId, index) : null;
    const postId = m.fwdFrom.channelPost ?? null;
    forwardedFrom = {
      // The signature of a post names its author, not the chat or the sender: it is never taken for a name.
      name: from ? from.name : m.fwdFrom.fromName ?? null,
      peerKey: from?.peerKey ?? null,
      username: from?.username ?? null,
      postId,
      link: from?.peerKey && postId !== null ? messageLink({ username: from.username, peerKey: from.peerKey, messageId: postId }) : null,
    };
  }

  return {
    id: m.id,
    chatKey,
    date: typeof m.date === 'number' ? m.date : 0,
    editDate: shownEditDate(m),
    text,
    author,
    views: typeof m.views === 'number' ? m.views : null,
    forwards: typeof m.forwards === 'number' ? m.forwards : null,
    replies: typeof m.replies?.replies === 'number' ? m.replies.replies : null,
    hasComments: m.replies?.comments === true,
    reactions: normalizeReactions(m.reactions),
    media: normalizeMedia(m.media, index, typeof m.date === 'number' ? m.date : null),
    groupedId: m.groupedId !== undefined && m.groupedId !== null ? String(m.groupedId) : null,
    replyToId: m.replyTo?.replyToMsgId ?? null,
    ...(replyToChat ? { replyToChat } : {}),
    ...(quote ? { quote } : {}),
    ...(replyToPart ? { replyToPart } : {}),
    topicId,
    forwardedFrom,
    hiddenLinks: extractHiddenLinks(text, m.entities),
    service: m.className === 'MessageService' ? (m.action?.className ?? 'MessageService') : null,
    pinned: m.pinned === true,
    out: m.out === true,
    buttons: normalizeButtons(m.replyMarkup),
    ...richOf((m as { richMessage?: unknown }).richMessage),
    ...(m.effect != null ? { effect: m.effect.toString() } : {}),
    ...(suggestion ? { suggestion } : {}),
    ...(m.paidSuggestedPostStars ? { paidSuggestion: 'stars' as const } : m.paidSuggestedPostTon ? { paidSuggestion: 'ton' as const } : {}),
    ...(suggestionEvent ? { suggestionEvent } : {}),
  };
}

/** The first words a rich message shows: its first heading, paragraph or title, searched in order through quotes, lists and the like. */
function richTitle(blocks: Block[]): string {
  for (const block of blocks) {
    // The author line and the title of related articles are no title of the message.
    const byline = block.t === 'other' && (block.what === 'authordate' || block.what === 'relatedarticles');
    const own = block.t === 'heading' || block.t === 'paragraph' || block.t === 'footer' || block.t === 'pullquote' || (block.t === 'other' && !byline) ? block.text
      : block.t === 'details' ? block.title : null;
    const words = own ? plainText(own).trim() : '';
    if (words) return words;
    const inner = block.t === 'quote' || block.t === 'details' || block.t === 'other' ? block.blocks
      : block.t === 'list' ? block.items.flatMap(item => item.blocks) : block.t === 'media' ? block.items ?? [] : [];
    const found = richTitle(inner);
    if (found) return found;
  }
  return '';
}

function richOf(raw: unknown): { rich: RichDto } | Record<string, never> {
  const read = readRich(raw);
  if (!read) return {};
  const rich = { blocks: read.doc.blocks.length, media: richFiles(read.doc.blocks).length, title: richTitle(read.doc.blocks), rtl: read.doc.rtl, part: read.part } as RichDto;
  // A brief list shows only the title, so the document is rendered the first time a reader asks for it.
  let markdown: string | undefined;
  Object.defineProperty(rich, 'markdown', { enumerable: true, get: () => (markdown ??= renderRich(read.doc, true)) });
  return { rich };
}

/** All Telegram response messages in their original order. */
export function normalizeMessages(result: unknown, chatKeyFallback?: string, self?: AccountIdentity): MessageDto[] {
  const r = result as { messages?: unknown } | null;
  if (!r || !Array.isArray(r.messages)) return [];
  const index = indexEntities(result);
  const out: MessageDto[] = [];
  for (const raw of r.messages) {
    const dto = normalizeMessage(raw, index, chatKeyFallback, self);
    if (dto) out.push(dto);
  }
  return out;
}

/** Total result count when supplied by Telegram (MessagesSlice or ChannelMessages). */
export function totalCount(result: unknown): number | null {
  const r = result as { count?: unknown; messages?: unknown } | null;
  if (!r || typeof r !== 'object') return null;
  if (typeof r.count === 'number') return r.count;
  return Array.isArray(r.messages) ? r.messages.length : null;
}
