/**
 * Messages whose content is neither text nor a file: a poll or quiz, a checklist, a contact, a location and a
 * dice. Each is one message built from typed fields of the approved plan. Limits that Telegram
 * publishes in the account configuration are read from there; nothing here guesses a value.
 */
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { GatewayError } from '../core/errors.js';
import { peerKeyOfPeer } from '../core/entities.js';
import { hidingCharacters } from '../policy/envelope.js';
import type { EntityRecord } from '../storage/port.js';
import { coverageEntities, entityOf, type Span } from './postEntities.js';
import { compileMarkup, renderHtml } from './sendMarkup.js';
import { GEO_TOLERANCE_METERS, metersBetween } from './geo.js';
import { entityFingerprints } from './linkEdit.js';
import { describeMedia, mediaDifferences, named } from './sendMedia.js';
import { LIVE_FOREVER } from './specialPayload.js';
import { utc, WHEN_ONLINE, type ChecklistSpec, type LocationSpec, type MediaSpec, type PollPlace, type PollSpec, type SpecialPlan, type StorySpec } from './sendPayload.js';

function invalid(message: string): never { throw new GatewayError('INVALID_ARGUMENT', message); }

/** Limits of polls and checklists and the dice the account may roll, from Telegram's configuration for it. */
export interface SpecialLimits {
  /** A limit is null when Telegram's configuration holds something else than a number for it. */
  pollAnswers: number | null;
  /** Longest time, in seconds, a poll may stay open by a timer. */
  pollClosePeriod: number | null;
  pollCountries: number | null;
  /** Most items a checklist holds, also after items are added to it. */
  checklistItems: number | null;
  /** Longest title of a checklist and longest item, in characters. */
  checklistTitle: number | null;
  checklistItem: number | null;
  dice: string[];
}

/** A limit the request depends on. A malformed one refuses only the requests that need it. */
function known(limit: number | null, key: string): number {
  if (limit === null) throw new GatewayError('UNAVAILABLE', `Invalid Telegram configuration for ${key}.`);
  return limit;
}

/** A user account writes a poll question of up to 255 characters and answers of up to 100 (TDLib `inputMessagePoll`). */
export const POLL_QUESTION_MAX = 255;
export const POLL_ANSWER_MAX = 100;
export const POLL_SOLUTION_MAX = 200;
/** Shortest timer Telegram accepts for a poll. */
export const POLL_CLOSE_MIN = 5;
/** Telegram shows a location as live for one minute to one day. */
const LIVE_MIN = 60;
const LIVE_MAX = 86_400;
/** Control characters other than a line break, line and paragraph separators, and directional marks: none of them belongs in a question or an explanation. */
const DISGUISING_TEXT = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

const plain = (emoji: string): string => emoji.replace(/\uFE0F/g, '');

/** A length of time, exactly: "2 d 1 h", "90 min" is "1 h 30 min". */
export function span(seconds: number): string {
  const parts: string[] = [];
  let rest = Math.max(0, Math.floor(seconds));
  for (const [unit, size] of [['d', 86_400], ['h', 3600], ['min', 60]] as const) {
    if (rest >= size) { parts.push(`${Math.floor(rest / size)} ${unit}`); rest %= size; }
  }
  if (rest > 0 || parts.length === 0) parts.push(`${rest} s`);
  return parts.join(' ');
}

/** The two-letter codes of ISO 3166-1. Codes that only look like one ("UK", "EU", "SU") are none. */
const ISO_3166_1 = new Set(('AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ '
  + 'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR '
  + 'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP '
  + 'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ '
  + 'NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW '
  + 'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ '
  + 'UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW').split(' '));

/**
 * How a country code is shown, or null when it is no code of ISO 3166-1. Telegram reads "FT" as the
 * anonymous numbers it sells. The English name is a courtesy of the runtime; without one the code stands alone.
 */
function country(code: string): string | null {
  if (code === 'FT') return 'anonymous numbers (FT)';
  if (!ISO_3166_1.has(code)) return null;
  const name = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' }).of(code);
  return name ? `${name} (${code})` : code;
}

/** Whether a text shows nothing: only blank space and characters that are not displayed. */
export function blank(text: string): boolean {
  return [...text].every(character => /\s/u.test(character) || hidingCharacters(character).length > 0);
}

/** The spelling of a dice emoji Telegram lists for the account, or null when it rolls none like it. */
export function listedDice(dice: string, limits: SpecialLimits): string | null {
  return limits.dice.find(emoji => plain(emoji) === plain(dice)) ?? null;
}

/** Why the title of a checklist cannot be sent, or null. It is a text of its own, like the question of a poll. */
export function checklistTitleProblem(title: string, limits: SpecialLimits): string | null {
  const length = [...title].length;
  const most = known(limits.checklistTitle, 'todo_title_length_max');
  if (length === 0 || length > most) return `The title of a checklist is 1 to ${most} characters; this one has ${length}.`;
  if (DISGUISING_TEXT.test(title)) return 'The title of a checklist takes no control characters or directional marks.';
  if (blank(title)) return 'The title of a checklist has no visible character.';
  return null;
}

/**
 * Why items cannot go into a checklist, or null. `where` names an item by its place in the request; `held` is how many items the
 * checklist has already, for items that are added to it.
 */
export function checklistItemsProblem(items: string[], limits: SpecialLimits, where: (index: number) => string, held = 0): string | null {
  const most = known(limits.checklistItems, 'todo_items_max');
  if (held + items.length > most) {
    return held ? `A checklist holds up to ${most} items; this one has ${held}, so up to ${Math.max(0, most - held)} can be added, and the request adds ${items.length}.`
      : `A checklist holds up to ${most} items; the request has ${items.length}.`;
  }
  const longest = known(limits.checklistItem, 'todo_item_length_max');
  for (const [index, item] of items.entries()) {
    const length = [...item].length;
    if (length > longest) return `${where(index)} is ${length} characters; an item of a checklist is up to ${longest}.`;
    if (blank(item)) return `${where(index)} has no visible character.`;
  }
  return null;
}

/**
 * How a poll is written, for the chat it goes to: what needs neither Telegram's limits nor the time. Preparation checks it before
 * it downloads the files of a request, and `checkSpecial` again with the plan.
 */
export function checkPollWriting(poll: Pick<PollSpec, 'question' | 'answers' | 'countries' | 'open_answers' | 'public_voters' | 'subscribers_only' | 'solution'>,
  chat: EntityRecord): void {
  const length = [...poll.question].length;
  if (length === 0 || length > POLL_QUESTION_MAX) invalid(`The question of a poll is 1 to ${POLL_QUESTION_MAX} characters; this one has ${length}.`);
  if (DISGUISING_TEXT.test(poll.question)) invalid('The question of a poll takes no control characters or directional marks.');
  if (blank(poll.question)) invalid('The question of a poll has no visible character.');
  const empty = poll.answers.findIndex(blank);
  if (empty >= 0) invalid(`request_json.poll.answers.${empty} has no visible character.`);
  const long = poll.answers.findIndex(answer => [...answer].length > POLL_ANSWER_MAX);
  if (long >= 0) invalid(`request_json.poll.answers.${long} is ${[...poll.answers[long]!].length} characters as it is shown; an answer is up to ${POLL_ANSWER_MAX}.`);
  const unknown = poll.countries.find(code => country(code) === null);
  if (unknown) invalid(`request_json.poll.countries: "${unknown}" is not a country code of ISO 3166-1, such as "DE"${unknown === 'UK' ? ' (the United Kingdom is "GB")' : ''}.`);
  // A poll in a channel is anonymous, and only there can voting be limited to subscribers or to countries (Bot API: members_only, country_codes).
  const broadcast = chat.kind === 'channel' && chat.meta.broadcast === true;
  // Telegram lets voters add answers only where their names show (ANONYMOUS_OPEN_INVALID), which a channel never does.
  // One refusal says all of it, so following it does not lead to the next one.
  if (poll.open_answers && broadcast) invalid(`Voters cannot add answers to a poll in a channel: it is anonymous. Omit open_answers${poll.public_voters ? ' and public_voters' : ''}.`);
  if (poll.open_answers && !poll.public_voters) invalid('request_json.poll.open_answers needs "public_voters":true: voters cannot add answers to an anonymous poll.');
  if (poll.public_voters && broadcast) invalid('A poll in a channel is anonymous: Telegram shows no voters there. Omit public_voters.');
  if (poll.subscribers_only && !broadcast) invalid('subscribers_only applies to a poll in a channel: there only those who have been subscribers for more than 24 hours vote.');
  if (poll.countries.length && !broadcast) invalid('countries applies to a poll in a channel.');
  if (poll.solution !== null) {
    if ([...poll.solution].length > POLL_SOLUTION_MAX || poll.solution.split('\n').length > 3) invalid(`The explanation of a quiz is up to ${POLL_SOLUTION_MAX} characters with at most 2 line breaks.`);
    if (DISGUISING_TEXT.test(poll.solution)) invalid('The explanation of a quiz takes no control characters or directional marks.');
  }
}

/**
 * Everything about a special message that can be refused before it is sent. `now` is Unix seconds.
 * `limits` are needed for a poll, a checklist and a dice only.
 */
export function checkSpecial(plan: SpecialPlan, limits: SpecialLimits | null, chat: EntityRecord, now: number): void {
  if (plan.kind === 'checklist') {
    // Telegram refuses a checklist in a channel (MEDIA_INVALID): it goes to a group or a private chat.
    if (chat.kind === 'channel' && chat.meta.broadcast === true) invalid('Telegram takes no checklist in a channel. Send it to a group, to the comments of a post or to a private chat.');
    if (!limits) return;
    const problem = checklistTitleProblem(plan.checklist.title, limits) ?? checklistItemsProblem(plan.checklist.items, limits, index => `request_json.checklist.items.${index}`);
    if (problem) invalid(problem);
    return;
  }
  if (plan.kind === 'poll') {
    const poll = plan.poll;
    // The limits come after how the poll is written: a refusal for the writing is the same before and after the download of its files.
    checkPollWriting(poll, chat);
    if (limits) {
      const most = known(limits.pollAnswers, 'poll_answers_max');
      if (poll.answers.length > most) invalid(`This account may give a poll up to ${most} answers; the request has ${poll.answers.length}.`);
    }
    if (limits && poll.countries.length) {
      const most = known(limits.pollCountries, 'poll_countries_max');
      if (poll.countries.length > most) invalid(`A poll may be limited to at most ${most} ${most === 1 ? 'country' : 'countries'}; the request names ${poll.countries.length}.`);
    }
    // A poll has to be open for a moment after it is published: for a scheduled poll that is its schedule date.
    const start = plan.schedule_at ?? now;
    const open = poll.close_period ?? (poll.close_date !== null ? poll.close_date - start : null);
    // The longest timer matters only to a poll that has one.
    const limit = limits && open !== null ? known(limits.pollClosePeriod, 'poll_close_period_max') : null;
    const longest = limit !== null ? span(limit) : 'the account limit';
    if (open !== null && (open < POLL_CLOSE_MIN || (limit !== null && open > limit))) {
      invalid(`A poll closes by timer between ${POLL_CLOSE_MIN} seconds and ${longest} after it is ${plan.schedule_at === null ? 'sent' : 'published'}; `
        + `this one would close ${open < 0 ? `${span(-open)} before that` : `after ${span(open)}`}.`);
    }
    // Telegram counts the longest timer from the request, also for a scheduled poll, and shortens a later closing date without a refusal.
    if (limit !== null && poll.close_date !== null && poll.close_date - now > limit) {
      invalid(`Telegram closes a poll at most ${longest} from now, also when it is scheduled, and would shorten this timer without saying so: this poll would close ${span(poll.close_date - now)} from now.`);
    }
    return;
  }
  if (plan.kind === 'dice') {
    if (limits && listedDice(plan.dice, limits) === null) invalid(`Telegram rolls these: ${limits.dice.join(' ')}. "dice" is one of them.`);
    return;
  }
  if (plan.kind === 'contact') {
    if (blank(plan.contact.first_name)) invalid('request_json.contact.first_name has no visible character.');
    return;
  }
  if (plan.kind === 'story') {
    // A story that leaves its poster's stories before the message is published would be sent as an expired one.
    const at = plan.schedule_at === null || plan.schedule_at === WHEN_ONLINE ? null : plan.schedule_at;
    if (at !== null && plan.story.expires !== null && at >= plan.story.expires) {
      invalid(`Story ${plan.story.id} expires at ${utc(plan.story.expires)} UTC, before the message is published. Schedule it earlier, or send it now.`);
    }
    return;
  }
  for (const key of ['title', 'address'] as const) {
    if (plan.location[key] !== null && blank(plan.location[key])) invalid(`request_json.location.${key} has no visible character.`);
  }
  const live = plan.location.live_period;
  if (live !== null && live !== LIVE_FOREVER && (live < LIVE_MIN || live > LIVE_MAX)) {
    invalid(`A live location is shown for ${span(LIVE_MIN)} to ${span(LIVE_MAX)}, or "forever" until it is stopped; live_for asks for ${span(live)}.`);
  }
}

/**
 * The timer of a poll as it is sent. Telegram counts a delay from the request, also for a scheduled poll:
 * one queued for tomorrow with a delay of an hour would be published closed. A scheduled poll therefore
 * carries the moment its timer ends, the schedule date plus the delay, which Telegram keeps as it is.
 */
export function timedFrom(poll: PollSpec, scheduleAt: number | null): PollSpec {
  return scheduleAt === null || poll.close_period === null ? poll : { ...poll, close_period: null, close_date: scheduleAt + poll.close_period };
}

/** Why a file cannot be attached where the request puts it, or null. An answer takes pictures and a sticker; the description and the explanation take no sticker. */
export function pollFileProblem(poll: PollSpec): string | null {
  for (const { file, where, answer } of pollFilePlaces(poll)) {
    const allowed = answer === undefined ? ['photo', 'video', 'animation', 'audio', 'document'] : ['photo', 'video', 'animation', 'sticker'];
    // A WebP or WebM file is a document unless the request says it is a sticker.
    const sticker = answer !== undefined && file.as === 'document' && /^(?:image\/webp|video\/webm)$/.test(file.mime) ? ` Write the entry as {"media":"${file.asset}","as":"sticker"}.` : '';
    if (!allowed.includes(file.as)) return `${where} is ${named(file.as)}; ${answer === undefined ? 'a poll and its explanation take' : 'an answer takes'} ${allowed.join(', ').replace(/, ([^,]*)$/, ' or $1')}.${sticker}`;
    if (file.ttl_seconds !== null) return `${where} cannot self-destruct.`;
  }
  return null;
}

/** Texts of the author in a special message, for the note about invisible characters. */
export function specialTexts(plan: SpecialPlan): string[] {
  if (plan.kind === 'poll') {
    const places = [plan.poll.places?.media, plan.poll.places?.solution, ...plan.poll.places?.answers ?? []];
    return [plan.poll.question, ...plan.poll.answers, plan.poll.solution ?? '', ...places.flatMap(place => (place?.kind === 'location' ? [place.title ?? '', place.address ?? ''] : []))];
  }
  if (plan.kind === 'checklist') return [plan.checklist.title, ...plan.checklist.items];
  if (plan.kind === 'contact') return [plan.contact.first_name, plan.contact.last_name, plan.contact.vcard];
  if (plan.kind === 'location') return [plan.location.title ?? '', plan.location.address ?? ''];
  if (plan.kind === 'story') return [plan.story.caption];
  return [];
}

function geoPoint(location: LocationSpec): Api.InputGeoPoint {
  return new Api.InputGeoPoint({ lat: location.lat, long: location.lon, accuracyRadius: location.accuracy ?? undefined });
}

/** A place or a link attached to a poll as Telegram takes it, or undefined for none. */
function placeMedia(place: PollPlace | null | undefined): Api.TypeInputMedia | undefined {
  if (!place) return undefined;
  // A link without a card Telegram can build is still attached: the answer shows the address.
  if (place.kind === 'link') return new Api.InputMediaWebPage({ url: place.url, optional: true });
  const geoPoint = new Api.InputGeoPoint({ lat: place.lat, long: place.lon });
  if (place.title === null) return new Api.InputMediaGeoPoint({ geoPoint });
  return new Api.InputMediaVenue({ geoPoint, title: place.title, address: place.address ?? '', provider: '', venueId: '', venueType: '' });
}

/** A place or a link of a poll in words for the preview. */
function describePlace(place: PollPlace): string {
  if (place.kind === 'link') return `the link ${quoted(place.url)}`;
  const point = `${place.lat.toFixed(6)}, ${place.lon.toFixed(6)}`;
  return place.title === null ? `the location ${point}` : `the venue ${quoted(place.title)}, ${quoted(place.address ?? '')}, at ${point}`;
}

/** Why the delivered attachment is not the approved place or link, or null. Telegram may hold a link as a card of another address form. */
function placeDifference(place: PollPlace, shown: Api.TypeMessageMedia | undefined): string | null {
  if (shown === undefined) return 'missing';
  if (place.kind === 'link') {
    if (shown.className !== 'MessageMediaWebPage') return 'another kind';
    const url = (shown.webpage as { url?: string }).url;
    const form = (value: string): string => { try { const parsed = new URL(value); return `${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/$/, '')}${parsed.search}`; } catch { return value; } };
    return url !== undefined && url !== '' && form(url) !== form(place.url) ? 'another link' : null;
  }
  if (shown.className !== (place.title === null ? 'MessageMediaGeo' : 'MessageMediaVenue')) return 'another kind';
  const geo = shown.geo;
  if (geo.className !== 'GeoPoint' || !(metersBetween(place, { lat: geo.lat, lon: geo.long }) <= GEO_TOLERANCE_METERS)) return 'another place';
  if (shown.className === 'MessageMediaVenue' && (shown.title !== place.title || shown.address !== place.address)) return 'another title or address';
  return null;
}

/** The files of a poll as Telegram holds them after their upload, in the places they are attached to. */
export interface PollFiles { media?: Api.TypeInputMedia; solution?: Api.TypeInputMedia; answers: Array<Api.TypeInputMedia | undefined> }
/** What Telegram stored for each file of a poll, by place: the photo or document it named. A delivered poll carries the same ones. */
export interface PollFileIds { media?: string; solution?: string; answers: Array<string | null> }

/** The photo or document a piece of media is, or null. */
export function storedId(held: unknown): string | null {
  const media = held as { className?: string; photo?: { id?: unknown } | null; document?: { id?: unknown } | null } | null | undefined;
  if (media?.className === 'MessageMediaPhoto' && media.photo?.id !== undefined) return `photo:${String(media.photo.id)}`;
  if (media?.className === 'MessageMediaDocument' && media.document?.id !== undefined) return `document:${String(media.document.id)}`;
  return null;
}

/** A poll has to be open for a moment after it is published. Checked again when the request leaves: the upload of its files takes time. */
export function assertOpens(plan: SpecialPlan, now: number): void {
  if (plan.kind !== 'poll' || plan.poll.close_date === null) return;
  const open = plan.poll.close_date - (plan.schedule_at ?? now);
  const meanwhile = pollFilePlaces(plan.poll).length ? 'while the files were uploaded' : 'before the request left';
  if (open < POLL_CLOSE_MIN) invalid(`The poll would close ${open < 0 ? `${span(-open)} before` : `${span(open)} after`} it is ${plan.schedule_at === null ? 'sent' : 'published'}: its closing date came too near ${meanwhile}. Prepare it again with a later close_at, or with close_in.`);
}

/**
 * Why a poll with files cannot keep its closing date, or null. The poll is sent after the upload of its files: a closing
 * date inside the time the upload is expected to take would send it closed, and would be found only after the upload.
 * `minutes` is that time. A scheduled poll is covered by the lead time of its schedule.
 */
export function uploadTimeProblem(plan: SpecialPlan, minutes: number, now: number): string | null {
  if (plan.kind !== 'poll' || plan.schedule_at !== null || plan.poll.close_date === null) return null;
  const files = pollFilePlaces(plan.poll).length;
  if (files === 0 || plan.poll.close_date - now >= minutes * 60 + POLL_CLOSE_MIN) return null;
  return `The upload of ${files > 1 ? 'these files' : 'this file'} takes about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} after confirmation, and the poll has to be open when it is sent. `
    + `Give a close_at at least ${minutes + 1} minutes ahead, or use close_in, which counts from the moment the poll is sent.`;
}

/**
 * The advice of a refusal about one file, rewritten for a file of a poll. It was written for a single attachment: the options
 * of a poll's file stand in the object of that file, a poll has no video note, and an answer takes no document and no audio.
 */
export function pollFileAdvice(message: string, asset: string, answer: boolean): string {
  let advice = message.replace(' to request_json.', ` to the object of this file, {"media":"${asset}", ...}.`).replace('a video, animation or video note.', 'a video or animation.');
  if (!answer) return advice;
  for (const [written, fitting] of [
    [' Use "as":"document" to keep one.', ' Omit "filename".'],
    ['mime applies to "as":"document" or "audio"; other presentations take their type from the file.', 'mime does not apply to the file of an answer: its type is taken from the file. Omit "mime".'],
    ['title and performer apply to "as":"audio".', 'title and performer do not apply to the file of an answer. Omit them.'],
    ['duration applies to video and audio presentations.', 'duration applies to a video or animation.'],
  ] as const) advice = advice.replace(written, fitting);
  return advice.replace(/ Use "as":"document"[^.]*\./, ' An answer takes a photo, video, animation or sticker.');
}

/** Where the files of a poll are attached, in the order they are uploaded: to the description, to the explanation, to answers. */
export function pollFilePlaces(poll: PollSpec): Array<{ file: MediaSpec; where: string; place: 'media' | 'solution' | 'answer'; answer?: number }> {
  return [
    ...(poll.media ? [{ file: poll.media, where: 'The file of the poll', place: 'media' as const }] : []),
    ...(poll.solution_media ? [{ file: poll.solution_media, where: 'The file of the explanation', place: 'solution' as const }] : []),
    ...(poll.answer_media ?? []).flatMap((file, index) => (file ? [{ file, where: `The file of answer ${index + 1}`, place: 'answer' as const, answer: index }] : [])),
  ];
}

/** The media object of the send request. `solution` are the ranges of a quiz explanation as Telegram takes them; `files` the uploaded files of a poll. */
export function specialMedia(plan: SpecialPlan, solution: Api.TypeMessageEntity[] = [], files: PollFiles = { answers: [] }): Api.TypeInputMedia {
  if (plan.kind === 'poll') {
    const poll = plan.poll;
    return new Api.InputMediaPoll({
      // Telegram assigns the poll its ID and hash and every answer its identifier. An answer of a new poll is named by its position.
      poll: new Api.Poll({
        id: bigInt.zero, hash: bigInt.zero, question: styledText(poll.question, poll.question_spans),
        answers: poll.answers.map((answer, index) => new Api.InputPollAnswer({ text: styledText(answer, poll.answer_spans?.[index]),
          media: files.answers[index] ?? placeMedia(poll.places?.answers?.[index]) })),
        publicVoters: poll.public_voters || undefined, multipleChoice: poll.multiple || undefined, quiz: poll.quiz || undefined,
        openAnswers: poll.open_answers || undefined, revotingDisabled: poll.revoting_disabled || undefined, shuffleAnswers: poll.shuffle || undefined,
        hideResultsUntilClose: poll.hide_results || undefined, subscribersOnly: poll.subscribers_only || undefined,
        countriesIso2: poll.countries.length ? poll.countries : undefined, closePeriod: poll.close_period ?? undefined, closeDate: poll.close_date ?? undefined,
      }),
      correctAnswers: poll.quiz ? poll.correct : undefined, attachedMedia: files.media ?? placeMedia(poll.places?.media),
      solution: poll.solution ?? undefined, solutionEntities: poll.solution !== null ? solution : undefined, solutionMedia: files.solution ?? placeMedia(poll.places?.solution),
    });
  }
  if (plan.kind === 'checklist') return new Api.InputMediaTodo({ todo: checklistOf(plan.checklist) });
  if (plan.kind === 'contact') {
    const { phone, first_name: firstName, last_name: lastName, vcard } = plan.contact;
    return new Api.InputMediaContact({ phoneNumber: phone, firstName, lastName, vcard });
  }
  if (plan.kind === 'dice') return new Api.InputMediaDice({ emoticon: plan.dice });
  if (plan.kind === 'story') throw new GatewayError('INVALID_ARGUMENT', 'A story is sent with the record of its poster.');
  const location = plan.location;
  if (location.live_period !== null) {
    return new Api.InputMediaGeoLive({ geoPoint: geoPoint(location), period: location.live_period, heading: location.heading ?? undefined,
      proximityNotificationRadius: location.proximity_radius ?? undefined });
  }
  if (location.title !== null) {
    return new Api.InputMediaVenue({ geoPoint: geoPoint(location), title: location.title, address: location.address ?? '', provider: '', venueId: '', venueType: '' });
  }
  return new Api.InputMediaGeoPoint({ geoPoint: geoPoint(location) });
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * A question or an answer of a poll with its custom emoji, written as in Markdown: ![👍](tg://emoji?id=5368324170671202286). Telegram
 * keeps no other formatting there, so other markup stays as it is written. `where` names the text in a refusal.
 */
export function emojiText(source: string, where: string): { text: string; spans: Span[] } {
  let text = '';
  let last = 0;
  const spans: Span[] = [];
  for (const match of source.matchAll(/!\[([^\]\n]+)\]\(tg:\/\/emoji\?id=([^)\s]*)\)/g)) {
    const [whole, glyph, id] = match as unknown as [string, string, string];
    if (blank(glyph) || [...GRAPHEMES.segment(glyph)].length !== 1) {
      invalid(`${where}: a custom emoji is written ![glyph](tg://emoji?id=...) with one visible character as its glyph, the emoji shown where it cannot be; "${glyph}" is not one.`);
    }
    if (!/^-?[1-9]\d{0,18}$/.test(id)) invalid(`${where}: a custom emoji is written ![glyph](tg://emoji?id=...) with the decimal ID of its document; "${id}" is no such ID.`);
    text += source.slice(last, match.index);
    const span: Span = { offset: text.length, length: glyph.length, type: 'custom_emoji', document_id: id };
    try { entityOf(span); } catch { invalid(`${where}: "${id}" is no ID of a custom emoji.`); }
    spans.push(span);
    text += glyph;
    last = match.index + whole.length;
  }
  return { text: text + source.slice(last), spans };
}

/** A text with its ranges of formatting as Telegram takes it. */
export const styledText = (value: string, spans: Span[] = []): Api.TextWithEntities => new Api.TextWithEntities({ text: value, entities: spans.map(entityOf) });

/** Styles Telegram keeps in the title and the items of a checklist. It drops a link and code there without a word; the others are not sent. */
const CHECKLIST_STYLES = new Set(['bold', 'italic', 'underline', 'strike', 'spoiler', 'custom_emoji', 'formatted_date']);
const STYLE_NAMES: Record<string, string> = { text_url: 'a link', url: 'a link', code: 'code', pre: 'a code block', blockquote: 'a quote', mention_name: 'a mention' };

/** A title or an item of a checklist written in Markdown, with the styles Telegram keeps there. `where` names it in a refusal. */
export function checklistText(source: string, where: string): { text: string; spans: Span[] } {
  let compiled: ReturnType<typeof compileMarkup>;
  try {
    compiled = compileMarkup(source, 'markdown');
  } catch (err) {
    if (err instanceof GatewayError && err.code === 'INVALID_ARGUMENT') invalid(`${where}: ${err.message}`);
    throw err;
  }
  const other = compiled.spans.find(span => !CHECKLIST_STYLES.has(span.type));
  if (other) {
    invalid(`${where}: a checklist keeps bold, italic, underline, strikethrough, spoiler, custom emoji and dates, not ${STYLE_NAMES[other.type] ?? other.type}. `
      + 'Write it without that markup, or put a backslash before a character that is meant literally.');
  }
  return { text: compiled.text, spans: compiled.spans };
}

/** A text of a checklist for the preview: with its formatting as HTML tags when it has any, in quotes. */
export function checklistShown(text: string, spans: Span[] | undefined): string {
  return spans?.length ? `${visible(renderHtml(text, spans))} (formatting as HTML tags)` : visible(text);
}

/** A text in quotes as JSON writes it, with characters that hide or turn text around written as escapes: it reads as it is. */
function visible(value: string): string {
  return quoted(value).replace(HIDDEN, character => Array.from({ length: character.length }, (_unit, index) => `\\u${character.charCodeAt(index).toString(16).padStart(4, '0')}`).join(''));
}
const HIDDEN = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B\u200C\u200E\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]|\uDB40[\uDC00-\uDC7F]/g;

/** Items as Telegram takes them. The IDs are chosen by the sender: a new checklist numbers its items from `first`, which is 1. */
export function checklistItems(items: string[], first = 1, spans?: Span[][]): Api.TodoItem[] {
  return items.map((item, index) => new Api.TodoItem({ id: first + index, title: styledText(item, spans?.[index]) }));
}

function checklistOf(checklist: ChecklistSpec): Api.TodoList {
  return new Api.TodoList({ title: styledText(checklist.title, checklist.title_spans), list: checklistItems(checklist.items, 1, checklist.item_spans),
    othersCanAppend: checklist.others_can_add || undefined, othersCanComplete: checklist.others_can_mark || undefined });
}

const quoted = (value: string): string => JSON.stringify(value);

/** What others may do with a checklist, in words. */
export function checklistRights(checklist: Pick<ChecklistSpec, 'others_can_add' | 'others_can_mark'>): string {
  return `others ${checklist.others_can_mark ? 'may' : 'may not'} mark items, others ${checklist.others_can_add ? 'may' : 'may not'} add items`;
}

function pollOptions(poll: PollSpec, utc: (unix: number) => string): string {
  return [
    poll.quiz ? 'quiz' : 'poll', poll.public_voters ? 'votes are public' : 'anonymous', poll.multiple ? 'several answers per voter' : 'one answer per voter',
    ...(poll.open_answers ? ['voters can add answers'] : []), ...(poll.revoting_disabled ? ['a vote cannot be changed'] : []),
    ...(poll.shuffle ? ['answers in a random order for each voter'] : []), ...(poll.hide_results ? ['results hidden until it closes'] : []),
    ...(poll.subscribers_only ? ['only subscribers of more than 24 hours vote'] : []),
    ...(poll.countries.length ? [`only voters from ${poll.countries.map(code => country(code) ?? code).join(', ')}`] : []),
    ...(poll.close_period !== null ? [`closes ${span(poll.close_period)} after it is sent`] : []), ...(poll.close_date !== null ? [`closes at ${utc(poll.close_date)} UTC`] : []),
    ...(poll.close_period === null && poll.close_date === null ? ['open until it is closed by hand'] : []),
  ].join(', ');
}

/**
 * Preview lines of a special message. A short text of the author (an answer, a name, an address) is one
 * line without control characters and is shown quoted. A text that may span lines (the question, a
 * vCard) is shown by the caller between the markers. `solution` is the explanation of a quiz as it is displayed.
 */
export function describeSpecial(plan: SpecialPlan, utc: (unix: number) => string, solution: { shown: string; ranges: number } | null): string[] {
  if (plan.kind === 'poll') {
    const poll = plan.poll;
    return [
      `Poll: ${pollOptions(poll, utc)}.`,
      `Answers, ${poll.answers.length}: ${poll.answers.map((answer, index) => `${index + 1}. ${poll.answer_spans?.[index]?.length ? quoted(renderHtml(answer, poll.answer_spans[index]!)) : quoted(answer)}`).join('  ')}`,
      ...(poll.quiz ? [`Correct: answer ${poll.correct.map(index => index + 1).join(' and ')}.`] : []),
      ...(poll.solution !== null && solution ? [`Explanation shown after an answer, ${[...poll.solution].length} characters, ${
        solution.ranges ? `${solution.ranges} formatted ranges shown as HTML tags` : 'no formatting'}: ${quoted(solution.shown)}`] : []),
      // Every file is named with its digest, like any attachment: the preview shows no picture.
      ...(poll.media ? [`File shown with the poll: ${describeMedia(poll.media)}.`] : []),
      ...(poll.solution_media ? [`File shown with the explanation: ${describeMedia(poll.solution_media)}.`] : []),
      ...(poll.answer_media ?? []).flatMap((file, index) => (file ? [`File of answer ${index + 1}: ${describeMedia(file)}.`] : [])),
      ...(poll.places?.media ? [`Shown with the poll: ${describePlace(poll.places.media)}.`] : []),
      ...(poll.places?.solution ? [`Shown with the explanation: ${describePlace(poll.places.solution)}.`] : []),
      ...(poll.places?.answers ?? []).flatMap((place, index) => (place ? [`Shown with answer ${index + 1}: ${describePlace(place)}.`] : [])),
      ...(poll.question_spans?.length || poll.answer_spans?.some(spans => spans.length)
        ? ['Custom emoji show as HTML tags here; only an account with Telegram Premium sends them.'] : []),
    ];
  }
  if (plan.kind === 'checklist') {
    const { items } = plan.checklist;
    return [`Checklist: ${checklistRights(plan.checklist)}. Only an account with Telegram Premium creates one, marks its items or adds to it.`,
      `Items, ${items.length}: ${items.map((item, index) => `${index + 1}. ${checklistShown(item, plan.checklist.item_spans?.[index])}`).join('  ')}`];
  }
  if (plan.kind === 'contact') {
    const { phone, first_name: first, last_name: last, vcard } = plan.contact;
    // The two names are shown apart: "Ann Lee" as a first name is another contact than "Ann" with the last name "Lee".
    return [`Contact: first name ${quoted(first)}, ${last ? `last name ${quoted(last)}` : 'no last name'}, phone ${phone}. The message shares these details as written${vcard ? ', with the vCard shown below' : ''}.`];
  }
  if (plan.kind === 'dice') return [`Dice: ${plan.dice}. Telegram rolls the value when the message is sent; it is not known before.`];
  if (plan.kind === 'story') return [describeStory(plan.story, utc)];
  const location = plan.location;
  const point = `${location.lat.toFixed(6)}, ${location.lon.toFixed(6)}${location.accuracy !== null ? ` (accuracy ${location.accuracy} m)` : ''}`;
  if (location.live_period !== null) {
    return [`Live location: ${point}, shown as live ${location.live_period === LIVE_FOREVER ? 'until it is stopped' : `for ${span(location.live_period)}`}${location.heading !== null ? `, heading ${location.heading} degrees` : ''}`
      + `${location.proximity_radius !== null ? `, proximity alert at ${location.proximity_radius} m` : ''}. It stays where it was sent until tg_edit_post op=live_location moves or stops it.`];
  }
  if (location.title !== null) return [`Venue: ${quoted(location.title)}, ${quoted(location.address ?? '')}, at ${point}.`];
  return [`Location: ${point}.`];
}

const ranges = (entities: Api.TypeMessageEntity[] | undefined | null): string => JSON.stringify(entityFingerprints(coverageEntities(entities ?? [])).sort());

/**
 * Names of fields in which the delivered message differs from the approved poll, checklist, contact, location or
 * dice. `solution` are the approved ranges of a quiz explanation; `manual` reduces delivered ranges to
 * those an author can write, leaving out what Telegram detects itself, and answers null for ranges it
 * does not know. A field Telegram left out arrives as null or as undefined, and a flag that is not set
 * as false: all of them mean "absent".
 */
export function specialDifferences(plan: SpecialPlan, media: Api.TypeMessageMedia | undefined, solution: Api.TypeMessageEntity[] = [],
  manual: (entities: Api.TypeMessageEntity[] | undefined) => Api.TypeMessageEntity[] | null = entities => entities ?? [], stored: PollFileIds | null = null): string[] {
  const diff: string[] = [];
  if (plan.kind === 'poll') {
    if (media?.className !== 'MessageMediaPoll') return ['poll'];
    const poll = plan.poll;
    const sent = media.poll;
    // Custom emoji are compared as approved; Telegram keeps no other formatting there.
    const emoji = (text: Api.TextWithEntities | undefined, spans: Span[] | undefined): boolean => {
      const delivered = manual(text?.entities);
      return delivered !== null && ranges(delivered) === ranges((spans ?? []).map(entityOf));
    };
    if (sent.question.text !== poll.question || !emoji(sent.question, poll.question_spans)) diff.push('question');
    // Voters may have added answers to a poll that allows it: the approved ones still come first, in order.
    const answers = sent.answers.map(answer => answer.text.text);
    const same = poll.open_answers ? answers.length >= poll.answers.length : answers.length === poll.answers.length;
    if (!same || poll.answers.some((answer, index) => answers[index] !== answer || !emoji(sent.answers[index]!.text, poll.answer_spans?.[index]))) diff.push('answers');
    const flags: Array<[string, boolean, boolean | undefined]> = [['public_voters', poll.public_voters, sent.publicVoters], ['multiple', poll.multiple, sent.multipleChoice],
      ['quiz', poll.quiz, sent.quiz], ['open_answers', poll.open_answers, sent.openAnswers], ['revoting_disabled', poll.revoting_disabled, sent.revotingDisabled],
      ['shuffle', poll.shuffle, sent.shuffleAnswers], ['hide_results', poll.hide_results, sent.hideResultsUntilClose], ['subscribers_only', poll.subscribers_only, sent.subscribersOnly]];
    for (const [name, approved, delivered] of flags) if (approved !== (delivered === true)) diff.push(name);
    if ((sent.countriesIso2 ?? []).join(',') !== poll.countries.join(',')) diff.push('countries');
    // Telegram answers a timer with the period, the moment it ends, or both, and a poll without one with neither.
    const period = sent.closePeriod ?? null;
    const date = sent.closeDate ?? null;
    const timed = poll.close_period !== null || poll.close_date !== null;
    if (poll.close_period !== null && period !== poll.close_period) diff.push('close_in');
    if (poll.close_date !== null && date !== poll.close_date) diff.push('close_at');
    if (!timed && (period !== null || date !== null)) diff.push('close_in');
    // A poll with a timer closes by itself; without one, a closed poll is not what was approved.
    if (!timed && sent.closed === true) diff.push('closed');
    // The author of a quiz sees its key and explanation; they are compared when Telegram returns them.
    const results = media.results;
    // Results without a marked answer do not show the key (Telegram may send them reduced): that is "not returned", not "wrong".
    const key = (results.results ?? []).flatMap((voters, index) => (voters.correct ? [index] : []));
    if (poll.quiz && key.length && key.join(',') !== poll.correct.join(',')) diff.push('correct');
    // The files of the poll. Each is compared like a single attachment and, where the gateway knows what Telegram stored for it,
    // by that very photo or document: two pictures of one shape that changed places are not the approved poll.
    const present = (file: Api.TypeMessageMedia | null | undefined): Api.TypeMessageMedia | undefined => (file && file.className !== 'MessageMediaEmpty' ? file : undefined);
    // A difference names its place and says what differs there: "media (spoiler)", "answer 2 media (another file)".
    const place = (name: string, file: MediaSpec | null | undefined, shown: Api.TypeMessageMedia | undefined, kept: string | null | undefined, spot?: PollPlace | null): void => {
      if (spot) { const reason = placeDifference(spot, shown); if (reason) diff.push(`${name} (${reason})`); return; }
      if (!file) { if (shown !== undefined) diff.push(`${name} (not approved)`); return; }
      if (shown === undefined) { diff.push(`${name} (missing)`); return; }
      const reasons = mediaDifferences(file, shown).map(reason => (reason === 'media' ? 'another kind' : reason));
      if (reasons.length === 0 && kept != null && storedId(shown) !== kept) reasons.push('another file');
      if (reasons.length) diff.push(`${name} (${reasons.join(', ')})`);
    };
    place('media', poll.media, present((media as { attachedMedia?: Api.TypeMessageMedia | null }).attachedMedia), stored?.media, poll.places?.media);
    poll.answers.forEach((_answer, index) => {
      place(`answer ${index + 1} media`, poll.answer_media?.[index], present((sent.answers[index] as { media?: Api.TypeMessageMedia | null } | undefined)?.media), stored?.answers[index],
        poll.places?.answers?.[index]);
    });
    // The author of a quiz is shown the file of the explanation with the key and the explanation: when those came back, so must the file.
    // A reader who is shown neither is not shown the file either: that is "not returned", not "missing".
    const explained = present((results as { solutionMedia?: Api.TypeMessageMedia | null }).solutionMedia);
    const authorView = (results.results ?? []).some(voters => voters.correct) || results.solution != null;
    if ((!poll.solution_media && !poll.places?.solution) || explained !== undefined || authorView) place('solution_media', poll.solution_media, explained, stored?.solution, poll.places?.solution);
    if (poll.solution !== null && results.solution != null) {
      // A link or a mention that Telegram marks by itself in the explanation is not formatting of the author.
      const delivered = manual(results.solutionEntities ?? undefined);
      if (results.solution !== poll.solution) diff.push('solution');
      else if (delivered === null || ranges(delivered) !== ranges(solution)) diff.push('solution_formatting');
    }
    return diff;
  }
  if (plan.kind === 'checklist') {
    if (media?.className !== 'MessageMediaToDo') return ['checklist'];
    const checklist = plan.checklist;
    const sent = media.todo;
    // The formatting is compared as approved. A link or mention Telegram marks by itself is no range of the author.
    const formatted = (text: Api.TextWithEntities | undefined, spans: Span[] | undefined): boolean => {
      const delivered = manual(text?.entities);
      return delivered === null || ranges(delivered) !== ranges((spans ?? []).map(entityOf));
    };
    if (sent.title.text !== checklist.title || formatted(sent.title, checklist.title_spans)) diff.push('title');
    // Others may have added items to a checklist that allows it: the approved ones still come first, in order, numbered from 1.
    const items = sent.list;
    const same = checklist.others_can_add ? items.length >= checklist.items.length : items.length === checklist.items.length;
    if (!same || checklist.items.some((item, index) => items[index]?.id !== index + 1 || items[index]?.title.text !== item || formatted(items[index]?.title, checklist.item_spans?.[index]))) diff.push('items');
    if ((sent.othersCanAppend === true) !== checklist.others_can_add) diff.push('others_can_add');
    if ((sent.othersCanComplete === true) !== checklist.others_can_mark) diff.push('others_can_mark');
    return diff;
  }
  if (plan.kind === 'contact') {
    if (media?.className !== 'MessageMediaContact') return ['contact'];
    const digits = (value: string): string => value.replace(/\D/g, '');
    if (digits(media.phoneNumber) !== digits(plan.contact.phone)) diff.push('phone');
    if (media.firstName !== plan.contact.first_name) diff.push('first_name');
    if (media.lastName !== plan.contact.last_name) diff.push('last_name');
    if ((media.vcard ?? '') !== plan.contact.vcard) diff.push('vcard');
    return diff;
  }
  if (plan.kind === 'dice') {
    if (media?.className !== 'MessageMediaDice') return ['dice'];
    return plain(media.emoticon) === plain(plan.dice) ? [] : ['dice'];
  }
  // The message shows the story of its poster: the same story, by its poster and its ID there.
  if (plan.kind === 'story') return media?.className === 'MessageMediaStory' && media.id === plan.story.id && peerKeyOfPeer(media.peer) === plan.story.peer ? [] : ['story'];
  const location = plan.location;
  const expected = location.live_period !== null ? 'MessageMediaGeoLive' : location.title !== null ? 'MessageMediaVenue' : 'MessageMediaGeo';
  if (media?.className !== expected) return ['location'];
  const geo = (media as Api.MessageMediaGeo | Api.MessageMediaVenue | Api.MessageMediaGeoLive).geo;
  if (geo.className !== 'GeoPoint' || !(metersBetween(location, { lat: geo.lat, lon: geo.long }) <= GEO_TOLERANCE_METERS)) diff.push('coordinates');
  else if ((geo.accuracyRadius ?? null) !== location.accuracy) diff.push('accuracy');
  if (media.className === 'MessageMediaVenue' && (media.title !== location.title || media.address !== location.address)) diff.push('venue');
  if (media.className === 'MessageMediaGeoLive') {
    if (media.period !== location.live_period) diff.push('live_for');
    if ((media.heading ?? null) !== location.heading) diff.push('heading');
    if ((media.proximityNotificationRadius ?? null) !== location.proximity_radius) diff.push('proximity_radius');
  }
  return diff;
}

/** What a refusal of Telegram means for a poll, checklist, contact, location or dice, where its code alone would not tell. */
const HINTS: Record<string, string> = {
  POLL_QUESTION_INVALID: 'Telegram does not accept this poll question. Keep it to one short text without unusual characters.',
  POLL_ANSWERS_INVALID: 'Telegram does not accept this number of answers for the poll.',
  POLL_ANSWER_INVALID: 'Telegram does not accept one of the answers. Keep each to 1 to 100 characters.',
  POLL_OPTION_INVALID: 'Telegram does not accept one of the answers. Keep each to 1 to 100 characters.',
  POLL_OPTION_DUPLICATE: 'Telegram found two equal answers in the poll.',
  POLL_UNSUPPORTED: 'This chat does not take polls of this kind.',
  QUIZ_MULTIPLE_INVALID: 'Telegram does not accept a quiz with several answers per voter here. Name one correct answer and leave "multiple" out.',
  QUIZ_CORRECT_ANSWERS_EMPTY: 'Telegram wants a correct answer for the quiz.',
  QUIZ_CORRECT_ANSWERS_TOO_MUCH: 'Telegram accepts fewer correct answers for this quiz. Name one.',
  QUIZ_CORRECT_ANSWER_INVALID: 'Telegram does not accept the correct answer of the quiz.',
  BROADCAST_PUBLIC_VOTERS_FORBIDDEN: 'A poll in a channel is anonymous. Omit public_voters.',
  CHAT_SEND_POLL_FORBIDDEN: 'This chat does not let the account send polls.',
  ANONYMOUS_OPEN_INVALID: 'Voters cannot add answers to an anonymous poll. Omit open_answers.',
  EMOTICON_INVALID: 'Telegram does not roll this emoji.',
  PHONE_NUMBER_INVALID: 'Telegram does not accept this phone number for a contact.',
};

/** What a refusal of Telegram means for a message that shows a story; these codes mean something else for the other kinds. */
const STORY_HINTS: Record<string, string> = {
  STORY_ID_INVALID: 'Telegram does not find the story: it expired or was deleted.',
  MEDIA_EMPTY: 'Telegram does not find the story: it expired or was deleted.',
  CHAT_FORWARDS_RESTRICTED: 'The story protects its content: Telegram lets it be neither forwarded nor shared.',
};

/**
 * A story as the preview names it: its media and dates, then what the gateway states about the rest, its caption with any hidden link
 * among it. The caption itself follows between the markers, as content of the story.
 */
export function describeStory(story: StorySpec, when: (unix: number) => string): string {
  const what = story.media === 'other' ? 'a story' : `a story with a ${story.media}`;
  return `Story: ${what}, story ${story.id} of its poster, posted at ${when(story.date)} UTC, ${story.expires === null ? 'kept on the profile' : `shown until ${when(story.expires)} UTC`}`
    + `; ${story.facts.join('; ')}. The message shows the story itself, as its poster keeps it: `
    + 'an edit of the story shows in the message, and the message shows that the story expired once it did. Nothing of it is written by the gateway.';
}

export function specialHint(telegramCode: string | undefined, kind: SpecialPlan['kind']): string | undefined {
  // Telegram answers this for any media a chat does not take: the kind of the request says what it was.
  if (telegramCode === 'MEDIA_INVALID') return `Telegram does not accept this ${kind} in this chat.`;
  if (telegramCode === 'PREMIUM_ACCOUNT_REQUIRED') {
    return kind === 'checklist' ? 'Only an account with Telegram Premium creates a checklist, marks its items or adds to it.' : `Telegram sends this ${kind} only from an account with Telegram Premium.`;
  }
  // A custom emoji Telegram does not know, or does not let this account use, refuses the whole poll or checklist.
  if (telegramCode === 'DOCUMENT_INVALID' && (kind === 'poll' || kind === 'checklist')) return `A custom emoji of the ${kind} is unknown to Telegram or not available to this account.`;
  if (telegramCode === 'ATTACH_MEDIA_TYPE_INVALID' && kind === 'poll') return 'Telegram does not take one of these attachments at that place of the poll.';
  if (telegramCode && kind === 'story' && STORY_HINTS[telegramCode]) return STORY_HINTS[telegramCode];
  return telegramCode ? HINTS[telegramCode] : undefined;
}
