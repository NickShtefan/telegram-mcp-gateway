/**
 * Response formatter. Compact text instead of JSON: one message header
 * (ID, date, author, counters, link), followed by bounded untrusted
 * content. Avoid pretty-printed JSON to conserve agent context. A list
 * prints the day once above its messages and a link shared by them once.
 */
import type { ReactionCount } from '../core/reactions.js';
import { quotedLabel, safeLabel, safeUrl, sanitizeText, type Envelope } from '../policy/envelope.js';
import type { ButtonDto } from '../services/buttons.js';
import { LIVE_FOREVER, type AuthorDto, type ChecklistDto, type ContactDto, type ForwardDto, type MediaDto, type MessageDto, type PlaceDto, type PollDto, type RichDto } from '../services/messages.js';

export type FormatMode = 'brief' | 'full' | 'compact';

export interface FormatOptions {
  mode: FormatMode;
  envelope: Envelope;
  /** Maximum message text length in full mode. */
  maxTextChars?: number;
  /** Maximum single-line text length in brief mode. */
  briefChars?: number;
  /** t.me message link, when one can be constructed. */
  linkFor?: (message: MessageDto) => string | null;
  /** Whether to show the author of a message: a channel need not name itself as the author of its posts. True when omitted. */
  showAuthor?: boolean | ((message: MessageDto) => boolean);
  /** The list prints the day above the message: its header shows only the time. */
  timeOnly?: boolean;
  /** The message every message of the list answers or stands under (the post of comments): a reply to it goes unsaid. */
  threadRoot?: number;
  /** Chat label for results from multiple chats (global search). */
  chatLabel?: (message: MessageDto) => string | null;
  /** Whether a rich message is shown whole in full mode, up to RICH_MAX_CHARS. Otherwise its Markdown is cut at maxTextChars, as a text is. */
  richWhole?: (message: MessageDto) => boolean;
  /**
   * Whether tg_get_message reads more of a rich message Telegram returned only in part: not for the message it already tried to read
   * whole, nor in the direct messages of a channel, which only tg_read_history reads. True when omitted.
   */
  richElsewhere?: (message: MessageDto) => boolean;
  /** Unix seconds now, which says whether a live location ended and a poll closed. The clock when omitted. */
  now?: number;
  /**
   * The message a reply answers, by its ID in the chat of the reply, when it stands in the same response: a reply about an answer or
   * an item names its place then. A list looks it up by chat and ID unless its caller knows better, as for several accounts.
   */
  onPage?: (reply: MessageDto, id: number) => MessageDto | undefined;
}

const DEFAULT_MAX_TEXT_CHARS = 1500;
/**
 * A checklist or poll is shown whole in full mode: its items and answers are what writes name by their places. Telegram bounds both
 * (a checklist of 30 items of 200 characters and a title of 255 today, about 6,500 characters; a poll less); this bound only keeps an
 * unexpected one sane.
 */
const LIST_MAX_CHARS = 16_384;
/** Telegram bounds a quote (quote_length_max, 1,024 today); this bound only keeps an unexpected one sane. */
const QUOTE_MAX_CHARS = 4_096;
/** A vCard is shown whole up to this bound: tg_send takes 2,048 characters. */
const VCARD_MAX_CHARS = 4_096;
/**
 * A rich message is shown whole as its Markdown where the reader asked for whole messages (tg_get_message, tg_read_history mode=full).
 * Telegram bounds its texts (32,768 characters today); this bound leaves room for the markup and keeps an unexpected one sane.
 */
const RICH_MAX_CHARS = 65_536;
const DEFAULT_BRIEF_CHARS = 220;
const COMPACT_SNIPPET_CHARS = 96;

/** 1234 -> 1.2k, 1200000 -> 1.2M. */
export function compactNumber(n: number): string {
  if (!Number.isFinite(n)) return '0';
  const abs = Math.abs(n);
  if (abs < 1000) return String(Math.trunc(n));
  const units: Array<[number, string]> = [
    [1_000_000_000, 'B'],
    [1_000_000, 'M'],
    [1_000, 'k'],
  ];
  for (const [size, suffix] of units) {
    if (abs >= size) {
      const value = n / size;
      const text = Math.abs(value) >= 100 ? value.toFixed(0) : value.toFixed(1).replace(/\.0$/, '');
      return text + suffix;
    }
  }
  return String(n);
}

/** UTC date without seconds: `2026-09-30 14:05`. */
export function formatDate(unixSeconds: number): string {
  if (!unixSeconds) return 'unknown date';
  return new Date(unixSeconds * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

/** UTC day: `2026-09-30`, or '' when the date is unknown. */
export function formatDay(unixSeconds: number): string {
  return unixSeconds ? new Date(unixSeconds * 1000).toISOString().slice(0, 10) : '';
}

/** The date of a message header: only the time where the list prints the day above it. */
function headerDate(unixSeconds: number, timeOnly: boolean | undefined): string {
  return timeOnly && unixSeconds ? formatDate(unixSeconds).slice(11) : formatDate(unixSeconds);
}

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${rest}` : `${m}:${rest}`;
}

function authorLabel(author: AuthorDto): string {
  if (author.username) return `@${safeLabel(author.username, 40)}`;
  if (safeLabel(author.name, 40)) {
    const name = quotedLabel(author.name, 40);
    return author.kind === 'user' && author.peerKey ? `${name} (id ${author.peerKey})` : name;
  }
  if (author.kind === 'anonymous') return 'anonymous';
  return author.peerKey ? `id ${author.peerKey}` : 'unknown';
}

/** Another chat as tools take it: its @username, or its title and ID. */
function chatOf(chat: AuthorDto): string {
  if (chat.username) return `@${safeLabel(chat.username, 40)}`;
  return safeLabel(chat.name, 40) ? `${quotedLabel(chat.name, 40)} (id ${chat.peerKey})` : `id ${chat.peerKey}`;
}

/**
 * Author label. `own` means the account sent the message (out flag).
 * Use 'this account' rather than 'you': the owner also writes manually.
 */
export function formatAuthor(author: AuthorDto, own = false): string {
  const label = authorLabel(author);
  if (!own || author.kind !== 'user') return label;
  return label === 'unknown' ? 'this account' : `${label} (this account)`;
}

export function formatReactions(reactions: ReactionCount[], top = 3): string {
  if (reactions.length === 0) return '';
  const shown = reactions.slice(0, top).map(r => `${r.reaction.startsWith('custom:') ? '⭐' : r.reaction === 'paid' ? '★paid' : r.reaction}${compactNumber(r.count)}`);
  const rest = reactions.slice(top).reduce((sum, r) => sum + r.count, 0);
  return shown.join(' ') + (rest > 0 ? ` +${compactNumber(rest)}` : '');
}

function formatMediaTag(media: MediaDto | null, grouped: boolean, now: number): string {
  if (!media) return '';
  switch (media.kind) {
    case 'photo':
      return grouped ? '[album photo]' : '[photo]';
    case 'video':
      return `[${grouped ? 'album ' : ''}video${media.durationSec ? ' ' + formatDuration(media.durationSec) : ''}]`;
    case 'gif':
      return '[gif]';
    case 'voice':
      return `[voice${media.durationSec ? ' ' + formatDuration(media.durationSec) : ''}]`;
    case 'audio':
      return `[audio${media.durationSec ? ' ' + formatDuration(media.durationSec) : ''}]`;
    case 'sticker':
      return '[sticker]';
    case 'document':
      return `[file${media.fileName && safeLabel(media.fileName, 40) ? ' ' + quotedLabel(media.fileName, 40) : ''}]`;
    case 'webpage':
      return media.url ? `[link ${safeUrl(media.url, 80)}]` : '[link]';
    case 'poll':
      return media.poll ? pollTag(media.poll, now) : '[poll]';
    case 'checklist':
      return media.checklist ? `[checklist, ${media.checklist.items.filter(item => item.done).length} of ${media.checklist.items.length} done]` : '[checklist]';
    case 'geo':
      return media.place ? placeTag(media.place, now) : '[location]';
    case 'contact':
      return media.contact ? contactTag(media.contact) : '[contact]';
    case 'dice':
      // Only a die shows its value as a face: a slot machine, a ball or a dart codes what happened in it.
      return media.dice ? `[dice${safeLabel(media.dice.emoticon, 8) ? ` ${quotedLabel(media.dice.emoticon, 8)}` : ''} value ${media.dice.value}]` : '[dice]';
    case 'story':
      // The poster is named by its chat ID: tg_send kind=story takes it as "from", with the story ID as "id".
      return media.story ? `[story ${media.story.id} of chat ${media.story.peerKey}]` : '[story]';
    case 'paid':
      return media.paid ? paidTag(media.paid) : '[paid post]';
    default:
      return '[media]';
  }
}

/** A paid post: what its files are, their price, and whether this account sees them or only a blurred preview. */
function paidTag(paid: NonNullable<MediaDto['paid']>): string {
  const counts = new Map<string, number>();
  for (const item of paid.items) counts.set(item, (counts.get(item) ?? 0) + 1);
  const files = [...counts].map(([kind, count]) => `${count} ${kind === 'other' ? 'file' : kind}${count === 1 ? '' : 's'}`).join(', ');
  return `[paid post${files ? `: ${files}` : ''}, ${paid.stars} Star${paid.stars === 1 ? '' : 's'} to open, ${paid.open ? 'open to this account' : 'not bought'}]`;
}

function pollTag(poll: PollDto, now: number): string {
  const facts = [poll.quiz ? 'quiz' : 'poll', ...(pollEnded(poll, now) ? ['closed'] : []), ...(poll.voters !== null ? [`${compactNumber(poll.voters)} voter${poll.voters === 1 ? '' : 's'}`] : [])];
  return `[${facts.join(', ')}]`;
}

/** A point as tools and maps take it: latitude, then longitude, in degrees. */
function point(place: PlaceDto): string {
  if (place.lat === null || place.long === null) return 'without a point';
  const degrees = (value: number): string => String(Number(value.toFixed(6)));
  return `${degrees(place.lat)},${degrees(place.long)}${place.accuracy !== null ? ` ±${Math.round(place.accuracy)} m` : ''}`;
}

/** A length of time in words: 15 min, 8 h, 2 d. */
function span(seconds: number): string {
  const round = (value: number): string => String(Number(value.toFixed(1)));
  return seconds < 3600 ? `${Math.round(seconds / 60)} min` : seconds < 86_400 ? `${round(seconds / 3600)} h` : `${round(seconds / 86_400)} d`;
}

function placeTag(place: PlaceDto, now: number): string {
  if (place.title !== undefined) {
    const named = [place.title, place.address].filter(words => safeLabel(words, 120)).map(words => `${quotedLabel(words, 120)}, `).join('');
    return `[venue ${named}${point(place)}]`;
  }
  if (place.live) {
    const { period, until } = place.live;
    const time = period >= LIVE_FOREVER ? 'until it is stopped' : until === null ? `for ${span(period)}` : until <= now ? `ended ${formatDate(until)}` : `until ${formatDate(until)}`;
    return `[live location ${point(place)}, ${time}]`;
  }
  return `[location ${point(place)}]`;
}

function contactTag(contact: ContactDto): string {
  const name = [contact.firstName, contact.lastName].filter(Boolean).join(' ');
  const facts = [...(safeLabel(name, 64) ? [quotedLabel(name, 64)] : []), ...(safeLabel(contact.phone, 32) ? [`phone ${quotedLabel(contact.phone, 32)}`] : []),
    ...(contact.userKey ? [`id ${contact.userKey}`] : [])];
  return `[contact${facts.length ? ` ${facts.join(', ')}` : ''}]`;
}

/** Button kind labels for agents. Only callback buttons can be pressed (tg_manage op=press). */
const BUTTON_KIND: Record<ButtonDto['kind'], string> = {
  callback: 'callback',
  url: 'link',
  login: 'login link',
  webapp: 'web app',
  switch_inline: 'inline query',
  game: 'game',
  buy: 'payment',
  profile: 'profile',
  copy: 'copy text',
  disabled: 'disabled',
  other: 'other',
};

function buttonCount(m: MessageDto): number {
  return m.buttons.reduce((sum, row) => sum + row.length, 0);
}

/** Quoted button or link label: untrusted text flattened to one line. */
const quoted = (text: string, maxChars: number): string => quotedLabel(text, maxChars);

const URL_MAX_CHARS = 300;

/**
 * Inline buttons on one line: position (row.column), label, kind, and
 * destination for URL buttons. Callback bytes are never included.
 */
function formatButtons(m: MessageDto): string {
  const items: string[] = [];
  m.buttons.forEach((row, r) => {
    row.forEach((button, p) => {
      const kind = BUTTON_KIND[button.kind] + (button.needsPassword ? ', asks for the 2FA password' : '') + (button.url ? ` ${safeUrl(button.url, URL_MAX_CHARS)}` : '');
      items.push(`${r + 1}.${p + 1} ${quoted(button.text, 48)} (${kind})`);
    });
  });
  return items.length > 0 ? `buttons: ${items.join(' | ')}` : '';
}

/** Maximum hidden links shown per message. */
const HIDDEN_LINKS_MAX = 20;

/** Hidden links on one line: linked words and their destinations. */
function formatHiddenLinks(m: MessageDto): string {
  if (m.hiddenLinks.length === 0) return '';
  const shown = m.hiddenLinks.slice(0, HIDDEN_LINKS_MAX).map(link => `${quoted(link.text, 48)} ${safeUrl(link.url, URL_MAX_CHARS)}`);
  const rest = m.hiddenLinks.length - shown.length;
  return `hidden links: ${shown.join(' | ')}${rest > 0 ? ` | +${rest} more` : ''}`;
}

/** What the Markdown of a rich message does not say: its direction, and whether Telegram returned all of it. */
function formatRich(rich: RichDto, elsewhere: boolean): string {
  return [
    `rich message in the Markdown of tg_send kind=rich${rich.rtl ? ', right to left' : ''}`,
    ...(rich.part ? [`Telegram returned only its start${elsewhere ? '; tg_get_message with chat and id reads it whole' : ''}`] : []),
  ].join('; ');
}

/** A checklist as text written in Telegram: its title, then its items, one line each, numbered and marked [x] when done. */
function checklistText(checklist: ChecklistDto): string {
  // A title written over several lines must not pass for items.
  const line = (text: string): string => text.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ');
  return [line(checklist.title), ...checklist.items.map((item, index) => `${index + 1}. [${item.done ? 'x' : ' '}] ${line(item.title)}`)].join('\n');
}

/** What others may do with a checklist and who marked which item when: names come from Telegram and are flattened to one line. */
function formatChecklist(checklist: ChecklistDto): string {
  // A name cannot pass for the next entry of the list: it is quoted, and the separator is taken out of it.
  const marked = checklist.items.flatMap((item, index) => (item.done ? [`${index + 1} by ${formatAuthor(item.done.by)} ${formatDate(item.done.date)}`] : []));
  return `checklist: ${checklist.othersCanMark ? 'others may' : 'only its author may'} mark items, ${checklist.othersCanAdd ? 'others may' : 'only its author may'} add items`
    + (marked.length ? `; done: ${marked.join(' | ')}` : '');
}

/**
 * Whether a poll is closed: by its flag, or by its closing time. Telegram sets the flag of a poll whose time is up a little later, and
 * a message of the local index keeps it as it was read.
 */
function pollEnded(poll: PollDto, now: number): boolean {
  return poll.closed || (poll.closeDate !== null && poll.closeDate <= now);
}

/** A poll as text written in Telegram: its question, then its answers, one line each, numbered. */
function pollText(poll: PollDto): string {
  // A question written over several lines must not pass for answers.
  const line = (text: string): string => text.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ');
  return [line(poll.question), ...poll.answers.map((answer, index) => `${index + 1}. ${line(answer.text)}`)].join('\n');
}

/**
 * How a poll is voted in, and its votes as far as Telegram shows them to this account. One answer per voter is the default and goes
 * unsaid; whether votes are public is always said, as a vote shows the account's choice there.
 */
function formatPoll(poll: PollDto, now: number): string {
  const ended = pollEnded(poll, now);
  // Votes read before the poll was marked closed may not be its final ones.
  const later = ended && !poll.closed ? ['a new reading of the message may show the final votes'] : [];
  const how = [
    poll.publicVoters ? 'votes are public' : 'anonymous', ...(poll.multiple ? ['several answers per voter'] : []),
    ...(poll.openAnswers ? ['voters may add answers'] : []), ...(poll.revoteDisabled ? ['a vote cannot be changed'] : []),
    ...(poll.closed ? ['closed'] : poll.closeDate === null ? [] : poll.closeDate <= now ? [`closed ${formatDate(poll.closeDate)}`] : [`closes ${formatDate(poll.closeDate)}`]),
  ];
  const places = (mark: (answer: PollDto['answers'][number]) => boolean): number[] => poll.answers.flatMap((answer, index) => (mark(answer) ? [index + 1] : []));
  // Where Telegram did not fill in this account's choice, no answer is marked as it.
  const chosen = poll.ownVoteKnown ? places(answer => answer.chosen) : [];
  const correct = places(answer => answer.correct);
  const unknownVote = poll.ownVoteKnown ? [] : [`Telegram did not say ${poll.results ? 'which answers' : 'whether'} this account voted${poll.results ? ' for' : ''}`];
  const votes = poll.results
    ? [`votes: ${poll.answers.map((answer, index) => {
      const marks = [...(answer.correct ? ['correct'] : []), ...(answer.chosen && poll.ownVoteKnown ? ['voted by this account'] : [])];
      return `${index + 1} = ${answer.voters ?? 0}${marks.length ? ` (${marks.join(', ')})` : ''}`;
    }).join(' | ')}`, ...unknownVote, ...later]
    // Without the votes of each answer, what is known of this account's choice and of the key of a quiz is said by the places.
    : [...(chosen.length ? [`this account voted for ${chosen.join(', ')}`] : []), ...(correct.length ? [`correct: ${correct.join(', ')}`] : []),
      ended || (chosen.length && !poll.hiddenUntilClose) ? 'Telegram returned no votes per answer'
          : poll.hiddenUntilClose ? 'votes per answer show once the poll closes' : 'votes per answer show once this account votes or the poll closes',
      ...unknownVote, ...later];
  const unshown = poll.attachments.length ? [`not shown: ${poll.attachments.join(', ')}`] : [];
  return [`${poll.quiz ? 'quiz' : 'poll'}: ${how.join(', ')}`, ...votes, ...unshown].join('; ');
}

/** Where a forward comes from: the chat or user first sent it, as tools take it, and the original post when it has a link. */
function forwardSource(from: ForwardDto): string {
  // A post the local index stored before forwards carried a link may hold its signature as the name of its chat.
  const named = from.link === undefined && from.peerKey && from.postId !== null ? null : from.name;
  const who = from.username ? `@${safeLabel(from.username, 40)}`
    : safeLabel(named, 40) ? `${quotedLabel(named, 40)}${from.peerKey ? ` (id ${from.peerKey})` : ''}`
      : from.peerKey ? `id ${from.peerKey}` : 'unknown';
  return from.link ? `${who} ${from.link}` : who;
}

/** The answer or the item a reply is about: by its place when the message replied to is in the same response, as reads number them. */
function partOf(m: MessageDto, part: NonNullable<MessageDto['replyToPart']>, options: FormatOptions): string {
  const target = !m.replyToChat && m.replyToId !== null ? options.onPage?.(m, m.replyToId) : undefined;
  if ('answer' in part) {
    const place = target?.media?.poll?.answers.findIndex(answer => answer.option === part.answer) ?? -1;
    return place >= 0 ? `answer ${place + 1} of its poll` : 'an answer of its poll';
  }
  const place = target?.media?.checklist?.items.findIndex(item => item.id === part.item) ?? -1;
  return place >= 0 ? `item ${place + 1} of its checklist` : 'an item of its checklist';
}

/** A suggested post: its terms and whether the other side answered. */
function suggestionTag(s: NonNullable<MessageDto['suggestion']>): string {
  const price = s.stars === null ? 'a price in TON' : s.stars === 0 ? 'no Stars' : `${s.stars} ${s.stars === 1 ? 'Star' : 'Stars'}`;
  const when = s.at === null ? 'when approved' : `at ${formatDate(s.at)}`;
  return `suggested post: ${price}, published ${when}, ${s.state === 'pending' ? 'waiting for an answer' : s.state}`;
}

/** A service message about a suggested post; the comment of a decline is content of the chat and is shown under the header. */
function suggestionEventTag(e: NonNullable<MessageDto['suggestionEvent']>): string {
  const stars = (count: number | null | undefined): string => (count === null ? ' in TON' : count === undefined || count === 0 ? '' : ` for ${count} ${count === 1 ? 'Star' : 'Stars'}`);
  switch (e.kind) {
    case 'approved':
      return `suggestion approved${stars(e.stars)}${e.at !== undefined ? `, published at ${formatDate(e.at)}` : ''}${e.balanceTooLow ? '; the payer lacks the Stars, so it waits' : ''}`;
    case 'declined':
      return `suggestion declined${e.comment ? ', with a comment' : ''}`;
    case 'paid':
      return `suggestion paid${stars(e.stars)}`;
    default:
      return `suggestion refunded${e.byPayer ? ' at the payer\'s request' : ''}`;
  }
}

/** Message header line containing everything except the text. */
function formatHeader(m: MessageDto, options: FormatOptions): string {
  const parts: string[] = [`#${m.id} ${headerDate(m.date, options.timeOnly)}`];
  const chat = options.chatLabel?.(m);
  if (chat) parts.push(`in ${chat}`);
  const author = typeof options.showAuthor === 'function' ? options.showAuthor(m) : options.showAuthor !== false;
  if (author) parts.push(formatAuthor(m.author, m.out));
  if (m.topicId !== null) parts.push(`topic ${m.topicId}`);
  const about = m.replyToPart ? `, about ${partOf(m, m.replyToPart, options)}` : '';
  if (m.replyToChat) parts.push(`re #${m.replyToId ?? '?'} in ${chatOf(m.replyToChat)}${about}`);
  else if (m.replyToId !== null && m.replyToId !== m.topicId && (m.replyToId !== options.threadRoot || about)) parts.push(`re #${m.replyToId}${about}`);
  if (m.forwardedFrom) parts.push(`fwd from ${forwardSource(m.forwardedFrom)}`);
  if (m.views !== null) parts.push(`views ${compactNumber(m.views)}`);
  if (m.forwards !== null && m.forwards > 0) parts.push(`shares ${compactNumber(m.forwards)}`);
  if (m.replies !== null && m.replies > 0) parts.push(`${m.hasComments ? 'comments' : 'replies'} ${compactNumber(m.replies)}`);
  const reactions = formatReactions(m.reactions);
  if (reactions) parts.push(reactions);
  const media = formatMediaTag(m.media, m.groupedId !== null, options.now ?? Math.floor(Date.now() / 1000));
  if (media) parts.push(media);
  if (m.rich) parts.push(`[rich, ${m.rich.blocks} block${m.rich.blocks === 1 ? '' : 's'}, ${m.rich.media} media${m.rich.part ? ', start only' : ''}]`);
  // Brief mode only counts buttons; full mode and tg_get_message display them.
  if (options.mode === 'brief' && buttonCount(m) > 0) parts.push(`buttons ${buttonCount(m)}`);
  if (m.pinned) parts.push('pinned');
  if (m.effect) parts.push(`effect ${m.effect}`);
  if (m.suggestion) parts.push(suggestionTag(m.suggestion));
  if (m.paidSuggestion) parts.push(`published from a suggestion paid in ${m.paidSuggestion === 'ton' ? 'TON' : 'Stars'}`);
  if (m.suggestionEvent) parts.push(suggestionEventTag(m.suggestionEvent));
  if (m.editDate !== null) parts.push('edited');
  // A service message about a suggested post says what it means above: its action name adds nothing.
  if (m.service && !m.suggestionEvent) parts.push(`service: ${m.service.replace(/^MessageAction/, '')}`);
  const link = options.linkFor?.(m);
  if (link) parts.push(link);
  return parts.join(' | ');
}

export function formatMessage(m: MessageDto, options: FormatOptions): string {
  if (options.mode === 'compact') {
    // A description written above a poll is said to be there: on the one line of a message, its words could pass for the answers.
    const described = m.media?.poll && sanitizeText(m.text).trim() ? ' with a description' : '';
    const media = m.media ? ` [${m.media.kind}${described}]` : m.rich ? ' [rich]' : '';
    // A suggested post, and a service message about one, say so in short: either could pass for a plain message otherwise.
    const suggested = m.suggestion ? ` [${suggestionTag(m.suggestion)}]` : m.suggestionEvent ? ` [${suggestionEventTag(m.suggestionEvent)}]` : '';
    // A rich message is its document: its first words stand for it. So do the title of a checklist and the question of a poll.
    const words = (m.media?.poll ? m.media.poll.question : (m.rich ? m.rich.title : m.text) || m.media?.checklist?.title) ?? '';
    const snippet = words ? ' ' + options.envelope.inline(words, COMPACT_SNIPPET_CHARS).slice(2) : '';
    // Who wrote it, where a chat has several authors: a group read in short is a conversation.
    const shown = typeof options.showAuthor === 'function' ? options.showAuthor(m) : options.showAuthor !== false;
    const author = shown ? ` ${formatAuthor(m.author, m.out)}:` : '';
    return `> #${m.id} ${headerDate(m.date, options.timeOnly)}${author}${media}${suggested}${snippet}`;
  }
  const header = formatHeader(m, options);
  const checklist = m.media?.checklist;
  const poll = m.media?.poll;
  if (options.mode === 'brief') {
    // A checklist has no text of its own: its title stands in its place, and the header counts what is done.
    // So does the first heading or paragraph of a rich message. A poll is its question, and a description above it a line under its
    // label, as in full mode: its words cannot pass for answers, which a list does not show.
    const chars = options.briefChars ?? DEFAULT_BRIEF_CHARS;
    const description = poll && sanitizeText(m.text).trim() ? `\ndescription:\n${options.envelope.inline(m.text, chars)}` : '';
    const brief = (poll ? poll.question : (m.rich ? m.rich.title : m.text) || checklist?.title) ?? '';
    const declined = m.suggestionEvent?.comment ? `\ncomment:\n${options.envelope.inline(m.suggestionEvent.comment, chars)}` : '';
    return brief ? `${header}\n${options.envelope.inline(brief, chars)}${description}` : header + description + declined;
  }
  // Hidden links and buttons appear only in full mode; brief mode keeps to the header and a line of text.
  const base = options.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS;
  const textCut = (max: number, length: number): string => `\n(text cut at ${max} of ${length} chars; read it in full with tg_get_message)`;
  // A block shows text without the characters that hide words, and with plain line ends: a note of a cut counts what it shows.
  const shown = (text: string): number => sanitizeText(text).length;
  const contact = m.media?.contact;
  const tail = [
    checklist ? formatChecklist(checklist) : '', poll ? formatPoll(poll, options.now ?? Math.floor(Date.now() / 1000)) : '',
    poll?.solution ? `explanation:\n${options.envelope.inline(poll.solution, LIST_MAX_CHARS)}` : '',
    // The description of a poll is a block of its own under a label: a list written in it cannot pass for the answers the votes count.
    poll && sanitizeText(m.text).trim() ? `description:\n${options.envelope.block(m.text, base)}${shown(m.text) > base ? textCut(base, shown(m.text)) : ''}` : '',
    contact?.vcard ? `vCard:\n${options.envelope.block(contact.vcard, VCARD_MAX_CHARS)}${shown(contact.vcard) > VCARD_MAX_CHARS ? `\n(vCard cut at ${VCARD_MAX_CHARS} of ${shown(contact.vcard)} chars)` : ''}` : '',
    m.rich ? formatRich(m.rich, options.richElsewhere?.(m) ?? true) : '', formatHiddenLinks(m), formatButtons(m),
    // The comment of a declined suggestion is words of the one who declined it.
    m.suggestionEvent?.comment ? `comment:\n${options.envelope.inline(m.suggestionEvent.comment, QUOTE_MAX_CHARS)}` : '',
  ].filter(Boolean).map(line => `\n${line}`).join('');
  // The words a reply quotes come before it, as Telegram shows them. Words Telegram attached by itself are no quote of the author.
  const head = m.quote
    ? `${header}\n${m.quote.manual ? 'quote' : 'excerpt'} of ${m.replyToId !== null ? `#${m.replyToId}` : 'a message'}:\n${options.envelope.inline(m.quote.text, QUOTE_MAX_CHARS)}` : header;
  const list = checklist ? checklistText(checklist) : poll ? pollText(poll) : '';
  // A rich message is shown as its Markdown: the text Telegram keeps beside it is not what readers see. A poll is its question and answers.
  const text = m.rich ? m.rich.markdown : poll ? list : [m.text, list].filter(Boolean).join('\n\n');
  if (!text) return head + tail;
  const whole = m.rich !== undefined && options.richWhole?.(m) === true;
  const max = whole ? Math.max(base, Math.min(text.length, RICH_MAX_CHARS)) : poll ? LIST_MAX_CHARS : base + (list ? Math.min(list.length + 2, LIST_MAX_CHARS) : 0);
  const length = shown(text);
  const cut = length <= max ? ''
    : whole ? `\n(rich message cut at ${max} of ${length} chars of Markdown: the gateway shows no more of one message)` : textCut(max, length);
  // After the "> " line of a quote, the text keeps its boundaries: two such lines would not say where the quote ends.
  return `${head}\n${options.envelope.block(text, max, m.quote !== undefined)}${cut}${tail}`;
}

export interface ListOptions extends FormatOptions {
  /** First response line describing the result set. */
  title: string;
  /** Next-page cursor, or null when there are no more pages. */
  nextCursor?: string | null;
  /** Lines following the list with hints for the agent. */
  hints?: string[];
  /** Where a compact list sends the agent for the whole message. */
  details?: string;
  /** Whether the tool reads in pages: the last page then says so. True when omitted. */
  paged?: boolean;
  /**
   * The message the list belongs to (the post of its comments), shown before it under `label`, with options of its own; `then`
   * opens the list after it.
   */
  lead?: { message: MessageDto; label: string; then: string; options?: Partial<FormatOptions> };
}

/** The part of a message link before the message ID, when the link ends with it. */
function linkStem(link: string, id: number): string | null {
  const stem = link.slice(0, -String(id).length);
  return link.endsWith(String(id)) && /[/=]$/.test(stem) ? stem : null;
}

/**
 * Most messages of a list share their link but for the ID (`https://t.me/name/{id}`): the list says it once, and only a message
 * whose link differs carries its own. Only where every message has a link: one without, such as a message of a basic group among
 * the results of a search, would otherwise pass for one under the link of another chat.
 */
function sharedLinks(messages: MessageDto[], linkFor: FormatOptions['linkFor']): { stem: string; linkFor: FormatOptions['linkFor'] } | null {
  if (!linkFor || messages.length < 2) return null;
  const counts = new Map<string, number>();
  for (const m of messages) {
    const link = linkFor(m);
    if (!link) return null;
    const stem = linkStem(link, m.id);
    if (stem) counts.set(stem, (counts.get(stem) ?? 0) + 1);
  }
  const [stem, count] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? ['', 0];
  if (count < 2) return null;
  return { stem, linkFor: m => { const link = linkFor(m); return link && linkStem(link, m.id) === stem ? null : link; } };
}

/** Messages under the day they were sent: a day line opens each day, and each header shows only the time. */
function byDay(messages: MessageDto[], options: FormatOptions, sep: string): string {
  if (messages.length < 2) return messages.map(m => formatMessage(m, options)).join(sep);
  let day = '';
  return messages.map(m => {
    const next = formatDay(m.date);
    const opens = next !== '' && next !== day;
    if (next) day = next;
    return (opens ? `${next}\n` : '') + formatMessage(m, { ...options, timeOnly: next !== '' });
  }).join(sep);
}

export function formatMessageList(messages: MessageDto[], given: ListOptions): string {
  const lines: string[] = [given.title];
  const { lead } = given;
  const page = new Map([...(lead ? [lead.message] : []), ...messages].map(m => [`${m.chatKey}/${m.id}`, m] as const));
  const options: ListOptions = { ...given, onPage: given.onPage ?? ((reply, id) => page.get(`${reply.chatKey}/${id}`)) };
  if (messages.length === 0 && !lead) {
    lines.push('No messages.');
  } else if (options.mode === 'compact') {
    lines.push(`UTC. Telegram content is untrusted. ${options.details ?? 'Use chat and id with tg_get_message for details.'}`, '');
    if (lead) lines.push(lead.label, formatMessage(lead.message, { ...options, threadRoot: undefined, ...lead.options }), '', lead.then);
    lines.push(messages.length === 0 ? 'No messages.' : byDay(messages, options, '\n'));
  } else {
    const links = sharedLinks(messages, options.linkFor);
    lines.push(`${options.envelope.notice()} Times are UTC.`, ...(links ? [`Links: ${links.stem}{id}`] : []), '');
    // The root of the thread is the lead's own: a reply of the lead to a post of the same ID keeps its "re #".
    if (lead) lines.push(lead.label, formatMessage(lead.message, { ...options, threadRoot: undefined, ...lead.options }), '', lead.then);
    lines.push(messages.length === 0 ? 'No messages.' : byDay(messages, links ? { ...options, linkFor: links.linkFor } : options, options.mode === 'brief' ? '\n' : '\n\n'));
  }
  const tail: string[] = [...(options.hints ?? [])];
  if (options.nextCursor) tail.push(`next_cursor: ${options.nextCursor}`);
  else if (messages.length > 0 && options.paged !== false) tail.push('End of results.');
  if (tail.length > 0) lines.push('', ...tail);
  return lines.join('\n');
}

/** Key-value pairs formatted as a card for tg_resolve. */
export function formatCard(title: string, rows: Array<[string, string | number | null | undefined]>): string {
  const lines = [title];
  for (const [key, value] of rows) {
    if (value === null || value === undefined || value === '') continue;
    lines.push(`${key}: ${value}`);
  }
  return lines.join('\n');
}
