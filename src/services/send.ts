/**
 * Delivery of an approved publishing plan. The request is built only from the immutable plan. The
 * submission boundary is journaled before the network call, Telegram's acknowledgement is journaled
 * before any read-back, and the delivered message is compared with the plan. Nothing here retries:
 * an uncertain submission stays uncertain until evidence resolves it.
 */
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { parsePeerKey } from '../core/chatId.js';
import { peerKeyOfPeer, toInputChannel, toInputPeer, toInputUser } from '../core/entities.js';
import { sha256Hex } from '../core/crypto.js';
import { GatewayError, isGatewayError } from '../core/errors.js';
import type { Logger } from '../core/log.js';
import { safeLabel, unquotable } from '../policy/envelope.js';
import type { Tg, TgCallOptions } from '../core/tg.js';
import type { ScopeAction } from '../policy/scopes.js';
import type { EntityRecord } from '../storage/port.js';
import { OFFER_STEP, PROCESSING_MS, type IntentRecord, type IntentState, type SendStore, type StepRecord, type StepState } from '../writegate/sendStore.js';
import type { WriteStore } from '../writegate/store.js';
import { PAGE_MAX, type HistoryPage, type HistoryService } from './history.js';
import { entityFingerprints } from './linkEdit.js';
import { messageLink } from './links.js';
import type { AssetService } from './assets.js';
import { checkSpans, coverageEntities, describeEntity, entityOf, isAutomatic, type Span } from './postEntities.js';
import { allowsCaption, heldMedia, mediaDifferences, named, paidDifferences, PART_BYTES, uploadedMedia, uploadMinutes, uploadParts, type HeldCompanions, type StoredCompanions } from './sendMedia.js';
import { forwardDifferences, forwardHint, sourceMessage, storyContent, type ForwardedMessage, type SourceMessage } from './sendForward.js';
import { seriesDigest, type QueueMessage } from './queueEntry.js';
import { quoteDifferences, quoteHint, sourceDigest } from './sendQuote.js';
import { readQuotePieces, richQuoteLength } from './richQuote.js';
import { discussionRoot } from './comments.js';
import type { DirectService } from './direct.js';
import { answeredDigest, protectedAnswer, sameChecklistItem, samePollOption } from './sendRoute.js';
import { inputRichMessage, quoteRichText, readRich, RICH_VERSION, richDifferences, richHint, stableJson, richLimitProblem, richLimits, richStats, queuedRichDifferences, withFiles, type HeldRichFile, type RichDoc, type RichFileKind, type RichLimits } from './richMessage.js';
import { partError, planAttachments, planMessages, SCHEDULE_HORIZON_SECONDS, utc, WHEN_ONLINE, type SuggestSpec, type AlbumPlan, type DraftPlan, type DraftView, canonicalJson, effectSpelling, type EffectSpec, type StoryPlan, type StorySpec, type DirectRoute, type ForwardItem, type ForwardPlan, type MediaPlan, type PaidPlan, type MediaSpec, type PartPlan, type PartsPlan, type SendPlan, type TextPlan } from './sendPayload.js';
import { assertOpens, checkSpecial, listedDice, pollFilePlaces, pollFileProblem, specialDifferences, specialHint, specialMedia, storedId, uploadTimeProblem, type PollFileIds, type PollFiles, type SpecialLimits } from './sendSpecial.js';
import { cardMedia, readCard, sameCardUrl } from './webPreview.js';
import type { WriteService } from './write.js';

export interface SendDeps {
  tg: Tg;
  store: SendStore;
  journal: WriteStore;
  write: WriteService;
  history: HistoryService;
  /** The direct messages of channels, read afresh at confirmation. */
  direct: DirectService;
  assets: AssetService;
  /** The approved chat after the current account-grant and scope checks. Never resolves a username. */
  chat(userId: string, accountId: string, chatKey: string, action: ScopeAction): EntityRecord;
  profileCanWrite(userId: string): boolean;
  mentionUser(accountId: string, id: string): EntityRecord | null;
  now(): number;
  /** Seconds a schedule date must still be ahead when the send request leaves. */
  minLeadSeconds: number;
  /** Stars one account may spend in a UTC day (owner setting TG_MCP_STARS_DAY_MAX), read when a request leaves. 0 spends none. */
  starsDayMax?(): number;
  /**
   * A request sent at `since` journaled queue entries of messages Telegram publishes itself later: what Telegram said of them a moment
   * earlier, after that request was sent, applies now.
   */
  queueJournaled?(accountId: string, telegramUserId: string, chatKey: string, since: number): void;
  log: Logger;
}

export interface SendOutcome {
  state: IntentState;
  /** Outcome evidence without message content. */
  result: Record<string, unknown>;
  /** A definite refusal to rethrow to the confirming caller. */
  error?: GatewayError;
}

/**
 * Longest wait of the send request for the account queue once its file is uploaded: a full minute of
 * the gateway's own limit, or a pause Telegram imposed on the account meanwhile (up to five minutes).
 * A finished transfer is worth that wait; the schedule window is checked again when the wait ends.
 */
const SEND_AFTER_UPLOAD_WAIT_MS = 6 * 60_000;

/**
 * Why an unscheduled message has a queue ID instead of a message ID, as Telegram said it: a video it is still processing, or nothing.
 * `watched`: whether op=status reads the post back once Telegram has named it.
 */
function queueReason(video: boolean, watched: boolean): string {
  return `${video ? 'Telegram is still processing the video and publishes the message itself when that is done.'
    : 'Telegram answered with an entry of the schedule queue, although no schedule was asked for, and did not say why.'} The ID is a queue entry, not a post. `
    + (watched ? 'When Telegram tells the gateway the ID of the post, op=status reads it' : UNWATCHED);
}
/** The end of that reason for a plan that reads nothing back. */
export const UNWATCHED = 'With receipt_only nothing is read back: op=status gives the ID of the post once Telegram has told the gateway, if the gateway was running then';
/** The end of that reason as builds before this one wrote it: they did not follow the entry at all. */
const UNWATCHED_BEFORE = 'With receipt_only the gateway does not look when that happens; read the chat later';
/** Whether a reason says that the gateway reads nothing back of an entry: `now` follows Telegram's word of the post, `before` nothing. */
export function unwatched(reason: unknown): 'now' | 'before' | null {
  return typeof reason !== 'string' ? null : reason.endsWith(UNWATCHED) ? 'now' : reason.endsWith(UNWATCHED_BEFORE) ? 'before' : null;
}
/** Some items of an album are published and the others are still in the queue. */
function processingSome(video: boolean, watched: boolean): string {
  return `Telegram has published some items of the album and still holds the others in the queue${video ? ' while it processes their video' : ''}. `
    + (watched ? 'When Telegram tells the gateway the IDs of their posts, op=status reads them' : UNWATCHED);
}
/** The entry left the queue and nobody said what became of it; `items` names the items of an album it concerns. */
function goneReason(video: boolean, items?: number[]): string {
  const many = items !== undefined && items.length > 1;
  const which = !items ? 'The queue entry is' : `The queue ${many ? 'entries' : 'entry'} of item${many ? 's' : ''} ${items.join(', ')} ${many ? 'are' : 'is'}`;
  return `${which} gone, and Telegram did not tell the gateway what ${many ? 'they' : 'it'} became: it may have published ${many ? 'them' : video && !items ? 'the video' : 'it'} while the gateway `
    + `was not running, or the ${many ? 'entries were' : 'entry was'} deleted. The gateway does not guess which post it is. Read the chat to see it`;
}

/** Whether the gateway follows the queue entry of a scheduled plan to its post: a rich message, which the queue may not show whole, scheduled once. */
function followsEntry(plan: SendPlan): boolean {
  return plan.kind === 'rich' && plan.schedule_at !== null && plan.schedule_at !== WHEN_ONLINE && plan.repeat === undefined;
}
/**
 * The entry of a rich message left the schedule queue. `removed`: Telegram said that it removed the entry and named no post for it;
 * `unfollowed`: the gateway had stopped following it; `lost`: it followed the entry and has no word that names the post.
 */
export function goneRich(cause: 'removed' | 'unfollowed' | 'lost'): string {
  const what = {
    removed: ': Telegram said that it removed the entry and named no post for it, as when an entry is deleted',
    unfollowed: ', and the gateway did not follow it: it had been changed to repeat, or to wait until the recipient is online. Telegram may have published it',
    lost: ', and the gateway does not know what became of it: Telegram may have published it while the gateway was not running or not connected, more than a day after the date the gateway knew, '
      + 'under a queue ID that another request holds as well, or before op=status was asked about an entry that version 0.4.0 or an earlier one queued, or the entry was deleted',
  }[cause];
  return `The queue entry is gone${what}. The gateway does not guess which post it is. Read the chat to see it`;
}
/** What becomes of the comparison of a rich message that waits in the schedule queue. `later`: whether the gateway follows it to its post. */
function comparedLater(later: boolean): string {
  return later ? 'Once it is published, op=status reads the post and compares it, if the gateway was running and connected at that moment' : 'Read the chat once it is published';
}
/** Why a rich message in the schedule queue was not compared, or not whole. */
function unreadableReason({ shown, blocks, differences }: ReturnType<typeof queuedRichDifferences>, later: boolean): string {
  const why = shown === 'nothing' ? 'Telegram did not return the content of this rich message from the schedule queue, so the content was not compared: this is no sign that it differs'
    : differences.includes('rich_content') ? 'Telegram returned only a part of this rich message from the schedule queue: that part is not as approved, and the rest was not compared'
      : `Telegram returned only ${blocks ? `the first ${blocks.returned} of the ${blocks.approved} blocks` : 'a part'} of this rich message from the schedule queue${blocks ? ', as it does with a long one' : ''}, and the rest was not compared: this is no sign that it differs`;
  return `${why}. ${comparedLater(later)}`;
}
/** How far from its time a post published from its queue entry may stand: earlier, someone published it by hand; later, someone moved it. */
const EARLY_SECONDS = 60;
const LATE_SECONDS = 300;

/**
 * A report of messages Telegram, or some of them, still holds in the queue of a chat to publish them itself later, or of a plan of several
 * parts whose part does. An entry that is gone is not waited for.
 */
export function awaitsPublication(report: Record<string, unknown> | undefined): boolean {
  return (report?.namespace === 'scheduled' || report?.processing_pending === true) && report?.processing_done !== true;
}

/** `processing`: an unscheduled message came back as a queue entry; `videoProcessing`: Telegram marked it as a video it is still processing. */
interface Evidence { messageId: number | null; namespace: 'published' | 'scheduled'; videoProcessing?: boolean }

interface UpdatesLike {
  className?: string;
  id?: number;
  updates?: Array<{ className?: string; id?: number; randomId?: { toString(): string }; message?: { id?: number; videoProcessingPending?: boolean } }>;
}

/**
 * The ID Telegram assigned to this exact request, and the ID space it belongs to. Other updates in
 * the same reply can describe unrelated messages, so only the one bound to our random_id counts.
 */
export function sendEvidence(reply: unknown, randomId: string, scheduleRequested: boolean): Evidence {
  const r = reply as UpdatesLike | null;
  if (r && typeof r === 'object' && r.className === 'UpdateShortSentMessage' && typeof r.id === 'number') {
    return { messageId: r.id, namespace: 'published' };
  }
  const updates = r && typeof r === 'object' && Array.isArray(r.updates) ? r.updates : [];
  const bound = updates.find(u => u?.className === 'UpdateMessageID' && u.randomId?.toString() === randomId && typeof u.id === 'number');
  if (!bound) return { messageId: null, namespace: scheduleRequested ? 'scheduled' : 'published' };
  const carrier = updates.find(u => u?.message?.id === bound.id && /^UpdateNew(?:Scheduled|Channel)?Message$/.test(u.className ?? ''));
  const namespace = carrier ? (carrier.className === 'UpdateNewScheduledMessage' ? 'scheduled' : 'published') : scheduleRequested ? 'scheduled' : 'published';
  // Why an entry is in the queue is what Telegram says of it, not what the gateway guesses.
  const processing = namespace === 'scheduled' && (carrier?.message as { videoProcessingPending?: boolean } | undefined)?.videoProcessingPending === true;
  return { messageId: bound.id!, namespace, ...(processing ? { videoProcessing: true } : {}) };
}

function fingerprints(entities: Api.TypeMessageEntity[]): string[] {
  return entityFingerprints(coverageEntities(entities)).sort();
}

/** Formatting the author applied. Ranges Telegram detects on its own (URLs, @mentions, hashtags) are not part of the plan. */
function manualEntities(entities: Api.TypeMessageEntity[] | undefined): Api.TypeMessageEntity[] | null {
  const kept: Api.TypeMessageEntity[] = [];
  for (const entity of entities ?? []) {
    let span: Span;
    try { span = describeEntity(entity); } catch { return null; }
    if (!isAutomatic(span.type)) kept.push(entityOf(span));
  }
  return kept;
}

/** A message as Telegram returns it. `savedPeerId`, the reader of a thread of direct messages, is parsed but not in the types of teleproto. */
// The SDK reads the suggestion of a message, which its type of a message does not declare.
type Delivered = Api.Message & { invertMedia?: boolean; silent?: boolean; effect?: { toString(): string } | null; savedPeerId?: Api.TypePeer; scheduleRepeatPeriod?: number;
  suggestedPost?: Api.TypeSuggestedPost };

/** The suggestion of a plan, when it is one. */
const suggestionOf = (plan: unknown): SuggestSpec | undefined => (plan as { suggest?: SuggestSpec }).suggest;

/**
 * The Stars a plan offers for a suggested post that this account pays: a reader suggesting to a channel. A channel that suggests a post
 * to a reader offers nothing of its own; the reader pays it if they approve.
 */
export function offeredStars(plan: unknown): number {
  const suggest = suggestionOf(plan);
  return suggest && (plan as { direct?: DirectRoute }).direct?.reader === undefined ? suggest.price : 0;
}

/** The suggestion a request carries: the Stars offered and the time of publication, each when the plan names it. */
function suggestedPost(plan: unknown): Api.SuggestedPost | undefined {
  const suggest = suggestionOf(plan);
  if (!suggest) return undefined;
  return new Api.SuggestedPost({ ...(suggest.price > 0 ? { price: new Api.StarsAmount({ amount: bigInt(suggest.price), nanos: 0 }) } : {}),
    ...(suggest.at !== null ? { scheduleDate: suggest.at } : {}) });
}

/** Whether the delivered message is the approved suggestion: its price and time, still waiting for the other side. */
function suggestionDifferences(plan: unknown, message: Delivered): string[] {
  const suggest = suggestionOf(plan);
  const got = message.suggestedPost;
  if (!suggest) return got ? ['suggestion'] : [];
  if (!got) return ['suggestion'];
  // A price in TON is not one this gateway offers.
  const price = got.price?.className === 'StarsAmount' ? Number(String(got.price.amount)) : got.price ? NaN : 0;
  return price !== suggest.price || (got.scheduleDate ?? null) !== suggest.at || got.accepted === true || got.rejected === true ? ['suggestion'] : [];
}
/** Where a plan leads besides its chat. A plan of several parts carries only the comments its parts go to. */
type RouteFields = Partial<Pick<TextPlan, 'reply_chat' | 'reply_source' | 'reply_story' | 'poll_option' | 'checklist_item' | 'thread' | 'direct'>>;
/** The route fields of any plan. */
function routeOf(plan: SendPlan): RouteFields {
  return plan;
}
/** A plan that becomes exactly one message the gateway writes. */
type SinglePlan = Exclude<SendPlan, AlbumPlan | ForwardPlan | PartsPlan | DraftPlan>;
/** A plan that is one request to Telegram. A plan of several parts is one such plan per part. */
type RequestPlan = Exclude<SendPlan, PartsPlan | DraftPlan>;
type SendRequest = Api.messages.SendMessage | Api.messages.SendMedia | Api.messages.SendMultiMedia | Api.messages.ForwardMessages;

/** The messages the parts of one request quote: read together for the first part that needs one of them. */
interface QuotedSources { ids: number[]; read?: Delivered[]; /** Long rich messages read whole, by ID. */ wholes?: Map<number, Delivered> }

/** What one pass over the parts of a request has read of the account and the chat: read for the first part that needs it, used for every other. */
export interface AccountFacts {
  /** The senders Telegram offers in this chat, read once for all parts. */
  sendAs?: SendAsOption[];
  posts?: boolean;
  text?: number;
  media?: { caption: number; parts: number; premium: boolean; app: Api.help.TypeAppConfig };
  /** The configuration of the account, from whichever check read it first. */
  app?: Api.help.TypeAppConfig;
  topic?: boolean;
  /** The comments of the post the parts go to were checked. */
  thread?: boolean;
  /** The messages of the chat the parts answer, and what one reading found of them. */
  targets?: number[];
  found?: Pick<HistoryPage, 'messages' | 'raw'>;
  quoted?: QuotedSources;
}

/** The files of a plan of several parts are uploaded one part after another: their progress is counted together and noted on the first step of the plan. */
interface UploadMeter { uploaded: number; total: number; first: StepRecord }

/** One message of a plan as the journal or a fresh acknowledgement knows it. */
export type Member = Pick<StepRecord, 'messageId' | 'namespace'> & Partial<Pick<StepRecord, 'intentId' | 'step' | 'member'>> & { evidence?: StepRecord['evidence']; state?: StepState };

/** The owner stopped the request. That holds for all of it, so it is never named as the refusal of one part. */
class OwnerStop extends GatewayError {}

/** A refusal about one part of a plan says which part it is about. */
async function inPart<T>(index: number, run: () => Promise<T> | T): Promise<T> {
  try { return await run(); } catch (err) { throw err instanceof OwnerStop ? err : partError(index, err); }
}

/** The messages the parts of a plan quote, to be read together. */
function quotedBy(plan: PartsPlan): QuotedSources {
  return { ids: [...new Set(plan.parts.flatMap(part => (part.quote && part.reply_to !== null ? [part.reply_to] : [])))] };
}

/** What a part of a plan reports about itself, without message content. */
export interface PartReport { part: number; state: IntentState; [fact: string]: unknown }

/**
 * Why the parts after one of them were not sent. `not_sent`: the part was refused. `unknown`: its outcome is unknown.
 * `owner`: the owner stopped the request before the part was sent. `processing`: Telegram publishes its video itself, later. `incomplete`: Telegram accepted it and returned no ID for some of it.
 */
export interface PartStop { part: number; state: 'not_sent' | 'unknown' | 'owner' | 'processing' | 'incomplete'; code?: unknown; message?: unknown; telegram_code?: unknown; retry_after?: unknown }

/** What an accepted part reports that keeps the parts after it from being sent, or null. */
function stopAfter(report: PartReport): 'processing' | 'incomplete' | null {
  return report.namespace === 'scheduled' || report.processing_pending === true || report.processing_done === true ? 'processing'
    : report.message_id === null || report.missing_items !== undefined ? 'incomplete' : null;
}

/**
 * The parts of a plan as its journal proves them, one step per part. Nothing is read from Telegram. While the plan
 * runs, a part that has its turn is `executing` and one that still waits for it is `prepared`.
 */
export function journaledParts(steps: StepRecord[], running = false): PartReport[] {
  return [...new Set(steps.map(step => step.step))].map((index): PartReport => {
    const own = steps.filter(step => step.step === index);
    const part = index + 1;
    if (own.some(step => step.state === 'acknowledged' || step.state === 'verified')) {
      const ids = own.map(step => step.messageId);
      const missing = ids.flatMap((id, member) => (id === null ? [member + 1] : []));
      const gaps = missing.length > 0 && missing.length < ids.length;
      return { part, state: own.every(step => step.state === 'verified') ? 'verified' : gaps ? 'partial' : 'acknowledged_unverified',
        message_id: ids.find(id => id !== null) ?? null, ...(own.length > 1 ? { message_ids: ids } : {}), ...(gaps ? { missing_items: missing } : {}),
        ...(own.some(step => step.namespace === 'scheduled') ? { namespace: 'scheduled' } : {}) };
    }
    if (running && own.every(step => step.state === 'planned')) return { part, state: 'prepared' };
    if (running && own.some(step => step.state === 'submitting')) return { part, state: 'executing' };
    const { code, retry_after } = own[0]!.evidence ?? {};
    return { part, state: own.some(step => step.state === 'submitting' || step.state === 'unknown') ? 'unknown' : 'not_sent',
      ...(typeof code === 'string' ? { code } : {}), ...(typeof retry_after === 'number' ? { retry_after } : {}) };
  });
}

/** Why an interrupted plan ended where it did, from its journal alone: the same facts its executor would have reported. */
export function journaledStop(steps: StepRecord[]): PartStop | null {
  const reports = journaledParts(steps);
  const index = reports.findIndex(report => report.state === 'not_sent' || report.state === 'unknown');
  if (index === -1) return null;
  const before = index > 0 ? stopAfter(reports[index - 1]!) : null;
  if (before) return { part: index, state: before };
  const evidence = steps.find(step => step.step === index)!.evidence ?? {};
  if (evidence.owner_stop === true) return { part: index + 1, state: 'owner' };
  const facts = { ...(typeof evidence.telegram_code === 'string' ? { telegram_code: evidence.telegram_code } : {}), ...(typeof evidence.retry_after === 'number' ? { retry_after: evidence.retry_after } : {}) };
  if (reports[index]!.state === 'unknown') return { part: index + 1, state: 'unknown', code: evidence.code ?? 'UNAVAILABLE', message: 'Telegram did not return a definitive result', ...facts };
  return { part: index + 1, state: 'not_sent', code: evidence.code ?? 'UNAVAILABLE', message: typeof evidence.code === 'string' ? 'It was refused' : 'The gateway was interrupted before it was sent', ...facts };
}

/**
 * What of a request of several parts can be sent after all: the first part that was not sent, once everything before it is
 * certain. Otherwise the reason it cannot, with what to do.
 */
export function unsentRest(intentId: string, reports: PartReport[]): { from: number } | { refusal: string } {
  const from = reports.findIndex(report => report.state === 'not_sent');
  const numbers = (found: PartReport[]): string => `part${found.length > 1 ? 's' : ''} ${found.map(report => report.part).join(', ')}`;
  const unsure = reports.filter(report => report.state === 'unknown' || report.missing_items !== undefined || (report.state !== 'not_sent' && report.message_id === null && report.processing_done !== true));
  if (unsure.length) {
    return { refusal: `It is not known whether all of ${numbers(unsure)} of intent ${intentId} arrived, so the rest is not sent after it. Check the chat for it. Then send what is missing as a new request.` };
  }
  if (from < 1 || reports.slice(from).some(report => report.state !== 'not_sent')) return { refusal: `Intent ${intentId} has no unsent rest after a part that is in the chat.` };
  const video = reports.slice(0, from).find(report => awaitsPublication(report));
  const held = !video ? '' : video.video_processing_pending === true ? `Telegram is still processing the video of part ${video.part} of intent ${intentId} and publishes it itself`
    : `Telegram still holds part ${video.part} of intent ${intentId} in the schedule queue and publishes it itself`;
  if (video && unwatched(video.reason) === 'before') {
    return { refusal: `${held}, and with "verify":"receipt_only" the gateway does not look when that happens. Look for it in the chat, then send the rest as a new request.` };
  }
  if (video && unwatched(video.reason) === 'now') {
    return { refusal: `${held}, and with "verify":"receipt_only" the gateway does not read the queue. `
      + 'op=status gives the ID of the post once Telegram has told the gateway; otherwise look for it in the chat, then send the rest as a new request.' };
  }
  if (video) return { refusal: `${held}. Read it with op=status until that says that ${video.video_processing_pending === true ? 'the video' : 'it'} is published, then call op=resume again.` };
  return { from };
}

/** What a draft with an effect holds besides its text, in words. */
const EFFECT_EXTRA = 'a message effect';

/**
 * The draft Telegram returned for a dialog, as the gateway shows and compares it, or null when the chat has none. Formatting this
 * build cannot name counts in the digest, so a draft that differs only in it is still another draft.
 */
export function draftView(draft: unknown): DraftView | null {
  // Telegram returns an absent field of a draft as null, not as a missing key: both mean that the draft has none.
  const found = draft as { className?: string; message?: string | null; entities?: Api.TypeMessageEntity[] | null; noWebpage?: boolean | null; invertMedia?: boolean | null; effect?: unknown;
    replyTo?: { replyToMsgId?: number | null; topMsgId?: number | null; quoteText?: string | null; quoteOffset?: number | null; quoteRich?: unknown[] | null } | null;
    media?: { className?: string; url?: string | null; webpage?: { url?: string | null } | null } | null; richMessage?: unknown } | null | undefined;
  if (found?.className !== 'DraftMessage' || ((found.message ?? '') === '' && !found.media && !found.replyTo && found.richMessage == null)) return null;
  // A rich draft is named by its size: the draft that replaces it is shown in full, and the digest holds all of it.
  const rich = found.richMessage == null ? null : readRich(found.richMessage);
  const known: Span[] = [];
  const unknown: string[] = [];
  for (const entity of found.entities ?? []) {
    try { known.push(describeEntity(entity)); } catch { unknown.push(`${entity.className}:${entity.offset}:${entity.length}`); }
  }
  const reply = found.replyTo ?? null;
  const card = found.media?.url ?? found.media?.webpage?.url ?? null;
  const extras = [
    ...(reply?.quoteRich?.length ? [`it quotes ${richQuoteLength(readQuotePieces(reply.quoteRich))} characters of the rich message ${reply.replyToMsgId ?? 'unknown'}`]
      : reply?.quoteText != null ? [`it quotes ${[...reply.quoteText].length} characters of message ${reply.replyToMsgId ?? 'unknown'}`] : []),
    ...(found.media ? [card ? `a link card for ${card}${found.invertMedia ? ', shown above the text' : ''}` : `an attachment (${found.media.className ?? 'unknown'})`] : []),
    ...(found.effect != null ? [EFFECT_EXTRA] : []),
    ...(found.richMessage == null ? [] : [rich ? `a rich message of ${rich.doc.blocks.length} blocks` : 'a rich message this build cannot read']),
  ];
  const view = { text: found.message ?? '', entities: known, reply_to: reply?.replyToMsgId ?? null, no_webpage: found.noWebpage === true, extras, unshown: unknown.length,
    effect: found.effect == null ? null : String(found.effect) };
  // The kind of an attachment and the address of a card are in extras; the rest of what Telegram returned is added here.
  return { ...view, sha256: sha256Hex(canonicalJson({ ...view, unknown, quote: reply?.quoteText ?? null, quote_offset: reply?.quoteOffset ?? null,
    // Present only for a draft that quotes a rich message, so the digest of every other draft is what it was.
    quote_rich: reply?.quoteRich?.length ? stableJson(readQuotePieces(reply.quoteRich)) : undefined, top: reply?.topMsgId ?? null,
    above: found.invertMedia === true, effect: found.effect == null ? null : String(found.effect), rich: rich ? stableJson({ doc: rich.doc, part: rich.part }) : found.richMessage == null ? null : 'unreadable' })) };
}

/** Where a draft read back differs from the plan that wrote it. A plan without text removes the draft. */
export function draftDifferences(plan: DraftPlan, read: DraftView | null): string[] {
  if (plan.text === '') return read === null ? [] : ['text'];
  if (read === null) return ['text'];
  // Formatting is compared as the read-back of a message compares it: ranges Telegram detects itself do not count, and the same style
  // written another way is the same style.
  const manual = read.unshown ? null : read.entities.filter(span => !isAutomatic(span.type)).map(entityOf);
  return [
    ...(read.text !== plan.text ? ['text'] : []),
    ...(!manual || JSON.stringify(fingerprints(manual)) !== JSON.stringify(fingerprints(plan.entities.map(entityOf))) ? ['entities'] : []),
    // A card Telegram attached itself is no difference where the draft lets Telegram choose one.
    ...(read.extras.some(extra => !(extra.startsWith('a link card') && !plan.no_webpage) && extra !== EFFECT_EXTRA) ? ['extras'] : []),
    ...((read.effect ?? null) !== (plan.effect?.id ?? null) ? ['effect'] : []),
    ...(read.reply_to !== plan.reply_to ? ['reply_to'] : []),
    ...(read.no_webpage !== plan.no_webpage ? ['link_preview'] : []),
  ];
}

/** A sender Telegram offers in a group: the account itself or a channel it may speak as. */
export interface SendAsOption {
  peerKey: string;
  /** Telegram offers it only to a Premium account. */
  premium: boolean;
}

/** A part about which nothing is left to find out: it was read back and matches, or Telegram published its video under an ID nobody can look up. */
export function partSettled(report: PartReport | undefined): boolean {
  return report?.state === 'verified' || report?.processing_done === true;
}

/** One item of an album seen as the message it becomes: a delivered item is compared like a single attachment. */
function itemPlan(plan: AlbumPlan, index: number): MediaPlan {
  const { items, kind: _kind, ...shared } = plan;
  const item = items[index]!;
  return { ...shared, kind: 'media', media: item.media, text: item.text, entities: item.entities };
}

/**
 * What the gateway journals on a step before its message is sent, besides the progress of the upload: the photos and documents
 * Telegram stored for the files of a poll, and for the cover of a video or the moving part of a Live Photo.
 */
interface StepNotes { poll_files?: PollFileIds; companions?: StoredCompanions; rich_files?: Array<string | null>; paid_files?: Array<string | null>;
  /** The queue entry Telegram published this message from, by its word. */
  queue_id?: number }

/** Rights a group can take from a member, as Telegram names them in the banned rights of a chat. */
type GroupRight = 'sendPolls' | 'sendPhotos' | 'sendVideos' | 'sendGifs' | 'sendAudios' | 'sendDocs' | 'sendStickers';
/** The right a file of a poll needs in a group, by what the file is shown as. Only the right of that very kind is read: a group that sets it forbids the file for certain. */
const FILE_RIGHT: Partial<Record<MediaSpec['as'], GroupRight>> = { photo: 'sendPhotos', video: 'sendVideos', animation: 'sendGifs', audio: 'sendAudios', document: 'sendDocs', sticker: 'sendStickers' };

/** The document a rich message is compared with: a file as what it was approved as, and by the photo or document Telegram stored for it before the message was sent. */
function approvedRich(plan: Extract<SinglePlan, { kind: 'rich' }>, kept?: StepNotes | null): RichDoc {
  const files = plan.files ?? [];
  return files.length === 0 ? plan.rich : { ...plan.rich, blocks: withFiles(plan.rich.blocks, (block, index) => ({
    ...block, media: kept?.rich_files?.[index] ?? block.media, as: files[index]!.as as RichFileKind })) };
}

/** Names of plan fields the delivered message does not match. Counters, file references and the card's site content are not compared. */
export function planDifferences(plan: SinglePlan, message: Delivered, namespace: 'published' | 'scheduled', kept: StepNotes | null = null): string[] {
  const diff: string[] = [];
  if (plan.kind === 'rich') {
    // A rich message is its document: the text and entities of a classic message are not part of what was approved.
    const read = readRich(message.richMessage);
    const approved = approvedRich(plan, kept);
    // The read-back holds the whole message; of a part, the blocks it holds whole are compared, and rich_part names the rest. What the
    // schedule queue does not show is no difference (see verify); the rest of the entry is compared.
    diff.push(...(namespace === 'scheduled' ? queuedRichDifferences(approved, message).differences : richDifferences(approved, read?.doc ?? null, read?.part === true)));
    if (message.media && message.media.className !== 'MessageMediaEmpty') diff.push('media');
    diff.push(...deliveryDifferences(plan, message, namespace, typeof kept?.queue_id === 'number'));
    return diff;
  }
  // The text of a poll's message is its description: a difference there is named so.
  if (message.message !== plan.text) diff.push(plan.kind === 'poll' ? 'description' : 'text');
  const manual = manualEntities(message.entities);
  if (!manual || JSON.stringify(fingerprints(manual)) !== JSON.stringify(fingerprints(plan.entities.map(entityOf)))) diff.push(plan.kind === 'poll' ? 'description_formatting' : 'entities');
  const media = message.media;
  if (plan.kind === 'media') {
    diff.push(...mediaDifferences(plan.media, media, kept?.companions ?? {}));
    if ((message.invertMedia === true) !== plan.caption_above) diff.push('caption_position');
  } else if (plan.kind === 'paid') {
    diff.push(...paidDifferences(plan, media, kept?.paid_files ?? []));
    if ((message.invertMedia === true) !== plan.caption_above) diff.push('caption_position');
  } else if (plan.kind !== 'text') {
    diff.push(...specialDifferences(plan, media, plan.kind === 'poll' ? plan.poll.solution_entities.map(entityOf) : [], manualEntities, kept?.poll_files ?? null));
  } else if (!plan.link_preview) {
    if (media && media.className !== 'MessageMediaEmpty') diff.push('link_preview');
  } else {
    const card = readCard(media, message.invertMedia === true);
    if (card.kind === 'off' || (card.kind === 'unavailable' && !card.pending)) diff.push('link_preview');
    // Telegram has not finished resolving the page: the card cannot be confirmed yet, a later status read can.
    else if (card.kind === 'unavailable') diff.push('link_preview_pending');
    else {
      if (!sameCardUrl(card.settings.url, plan.link_preview.url)) diff.push('preview_url');
      if (plan.link_preview.size !== 'auto' && card.settings.size !== plan.link_preview.size) diff.push('preview_size');
      if ((message.invertMedia === true) !== (plan.link_preview.position === 'top')) diff.push('preview_position');
    }
  }
  diff.push(...deliveryDifferences(plan, message, namespace));
  return diff;
}

/** Why a paid post cannot go to this chat, or null: Telegram sells photos and videos in the posts of a channel only. */
export function paidPlaceProblem(chat: EntityRecord): string | null {
  if (chat.kind === 'channel' && chat.meta.broadcast === true) return null;
  const place = chat.kind === 'user' ? 'a private chat' : chat.kind === 'channel' && chat.meta.monoforum === true ? 'the direct messages of a channel' : 'a group';
  return `Telegram sells photos and videos in the posts of a channel, and this message goes to ${place}. Omit "price_stars" to send the files as they are.`;
}

/** Telegram plays a message effect only in a private chat: with a person, a bot or the account's own Saved Messages. */
/**
 * How a request that a price stopped is approved again: the rest of a request of several parts is prepared again from the request it
 * continues, and a request of several parts, of which some may be in the chat, prepares its rest with op=resume; both read the price of
 * the moment. Any other request is prepared again.
 */
export function priceAdvice(plan: unknown): string {
  const { kind, resumes } = (plan ?? {}) as { kind?: unknown; resumes?: { intent_id?: unknown } };
  if (typeof resumes?.intent_id === 'string') return `op=resume with intent ${resumes.intent_id} prepares the unsent parts again at the price of the moment, within what "max_stars" has left`;
  return kind === 'parts' ? 'op=resume prepares the unsent parts at the price of the moment, within what "max_stars" has left; if no part was sent, prepare the request again with "max_stars"'
    : 'Prepare the request again with "max_stars" to approve the price';
}

/** What a refusal about Stars means for the request: its price, or the balance of the account, and what the owner or the model does next. */
function paidHint(telegramCode: string | undefined, plan: SendPlan, whole: unknown, dayMax: number): string | undefined {
  const price = telegramCode ? /^ALLOW_PAYMENT_REQUIRED(?:_(\d+))?$/.exec(telegramCode) : null;
  if (price) {
    const asked = price[1] ? Number(price[1]) : null;
    const more = asked !== null && plan.stars && asked > plan.stars ? `, more than the ${plan.stars} the owner approved` : '';
    const next = dayMax === 0 ? 'This gateway spends no Stars: the owner turns that on with TG_MCP_STARS_DAY_MAX' : priceAdvice(whole);
    return `Telegram asks ${asked !== null ? `${asked} Stars per message` : 'Stars for messages'} here${more}. Nothing was sent. ${next}`;
  }
  if (telegramCode === 'BALANCE_TOO_LOW') return 'The account holds too few Stars for this send. Nothing was sent. The owner tops the balance up in Telegram';
  return undefined;
}

/** Whole Stars of a Telegram amount, 0 for anything that is not one. */
function wholeStars(value: unknown): number {
  const stars = value === undefined || value === null ? 0 : Number(String(value));
  return Number.isSafeInteger(stars) && stars > 0 ? stars : 0;
}

export function effectChat(chat: Pick<EntityRecord, 'kind'>): void {
  if (chat.kind !== 'user') {
    throw new GatewayError('INVALID_ARGUMENT', 'Telegram plays a message effect only in a private chat: with a person, a bot or Saved Messages, not in a group or channel (EFFECT_CHAT_INVALID). Omit "effect".');
  }
}

/** How many of the emoji whose effect needs Premium a refusal names as examples. */
const EFFECT_EXAMPLES = 12;

/** The effect of a plan as Telegram takes it, or nothing. */
const effectId = (plan: Pick<SendPlan, 'effect'>): bigInt.BigInteger | undefined => (plan.effect ? bigInt(plan.effect.id) : undefined);

/** What a refusal of Telegram means for a plan with a message effect. */
function effectHint(telegramCode: string | undefined, plan: SendPlan): string | undefined {
  if (!plan.effect) return undefined;
  if (telegramCode === 'EFFECT_CHAT_INVALID') return 'Telegram plays a message effect only in a private chat.';
  if (telegramCode === 'EFFECT_ID_INVALID') return `Telegram no longer lists effect ${plan.effect.id}. Prepare the request again: an emoji names one of the effects it lists now.`;
  if (telegramCode !== 'PREMIUM_ACCOUNT_REQUIRED' || plan.repeat !== undefined) return undefined;
  if (plan.effect.premium) return `Effect ${plan.effect.emoji} is sent only from an account with Telegram Premium.`;
  // An effect without Premium at preparation, on a kind that needs no Premium: Telegram may list it among those that need it now.
  if (plan.kind !== 'checklist' && plan.kind !== 'rich') return `Telegram asks for Premium: effect ${plan.effect.emoji} may need it now. Prepare the request again: the preview says whether an effect needs Premium.`;
  return undefined;
}

/** What a refusal of Telegram means for a plan that waits for the recipient to be online, or repeats. */
function scheduleHint(telegramCode: string | undefined, plan: SendPlan): string | undefined {
  if (telegramCode === 'SCHEDULE_STATUS_PRIVATE') return 'Telegram sends "when_online" only to a person whose exact last-seen time this account sees, and this one hides it now. Schedule it with "at" or "in" instead.';
  if (plan.repeat === undefined) return undefined;
  if (telegramCode === 'PREMIUM_ACCOUNT_REQUIRED') return 'Only an account with Telegram Premium schedules a message that repeats.';
  if (telegramCode === 'SCHEDULE_REPEAT_PERIOD_INVALID') return 'Telegram does not repeat by this period now.';
  return undefined;
}

/**
 * Where and how a message arrived: its reply target, topic, sender, notification and date. The same for a message the gateway wrote and
 * for a forward. `released`: Telegram published the message from its entry of the schedule queue.
 */
function deliveryDifferences(plan: Pick<SendPlan, 'chat' | 'reply_to' | 'quote' | 'topic' | 'telegram_user_id' | 'silent' | 'effect' | 'schedule_at' | 'repeat' | 'send_as'> & RouteFields, message: Delivered, namespace: 'published' | 'scheduled', released = false): string[] {
  const diff: string[] = [];
  const reply = message.replyTo?.className === 'MessageReplyHeader' ? message.replyTo : undefined;
  if (plan.reply_story !== undefined) {
    // A reply to a story names the story and the person who posted it, who is the person of this chat.
    const header = message.replyTo as Api.TypeMessageReplyHeader | undefined;
    const story = header?.className === 'MessageReplyStoryHeader' ? header : undefined;
    if (!story || story.storyId !== plan.reply_story || peerKeyOfPeer(story.peer) !== plan.chat) diff.push('reply_to');
  } else if (plan.reply_to !== null && reply?.replyToMsgId !== plan.reply_to) diff.push('reply_to');
  // The answered message is in the chat the plan names: Telegram names another chat only for a reply to a message there.
  else if (plan.reply_to !== null && (reply?.replyToPeerId ? peerKeyOfPeer(reply.replyToPeerId) : plan.chat) !== (plan.reply_chat ?? plan.chat)) diff.push('reply_to');
  // A reply the gateway wrote quotes what was approved and nothing else. A forward keeps whatever reply header its source has.
  else if (plan.reply_to !== null) diff.push(...quoteDifferences(plan.quote, reply, (plan.quote?.entities ?? []).map(entityOf)));
  if (plan.reply_to !== null) {
    // A reply is about the answer or the item that was approved, or about none.
    if ((reply?.pollOption?.length ? Buffer.from(reply.pollOption).toString('base64') : null) !== (plan.poll_option?.option ?? null)) diff.push('poll_option');
    if ((reply?.todoItemId ?? null) !== (plan.checklist_item?.id ?? null)) diff.push('checklist_item');
    // A comment that answers another comment stands in the thread of the post.
    if (plan.thread && plan.reply_to !== plan.thread.root && reply?.replyToTopId !== plan.thread.root) diff.push('thread');
  }
  // In the direct messages of a channel, an answer stands in the thread of the reader it was approved for.
  if (plan.direct?.reader !== undefined && (message.savedPeerId ? peerKeyOfPeer(message.savedPeerId) : null) !== plan.direct.reader) diff.push('direct');
  // A message is in a topic only when Telegram marks the reply header as a forum topic.
  if (plan.topic !== null && (reply?.forumTopic !== true || (reply.replyToTopId ?? reply.replyToMsgId) !== plan.topic)) diff.push('topic');
  // A message approved as no reply answers nothing: neither a message nor a story.
  if (plan.reply_to === null && plan.reply_story === undefined && plan.topic === null
    && (reply?.replyToMsgId !== undefined || (message.replyTo as Api.TypeMessageReplyHeader | undefined)?.className === 'MessageReplyStoryHeader')) diff.push('reply_to');
  // A channel post carries no author. Elsewhere the author is the previewed account, or the channel the plan sends as. A message of a
  // group without an author is the group's own: right only for a plan that speaks as the group itself.
  // Telegram signs an answer in the thread of a reader with the channel.
  const author = message.fromId ? peerKeyOfPeer(message.fromId) : null;
  const speaker = plan.direct?.reader !== undefined ? plan.direct.channel : plan.send_as;
  if (message.post !== true && (author !== null ? author !== (speaker ?? plan.telegram_user_id) : speaker !== undefined && speaker !== plan.chat)) diff.push('sender');
  if ((message.silent === true) !== plan.silent) diff.push('silent');
  if ((message.effect == null ? null : String(message.effect)) !== (plan.effect?.id ?? null)) diff.push('effect');
  if (namespace === 'scheduled' && message.date !== plan.schedule_at) diff.push('schedule');
  // A message for when the recipient is next online is delivered at once to a recipient who is online then.
  // One published from its queue entry is there because its time came, unless it appeared well before or after that.
  if (namespace === 'published' && plan.schedule_at !== null && plan.schedule_at !== WHEN_ONLINE
    && !(released && message.date >= plan.schedule_at - EARLY_SECONDS && message.date <= plan.schedule_at + LATE_SECONDS)) diff.push('schedule');
  if (namespace === 'scheduled' && (message.scheduleRepeatPeriod ?? 0) !== (plan.repeat ?? 0)) diff.push('repeat');
  diff.push(...suggestionDifferences(plan, message));
  return diff;
}

export class SendService {
  /** The last draft save of each account and chat: the next one waits for it. */
  private readonly draftTurns = new Map<string, Promise<void>>();
  /** The effects Telegram listed for each account, with the hash it gave the list. */
  private readonly effectLists = new Map<string, { hash: number; effects: EffectSpec[] }>();

  constructor(private readonly deps: SendDeps) {}

  /** Seconds a schedule date must be ahead of the send request (gateway setting). */
  get minLeadSeconds(): number {
    return this.deps.minLeadSeconds;
  }

  /** A schedule date that is too near would be published at once by Telegram instead of queued. */
  checkSchedule(plan: SendPlan, phase: 'prepare' | 'submit'): void {
    if (plan.schedule_at === WHEN_ONLINE && plan.repeat !== undefined) throw new GatewayError('INVALID_ARGUMENT', 'A message sent when the recipient is next online does not repeat.');
    if (plan.schedule_at === null || plan.schedule_at === WHEN_ONLINE) return;
    const now = Math.floor(this.deps.now() / 1000);
    if (plan.schedule_at - now < this.deps.minLeadSeconds) {
      throw new GatewayError('SCHEDULE_WINDOW_EXPIRED', phase === 'prepare'
        ? `The schedule time must be at least ${this.deps.minLeadSeconds} seconds ahead. Choose a later time.`
        : `The approved schedule time is now less than ${this.deps.minLeadSeconds} seconds away, so Telegram could publish at once instead of queueing. Nothing was sent. Prepare again with a later time.`);
    }
    if (plan.schedule_at - now > SCHEDULE_HORIZON_SECONDS || plan.schedule_at >= 2_147_483_646) {
      throw new GatewayError('INVALID_ARGUMENT', 'Telegram schedules messages at most 367 days ahead.');
    }
  }

  /** Authority that needs no network: checked at preparation and again immediately before the send request. */
  assertAccess(userId: string, plan: Pick<SendPlan, 'account' | 'chat'>): EntityRecord {
    if (!this.deps.profileCanWrite(userId)) throw new GatewayError('ACCESS_DENIED', 'This profile is read-only.');
    const chat = this.deps.chat(userId, plan.account, plan.chat, 'write');
    this.deps.write.assertCanMessage(plan.account, chat);
    return chat;
  }

  /**
   * Authority for a draft: the profile may write, and may write to and read the chat. The draft there now is read from the dialog,
   * which also holds its last message. No new dialog is opened by a draft, so the daily limit of new dialogs does not apply.
   */
  assertDraftAccess(userId: string, plan: Pick<SendPlan, 'account' | 'chat'>): EntityRecord {
    if (!this.deps.profileCanWrite(userId)) throw new GatewayError('ACCESS_DENIED', 'This profile is read-only.');
    const chat = this.deps.chat(userId, plan.account, plan.chat, 'write');
    if (!this.canVerify(userId, plan)) throw new GatewayError('ACCESS_DENIED', 'A draft is read from the dialog of the chat, which needs the right to read the chat, and this profile has none.');
    return chat;
  }

  private entities(account: string, spans: Span[]): Api.TypeMessageEntity[] {
    return spans.map(span => {
      const entity = entityOf(span);
      if (entity.className !== 'MessageEntityMentionName') return entity;
      const user = this.deps.mentionUser(account, entity.userId.toString());
      if (!user?.accessHash) throw new GatewayError('INVALID_ARGUMENT', `User ${span.user_id} is not known to this account. Resolve them with tg_resolve first, then prepare again.`);
      return new Api.InputMessageEntityMentionName({ offset: span.offset, length: span.length, userId: toInputUser(user) });
    });
  }

  private readonly cancelled = new Set<string>();

  /** Ask the executor of this intent to stop before its send request. Has no effect once that request has left. */
  cancel(intentId: string): void {
    this.cancelled.add(intentId);
  }

  private assertNotCancelled(intentId: string, message = 'The owner stopped this send while the file was being uploaded. Nothing was sent.'): void {
    if (this.cancelled.has(intentId)) throw new OwnerStop('EDIT_CONFLICT', message);
  }

  /** A finalized staged asset of this profile and account. */
  asset(userId: string, accountId: string, assetId: string) {
    return this.deps.assets.resolve(userId, accountId, [assetId])[0]!;
  }

  /**
   * Whether this profile can read the destination and so verify a delivered message. In the thread of a reader of the direct messages
   * of a channel, that is reading a conversation with the reader too.
   */
  canVerify(userId: string, plan: Pick<SendPlan, 'account' | 'chat'> & { direct?: DirectRoute }): boolean {
    try {
      this.deps.chat(userId, plan.account, plan.chat, 'read');
      if (plan.direct?.reader !== undefined) this.deps.chat(userId, plan.account, plan.direct.reader, 'read');
      return true;
    } catch {
      return false;
    }
  }

  /** Read access of the profile to the poster of a story it sends: nothing of a story is shown or sent without it. */
  posterOf(userId: string, plan: Pick<StoryPlan, 'account' | 'story'>): EntityRecord {
    return this.deps.chat(userId, plan.account, plan.story.peer, 'read');
  }

  /**
   * Story `id` of `poster` as it stands now, for a message that shows it. One that protects its content, has expired or was deleted, or
   * is not shown to the account, is refused.
   */
  async storyOf(userId: string, plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, poster: EntityRecord, id: number): Promise<StorySpec> {
    this.deps.chat(userId, plan.account, poster.peerKey, 'read');
    const found = await this.deps.tg.invoke(plan.account, new Api.stories.GetStoriesByID({ peer: toInputPeer(poster), id: [id] }), { expectedTelegramUserId: plan.telegram_user_id });
    // Access may have been revoked while the read was in flight: nothing of the story is used afterwards.
    this.deps.chat(userId, plan.account, poster.peerKey, 'read');
    const story = found.stories.find(item => item.id === id);
    if (!story || story.className === 'StoryItemDeleted') throw new GatewayError('MESSAGE_NOT_FOUND', `Story ${id} of this poster is not there: it expired or was deleted.`);
    if (story.className !== 'StoryItem') throw new GatewayError('ACCESS_DENIED', `Telegram does not show story ${id} of this poster to the account.`);
    if (story.noforwards === true) throw new GatewayError('WRITE_FORBIDDEN', `Story ${id} protects its content: Telegram lets it be neither forwarded nor shared.`);
    const now = Math.floor(this.deps.now() / 1000);
    const kept = story.pinned === true;
    if (!kept && story.expireDate <= now) throw new GatewayError('MESSAGE_NOT_FOUND', `Story ${id} of this poster expired at ${utc(story.expireDate)} UTC.`);
    const media = story.media.className === 'MessageMediaPhoto' ? 'photo' : story.media.className === 'MessageMediaDocument' ? 'video' : 'other';
    const caption = story.caption ?? '';
    const content = storyContent(story as Parameters<typeof storyContent>[0]);
    const held = story.media as { photo?: { id?: unknown }; document?: { id?: unknown } };
    const expires = kept ? null : story.expireDate;
    return { peer: poster.peerKey, id, media, caption, shown: content.shown, facts: content.facts, date: story.date, expires,
      sha256: sha256Hex(canonicalJson({ media: story.media.className, file: String(held.photo?.id ?? held.document?.id ?? ''), caption, formatting: content.formatting, facts: content.facts, expires })) };
  }

  /**
   * At confirmation the story is read again: one that is gone, protected, edited, pinned or unpinned since the preview stops the request,
   * so the time it expires, which the schedule was checked against, is the one the owner saw.
   */
  private async assertSharedStory(userId: string, plan: StoryPlan): Promise<void> {
    const now = await this.storyOf(userId, plan, this.posterOf(userId, plan), plan.story.id);
    if (now.sha256 === plan.story.sha256) return;
    const was = plan.story;
    // What changed, as far as the plan keeps it: the stored file and the formatting are kept only in the digest.
    const changed = [...(now.media !== was.media ? ['its media'] : []), ...(now.caption !== was.caption ? ['its caption'] : now.shown !== was.shown ? ['the formatting of its caption'] : []),
      ...(canonicalJson(now.facts) !== canonicalJson(was.facts) ? ['what the preview states about it'] : []), ...(now.expires !== was.expires ? ['the time it expires (it was pinned or unpinned)'] : [])];
    throw new GatewayError('EDIT_CONFLICT', `Story ${was.id} changed since the preview: ${changed.length ? changed.join(', ') : 'its media file or the formatting of its caption'}. `
      + 'Prepare the request again: the new preview shows it as it is now.');
  }

  /** A story expires: it is looked up again at confirmation and after the upload of files, where the profile may read this chat. */
  private async assertStory(userId: string, plan: SendPlan, chat: EntityRecord): Promise<void> {
    const story = routeOf(plan).reply_story;
    if (story !== undefined && this.canVerify(userId, plan) && !await this.storyExists(plan, chat, story)) {
      throw new GatewayError('MESSAGE_NOT_FOUND', `Story ${story}, which the reply answers, is no longer there: it expired or was deleted. Nothing was sent.`);
    }
  }

  /**
   * "When online" goes to a person of a private chat whose exact last-seen time this account sees: Telegram refuses it elsewhere
   * (SCHEDULE_STATUS_PRIVATE, SCHEDULE_DATE_TOO_LATE) and delivers it at once in Saved Messages. Checked before the approval and again at confirmation.
   */
  private async assertOnlineKnown(plan: SendPlan, chat: EntityRecord): Promise<void> {
    const timed = 'Schedule it with "at" or "in" instead.';
    if (chat.kind !== 'user') throw new GatewayError('INVALID_ARGUMENT', `"when_online" is for a private chat with a person; Telegram takes it in no group or channel. ${timed}`);
    if (chat.peerKey === plan.telegram_user_id) throw new GatewayError('INVALID_ARGUMENT', `In Saved Messages Telegram delivers a "when_online" message at once. Send it without "schedule", or ${timed.slice(0, 1).toLowerCase()}${timed.slice(1)}`);
    if (chat.meta.bot === true) throw new GatewayError('INVALID_ARGUMENT', `A bot shows no online status, so Telegram cannot wait for it. ${timed}`);
    const [user] = await this.deps.tg.invoke(plan.account, new Api.users.GetUsers({ id: [toInputUser(chat)] }), { expectedTelegramUserId: plan.telegram_user_id });
    const status = user?.className === 'User' ? user.status?.className : undefined;
    if (status !== 'UserStatusOnline' && status !== 'UserStatusOffline') {
      throw new GatewayError('INVALID_ARGUMENT', `This person does not let this account see when they were last online, and Telegram sends "when_online" only to someone whose exact last-seen time it shows (SCHEDULE_STATUS_PRIVATE). ${timed}`);
    }
  }

  /**
   * A series Telegram publishes every period comes only from an account with Telegram Premium. A comment counts toward the owner's daily
   * limit of replies, and what Telegram publishes later is not counted by the gateway: while that limit is on, a comment does not repeat.
   */
  private async assertRepeat(plan: SendPlan): Promise<void> {
    if (routeOf(plan).thread && this.deps.write.dailyLimits.repliesPerDay > 0) {
      throw new GatewayError('WRITE_FORBIDDEN', 'A comment counts toward the daily limit of replies the owner set, and the occurrences Telegram publishes later would not be counted. While that limit is on (TG_MCP_LIMIT_REPLIES), a comment is not repeated. Schedule it without "repeat".');
    }
    if (!await this.accountPremium(plan)) {
      throw new GatewayError('WRITE_FORBIDDEN', 'Only an account with Telegram Premium schedules a message that repeats, and this one has none now. Schedule it without "repeat", or from an account with Premium.');
    }
  }

  /** An effect plays in a private chat, and one that needs Premium is sent only from an account that has it, now as at preparation. */
  private async assertEffect(plan: SendPlan, chat: EntityRecord, phase: 'prepare' | 'submit'): Promise<void> {
    effectChat(chat);
    if (plan.effect?.premium && !await this.accountPremium(plan)) {
      throw new GatewayError('WRITE_FORBIDDEN', `Effect ${plan.effect.emoji} (ID ${plan.effect.id}) is sent only from an account with Telegram Premium, and this one has none${phase === 'submit' ? ' now' : ''}. `
        + 'Choose an effect that needs no Premium, or omit "effect".');
    }
  }

  /**
   * The effects Telegram offers the account now, in the order it lists them. The list is kept by account with its hash, and Telegram
   * is asked each time whether it changed.
   */
  async effects(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>): Promise<EffectSpec[]> {
    const key = `${plan.account}\u0000${plan.telegram_user_id}`;
    const kept = this.effectLists.get(key);
    const ask = (hash: number) => this.deps.tg.invoke(plan.account, new Api.messages.GetAvailableEffects({ hash }), { expectedTelegramUserId: plan.telegram_user_id });
    let found = await ask(kept?.hash ?? 0);
    if (found.className !== 'messages.AvailableEffects' && kept) return kept.effects;
    // "Not modified" without a list of its own to keep: the whole list is asked for.
    if (found.className !== 'messages.AvailableEffects') found = await ask(0);
    if (found.className !== 'messages.AvailableEffects') return [];
    const effects = found.effects.flatMap(effect => (effect.className === 'AvailableEffect' ? [{ id: effect.id.toString(), emoji: effect.emoticon, premium: effect.premiumRequired === true }] : []));
    this.effectLists.set(key, { hash: found.hash, effects });
    return effects;
  }

  /**
   * The effect a request names: by its ID, or by its emoji, which names the first effect Telegram lists for it that needs no Premium,
   * or else the first one. Variation selectors do not count: "❤️" and "❤" are one emoji.
   */
  async effectOf(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, written: string): Promise<EffectSpec> {
    const effects = await this.effects(plan);
    const wanted = effectSpelling(written);
    if (/^-?\d+$/.test(wanted)) {
      const found = effects.find(effect => effect.id === wanted);
      if (!found) throw new GatewayError('INVALID_ARGUMENT', `Telegram lists no effect with ID ${wanted} now. Name an effect by its emoji, such as "🎉".`);
      return found;
    }
    const named = effects.filter(effect => effectSpelling(effect.emoji) === wanted);
    const found = named.find(effect => !effect.premium) ?? named[0];
    if (found) return found;
    if (!effects.length) throw new GatewayError('UNAVAILABLE', 'Telegram lists no message effects for this account now. Omit "effect".');
    // The list runs to hundreds of emoji: the refusal names those without Premium and a few of the others.
    const free = [...new Set(effects.filter(effect => !effect.premium).map(effect => effect.emoji))];
    const premium = [...new Set(effects.filter(effect => effect.premium).map(effect => effect.emoji))].filter(emoji => !free.includes(emoji));
    const some = premium.slice(0, EFFECT_EXAMPLES);
    throw new GatewayError('INVALID_ARGUMENT', `Telegram has no effect for ${JSON.stringify(written.trim().slice(0, 32))}. An effect is named by one emoji, without a skin tone. `
      + `Without Premium: ${free.join(' ')}.${premium.length ? ` ${premium.length} more ${premium.length === 1 ? 'needs' : 'need'} Premium, for example ${some.join(' ')}.` : ''}`);
  }

  /** A comment under a channel post counts toward the owner's daily limit of replies, as one written with tg_reply does. */
  private assertCommentCap(plan: SendPlan): void {
    if (routeOf(plan).thread) this.deps.write.assertCanReply(plan.account);
  }

  /** A chat this profile may read, from the cache of the account. */
  readableChat(userId: string, account: string, key: string): EntityRecord {
    return this.deps.chat(userId, account, key, 'read');
  }

  /** A chat this profile may write to, from the cache of the account. */
  writableChat(userId: string, account: string, key: string): EntityRecord {
    return this.deps.chat(userId, account, key, 'write');
  }

  /** Whether story `id` of the person of this private chat is there for the account. */
  async storyExists(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, chat: EntityRecord, id: number): Promise<boolean> {
    const found = await this.deps.tg.invoke(plan.account, new Api.stories.GetStoriesByID({ peer: toInputPeer(chat), id: [id] }), { expectedTelegramUserId: plan.telegram_user_id });
    return found.stories.some(story => story.className === 'StoryItem' && story.id === id);
  }

  /**
   * The chats a plan reads besides its own, under the read rights of the profile: the chat of the answered message and the channel
   * whose post the comments belong to. Returns the chat of the answered message, or null.
   */
  private routeChats(userId: string, plan: SendPlan): EntityRecord | null {
    const route = routeOf(plan);
    if (route.thread) this.deps.chat(userId, plan.account, route.thread.channel, 'read');
    // The channel of direct messages is read like the channel of comments; the thread of a reader is written to as a private chat is.
    if (route.direct) {
      this.deps.chat(userId, plan.account, route.direct.channel, 'read');
      if (route.direct.reader !== undefined) this.deps.chat(userId, plan.account, route.direct.reader, 'write');
    }
    return route.reply_chat === undefined ? null : this.deps.chat(userId, plan.account, route.reply_chat, 'read');
  }

  /**
   * The message still goes where the preview showed it. Read again at confirmation and after the upload of files. A post still has its
   * comments in the discussion group the plan was approved for, in the same thread: a channel may link another group, or none, after the
   * preview, and a deleted post takes its thread with it. The direct messages of a channel are still open, in the same supergroup, the
   * account still writes there as it did (as a reader, or as the channel), and the thread of the reader is still there.
   */
  async assertPlace(userId: string, plan: Pick<SendPlan, 'account' | 'telegram_user_id' | 'chat'> & RouteFields): Promise<void> {
    if (plan.direct) await this.assertDirect(userId, { ...plan, direct: plan.direct });
    const thread = plan.thread;
    if (!thread) return;
    const channel = this.deps.chat(userId, plan.account, thread.channel, 'read');
    let result: unknown;
    try {
      result = await this.deps.tg.invoke(plan.account, new Api.messages.GetDiscussionMessage({ peer: toInputPeer(channel), msgId: thread.post }), { expectedTelegramUserId: plan.telegram_user_id });
    } catch (err) {
      if (isGatewayError(err, 'MESSAGE_NOT_FOUND')) throw new GatewayError('MESSAGE_NOT_FOUND', `Post ${thread.post} was deleted, or its comments were closed, after the preview. Nothing was sent.`);
      throw err;
    }
    const root = discussionRoot(result, thread.post);
    if (!root || root.key !== plan.chat || root.id !== thread.root) {
      throw new GatewayError('EDIT_CONFLICT', `The comments of post ${thread.post} are no longer where the preview showed them: the channel changed its discussion group. Prepare the request again.`);
    }
  }

  private async assertDirect(userId: string, plan: Pick<SendPlan, 'account' | 'telegram_user_id' | 'chat' | 'stars'> & { direct: DirectRoute }): Promise<void> {
    const { direct } = plan;
    const options = { expectedTelegramUserId: plan.telegram_user_id };
    const facts = await this.deps.direct.of(plan.account, this.deps.chat(userId, plan.account, direct.channel, 'read'), 'write', options);
    if (facts.monoforum.peerKey !== plan.chat) {
      throw new GatewayError('EDIT_CONFLICT', 'The direct messages of this channel are no longer in the chat the preview showed. Prepare the request again.');
    }
    if (direct.reader === undefined) {
      if (facts.manages) throw new GatewayError('EDIT_CONFLICT', 'The account now manages the direct messages of this channel: it would answer as the channel, not write as a reader. Prepare the request again.');
      // A price above the approved one stops the send here; the price of the moment the request leaves is checked again then.
      if (facts.stars > (plan.stars ?? 0)) {
        throw new GatewayError('PAYMENT_REQUIRED', `A message to the direct messages of this channel costs ${facts.stars} Stars now, ${plan.stars ?? 0} when the owner approved it. Nothing was sent. ${priceAdvice(plan)}.`);
      }
      return;
    }
    if (!facts.manages) throw new GatewayError('WRITE_FORBIDDEN', 'The account no longer manages the direct messages of this channel, so it cannot answer a reader there. Nothing was sent.');
    if (!await this.deps.direct.hasThread(plan.account, facts.monoforum, this.deps.chat(userId, plan.account, direct.reader, 'write'), options)) {
      throw new GatewayError('MESSAGE_NOT_FOUND', 'The thread of this reader is no longer in the direct messages of the channel. Nothing was sent.');
    }
  }

  /**
   * Stars Telegram asks of the account for one message to the destination of the plan, read afresh. A reader of the direct messages of a
   * channel pays their price, an account that manages them nothing; a person charges by the requirements Telegram reports for writing
   * to them; a group by its price, which its admins do not pay. Everything else is free.
   */
  async messagePrice(userId: string, plan: Pick<SendPlan, 'account' | 'telegram_user_id' | 'chat'> & { direct?: DirectRoute }, chat: EntityRecord, call: TgCallOptions = {}): Promise<number> {
    const options = { ...call, expectedTelegramUserId: plan.telegram_user_id };
    if (plan.direct) {
      if (plan.direct.reader !== undefined) return 0;
      const facts = await this.deps.direct.of(plan.account, this.deps.chat(userId, plan.account, plan.direct.channel, 'read'), 'write', options);
      return facts.manages ? 0 : facts.stars;
    }
    if (chat.kind === 'user') {
      if (parsePeerKey(chat.peerKey).id.toString() === plan.telegram_user_id) return 0;
      const found = await this.deps.tg.invoke(plan.account, new Api.users.GetRequirementsToContact({ id: [toInputUser(chat)] }), options);
      const requirement = found[0];
      return requirement?.className === 'RequirementToContactPaidMessages' ? wholeStars(requirement.starsAmount) : 0;
    }
    if (chat.kind === 'channel' && chat.meta.broadcast !== true) {
      const group = await this.shown(plan, chat, call);
      if (group?.className !== 'Channel') return 0;
      return group.creator === true || group.adminRights ? 0 : wholeStars(group.sendPaidMessagesStars);
    }
    return 0;
  }

  /** Stars the account holds now, whole ones. */
  async starsBalance(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>): Promise<number> {
    const status = await this.deps.tg.invoke(plan.account, new Api.payments.GetStarsStatus({ peer: new Api.InputPeerSelf() }), { expectedTelegramUserId: plan.telegram_user_id });
    return status.balance.className === 'StarsAmount' ? wholeStars(status.balance.amount) : 0;
  }

  /** The first request of the chain that `intent` continues: resumed requests share its cap of Stars. */
  private starsRoot(intent: IntentRecord): IntentRecord {
    let root = intent;
    for (let hops = 0; hops < 64; hops++) {
      const before = (root.plan as { resumes?: { intent_id?: unknown } } | null)?.resumes?.intent_id;
      const found = typeof before === 'string' ? this.deps.store.get(before) : null;
      if (!found) break;
      root = found;
    }
    return root;
  }

  /**
   * Before a request that costs Stars leaves: the price is read again, and a price above the approved one stops it. Returns the Stars of
   * its messages and the reservation to write with the record that the request is leaving, or null for a free request. The reservation
   * keeps to the cap of the request and the day of the account; once written, the request carries exactly those Stars.
   */
  private async payFor(intent: IntentRecord, plan: RequestPlan, steps: StepRecord[], request: SendRequest, waits: boolean): Promise<{ stars: number; offer: number; reserve(): GatewayError | null } | null> {
    const approved = plan.stars ?? 0;
    // Stars this account offers for a suggested post: Telegram takes them only if the channel approves it, and they are reserved now.
    const offer = offeredStars(plan);
    if (approved === 0 && offer === 0) return null;
    let price = 0;
    if (approved > 0) {
      const chat = this.deps.chat(intent.userId, plan.account, plan.chat, 'write');
      // The price is read as the request leaves, under the same wait for a busy account: a plan is not cut in two for it.
      price = await this.messagePrice(intent.userId, plan, chat, waits ? { waitBudgetMs: SEND_AFTER_UPLOAD_WAIT_MS } : {});
      if (price > approved) {
        throw new GatewayError('PAYMENT_REQUIRED', `A message here costs ${price} Stars now, ${approved} when the owner approved it. Nothing was sent. ${priceAdvice(intent.plan)}.`);
      }
    }
    const stars = price * steps.length;
    if (stars === 0 && offer === 0) return null;
    const what = offer === 0 ? `This send costs ${stars} Stars` : `This suggestion offers ${offer} Stars${stars ? ` and its message costs ${stars}` : ''}`;
    const root = this.starsRoot(intent);
    const named = Number((root.plan as { max_stars?: unknown } | null)?.max_stars ?? plan.max_stars);
    const cap = Number.isSafeInteger(named) && named >= 0 ? named : 0;
    const dayMax = this.deps.starsDayMax?.() ?? 0;
    // The owner may have turned spending off since the approval.
    if (dayMax === 0) throw new GatewayError('ACCESS_DENIED', `${what}, and this gateway spends no Stars now (owner setting TG_MCP_STARS_DAY_MAX). Nothing was sent.`);
    return {
      stars,
      offer,
      reserve: () => {
        const refused = this.deps.store.reserveStars({ intentId: intent.id, step: steps[0]!.step, rootId: root.id, accountId: intent.accountId, stars, cap, dayMax, offer });
        if (refused?.bound === 'cap') {
          return new GatewayError('PAYMENT_REQUIRED', `${what}, and ${refused.used} of the ${cap} the owner approved for the request ("max_stars") are spent or reserved. Nothing was sent.`);
        }
        if (refused?.bound === 'day') {
          return new GatewayError('ACCESS_DENIED', `${what}, and the account has spent or reserved ${refused.used} of the ${dayMax} the owner allows it in a UTC day (TG_MCP_STARS_DAY_MAX). Nothing was sent.`);
        }
        // The request carries the price of its messages only: the offer is Telegram's to take when the channel approves the post.
        if (stars > 0) (request as { allowPaidStars?: bigInt.BigInteger }).allowPaidStars = bigInt(stars);
        return null;
      },
    };
  }

  /** Messages of a chat by ID. One call reads up to a page of them; only a very large request needs more than one. */
  async messagesById(account: string, chat: EntityRecord, ids: number[], options: TgCallOptions): Promise<Pick<HistoryPage, 'messages' | 'raw'>> {
    const found: Pick<HistoryPage, 'messages' | 'raw'> = { messages: [], raw: [] };
    for (let at = 0; at < ids.length; at += PAGE_MAX) {
      const page = await this.deps.history.byIds(account, chat, ids.slice(at, at + PAGE_MAX), options);
      found.messages.push(...page.messages);
      found.raw.push(...page.raw);
    }
    return found;
  }

  /**
   * A message with the whole of its rich message: Telegram returns a long one as its start, and a quote stands in all of its texts.
   * Any other message is returned as it was read. A start Telegram does not complete is refused: a quote is never looked for in a part.
   */
  async wholeSource<T extends { id?: number; richMessage?: unknown }>(account: string, chat: EntityRecord, message: T, options: TgCallOptions): Promise<T> {
    if (!readRich(message.richMessage)?.part || typeof message.id !== 'number') return message;
    const whole = await this.deps.history.richWhole(account, chat, message.id, options);
    // Not returned as a rich message at all: it may have been edited or deleted meanwhile, which another reading tells.
    if (!whole) throw new GatewayError('UNAVAILABLE', `Telegram did not return message ${message.id} whole, so the quote cannot be checked against it: the message may have been edited or deleted meanwhile. Try again, or prepare the reply without "quote".`);
    if (readRich((whole.raw as T).richMessage)?.part) throw new GatewayError('UNAVAILABLE', `Telegram returned only the start of message ${message.id} and not the whole of it, so the quote cannot be checked against it. Try again later, or prepare the reply without "quote".`);
    return whole.raw as T;
  }

  /** Posting to a broadcast channel needs the creator or an admin with the post right. Editing rights are a different right. */
  async canPost(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, chat: EntityRecord, options: TgCallOptions = {}): Promise<boolean> {
    if (chat.kind !== 'channel' || chat.meta.broadcast !== true) return true;
    try {
      const { participant } = await this.deps.tg.invoke(plan.account, new Api.channels.GetParticipant({
        channel: toInputChannel(chat), participant: new Api.InputPeerSelf(),
      }), { ...options, expectedTelegramUserId: plan.telegram_user_id });
      return participant.className === 'ChannelParticipantCreator' || (participant.className === 'ChannelParticipantAdmin' && !!participant.adminRights.postMessages);
    } catch (err) {
      if (isGatewayError(err) && /^(?:USER_NOT_PARTICIPANT|CHANNEL_PRIVATE|CHAT_ADMIN_REQUIRED)$/.test(err.telegramCode ?? '')) return false;
      throw err;
    }
  }

  /**
   * A suggested post goes to the direct messages of a channel, with Stars and a time of publication Telegram takes from this account:
   * checked before approval and again at confirmation, when its time may have come too near.
   */
  private async assertSuggest(plan: SendPlan, suggest: SuggestSpec, phase: 'prepare' | 'submit', app?: Api.help.TypeAppConfig): Promise<void> {
    if (!routeOf(plan).direct) throw new GatewayError('INVALID_ARGUMENT', 'A post is suggested in the direct messages of a channel: add "direct":true, with the channel as "chat".');
    const limits = await this.deps.write.suggestLimits(plan.account, plan.telegram_user_id, app);
    if (suggest.price > 0 && (suggest.price < limits.min || suggest.price > limits.max)) {
      throw new GatewayError('INVALID_ARGUMENT', `Telegram takes ${limits.min} to ${limits.max} Stars for a suggested post from this account, and "suggest.price_stars" is ${suggest.price}.`);
    }
    if (suggest.at === null) return;
    const ahead = suggest.at - Math.floor(this.deps.now() / 1000);
    if (ahead < limits.soonest) {
      throw new GatewayError(phase === 'prepare' ? 'INVALID_ARGUMENT' : 'SCHEDULE_WINDOW_EXPIRED', phase === 'prepare'
        ? `The time of a suggested post lies at least ${limits.soonest} seconds ahead (Telegram). Choose a later "suggest.at".`
        : `The approved time of the suggested post is now less than ${limits.soonest} seconds away. Nothing was sent. Prepare it again with a later time.`);
    }
    if (ahead > limits.latest) throw new GatewayError('INVALID_ARGUMENT', `The time of a suggested post lies at most ${Math.floor(limits.latest / 86_400)} days ahead (Telegram, ${limits.latest} seconds). Choose an earlier "suggest.at".`);
  }

  /** Whether Telegram lets the account post paid photos and videos in this channel now, read afresh each time; null where the chat is no channel. */
  async paidPosts(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, chat: EntityRecord, options: TgCallOptions = {}): Promise<boolean | null> {
    if (chat.kind !== 'channel' || chat.meta.broadcast !== true) return null;
    const full = await this.deps.tg.invoke(plan.account, new Api.channels.GetFullChannel({ channel: toInputChannel(chat) }), { ...options, expectedTelegramUserId: plan.telegram_user_id });
    return full.fullChat.className === 'ChannelFull' && full.fullChat.paidMediaAllowed === true;
  }

  /**
   * A paid post goes to a channel where Telegram allows one, at a price within Telegram's limit for the account, with the approved files
   * and a caption within the caption limit. Read before approval and again at confirmation.
   */
  private async assertPaid(userId: string, plan: PaidPlan, chat: EntityRecord, app: Api.help.TypeAppConfig | undefined, facts?: AccountFacts): Promise<void> {
    const refused = paidPlaceProblem(chat);
    if (refused) throw new GatewayError('INVALID_ARGUMENT', refused);
    const limits = facts?.media ?? await this.deps.write.mediaLimits(plan.account, plan.telegram_user_id, app);
    if (facts) Object.assign(facts, { media: limits, app: limits.app });
    const max = await this.deps.write.paidPostMax(plan.account, plan.telegram_user_id, limits.app);
    if (plan.price > max) throw new GatewayError('INVALID_ARGUMENT', `Readers pay at most ${max} Stars for a paid post (Telegram's limit for this account), and "price_stars" is ${plan.price}.`);
    const length = [...plan.text].length;
    if (length > limits.caption) throw new GatewayError('INVALID_ARGUMENT', `The caption is ${length} characters; this account's caption limit is ${limits.caption}.`);
    // The staged bytes must still be the approved ones, and still held for this profile and account.
    const staged = this.deps.assets.resolve(userId, plan.account, plan.items.map(item => item.asset));
    for (const [index, item] of plan.items.entries()) {
      const where = plan.items.length > 1 ? `Item ${index + 1}: ` : '';
      if (staged[index]!.sha256 !== item.sha256 || staged[index]!.bytes !== item.bytes) throw new GatewayError('EDIT_CONFLICT', `${where}The staged file is not the approved one. Prepare the request again.`);
      if (Math.ceil(item.bytes / PART_BYTES) > limits.parts) {
        throw new GatewayError('INVALID_ARGUMENT', `${where}The file has ${item.bytes} bytes; this account may upload up to ${limits.parts * PART_BYTES} bytes${limits.premium ? '' : ' (Telegram Premium doubles that)'}.`);
      }
    }
    if (!await this.paidPosts(plan, chat)) {
      throw new GatewayError('WRITE_FORBIDDEN', 'Telegram does not allow paid photos and videos in this channel now. Send the files without "price_stars", or ask the owner to check the channel in Telegram.');
    }
  }

  /**
   * Whether the account may send a poll to a group, or null where no such right exists: a private chat, and a
   * channel, which the posting right covers. A group may forbid polls to its members. Its creator and admins send
   * them anyway; for a member the default rights of the group and the member's own restrictions decide.
   */
  async pollRight(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, chat: EntityRecord): Promise<boolean | null> {
    return (await this.pollRights(plan, chat))?.allowed ?? null;
  }

  /** The same right together with the kinds of file the group forbids in a poll, from one reading of the group. */
  async pollRights(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, chat: EntityRecord): Promise<{ allowed: boolean; forbidden: string[] } | null> {
    const banned = await this.groupBans(plan, chat);
    if (banned === null) return null;
    return { allowed: !banned('sendPolls'), forbidden: (Object.entries(FILE_RIGHT) as Array<[string, GroupRight]>).flatMap(([as, right]) => (banned(right) ? [as] : [])) };
  }

  /**
   * What a group forbids the account, by the name of the right, or null where no right can be read in advance
   * (a private chat, a channel). The creator and the admins of a group are forbidden nothing.
   */
  private async groupBans(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, chat: EntityRecord): Promise<((right: GroupRight) => boolean) | null> {
    if (chat.kind === 'user' || (chat.kind === 'channel' && chat.meta.broadcast === true)) return null;
    const group = await this.shown(plan, chat);
    if (!group) {
      throw new GatewayError('WRITE_FORBIDDEN', 'Telegram does not show this group to the account, so a poll cannot be sent there.');
    }
    if (group.className === 'Chat' && (group.deactivated === true || group.left === true || group.migratedTo)) {
      throw new GatewayError('WRITE_FORBIDDEN', group.migratedTo ? 'This group became a supergroup. Send the poll to the supergroup.' : 'The account is no longer in this group.');
    }
    if (group.creator === true || group.adminRights) return () => false;
    const own = group.className === 'Channel' ? group.bannedRights : undefined;
    return right => group.defaultBannedRights?.[right] === true || own?.[right] === true;
  }

  /** A group or channel as Telegram shows it to the account now, or undefined when it shows none. */
  private async shown(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, chat: EntityRecord, call: TgCallOptions = {}): Promise<Api.Channel | Api.Chat | undefined> {
    const options = { ...call, expectedTelegramUserId: plan.telegram_user_id };
    const id = parsePeerKey(chat.peerKey).id.toString();
    const found = chat.kind === 'channel'
      ? await this.deps.tg.invoke(plan.account, new Api.channels.GetChannels({ id: [toInputChannel(chat)] }), options)
      : await this.deps.tg.invoke(plan.account, new Api.messages.GetChats({ id: [bigInt(id)] }), options);
    // The reply may carry other chats, such as the supergroup a basic group became: only the one that was asked for counts.
    const group = found.chats.find(item => item.id.toString() === id);
    return group && (group.className === 'Channel' || group.className === 'Chat') ? group : undefined;
  }

  /** Read access of the profile to the source of a forward, by its local rights: nothing of a source is shown without it. */
  sourceOf(userId: string, plan: Pick<ForwardPlan, 'account' | 'source'>): EntityRecord {
    return this.deps.chat(userId, plan.account, plan.source, 'read');
  }

  /**
   * The messages of a forward as they stand in the source now, in the order of that chat. The profile must be
   * allowed to read the source; a chat or a message that protects its content is refused, for a copy as for a forward.
   */
  async forwardSources(userId: string, plan: Pick<ForwardPlan, 'account' | 'telegram_user_id' | 'source' | 'copy' | 'drop_captions'>, ids: number[]): Promise<SourceMessage[]> {
    const source = this.sourceOf(userId, plan);
    const options = { expectedTelegramUserId: plan.telegram_user_id };
    const protectedChat = 'The source chat protects its content: Telegram lets its messages be neither forwarded nor copied.';
    // The public name of the source as Telegram gives it now, for the addresses of its messages.
    let handle: string | null = null;
    if (source.kind === 'user') {
      // Either side of a private chat can switch its protection on.
      const full = await this.deps.tg.invoke(plan.account, new Api.users.GetFullUser({ id: toInputUser(source) }), options);
      if (full.fullUser.noforwardsMyEnabled === true || full.fullUser.noforwardsPeerEnabled === true) throw new GatewayError('WRITE_FORBIDDEN', protectedChat);
    } else {
      const group = await this.shown(plan, source);
      if (!group) throw new GatewayError('ACCESS_DENIED', 'Telegram does not show the source chat to the account.');
      if (group.noforwards === true) throw new GatewayError('WRITE_FORBIDDEN', protectedChat);
      if (group.className === 'Channel') handle = group.username ?? group.usernames?.find(name => name.active)?.username ?? null;
    }
    const page = await this.deps.history.byIds(plan.account, source, ids, options);
    // Access may have been revoked while the read was in flight: nothing of the source is used afterwards.
    this.sourceOf(userId, plan);
    const messages = page.raw as ForwardedMessage[];
    const listed = [...ids].sort((a, b) => a - b);
    return listed.map(id => {
      const read = sourceMessage(messages.find(candidate => candidate.id === id), id, plan, listed, utc, handle ? messageLink({ username: handle, peerKey: source.peerKey, messageId: id }) : null);
      if (typeof read === 'string') throw new GatewayError('INVALID_ARGUMENT', read);
      return read;
    });
  }

  /**
   * An album of the source stays an album only when all of its messages are forwarded: a part of one is refused
   * with the IDs that complete it. One reading of the neighbourhood serves every album that lies whole inside it.
   */
  async assertWholeAlbums(userId: string, plan: Pick<ForwardPlan, 'account' | 'telegram_user_id' | 'source' | 'repeat'>, items: ForwardItem[]): Promise<void> {
    // Telegram repeats a forward of one message only, and a message of an album is forwarded with the whole album.
    const grouped = plan.repeat !== undefined ? items.find(item => item.album) : undefined;
    if (grouped) throw new GatewayError('INVALID_ARGUMENT', `Message ${grouped.id} belongs to an album, which is forwarded whole, and Telegram repeats a forward of one message only. Forward a message outside an album, or omit "repeat".`);
    const source = this.sourceOf(userId, plan);
    const listed = new Set(items.map(item => item.id));
    const whole = new Map<string, number[]>();
    for (const anchor of items) {
      if (!anchor.album || whole.has(anchor.album)) continue;
      const window = (await this.deps.history.around(plan.account, source, anchor.id, 9, 9, undefined, { expectedTelegramUserId: plan.telegram_user_id })).messages
        .slice().sort((a, b) => a.id - b.id);
      const edges = new Set([window[0]?.groupedId, window[window.length - 1]?.groupedId]);
      for (const group of new Set(window.flatMap(message => (message.groupedId ? [message.groupedId] : [])))) {
        // The messages of an album follow each other: one that touches the edge of the reading may continue beyond it.
        if (group === anchor.album || !edges.has(group)) whole.set(group, window.filter(message => message.groupedId === group).map(message => message.id));
      }
      if (!whole.has(anchor.album)) throw new GatewayError('MESSAGE_NOT_FOUND', `Message ${anchor.id} was not found in the source chat.`);
    }
    for (const [album, members] of whole) {
      const anchor = items.find(item => item.album === album);
      if (!anchor) continue;
      const missing = members.filter(id => !listed.has(id));
      if (missing.length) {
        throw new GatewayError('INVALID_ARGUMENT', `Message ${anchor.id} belongs to an album with ${missing.length === 1 ? 'message' : 'messages'} ${missing.join(', ')}. `
          + 'List all messages of the album so that it stays one, or leave the whole album out.');
      }
    }
  }

  /** A channel shows no voters: a poll that does cannot be sent there, as a forward or as a copy. */
  assertForwardable(sources: SourceMessage[], destination: EntityRecord): void {
    const open = sources.find(source => source.publicPoll);
    if (open && destination.kind === 'channel' && destination.meta.broadcast === true) {
      throw new GatewayError('INVALID_ARGUMENT', `Message ${open.item.id} of the source chat is a poll with public voters: a channel takes none. Leave it out, or forward it to a group.`);
    }
  }

  /** The source of an approved forward is still what the owner saw. */
  private async assertSource(userId: string, plan: ForwardPlan, destination: EntityRecord): Promise<void> {
    const sources = await this.forwardSources(userId, plan, plan.items.map(item => item.id));
    const changed = plan.items.find((item, index) => sources[index]!.item.sha256 !== item.sha256);
    if (changed) throw new GatewayError('EDIT_CONFLICT', `Message ${changed.id} of the source chat changed since the preview. Prepare the request again.`);
    this.assertForwardable(sources, destination);
  }

  /** The group lets the account send a poll, and every kind of file the poll carries: read once, before approval and again before the upload. */
  private async assertPollRight(plan: Extract<SendPlan, { kind: 'poll' }>, chat: EntityRecord): Promise<void> {
    const banned = await this.groupBans(plan, chat);
    if (banned === null) return;
    if (banned('sendPolls')) {
      throw new GatewayError('WRITE_FORBIDDEN', 'This group does not let the account send polls. An admin of the group can send one, or can allow polls to its members.');
    }
    for (const { file, where } of pollFilePlaces(plan.poll)) {
      const right = FILE_RIGHT[file.as];
      if (right && banned(right)) {
        throw new GatewayError('WRITE_FORBIDDEN', `${where} is ${named(file.as)}, and this group does not let the account send one. Leave the file out, or ask an admin of the group to send the poll.`);
      }
    }
  }

  /** The spelling of a dice emoji that Telegram lists for the account, which is the spelling that is sent, and the limits it was read from. */
  async listedDice(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, dice: string): Promise<{ dice: string; limits: SpecialLimits }> {
    const limits = await this.deps.write.specialLimits(plan.account, plan.telegram_user_id);
    const listed = listedDice(dice, limits);
    if (listed === null) throw new GatewayError('INVALID_ARGUMENT', `Telegram rolls these: ${limits.dice.join(' ')}. "dice" is one of them.`);
    return { dice: listed, limits };
  }

  /** A forum topic ID is the ID of the topic's root message; any other message ID would be an ordinary reply. */
  async assertTopic(plan: Pick<SendPlan, 'account' | 'telegram_user_id' | 'topic'>, chat: EntityRecord): Promise<void> {
    if (plan.topic === null) return;
    const found = await this.deps.tg.invoke(plan.account, new Api.messages.GetForumTopicsByID({ peer: toInputPeer(chat), topics: [plan.topic] }),
      { expectedTelegramUserId: plan.telegram_user_id });
    if (!found.topics.some(topic => topic.className === 'ForumTopic' && topic.id === plan.topic)) {
      throw new GatewayError('INVALID_ARGUMENT', `Forum topic ${plan.topic} does not exist in this chat. tg_list_topics lists the topic IDs.`);
    }
  }

  /** Limits of the account that will send: the text length comes from Telegram's configuration. */
  async textLimit(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>): Promise<number> {
    return (await this.deps.write.contentLimits(plan.account, plan.telegram_user_id, false)).length;
  }

  /** A profile that cannot read the chat cannot have its message read back, nor one that cannot read the reader whose thread it answers. */
  private assertVerifiable(userId: string, plan: Pick<SendPlan, 'account' | 'chat' | 'verify'> & { direct?: DirectRoute }): void {
    if (plan.verify === 'required' && !this.canVerify(userId, plan)) {
      throw new GatewayError('ACCESS_DENIED', 'This profile may send to this chat but not read it, so the delivered message cannot be read back. '
        + 'Without "verify":"required" the request is prepared with Telegram\'s receipt alone, as its preview then says.');
    }
  }

  /** Refuses a post to a broadcast channel the account has no right to post to, before anything is prepared. */
  async assertPosts(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, chat: EntityRecord, facts?: AccountFacts): Promise<void> {
    const posts = facts?.posts ?? await this.canPost(plan, chat);
    if (facts) facts.posts = posts;
    if (!posts) throw new GatewayError('WRITE_FORBIDDEN', 'This Telegram account cannot post to this channel. It needs to be the creator or an admin with the Post Messages right.');
  }

  /** What can refuse a request of several parts as a whole. It is asked before any part is, so that the refusal is not named as one of them. */
  async assertWhole(userId: string, plan: Pick<SendPlan, 'account' | 'chat' | 'telegram_user_id' | 'verify'>, facts: AccountFacts): Promise<EntityRecord> {
    const chat = this.assertAccess(userId, plan);
    this.assertVerifiable(userId, plan);
    await this.assertPosts(plan, chat, facts);
    return this.assertAccess(userId, plan);
  }

  /** Whether Telegram makes the account wait between two messages to this group. Its creator and admins never wait. */
  async slowMode(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, chat: EntityRecord): Promise<boolean> {
    if (chat.kind !== 'channel' || chat.meta.broadcast === true) return false;
    const group = await this.shown(plan, chat);
    return group?.className === 'Channel' && group.slowmodeEnabled === true && group.creator !== true && !group.adminRights;
  }

  /**
   * Everything that can refuse a plan without sending it: grants, scopes, daily caps, verification
   * policy, schedule window, channel rights, the account text limit and entity eligibility.
   * `known` are limits of the account the caller has just read: they are not asked for again.
   */
  async preflight(userId: string, plan: SendPlan, phase: 'prepare' | 'submit', known?: SpecialLimits, app?: Api.help.TypeAppConfig, facts?: AccountFacts): Promise<EntityRecord> {
    const access = (): EntityRecord => {
      const own = plan.kind === 'draft' ? this.assertDraftAccess(userId, plan) : this.assertAccess(userId, plan);
      this.routeChats(userId, plan);
      this.assertCommentCap(plan);
      return own;
    };
    let chat = access();
    // At confirmation the comments of the post are looked up again: once for all parts that go there.
    if (phase === 'submit' && !facts?.thread) {
      await this.assertPlace(userId, { ...plan, ...routeOf(plan) });
      if (facts) facts.thread = true;
    }
    if (plan.kind === 'parts') {
      // Every part is checked as the plan it is sent as. What the checks read of the account and the chat is read once.
      const shared: AccountFacts = { ...facts, quoted: quotedBy(plan), thread: true };
      chat = await this.assertWhole(userId, plan, shared);
      for (const [index, part] of plan.parts.entries()) chat = await inPart(index, () => this.preflight(userId, part, phase, undefined, app, shared));
      if (phase === 'submit') await this.assertAnswered(userId, plan);
      return chat;
    }
    // A quote is read from the chat: without the right to read it, declining the read-back does not help. A quote of a message of
    // another chat is read there, under the rights the access check above asked for.
    if (plan.quote && routeOf(plan).reply_chat === undefined && !this.canVerify(userId, plan)) {
      throw new GatewayError('ACCESS_DENIED', 'The reply quotes a message of this chat, and this profile cannot read the chat. Prepare the request again without "quote".');
    }
    if (plan.kind !== 'draft') this.assertVerifiable(userId, plan);
    this.checkSchedule(plan, phase);
    if (plan.schedule_at === WHEN_ONLINE) await this.assertOnlineKnown(plan, chat);
    if (plan.repeat !== undefined) await this.assertRepeat(plan);
    if (plan.effect) await this.assertEffect(plan, chat, phase);
    const suggest = suggestionOf(plan);
    if (suggest) await this.assertSuggest(plan, suggest, phase, app ?? facts?.app);
    // At preparation the quote was taken from the message a moment ago; at confirmation the message is read again.
    if (phase === 'submit') await this.assertQuote(userId, plan, facts?.quoted);
    if (phase === 'submit') await this.assertStory(userId, plan, chat);
    if (phase === 'submit' && plan.kind === 'story') await this.assertSharedStory(userId, plan);
    const messages = planMessages(plan);
    for (const message of messages) checkSpans(message.text, message.entities);
    await this.assertPosts(plan, chat, facts);
    if (plan.kind === 'text' || plan.kind === 'draft') {
      const length = [...plan.text].length;
      const limit = facts?.text ?? await this.textLimit(plan);
      if (facts) facts.text = limit;
      if (length > limit) throw new GatewayError('INVALID_ARGUMENT', `The text is ${length} characters; this account's limit for one message is ${limit}.`);
    } else if (plan.kind === 'forward') {
      // At preparation the plan was made of the source a moment ago; at confirmation the source is read again.
      if (phase === 'submit') await this.assertSource(userId, plan, chat);
    } else if (plan.kind === 'rich') {
      await this.assertRich(plan, app ?? facts?.app);
      if (plan.files?.length) {
        // The staged bytes must still be the approved ones, and still held for this profile and account.
        const staged = this.deps.assets.resolve(userId, plan.account, plan.files.map(file => file.asset));
        const limits = facts?.media ?? await this.deps.write.mediaLimits(plan.account, plan.telegram_user_id, app ?? facts?.app);
        if (facts) Object.assign(facts, { media: limits, app: limits.app });
        for (const [index, file] of plan.files.entries()) {
          const where = `File ${index + 1} of the message (${file.asset})`;
          if (staged[index]!.sha256 !== file.sha256 || staged[index]!.bytes !== file.bytes) throw new GatewayError('EDIT_CONFLICT', `${where}: the staged file is not the approved one. Prepare the request again.`);
          if (Math.ceil(file.bytes / PART_BYTES) > limits.parts) {
            throw new GatewayError('INVALID_ARGUMENT', `${where} has ${file.bytes} bytes; this account may upload up to ${limits.parts * PART_BYTES} bytes${limits.premium ? '' : ' (Telegram Premium doubles that)'}.`);
          }
        }
      }
    } else if (plan.kind === 'paid') {
      await this.assertPaid(userId, plan, chat, app ?? facts?.app, facts);
    } else if (plan.kind !== 'media' && plan.kind !== 'album') {
      const places = plan.kind === 'poll' ? pollFilePlaces(plan.poll) : [];
      // The description of a poll is the text of a message that carries media: Telegram bounds it like a caption, and the files by the
      // upload limit, both by the configuration of the account. A poll without either asks for neither.
      const media = plan.kind === 'poll' && (plan.text !== '' || places.length) ? await this.deps.write.mediaLimits(plan.account, plan.telegram_user_id, app) : null;
      // A poll, a checklist and a dice have limits in the same configuration, which is read once; a contact and a location need none of it.
      const limits = plan.kind === 'poll' || plan.kind === 'checklist' || plan.kind === 'dice' ? known ?? await this.deps.write.specialLimits(plan.account, plan.telegram_user_id, media?.app ?? app) : null;
      // The moment is taken after the readings above: they take time.
      const now = Math.floor(this.deps.now() / 1000);
      checkSpecial(plan, limits, chat, now);
      // Telegram refuses a checklist of an account without Premium (PREMIUM_ACCOUNT_REQUIRED): it is said before the approval, and again at confirmation.
      if (plan.kind === 'checklist' && !await this.accountPremium(plan)) {
        throw new GatewayError('WRITE_FORBIDDEN', 'Only an account with Telegram Premium creates a checklist, and this one has none now. Send it from an account with Premium, or send the items as a text.');
      }
      // Custom emoji in a question or an answer come only from an account with Premium.
      if (plan.kind === 'poll' && (plan.poll.question_spans?.length || plan.poll.answer_spans?.some(spans => spans.length)) && !await this.accountPremium(plan)) {
        throw new GatewayError('WRITE_FORBIDDEN', 'Only an account with Telegram Premium puts custom emoji in a poll, and this one has none now. Write ordinary emoji instead, or send it from an account with Premium.');
      }
      if (plan.kind === 'poll') {
        // The closing date is weighed against the upload before approval and again at confirmation: found only after the upload, it would cost the whole transfer.
        const problem = pollFileProblem(plan.poll) ?? uploadTimeProblem(plan, uploadMinutes(places.map(place => place.file.bytes)), now);
        if (problem) throw new GatewayError('INVALID_ARGUMENT', problem);
        await this.assertPollRight(plan, chat);
        const length = [...plan.text].length;
        if (media && length > media.caption) {
          throw new GatewayError('INVALID_ARGUMENT', `The description of the poll is ${length} characters after its markup is read; this account's limit for it, the caption limit, is ${media.caption}.`);
        }
        if (media && places.length) {
          // The staged bytes must still be the approved ones, and still held for this profile and account.
          const staged = this.deps.assets.resolve(userId, plan.account, places.map(place => place.file.asset));
          for (const [index, { file, where }] of places.entries()) {
            if (staged[index]!.sha256 !== file.sha256 || staged[index]!.bytes !== file.bytes) throw new GatewayError('EDIT_CONFLICT', `${where}: the staged file is not the approved one. Prepare the request again.`);
            if (Math.ceil(file.bytes / PART_BYTES) > media.parts) {
              throw new GatewayError('INVALID_ARGUMENT', `${where} has ${file.bytes} bytes; this account may upload up to ${media.parts * PART_BYTES} bytes${media.premium ? '' : ' (Telegram Premium doubles that)'}.`);
            }
          }
        }
      }
      if (plan.kind === 'poll' && plan.poll.solution !== null) {
        checkSpans(plan.poll.solution, plan.poll.solution_entities);
        await this.deps.write.checkOutgoingEntities({ accountId: plan.account, telegramUserId: plan.telegram_user_id }, plan.poll.solution, plan.poll.solution_entities, undefined, 'message');
        this.entities(plan.account, plan.poll.solution_entities);
      }
    } else {
      // The staged bytes must still be the approved ones, and still held for this profile and account.
      const staged = this.deps.assets.resolve(userId, plan.account, messages.map(message => message.media!.asset));
      const limits = facts?.media ?? await this.deps.write.mediaLimits(plan.account, plan.telegram_user_id, app ?? facts?.app);
      if (facts) Object.assign(facts, { media: limits, app: limits.app });
      for (const [index, message] of messages.entries()) {
        const media = message.media!;
        const where = plan.kind === 'album' ? `Item ${index + 1}: ` : '';
        if (staged[index]!.sha256 !== media.sha256 || staged[index]!.bytes !== media.bytes) throw new GatewayError('EDIT_CONFLICT', `${where}The staged file is not the approved one. Prepare the request again.`);
        const length = [...message.text].length;
        if (length > 0 && !allowsCaption(media.as)) throw new GatewayError('INVALID_ARGUMENT', `${where}A ${media.as.replace('_', ' ')} takes no caption. Omit content.`);
        if (length > limits.caption) throw new GatewayError('INVALID_ARGUMENT', `${where}The caption is ${length} characters; this account's caption limit is ${limits.caption}.`);
        if (Math.ceil(media.bytes / PART_BYTES) > limits.parts) {
          throw new GatewayError('INVALID_ARGUMENT', `${where}The file has ${media.bytes} bytes; this account may upload up to ${limits.parts * PART_BYTES} bytes${limits.premium ? '' : ' (Telegram Premium doubles that)'}.`);
        }
        // The cover of a video and the moving part of a Live Photo are staged files of their own, checked like the first.
        for (const [role, second] of [['The cover', media.cover], ['The moving part of the Live Photo', media.motion]] as const) {
          if (!second) continue;
          const [held] = this.deps.assets.resolve(userId, plan.account, [second.asset]);
          if (held!.sha256 !== second.sha256 || held!.bytes !== second.bytes) throw new GatewayError('EDIT_CONFLICT', `${where}${role}: the staged file is not the approved one. Prepare the request again.`);
          if (Math.ceil(second.bytes / PART_BYTES) > limits.parts) {
            throw new GatewayError('INVALID_ARGUMENT', `${where}${role} has ${second.bytes} bytes; this account may upload up to ${limits.parts * PART_BYTES} bytes${limits.premium ? '' : ' (Telegram Premium doubles that)'}.`);
          }
        }
      }
    }
    for (const [index, message] of messages.entries()) {
      try {
        await this.deps.write.checkOutgoingEntities({ accountId: plan.account, telegramUserId: plan.telegram_user_id }, message.text, message.entities, undefined, 'message');
        this.entities(plan.account, message.entities);
      } catch (err) {
        // A refusal about one caption of an album says which one.
        if (plan.kind === 'album' && isGatewayError(err) && err.code === 'INVALID_ARGUMENT') throw new GatewayError('INVALID_ARGUMENT', `Item ${index + 1}: ${err.message}`);
        throw err;
      }
    }
    if (phase === 'submit') await this.assertAnswered(userId, plan);
    await this.assertSendAs(userId, plan, chat, facts);
    // The network checks above take time: grants may have changed meanwhile.
    chat = access();
    return chat;
  }

  /**
   * The messages of an earlier request that its resumed rest answers are still in the chat, and with "verify":"required" still as
   * they were approved. They are read again at confirmation, and once more after the upload of files.
   */
  private async assertAnswered(userId: string, plan: SendPlan): Promise<void> {
    const answered = plan.resumes?.answered ?? [];
    for (const { intent_id: source, part } of answered) {
      // Each answered part is compared with the request that sent it: a rest of a rest may answer a part of the first request.
      const original = this.deps.store.get(source)?.plan as unknown as PartsPlan | null | undefined;
      if (!original) throw new GatewayError('EDIT_CONFLICT', `The approved content of intent ${source}, whose part ${part} the rest answers, is no longer kept. Send the rest as a new request.`);
      const steps = this.deps.store.steps(source);
      const members = (index: number): Member[] => steps.filter(step => step.step === index)
        .map((step): Member => ({ messageId: step.messageId, namespace: step.namespace, evidence: step.evidence, state: 'acknowledged' }));
      const index = part - 1;
      const which = `Part ${part} of intent ${source}, which the rest answers,`;
      const own = members(index);
      if (plan.verify === 'required') {
        // It is compared as it was sent: a part that answered another one carries that answer.
        const answered = original.answers[index] ?? null;
        const sent = answered === null ? original.parts[index]! : { ...original.parts[index]!, reply_to: members(answered)[0]?.messageId ?? null };
        const problem = await this.unanswerable(userId, sent, which, own);
        if (problem?.code === 'MESSAGE_NOT_FOUND') throw new GatewayError('MESSAGE_NOT_FOUND', `${which} is not in the chat any more. Send the rest as a new request without that answer.`);
        if (problem) throw problem;
      } else if (this.canVerify(userId, plan)) {
        const chat = this.deps.chat(userId, plan.account, plan.chat, 'read');
        const id = own[0]?.messageId ?? null;
        const read = id === null ? [] : (await this.messagesById(plan.account, chat, [id], { expectedTelegramUserId: plan.telegram_user_id })).raw as Delivered[];
        if (!read.some(message => message.className === 'Message' && message.id === id)) {
          throw new GatewayError('MESSAGE_NOT_FOUND', `${which} is not in the chat any more. Send the rest as a new request without that answer.`);
        }
      }
    }
  }

  /** What the message answers and where it stands, as Telegram takes it. The chats it names are taken under the rights of `userId`. */
  private replyTo(plan: Exclude<SendPlan, PartsPlan>, userId: string): Api.TypeInputReplyTo | undefined {
    // The story is one of the person of this private chat.
    if (plan.reply_story !== undefined) return new Api.InputReplyToStory({ peer: toInputPeer(this.deps.chat(userId, plan.account, plan.chat, 'write')), storyId: plan.reply_story });
    // In the direct messages of a channel, an answer names the thread of the reader it goes to.
    const reader = this.directReader(plan, userId);
    if (plan.reply_to === null) return reader ? new Api.InputReplyToMonoForum({ monoforumPeerId: reader }) : plan.topic !== null ? new Api.InputReplyToMessage({ replyToMsgId: plan.topic }) : undefined;
    const quote = plan.quote;
    const ranges = quote ? this.entities(plan.account, quote.entities) : [];
    // A comment that answers another comment names the thread it stands in; one that answers the post needs no more.
    const thread = plan.thread && plan.reply_to !== plan.thread.root ? plan.thread.root : undefined;
    return new Api.InputReplyToMessage({ replyToMsgId: plan.reply_to, topMsgId: plan.topic ?? thread,
      ...(plan.reply_chat !== undefined ? { replyToPeerId: toInputPeer(this.deps.chat(userId, plan.account, plan.reply_chat, 'read')) } : {}),
      // The quote goes out with the place it has in the answered message: Telegram looks for it there. A quote of a rich message is
      // its pieces, without words of its own.
      ...(quote?.rich ? { quoteRich: quote.rich.map(quoteRichText), quoteOffset: quote.offset }
        : quote ? { quoteText: quote.text, quoteOffset: quote.offset, quoteEntities: ranges.length ? ranges : undefined } : {}),
      ...(plan.poll_option ? { pollOption: Buffer.from(plan.poll_option.option, 'base64') } : {}),
      ...(plan.checklist_item ? { todoItemId: plan.checklist_item.id } : {}), ...(reader ? { monoforumPeerId: reader } : {}) });
  }

  /** The reader whose thread of the direct messages of a channel the plan answers, as Telegram takes it, or undefined. */
  private directReader(plan: Pick<SendPlan, 'account'> & RouteFields, userId: string): Api.TypeInputPeer | undefined {
    const reader = plan.direct?.reader;
    return reader === undefined ? undefined : toInputPeer(this.deps.chat(userId, plan.account, reader, 'write'));
  }

  /** The configuration of the sending account and the longest quote it allows, in characters. The configuration is handed on to the checks that follow. */
  async quoteLimit(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, read?: Api.help.TypeAppConfig): Promise<{ limit: number; app: Api.help.TypeAppConfig }> {
    const app = read ?? await this.deps.write.appConfig(plan.account, plan.telegram_user_id);
    return { limit: this.deps.write.quoteLimit(app), app };
  }

  /**
   * The answered message still says what the reply quotes. It is read again at confirmation, under the read rights of the
   * profile: a message that was edited or deleted since the preview is not the one whose words were approved.
   */
  private async assertQuote(userId: string, plan: SendPlan, shared?: QuotedSources): Promise<void> {
    const route = routeOf(plan);
    if (plan.reply_to === null || !(plan.quote || route.reply_chat !== undefined || route.poll_option || route.checklist_item)) return;
    // The answered message is read where it is: in this chat, or in the chat the reply names.
    const key = route.reply_chat ?? plan.chat;
    const chat = this.deps.chat(userId, plan.account, key, 'read');
    // The parts of one request that quote are checked against one reading of the messages they quote.
    const read = shared?.read ?? (await this.messagesById(plan.account, chat, shared?.ids ?? [plan.reply_to], { expectedTelegramUserId: plan.telegram_user_id })).raw as Delivered[];
    if (shared) shared.read = read;
    // Access may have been revoked while the read was in flight: nothing of the message is used afterwards.
    // The chat as that read showed it: a protection switched on meanwhile counts.
    const now = this.deps.chat(userId, plan.account, key, 'read');
    const found = read.find(message => message.className === 'Message' && message.id === plan.reply_to);
    const takes = plan.quote ? 'quotes' : route.poll_option ? 'is about an answer of' : route.checklist_item ? 'is about an item of' : 'answers';
    if (!found) throw new GatewayError('MESSAGE_NOT_FOUND', `Message ${plan.reply_to}, which the reply ${takes}, no longer exists. Prepare the request again, or answer another message.`);
    // A quote of a long rich message is checked against the whole of it, as it was found there; the read rights are checked again after that read.
    const source = plan.quote?.rich ? shared?.wholes?.get(plan.reply_to) ?? await this.wholeSource(plan.account, chat, found, { expectedTelegramUserId: plan.telegram_user_id }) : found;
    if (shared && source !== found) (shared.wholes ??= new Map()).set(plan.reply_to, source);
    if (source !== found) this.deps.chat(userId, plan.account, key, 'read');
    if (route.reply_chat !== undefined) {
      const refused = protectedAnswer(source, now.meta.noforwards, plan.reply_to, `chat ${route.reply_chat}`);
      if (refused) throw new GatewayError('WRITE_FORBIDDEN', refused);
      if (route.reply_source !== undefined && answeredDigest(source) !== route.reply_source) {
        throw new GatewayError('EDIT_CONFLICT', `Message ${plan.reply_to} of chat ${route.reply_chat}, which the reply answers, changed since the preview: Telegram would show it changed above the reply. Prepare the request again.`);
      }
    }
    if (plan.quote && sourceDigest(source) !== plan.quote.source_sha256) {
      throw new GatewayError('EDIT_CONFLICT', `Message ${plan.reply_to}, which the reply quotes, changed since the preview. Prepare the request again.`);
    }
    if ((route.poll_option && !samePollOption(source, route.poll_option)) || (route.checklist_item && !sameChecklistItem(source, route.checklist_item))) {
      throw new GatewayError('EDIT_CONFLICT', `The ${route.poll_option ? 'answer of the poll' : 'item of the checklist'} the reply is about changed in message ${plan.reply_to} since the preview. Prepare the request again.`);
    }
  }

  private request(userId: string, plan: SinglePlan, chat: EntityRecord, randomId: string, file?: Api.TypeInputFile, pollFiles?: PollFiles, companions?: HeldCompanions,
    richFiles: HeldRichFile[] = [], paidFiles: Api.TypeInputMedia[] = []): Api.messages.SendMessage | Api.messages.SendMedia {
    if (!['text', 'rich', 'media', 'paid', 'poll', 'checklist', 'contact', 'location', 'dice', 'story'].includes(plan.kind)) throw new GatewayError('INVALID_ARGUMENT', `A plan of kind ${plan.kind} is not sent as a message.`);
    if (plan.kind === 'rich') {
      return new Api.messages.SendMessage({ peer: toInputPeer(chat), message: '', randomId: bigInt(randomId), silent: plan.silent || undefined, clearDraft: plan.clear_draft || undefined,
        effect: effectId(plan), replyTo: this.replyTo(plan, userId), scheduleDate: plan.schedule_at ?? undefined, scheduleRepeatPeriod: plan.repeat, richMessage: inputRichMessage(plan.rich, id => this.richUser(plan.account, id), richFiles) });
    }
    const entities = this.entities(plan.account, plan.entities);
    const common = {
      peer: toInputPeer(chat), message: plan.text, randomId: bigInt(randomId), entities: entities.length ? entities : undefined,
      silent: plan.silent || undefined, clearDraft: plan.clear_draft || undefined, replyTo: this.replyTo(plan, userId), scheduleDate: plan.schedule_at ?? undefined,
      scheduleRepeatPeriod: plan.repeat, effect: effectId(plan), suggestedPost: suggestedPost(plan),
    };
    if (plan.kind === 'media') {
      return new Api.messages.SendMedia({ ...common, media: uploadedMedia(plan.media, file!, companions), invertMedia: plan.caption_above || undefined });
    }
    // A paid post names the files Telegram stored for it, in their order, with the price a reader pays to open them.
    if (plan.kind === 'paid') {
      return new Api.messages.SendMedia({ ...common, invertMedia: plan.caption_above || undefined,
        media: new Api.InputMediaPaidMedia({ starsAmount: bigInt(plan.price), extendedMedia: paidFiles }) });
    }
    // A story is named by its poster, read under the read rights of the profile, and its ID there.
    if (plan.kind === 'story') return new Api.messages.SendMedia({ ...common, media: new Api.InputMediaStory({ peer: toInputPeer(this.posterOf(userId, plan)), id: plan.story.id }) });
    if (plan.kind !== 'text') {
      return new Api.messages.SendMedia({ ...common, media: specialMedia(plan, plan.kind === 'poll' ? this.entities(plan.account, plan.poll.solution_entities) : [], pollFiles) });
    }
    if (!plan.link_preview) return new Api.messages.SendMessage({ ...common, noWebpage: true });
    return new Api.messages.SendMedia({ ...common, media: cardMedia(plan.link_preview.url, plan.link_preview.size),
      invertMedia: plan.link_preview.position === 'top' || undefined });
  }

  /**
   * The request of a plan, with its files uploaded first. Uploaded parts and the media Telegram makes
   * of them are not messages: a failure here leaves nothing visible in the chat.
   */
  private async build(intent: IntentRecord, plan: RequestPlan, chat: EntityRecord, steps: StepRecord[], shared?: UploadMeter): Promise<SendRequest> {
    const request = await this.buildRequest(intent, plan, chat, steps, shared);
    // Every request of the four kinds takes the sender the plan names.
    if (plan.send_as !== undefined) (request as { sendAs?: Api.TypeInputPeer }).sendAs = toInputPeer(this.assertWriteAs(intent.userId, plan.account, plan.send_as));
    return request;
  }

  private async buildRequest(intent: IntentRecord, plan: RequestPlan, chat: EntityRecord, steps: StepRecord[], shared?: UploadMeter): Promise<SendRequest> {
    if (plan.kind === 'forward') {
      // One request ID per source message, in the same order: Telegram answers each with the ID of the message it made.
      const source = this.sourceOf(intent.userId, plan);
      return new Api.messages.ForwardMessages({
        fromPeer: toInputPeer(source), id: plan.items.map(item => item.id), randomId: steps.map(step => bigInt(step.randomId)), toPeer: toInputPeer(chat),
        silent: plan.silent || undefined, dropAuthor: plan.copy || undefined, dropMediaCaptions: plan.drop_captions || undefined, effect: effectId(plan),
        topMsgId: plan.topic ?? undefined, scheduleDate: plan.schedule_at ?? undefined, scheduleRepeatPeriod: plan.repeat,
        // A forward into the thread of a reader names that thread.
        ...(plan.direct?.reader !== undefined ? { replyTo: new Api.InputReplyToMonoForum({ monoforumPeerId: this.directReader(plan, intent.userId)! }) } : {}),
      });
    }
    const attachments = planAttachments(plan);
    if (plan.kind !== 'media' && plan.kind !== 'album' && attachments.length === 0) return this.request(intent.userId, plan, chat, steps[0]!.randomId);
    const meter: UploadMeter = shared ?? { uploaded: 0, total: attachments.reduce((parts, file) => parts + Math.ceil(file.bytes / PART_BYTES), 0), first: steps[0]! };
    /** The step that carries the progress of the upload is the first step of this request. */
    const counts = meter.first === steps[0];
    /** What is journaled on the first step with the progress of the upload. */
    const notes: StepNotes = {};
    const onPart = (): void => {
      meter.uploaded++;
      // Progress for status calls, counted over every file of the plan; a lost note costs nothing.
      if (meter.uploaded % 8 === 0 || meter.uploaded === meter.total) {
        // The first step of a plan of several parts may hold notes of its own part: they are kept under the progress of a later one.
        const { uploaded_parts: _uploaded, parts: _parts, ...kept } = counts ? notes as Record<string, unknown> : meter.first.evidence ?? {};
        try { this.deps.store.updateStep(intent.id, meter.first.step, meter.first.member, { evidence: { ...kept, uploaded_parts: meter.uploaded, parts: meter.total } }); } catch { /* best effort */ }
      }
    };
    /** Journal what Telegram stored for a step before its message is sent: the read-back, now or after a restart, compares with it. */
    const journal = (index: number, noted: StepNotes): void => {
      const evidence = index === 0 ? { ...Object.assign(notes, noted), ...(counts ? { uploaded_parts: meter.uploaded, parts: meter.total } : {}) } : { ...noted };
      this.deps.store.updateStep(intent.id, steps[index]!.step, steps[index]!.member, { evidence });
      steps[index]!.evidence = evidence;
    };
    // An album and a poll are built from media Telegram already holds: each uploaded file is first stored there without a message.
    // So are the cover of a video and the moving part of a Live Photo, which the file they belong to then names.
    const hold = async (media: MediaSpec, where: string, second: HeldCompanions = {}): Promise<{ input: Api.TypeInputMedia; id: string | null }> => {
      const file = await this.upload(intent, plan, media, onPart);
      const stored = await this.deps.tg.invoke(intent.accountId, new Api.messages.UploadMedia({ peer: toInputPeer(chat), media: uploadedMedia(media, file, second) }), {
        expectedTelegramUserId: plan.telegram_user_id, waitBudgetMs: SEND_AFTER_UPLOAD_WAIT_MS,
        beforeInvoke: () => { this.assertNotCancelled(intent.id); this.assertAccess(intent.userId, plan); },
      });
      return { input: heldMedia(media, stored, where, second), id: storedId(stored) };
    };
    const companions = async (media: MediaSpec, where: string): Promise<{ held: HeldCompanions; ids: StoredCompanions } | null> => {
      if (!media.cover && !media.motion) return null;
      const held: HeldCompanions = {};
      const ids: StoredCompanions = {};
      // A refusal of Telegram for the second file says which file it is about: the code alone does not.
      const second = async (file: MediaSpec, role: string): Promise<{ input: Api.TypeInputMedia; id: string | null }> => {
        try { return await hold(file, role); } catch (err) {
          if (!isGatewayError(err) || err.message.startsWith(role)) throw err;
          throw new GatewayError(err.code, `${role}: ${err.message}`, { telegramCode: err.telegramCode, retryAfter: err.retryAfter, outcomeUnknown: err.outcomeUnknown });
        }
      };
      if (media.cover) {
        const kept = await second(media.cover, `${where}The cover`);
        held.cover = (kept.input as Api.InputMediaPhoto).id;
        ids.cover = kept.id;
      }
      if (media.motion) {
        const kept = await second(media.motion, `${where}The moving part of the Live Photo`);
        held.motion = (kept.input as Api.InputMediaDocument).id;
        ids.motion = kept.id;
      }
      return { held, ids };
    };
    if (plan.kind === 'media') {
      const second = await companions(plan.media, '');
      if (second) journal(0, { companions: second.ids });
      return this.request(intent.userId, plan, chat, steps[0]!.randomId, await this.upload(intent, plan, plan.media, onPart), undefined, second?.held);
    }
    if (plan.kind === 'poll') {
      const files: PollFiles = { answers: [] };
      const ids: PollFileIds = { answers: plan.poll.answers.map(() => null) };
      for (const { file, where, place, answer } of pollFilePlaces(plan.poll)) {
        const kept = await hold(file, where);
        if (place === 'answer') { files.answers[answer!] = kept.input; ids.answers[answer!] = kept.id; }
        else if (place === 'media') { files.media = kept.input; if (kept.id) ids.media = kept.id; }
        else { files.solution = kept.input; if (kept.id) ids.solution = kept.id; }
      }
      journal(0, { poll_files: ids });
      return this.request(intent.userId, plan, chat, steps[0]!.randomId, undefined, files);
    }
    if (plan.kind === 'rich') {
      // The files of a rich message are stored first, in the order of their blocks: the message names each by the photo or document Telegram made of it.
      const held: HeldRichFile[] = [];
      const ids: Array<string | null> = [];
      // A file that stands in several places is stored once, as each presentation it has: every block of it names that one.
      const stored = new Map<string, Awaited<ReturnType<typeof hold>>>();
      for (const [index, file] of (plan.files ?? []).entries()) {
        const key = `${file.asset}\n${file.as}`;
        const kept = stored.get(key) ?? await hold(file, `File ${index + 1} of the message (${file.asset})`);
        stored.set(key, kept);
        const input = kept.input as Api.InputMediaPhoto | Api.InputMediaDocument;
        held.push({ as: file.as as RichFileKind, held: input.id as Api.InputPhoto | Api.InputDocument });
        ids.push(kept.id);
      }
      journal(0, { rich_files: ids });
      return this.request(intent.userId, plan, chat, steps[0]!.randomId, undefined, undefined, undefined, held);
    }
    if (plan.kind === 'paid') {
      // The files of a paid post are stored first, in their order: the post names each by the photo or video Telegram made of it.
      const held: Api.TypeInputMedia[] = [];
      const ids: Array<string | null> = [];
      for (const [index, item] of plan.items.entries()) {
        const kept = await hold(item, plan.items.length > 1 ? `Item ${index + 1} of the paid post` : 'The file of the paid post');
        held.push(kept.input);
        ids.push(kept.id);
      }
      journal(0, { paid_files: ids });
      return this.request(intent.userId, plan, chat, steps[0]!.randomId, undefined, undefined, undefined, [], held);
    }
    if (plan.kind !== 'album') throw new GatewayError('UNAVAILABLE', 'This kind of message takes no file.');
    const held: Api.TypeInputMedia[] = [];
    for (const [index, item] of plan.items.entries()) {
      const second = await companions(item.media, `Item ${index + 1}: `);
      if (second) journal(index, { companions: second.ids });
      held.push((await hold(item.media, `Item ${index + 1}`, second?.held)).input);
    }
    return new Api.messages.SendMultiMedia({
      peer: toInputPeer(chat), silent: plan.silent || undefined, clearDraft: plan.clear_draft || undefined, replyTo: this.replyTo(plan, intent.userId),
      scheduleDate: plan.schedule_at ?? undefined, invertMedia: plan.caption_above || undefined, effect: effectId(plan),
      multiMedia: plan.items.map((item, index) => {
        const entities = this.entities(plan.account, item.entities);
        return new Api.InputSingleMedia({ media: held[index]!, randomId: bigInt(steps[index]!.randomId), message: item.text, entities: entities.length ? entities : undefined });
      }),
    });
  }

  /** The address of a published message. Direct messages of a channel have none. */
  private link(chat: EntityRecord, evidence: { messageId: number | null; namespace: string | null }): string | null {
    if (evidence.messageId === null || evidence.namespace !== 'published' || chat.kind !== 'channel' || chat.meta.monoforum === true) return null;
    return messageLink({ username: chat.username, peerKey: chat.peerKey, messageId: evidence.messageId });
  }

  /**
   * Read the exact delivered IDs in their own ID space and compare each message with the plan.
   * `members` are the messages of the plan in order: one, or one per item of an album.
   */
  async verify(userId: string, plan: SendPlan, members: Member[], fetched?: Delivered[], known?: PartReport[]): Promise<SendOutcome> {
    if (plan.kind === 'draft') return this.verifyDraft(userId, plan);
    if (plan.kind === 'parts') return this.verifyParts(userId, plan, members, known);
    // What Telegram stored for the files of a poll, for a cover or for the moving part of a Live Photo was journaled on the step of its message before that was sent.
    const noted = (index: number): StepNotes | null => (members[index]?.evidence ?? null) as StepNotes | null;
    // An album and a forward are several messages, each with its own ID.
    const album = plan.kind === 'album' || plan.kind === 'forward';
    const ids = members.map(member => member.messageId);
    const delivered = ids.filter((id): id is number => id !== null);
    const spaces = new Set(members.filter(member => member.messageId !== null).map(member => member.namespace));
    const namespace = spaces.size === 1 ? [...spaces][0] ?? null : null;
    // A message Telegram published after processing its video keeps the queue entry it came from, by Telegram's word.
    const entries = members.map(member => (typeof member.evidence?.queue_id === 'number' ? member.evidence.queue_id : null));
    // Items of an album that came back without an ID: what exists is reported as it is, and nothing is sent again.
    const missing = album && delivered.length > 0 ? ids.flatMap((id, index) => (id === null ? [index + 1] : [])) : [];
    const suggest = suggestionOf(plan);
    const base = { message_id: delivered[0] ?? null, ...(album ? { message_ids: ids } : {}), ...(plan.kind === 'forward' ? { forwarded: ids.length } : {}), namespace: namespace ?? members[0]?.namespace ?? null,
      // A suggestion is a message in the direct messages that waits for the other side: no post of the channel exists yet.
      ...(suggest ? { suggestion: { state: 'pending', stars: suggest.price, ...(suggest.at !== null ? { publish_at: suggest.at } : {}), ...(suggest.price > 0 ? { payer: (plan as { direct?: DirectRoute }).direct?.reader === undefined ? 'this account' : 'the reader' } : {}) } } : {}),
      ...(plan.schedule_at !== null ? { schedule_date: plan.schedule_at } : {}), ...(plan.repeat !== undefined ? { schedule_repeat_period: plan.repeat } : {}),
      ...(missing.length ? { missing_items: missing } : {}), ...(entries.some(entry => entry !== null) ? { queue_ids: entries } : {}) };
    const settled = (state: IntentState): IntentState => (missing.length ? 'partial' : state);
    const unverified = (extra: Record<string, unknown>): SendOutcome => ({ state: settled('acknowledged_unverified'), result: { ...base, ...extra } });
    if (delivered.length === 0) return unverified({ reason: 'Telegram acknowledged the request without returning a message ID.' });
    // An unscheduled message that came back as a queue entry: Telegram publishes it itself, later, as it does with a video it processes.
    if (plan.schedule_at === null && spaces.has('scheduled')) return this.verifyQueued(userId, plan, members, fetched, base, settled);
    if (namespace === null) return unverified({ reason: `Telegram returned the ${plan.kind === 'forward' ? 'messages' : 'items of the album'} in different ID spaces.` });
    // The entry is known to have left the queue: another message may hold its queue ID by now, so the queue is not read for it.
    const left = namespace === 'scheduled' ? members[0]?.evidence : null;
    if (left?.queue_removed === true) return unverified({ reason: goneRich('removed'), processing_done: true });
    if (left?.queue_gone !== undefined) return unverified({ reason: goneRich(left.processing === false ? 'unfollowed' : 'lost'), processing_done: true });
    if (plan.verify === 'receipt_only') return unverified({ reason: 'receipt_only' });
    try {
      const chat = this.deps.chat(userId, plan.account, plan.chat, 'read');
      const options = { expectedTelegramUserId: plan.telegram_user_id };
      let messages: Delivered[];
      if (namespace === 'scheduled') {
        const queue = await this.deps.tg.invoke(plan.account, new Api.messages.GetScheduledMessages({ peer: toInputPeer(chat), id: delivered }), options);
        messages = ('messages' in queue ? queue.messages : []).filter((m): m is Api.Message => m.className === 'Message' && delivered.includes(m.id) && peerKeyOfPeer(m.peerId) === plan.chat);
      } else {
        // A plan of several parts reads the chat once for all of them and hands each part what was read.
        const read = fetched ?? (await this.deps.history.byIds(plan.account, chat, delivered, options)).raw as Delivered[];
        messages = read.filter(m => m.className === 'Message' && delivered.includes(m.id));
        // A long rich message comes back as its start: it is read whole before it is compared.
        if (plan.kind === 'rich') {
          messages = await Promise.all(messages.map(async m => (readRich(m.richMessage)?.part
            ? ((await this.deps.history.richWhole(plan.account, chat, m.id, options))?.raw as Delivered | undefined) ?? m : m)));
        }
      }
      // Access may have been revoked while the read was in flight: never report content afterwards.
      // The record read again also carries the username the read brought, so a link never names a username another chat took.
      const current = this.deps.chat(userId, plan.account, plan.chat, 'read');
      // One link per item, in the order of message_ids: an item without an ID has none.
      const links = ids.map(id => (id === null ? null : this.link(current, { messageId: id, namespace })));
      const first = links.find(link => link !== null);
      const linked = first ? { link: first, ...(album ? { links } : {}) } : {};
      if (messages.length === 0 && namespace === 'scheduled' && followsEntry(plan)) {
        // The entry left the queue: Telegram may have named its post, or said that it removed it, while the queue was read.
        const now = this.journaled(members);
        if (now.some((member, index) => member.namespace !== members[index]!.namespace || member.evidence?.queue_removed === true)) return this.verify(userId, plan, now);
        const { intentId, step, member, evidence } = members[0]!;
        if (intentId !== undefined && step !== undefined) this.deps.store.noteGone(intentId, step, member ?? 0);
        return unverified({ reason: goneRich(evidence?.processing === false ? 'unfollowed' : 'lost'), processing_done: true });
      }
      if (messages.length === 0) return unverified({ read_error: 'MESSAGE_NOT_FOUND', ...linked });
      const differences: string[] = [];
      const found: Delivered[] = [];
      ids.forEach((id, index) => {
        if (id === null) return;
        const message = messages.find(m => m.id === id);
        if (!message) { differences.push(`item ${index + 1}: not found`); return; }
        found.push(message);
        if (plan.kind === 'forward') {
          // Telegram may keep the link between a message and its answer when both are forwarded in one request: that link, and no other.
          const answered = message.replyTo?.className === 'MessageReplyHeader' ? message.replyTo.replyToMsgId : undefined;
          const expected = plan.items[index]!.reply === null ? null : ids[plan.items[index]!.reply!] ?? null;
          const kept = answered !== undefined && expected !== null && answered === expected;
          const diff = [...forwardDifferences(plan, plan.items[index]!, message as unknown as ForwardedMessage),
            // A forward without an effect of its own may carry the effect of its source: that is the source's, not a difference.
            ...deliveryDifferences(plan, message, namespace).filter(name => !(kept && name === 'reply_to') && !(name === 'effect' && !plan.effect))];
          differences.push(...diff.map(name => `item ${index + 1}: ${name}`));
          return;
        }
        const single = plan.kind === 'album' ? itemPlan(plan, index) : plan;
        // Telegram marks the caption position on the messages that carry a caption.
        const diff = planDifferences(single, message, namespace, noted(index)).filter(name => !(album && single.text === '' && name === 'caption_position'));
        differences.push(...(album ? diff.map(name => `item ${index + 1}: ${name}`) : diff));
      });
      if (plan.kind === 'album') {
        // The items form one album when they share a group and stand in the approved order.
        const groups = new Set(found.map(message => message.groupedId?.toString() ?? ''));
        if (groups.size !== 1 || groups.has('')) differences.push('grouping');
      }
      if (plan.kind === 'forward') {
        // Messages that were one album in the source are one album again, and nothing else is grouped with them.
        const group = (index: number): string => found.find(message => message.id === ids[index])?.groupedId?.toString() ?? '';
        const made = new Map<string, string>();
        const grouped = plan.items.every((item, index) => {
          if (ids[index] === null) return true;
          if (item.album === null) return group(index) === '';
          if (group(index) === '') return false;
          if (!made.has(item.album)) { made.set(item.album, group(index)); return [...made.values()].filter(value => value === group(index)).length === 1; }
          return made.get(item.album) === group(index);
        });
        if (!grouped) differences.push('grouping');
      }
      if (album && delivered.some((id, index) => index > 0 && id <= delivered[index - 1]!)) differences.push('order');
      if (plan.kind === 'rich' && namespace === 'scheduled') {
        const queued = queuedRichDifferences(approvedRich(plan, noted(0)), found[0]!);
        const later = (queued.shown !== 'whole' || differences.length > 0) && this.follows(plan, members[0]!, found[0]!, differences);
        if (queued.shown !== 'whole') return unverified({ differences, ...linked, rich_unreadable_in_queue: true, reason: unreadableReason(queued, later) });
        if (differences.length && later) return unverified({ differences, ...linked, reason: comparedLater(true) });
      }
      // A message that did not come back as the approved suggestion is not told as one that waits for an answer.
      if (differences.length) return unverified({ differences, ...linked, ...(suggest && differences.includes('suggestion') ? { suggestion: { state: 'differs' } } : {}) });
      // What Telegram decided at delivery is part of the result: the value a dice rolled.
      const rolled = plan.kind === 'dice' && found[0]?.media?.className === 'MessageMediaDice' && namespace === 'published' ? { dice_value: found[0].media.value } : {};
      // What a series publishes each time, as it was verified: the entry that continues it is recognized by this after the content was pruned.
      const series = plan.repeat !== undefined && namespace === 'scheduled' && found.length === 1 ? { series_sha256: seriesDigest(found[0] as unknown as QueueMessage) } : {};
      return { state: settled(namespace === 'scheduled' ? 'scheduled_verified' : 'verified'), result: { ...base, differences: [], ...linked, ...rolled, ...series } };
    } catch (err) {
      return unverified({ read_error: isGatewayError(err) ? err.code : 'UNAVAILABLE', ...(isGatewayError(err) && err.retryAfter ? { retry_after: err.retryAfter } : {}) });
    }
  }

  /**
   * A request sent without a schedule some of whose messages came back as entries of the schedule queue. Telegram publishes them itself
   * and names the post each one became (see QueuePublished); until it has, the entry is not a post and no post is guessed for it. An
   * entry still in the queue is waited for; one that left it without that word is reported gone. What Telegram published is read back
   * once nothing is waited for any more, and an item whose entry is gone is not.
   */
  private async verifyQueued(userId: string, plan: Exclude<SendPlan, PartsPlan | DraftPlan>, members: Member[], fetched: Delivered[] | undefined,
    base: Record<string, unknown>, settled: (state: IntentState) => IntentState): Promise<SendOutcome> {
    const album = plan.kind === 'album' || plan.kind === 'forward';
    const video = members.some(member => member.evidence?.video_processing_pending === true);
    const cause = video ? { video_processing_pending: true } : {};
    const queued = members.flatMap((member, index) => (member.namespace === 'scheduled' && member.messageId !== null ? [index] : []));
    const posted = members.some(member => member.namespace === 'published' && member.messageId !== null);
    // Each item is named in its own ID space: a post by its message ID, an item still in the queue by its entry. The entry each one is or came from is kept.
    const named = !posted ? {} : { message_id: members.find(member => member.namespace === 'published' && member.messageId !== null)!.messageId, namespace: 'published',
      ...(album ? { message_ids: members.map(member => (member.namespace === 'published' ? member.messageId : null)) } : {}) };
    const entries = { queue_ids: members.map(member => (member.namespace === 'scheduled' ? member.messageId : typeof member.evidence?.queue_id === 'number' ? member.evidence.queue_id : null)) };
    const unverified = (extra: Record<string, unknown>): SendOutcome => ({ state: settled('acknowledged_unverified'), result: { ...base, ...named, ...entries, ...cause, ...extra } });
    // Telegram said it removed these entries and named no post for them.
    let gone = queued.filter(index => members[index]!.evidence?.queue_removed === true);
    let waiting = queued.filter(index => !gone.includes(index));
    if (waiting.length && plan.verify === 'receipt_only') {
      return unverified({ reason: posted ? processingSome(video, false) : queueReason(video, false), processing_pending: true, ...(gone.length && album ? { gone_items: gone.map(index => index + 1) } : {}) });
    }
    if (waiting.length) {
      try {
        const chat = this.deps.chat(userId, plan.account, plan.chat, 'read');
        const ids = waiting.map(index => members[index]!.messageId!);
        const queue = await this.deps.tg.invoke(plan.account, new Api.messages.GetScheduledMessages({ peer: toInputPeer(chat), id: ids }), { expectedTelegramUserId: plan.telegram_user_id });
        const there = new Set(('messages' in queue ? queue.messages : []).filter((m): m is Api.Message => m.className === 'Message' && ids.includes(m.id) && peerKeyOfPeer(m.peerId) === plan.chat)
          .map(message => message.id));
        // Access may have been revoked while the queue was read: never report it afterwards.
        this.deps.chat(userId, plan.account, plan.chat, 'read');
        gone = [...gone, ...waiting.filter(index => !there.has(members[index]!.messageId!))].sort((a, b) => a - b);
        waiting = waiting.filter(index => there.has(members[index]!.messageId!));
      } catch (err) {
        return unverified({ processing_pending: true, read_error: isGatewayError(err) ? err.code : 'UNAVAILABLE', ...(isGatewayError(err) && err.retryAfter ? { retry_after: err.retryAfter } : {}) });
      }
      // Telegram may have named a post while its queue was read: what the journal holds now is told instead of an entry that seems gone.
      const now = gone.length ? this.journaled(members) : members;
      // The post it names now was not part of any earlier reading of the chat.
      if (now.some((member, index) => member.namespace !== members[index]!.namespace)) return this.verify(userId, plan, now);
    }
    const items = album ? { gone_items: gone.map(index => index + 1) } : {};
    if (waiting.length) return unverified({ reason: posted ? processingSome(video, true) : queueReason(video, true), processing_pending: true, ...(gone.length ? items : {}) });
    if (!posted) return unverified({ reason: goneReason(video, album && gone.length < members.length ? gone.map(index => index + 1) : undefined), processing_done: true, ...(album && gone.length < members.length ? items : {}) });
    // Some of it is published and the rest is gone: what is published is read back as the items without IDs of an album are left out.
    const read = await this.verify(userId, plan, members.map((member, index) => (gone.includes(index) ? { ...member, messageId: null, namespace: null } : member)), fetched);
    const { missing_items: _missing, reason: _reason, ...facts } = read.result;
    return { state: settled('acknowledged_unverified'), result: { ...base, ...facts, ...named, ...entries, ...cause, ...items, processing_done: true, reason: goneReason(video, gone.map(index => index + 1)) } };
  }

  /**
   * Whether the gateway follows this entry of a scheduled rich message, read from the queue just now, to its post. An entry that was moved
   * is followed to its new date, one a request of an earlier version put there from now on, and one that became a series no longer. An
   * entry with other content, or one that waits long after the date it was due, may be another message that got the same queue ID: nothing
   * is changed by it.
   */
  private follows(plan: SendPlan, member: Member, entry: Delivered, differences: string[]): boolean {
    if (!followsEntry(plan)) return false;
    const { processing, processing_at: before } = member.evidence ?? {};
    if (typeof before === 'number' && this.deps.now() - before > PROCESSING_MS) return false;
    if (member.intentId === undefined || member.step === undefined || differences.includes('rich_content') || (processing === undefined && differences.length > 0)) return processing === true;
    return this.deps.store.follow(member.intentId, member.step, member.member ?? 0, entry.scheduleRepeatPeriod ? null : entry.date * 1000, before);
  }

  /** The members of a request as its journal holds them now: Telegram may have named a post since they were read. */
  private journaled(members: Member[]): Member[] {
    const id = members.find(member => member.intentId !== undefined)?.intentId;
    if (id === undefined) return members;
    const steps = this.deps.store.steps(id);
    return members.map(member => {
      const now = steps.find(step => step.step === member.step && step.member === member.member);
      return now && member.step !== undefined ? { ...member, messageId: now.messageId, namespace: now.namespace, evidence: now.evidence } : member;
    });
  }

  /**
   * The parts of a plan as the journal or the acknowledgements know them. A part Telegram accepted is read back and compared as the
   * plan it was sent as, with one reading of the chat for all of them; a part that was not sent is reported by its journal.
   * `known` is what an earlier read-back found: a part about which nothing is left to find out is reported as it was.
   */
  private async verifyParts(userId: string, plan: PartsPlan, members: Member[], known: PartReport[] = []): Promise<SendOutcome> {
    const sizes = plan.parts.map(part => planMessages(part).length);
    const own = (index: number): Member[] => members.slice(sizes.slice(0, index).reduce((sum, size) => sum + size, 0)).slice(0, sizes[index]);
    const first = plan.parts.map((_, index) => own(index)[0]?.messageId ?? null);
    const published = plan.parts.flatMap((_, index) => (partSettled(known[index]) ? []
      : own(index).flatMap(member => (member.messageId !== null && member.namespace === 'published' ? [member.messageId] : []))));
    let fetched: Delivered[] | undefined;
    let unread: Record<string, unknown> | null = null;
    if (plan.verify === 'required' && published.length) {
      try {
        const chat = this.deps.chat(userId, plan.account, plan.chat, 'read');
        fetched = (await this.messagesById(plan.account, chat, published, { expectedTelegramUserId: plan.telegram_user_id })).raw as Delivered[];
      } catch (err) {
        unread = { read_error: isGatewayError(err) ? err.code : 'UNAVAILABLE', ...(isGatewayError(err) && err.retryAfter ? { retry_after: err.retryAfter } : {}) };
      }
    }
    const reports: PartReport[] = [];
    for (const [index, part] of plan.parts.entries()) {
      const mine = own(index);
      if (partSettled(known[index])) { reports.push(known[index]!); continue; }
      const ids = mine.map(member => member.messageId);
      const accepted = mine.some(member => member.messageId !== null || member.state === 'acknowledged' || member.state === 'verified');
      if (!accepted) {
        // Nothing of this part is known to exist: it is what the journal says of its request.
        const open = mine.some(member => member.state === 'submitting' || member.state === 'unknown');
        const code = mine[0]?.evidence?.code;
        reports.push({ part: index + 1, state: open ? 'unknown' : 'not_sent', ...(typeof code === 'string' ? { code } : {}) });
        continue;
      }
      const queued = mine.some(member => member.namespace === 'scheduled');
      if (unread && !queued) {
        const missing = ids.flatMap((id, member) => (id === null ? [member + 1] : []));
        const gaps = missing.length > 0 && missing.length < ids.length;
        reports.push({ part: index + 1, state: gaps ? 'partial' : 'acknowledged_unverified', message_id: ids.find(id => id !== null) ?? null,
          ...(part.kind === 'album' ? { message_ids: ids } : {}), ...(gaps ? { missing_items: missing } : {}), ...unread });
        continue;
      }
      // A part that answers an earlier one was sent as an answer to the first message of that part.
      const answered = plan.answers[index] ?? null;
      const outcome = await this.verify(userId, answered === null ? part : { ...part, reply_to: first[answered] ?? null }, mine, fetched);
      const { namespace, differences, ...facts } = outcome.result;
      // Once Telegram has published a video it was processing, its queue ID names nothing any more.
      reports.push({ part: index + 1, state: outcome.state, ...facts, ...(namespace === 'scheduled' ? { namespace } : {}), ...(facts.processing_done === true && namespace === 'scheduled' ? { message_id: null } : {}),
        ...(Array.isArray(differences) && differences.length ? { differences } : {}) });
    }
    const accepted = reports.filter(report => report.state !== 'not_sent' && report.state !== 'unknown');
    const state: IntentState = accepted.length === 0 ? (reports.some(report => report.state === 'unknown') ? 'unknown' : 'not_sent')
      : accepted.length < reports.length || accepted.some(report => report.state === 'partial') ? 'partial'
        : accepted.every(report => report.state === 'verified') ? 'verified' : 'acknowledged_unverified';
    const differences = reports.flatMap(report => (Array.isArray(report.differences) ? report.differences.map(name => `part ${report.part}: ${String(name)}`) : []));
    // The IDs are told part by part. One ID for the whole request would name a part nobody can tell, or a queue entry as a post.
    return { state, result: { parts: reports, ...(differences.length || state === 'verified' ? { differences } : {}) } };
  }

  /** Every message of a request crosses a boundary of the journal in the same write. */
  private mark(intent: IntentRecord, steps: StepRecord[], patch: Parameters<SendStore['updateStep']>[3]): void {
    this.deps.store.updateSteps(intent.id, steps.map(step => ({ step: step.step, member: step.member, patch })));
  }

  /** A request that was refused before it left or by Telegram: its steps are journaled as not sent, and the refusal is the outcome. */
  private refused(intent: IntentRecord, plan: SendPlan, steps: StepRecord[], err: unknown): SendOutcome {
    // An unexpected error may name files of the gateway: its text goes to the log, never to the client.
    if (!isGatewayError(err)) this.deps.log.error('a send failed before submission', { intent: intent.id, error: (err as Error)?.stack ?? String(err) });
    const raw = isGatewayError(err) ? err : new GatewayError('UNAVAILABLE', 'The gateway could not prepare the request (details are in its log). Nothing was sent.');
    // A refusal of a poll, checklist, contact, location or dice whose Telegram code says little is answered with what it means for the request.
    const hint = paidHint(raw.telegramCode, plan, intent.plan, this.deps.starsDayMax?.() ?? 0) ?? effectHint(raw.telegramCode, plan) ?? scheduleHint(raw.telegramCode, plan) ?? (plan.kind === 'poll' || plan.kind === 'checklist' || plan.kind === 'contact' || plan.kind === 'location' || plan.kind === 'dice' || plan.kind === 'story' ? specialHint(raw.telegramCode, plan.kind)
      : plan.kind === 'forward' ? forwardHint(raw.telegramCode) : plan.kind === 'rich' ? richHint(raw.telegramCode) : undefined) ?? (plan.quote ? quoteHint(raw.telegramCode) : undefined);
    const error = hint ? new GatewayError(raw.code, `${hint} (Telegram: ${raw.telegramCode})`, { telegramCode: raw.telegramCode, retryAfter: raw.retryAfter }) : raw;
    this.mark(intent, steps, { state: 'not_sent', evidence: { code: error.code, telegram_code: error.telegramCode ?? null, ...(error.retryAfter !== undefined ? { retry_after: error.retryAfter } : {}),
      ...(err instanceof OwnerStop ? { owner_stop: true } : {}) } });
    return { state: 'not_sent', error, result: { code: error.code, message: error.message,
      ...(error.telegramCode ? { telegram_code: error.telegramCode } : {}), ...(error.retryAfter !== undefined ? { retry_after: error.retryAfter } : {}) } };
  }

  /**
   * Submit one built request and journal what came back: the IDs Telegram assigned, or the outcome of a request that was refused or
   * whose fate is unknown. `waits` lets the request wait for a busy minute of the account queue instead of giving up, and `before`
   * is asked when that wait is over, right before the request leaves.
   */
  private async submit(intent: IntentRecord, plan: RequestPlan, steps: StepRecord[], request: SendRequest, waits: boolean, before?: () => void): Promise<{ evidence: Evidence[]; reply: unknown } | SendOutcome> {
    const { store } = this.deps;
    // Stars are reserved before the request may reach Telegram, and the request carries no more than that.
    let cost: Awaited<ReturnType<SendService['payFor']>>;
    try { cost = await this.payFor(intent, plan, steps, request, waits); } catch (err) { return this.refused(intent, plan, steps, err); }
    const stars = cost?.stars ?? 0;
    const offer = cost?.offer ?? 0;
    // From here the request may reach Telegram: this record must exist before the network call. The reservation is written with it,
    // so a request recorded as leaving always holds its Stars, and one that never left holds none.
    const bound = store.atomically(() => {
      const refusal = cost ? cost.reserve() : null;
      if (!refusal) this.mark(intent, steps, { state: 'submitting' });
      return refusal;
    });
    if (bound) return this.refused(intent, plan, steps, bound);
    let reply: unknown;
    // Telegram's word of an entry this request leaves in the queue comes after this moment, never before it.
    const sentAt = this.deps.now();
    try {
      reply = await this.deps.tg.invoke(intent.accountId, request, {
        write: true, singleAttempt: true, expectedTelegramUserId: plan.telegram_user_id,
        // A finished transfer is not thrown away for a busy minute of the queue: the send may wait for the next one.
        ...(waits ? { waitBudgetMs: SEND_AFTER_UPLOAD_WAIT_MS } : {}),
        beforeInvoke: () => {
          before?.();
          this.assertAccess(intent.userId, plan);
          if (plan.send_as !== undefined) this.assertWriteAs(intent.userId, plan.account, plan.send_as);
          // A forward reads its source to the last moment under the rights of the profile, and so does a reply that quotes.
          if (plan.kind === 'forward') this.sourceOf(intent.userId, plan);
          // A message that shows a story reads its poster to the last moment too.
          if (plan.kind === 'story') this.posterOf(intent.userId, plan);
          if (plan.quote) this.deps.chat(intent.userId, plan.account, plan.reply_chat ?? plan.chat, 'read');
          // So do the chat of a message elsewhere that the reply answers and the channel whose post the comments belong to.
          this.routeChats(intent.userId, plan);
          this.assertCommentCap(plan);
          this.checkSchedule(plan, 'submit');
          // The upload of its files took time: a poll whose closing date came too near meanwhile is not sent.
          if (plan.kind === 'poll') assertOpens(plan, Math.floor(this.deps.now() / 1000));
        },
      });
    } catch (err) {
      const duplicate = isGatewayError(err) && err.telegramCode === 'RANDOM_ID_DUPLICATE';
      if (duplicate || (isGatewayError(err) && err.outcomeUnknown) || !isGatewayError(err)) {
        // No message ID came back, so delivery is neither proven nor excluded.
        // What was journaled about the stored files of each step is kept: a later reading of the chat can still be compared with it.
        store.updateSteps(intent.id, steps.map(step => ({ step: step.step, member: step.member,
          patch: { state: 'unknown' as const, evidence: { ...(step.evidence ?? {}), code: isGatewayError(err) ? err.code : 'UNAVAILABLE', duplicate } } })));
        // The messages may be in the chat: count them against the daily limits as if they were.
        for (const _step of steps) this.journalWrite(intent, plan, null);
        // What was reserved stays reserved: the Stars may have been paid.
        return { state: 'unknown', result: { code: isGatewayError(err) ? err.code : 'UNAVAILABLE',
          message: duplicate ? 'Telegram reports this request ID as already used, without returning the message.' : 'Telegram did not return a definitive result.' } };
      }
      // Telegram refused the request: nothing was paid, and no suggestion stands to be approved.
      if (stars || offer) {
        try {
          if (stars) store.releaseStars(intent.id, steps[0]!.step);
          if (offer) store.releaseStars(intent.id, OFFER_STEP);
        } catch (failed) {
          // The reservation still counts the Stars: the record errs on the side of what was spent, and the refusal stays a refusal.
          this.deps.log.error('could not release the Stars of a refused send', { intent: intent.id, error: (failed as Error).message });
        }
      }
      return this.refused(intent, plan, steps, err);
    }
    // Telegram accepted the request, and with it the payment.
    if (stars) {
      try { store.settleStars(intent.id, steps[0]!.step); } catch (err) {
        // The reservation still counts the Stars, against the request and the day: the record errs on the side of what was spent.
        this.deps.log.error('could not settle the Stars of a send', { intent: intent.id, error: (err as Error).message });
      }
    }

    const evidence = steps.map(step => sendEvidence(reply, step.randomId, plan.schedule_at !== null));
    // Telegram accepted the request: its messages count against the day whatever happens to the records below.
    for (const item of evidence) this.journalWrite(intent, plan, item.messageId);
    // An unscheduled message that came back as a queue entry is published by Telegram later: the entry is noted as such, with the reason
    // Telegram gave, so that its word of the post it became moves the step there.
    const queued = evidence.map(item => plan.schedule_at === null && item.namespace === 'scheduled' && item.messageId !== null);
    steps.forEach((step, index) => {
      // So is the entry of a scheduled rich message, from the time it is due: only its post can be compared whole.
      if (followsEntry(plan) && evidence[index]!.namespace === 'scheduled' && evidence[index]!.messageId !== null) step.evidence = { ...(step.evidence ?? {}), processing: true, processing_at: plan.schedule_at! * 1000 };
      if (queued[index]) step.evidence = { ...(step.evidence ?? {}), processing: true, processing_at: sentAt, ...(evidence[index]!.videoProcessing ? { video_processing_pending: true } : {}) };
    });
    try {
      // Persist the acknowledgement before the next network call: recovery then verifies instead of guessing.
      store.updateSteps(intent.id, steps.map((step, index) => ({ step: step.step, member: step.member,
        patch: { state: 'acknowledged' as const, messageId: evidence[index]!.messageId, namespace: evidence[index]!.namespace, ...(queued[index] || followsEntry(plan) ? { evidence: step.evidence } : {}) } })));
    } catch (err) {
      this.deps.log.error('could not journal an acknowledged send', { intent: intent.id, error: (err as Error).message });
      const ids = evidence.flatMap(item => item.messageId ?? []);
      throw new GatewayError('UNAVAILABLE', `Telegram accepted the message${ids.length ? ` as ID ${ids.join(', ')}` : ''}, but the gateway could not record it. Do not send it again; check the chat.`, { outcomeUnknown: true });
    }
    if (queued.some(Boolean) && this.deps.queueJournaled) {
      this.deps.queueJournaled(intent.accountId, plan.telegram_user_id, plan.chat, sentAt);
      // Telegram may have named the posts a moment before the entries were journaled: the read-back that follows reads those posts.
      const fresh = store.steps(intent.id);
      steps.forEach((step, index) => {
        const now = fresh.find(item => item.step === step.step && item.member === step.member);
        if (!queued[index] || now?.namespace !== 'published' || typeof now.evidence?.queue_id !== 'number') return;
        Object.assign(step, { messageId: now.messageId, namespace: now.namespace, evidence: now.evidence });
        evidence[index] = { messageId: now.messageId, namespace: 'published' };
      });
    }
    return { evidence, reply };
  }

  /** A note that the read-back matched. The acknowledgement is already journaled; the outcome stands whether or not this note is kept. */
  private noteVerified(intent: IntentRecord, steps: StepRecord[]): void {
    try { this.mark(intent, steps, { state: 'verified' }); } catch (err) {
      this.deps.log.error('could not journal a verified send', { intent: intent.id, error: (err as Error).message });
    }
  }

  /**
   * Run a claimed intent. The caller has already moved it to `executing`, so exactly one executor
   * exists for these steps. An album is one request that creates one message per item.
   */
  async execute(intent: IntentRecord, plan: SendPlan): Promise<SendOutcome> {
    const steps = this.deps.store.steps(intent.id);
    if (steps.length !== planMessages(plan).length || steps.some(step => step.state !== 'planned')) {
      return { state: 'unknown', result: { message: 'This plan has no unsent step to execute.' } };
    }
    if (plan.kind === 'parts') return this.executeParts(intent, plan, steps);
    if (plan.kind === 'draft') return this.executeDraft(intent, plan, steps);

    let request: SendRequest;
    try {
      const chat = await this.preflight(intent.userId, plan, 'submit');
      request = await this.build(intent, plan, chat, steps);
      // The upload of files took time: the answered message is read once more, so that an edit made meanwhile is not quoted, and an
      // answer or an item that changed meanwhile is not answered. assertQuote reads only for a reply that takes something from it.
      if (planAttachments(plan).length) await this.assertQuote(intent.userId, plan);
      if (planAttachments(plan).length) await this.assertAnswered(intent.userId, plan);
      // So are the comments of the post and the story the message goes to.
      if (planAttachments(plan).length) {
        await this.assertPlace(intent.userId, { ...plan, ...routeOf(plan) });
        await this.assertStory(intent.userId, plan, chat);
      }
      // Last moment to stop: the next line opens the submission.
      this.assertNotCancelled(intent.id);
    } catch (err) {
      this.cancelled.delete(intent.id);
      return this.refused(intent, plan, steps, err);
    }
    this.cancelled.delete(intent.id);

    const sent = await this.submit(intent, plan, steps, request, planAttachments(plan).length > 0);
    if ('state' in sent) return sent;
    const { evidence, reply } = sent;
    const outcome = await this.verify(intent.userId, plan, evidence.map((item, index) => ({ ...item, evidence: steps[index]!.evidence,
      intentId: intent.id, step: steps[index]!.step, member: steps[index]!.member })));
    // The value a dice rolled comes with Telegram's acknowledgement: it is reported also when the message is not read back.
    if (plan.kind === 'dice' && outcome.result.dice_value === undefined && evidence[0]!.namespace === 'published') {
      const carried = (reply as UpdatesLike | null)?.updates?.find(update => update?.message?.id === evidence[0]!.messageId)?.message as { media?: { className?: string; value?: unknown } } | undefined;
      if (carried?.media?.className === 'MessageMediaDice' && typeof carried.media.value === 'number') outcome.result.dice_value = carried.media.value;
    }
    if (outcome.state === 'verified' || outcome.state === 'scheduled_verified') this.noteVerified(intent, steps);
    return outcome;
  }

  /** The record of a chat or user this account knows, by its canonical key. */
  known(accountId: string, key: string): EntityRecord | null {
    return this.deps.mentionUser(accountId, key);
  }

  /** The profile may write as this sender: speaking as a channel publishes under its name, so the profile needs the right to write to it. */
  assertWriteAs(userId: string, account: string, key: string): EntityRecord {
    return this.deps.chat(userId, account, key, 'write');
  }

  /** Limits of rich messages for the account, from its configuration. `app` is a configuration a caller has just read. */
  async richLimits(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, app?: Api.help.TypeAppConfig): Promise<RichLimits> {
    return richLimits(app ?? await this.deps.write.appConfig(plan.account, plan.telegram_user_id));
  }

  /**
   * What Telegram would refuse in a rich message, said before the approval and again at confirmation: its size, the right of the account
   * to post one, the users it mentions and its custom emoji.
   */
  private async assertRich(plan: Extract<SendPlan, { kind: 'rich' }>, app?: Api.help.TypeAppConfig): Promise<void> {
    // A plan holds the tree of the build that prepared it: one of another build is not read as this one.
    if (!Number.isSafeInteger(plan.rich.v) || plan.rich.v < 1 || plan.rich.v > RICH_VERSION) throw new GatewayError('INVALID_ARGUMENT', 'This rich message was prepared by another version of the gateway. Prepare it again.');
    const config = app ?? await this.deps.write.appConfig(plan.account, plan.telegram_user_id);
    const limits = richLimits(config);
    const stats = richStats(plan.rich.blocks);
    // Telegram's limit holds the photos and documents the message names: a file in several places is stored once for each presentation.
    const problem = richLimitProblem({ ...stats, media: planAttachments(plan).length }, limits);
    if (problem) throw new GatewayError('INVALID_ARGUMENT', problem);
    // Telegram's configuration says who posts rich messages; "premium" means accounts with Telegram Premium.
    const premium = limits.posting === 'premium' || stats.emoji.length ? await this.accountPremium(plan) : null;
    if (limits.posting === 'premium' && !premium) {
      throw new GatewayError('WRITE_FORBIDDEN', 'Only an account with Telegram Premium posts a rich message, and this one has none now. Send it from an account with Premium, or send a text.');
    }
    for (const id of stats.users) this.richUser(plan.account, id);
    if (stats.emoji.length) {
      // Each custom emoji is checked as in a text: its document exists, its glyph is the one written, and the account may use it.
      let text = '';
      const spans: Span[] = [];
      for (const { id, alt } of stats.emoji) {
        spans.push({ type: 'custom_emoji', offset: text.length, length: alt.length, document_id: id });
        text += alt;
      }
      await this.deps.write.checkOutgoingEntities({ accountId: plan.account, telegramUserId: plan.telegram_user_id }, text, spans,
        { length: Number.MAX_SAFE_INTEGER, premium: premium === true, app: config }, 'rich message');
    }
  }

  /** A user a rich message mentions by ID, as the account knows them. */
  private richUser(account: string, id: string): Api.TypeInputUser {
    const user = this.deps.mentionUser(account, id);
    if (!user?.accessHash) throw new GatewayError('INVALID_ARGUMENT', `User ${id} is not known to this account. Resolve them with tg_resolve first, then prepare again.`);
    return toInputUser(user);
  }

  /** Whether the account has Telegram Premium now, as Telegram says. */
  async accountPremium(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>): Promise<boolean> {
    return (await this.deps.write.postEditAccount(plan.account, plan.telegram_user_id)).premium === true;
  }

  /** The senders offered besides the account that this profile may write as: the ones a model can choose from. */
  openSenders(userId: string, plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, options: SendAsOption[]): SendAsOption[] {
    return options.filter(option => {
      if (option.peerKey === plan.telegram_user_id) return false;
      try { this.assertWriteAs(userId, plan.account, option.peerKey); return true; } catch (err) {
        if (isGatewayError(err)) return false;
        throw err;
      }
    });
  }

  /**
   * A sender as previews and references name it: its handle or title, quoted so that it cannot imitate a line of the gateway, what it
   * is and its ID. A group offered as a sender in itself is the group speaking: the account stays anonymous.
   */
  senderLabel(accountId: string, peerKey: string, chatKey: string, premium = false): string {
    const record = this.known(accountId, peerKey);
    const name = record?.username ? `@${safeLabel(record.username, 40)}` : `"${unquotable(record?.title, 60) || 'untitled'}"`;
    return `${name} (${peerKey === chatKey ? 'this group itself, the account stays anonymous' : 'channel'}, ID ${peerKey}${premium ? ', Premium accounts only' : ''})`;
  }

  /** The senders Telegram offers the account in this chat. Only a group has any besides the account; elsewhere the list is empty. */
  async sendAsOptions(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, chat: EntityRecord): Promise<SendAsOption[]> {
    if (chat.kind !== 'channel' || chat.meta.broadcast === true) return [];
    const read = await this.deps.tg.invoke(plan.account, new Api.channels.GetSendAs({ peer: toInputPeer(chat) }), { expectedTelegramUserId: plan.telegram_user_id }) as
      { peers?: Array<{ peer?: Api.TypePeer; premiumRequired?: boolean | null }> };
    return (read.peers ?? []).flatMap(item => {
      const peerKey = item.peer ? peerKeyOfPeer(item.peer) : null;
      return peerKey ? [{ peerKey, premium: item.premiumRequired === true }] : [];
    });
  }

  /**
   * The channel a plan is sent as is one Telegram offers the account in this chat now, and one the profile may write as: speaking as a
   * channel publishes under its name. Read again at confirmation, when rights may have changed.
   */
  private async assertSendAs(userId: string, plan: SendPlan, chat: EntityRecord, facts?: AccountFacts): Promise<void> {
    if (plan.send_as === undefined) return;
    const options = facts?.sendAs ?? await this.sendAsOptions(plan, chat);
    if (facts) facts.sendAs = options;
    if (!options.some(option => option.peerKey === plan.send_as)) {
      throw new GatewayError('WRITE_FORBIDDEN', `Telegram does not offer ${plan.send_as} as a sender to this account in this chat. op=capabilities with this chat lists the senders it offers.`);
    }
    this.assertWriteAs(userId, plan.account, plan.send_as);
  }

  /** The draft of a chat as Telegram holds it for the account. Read from the dialog: no message of the chat is read. */
  async readDraft(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, chat: EntityRecord): Promise<DraftView | null> {
    const read = await this.deps.tg.invoke(plan.account, new Api.messages.GetPeerDialogs({ peers: [new Api.InputDialogPeer({ peer: toInputPeer(chat) }) as never] }),
      { expectedTelegramUserId: plan.telegram_user_id }) as { dialogs?: Array<{ draft?: unknown }> };
    return draftView(read.dialogs?.[0]?.draft);
  }

  /**
   * Put a draft into the input field of the chat, or remove the one there. Nothing reaches the chat. The draft that is there is read
   * again first: one the owner changed since the preview is not replaced. The request leaves once and is read back.
   */
  private async executeDraft(intent: IntentRecord, plan: DraftPlan, steps: StepRecord[]): Promise<SendOutcome> {
    // Two drafts for one chat are not checked and saved at once: the second waits, finds the draft the first left, and is refused
    // when that is not the one its preview showed.
    const key = `${plan.account}/${plan.chat}`;
    const before = this.draftTurns.get(key) ?? Promise.resolve();
    let done!: () => void;
    const turn = before.then(() => new Promise<void>(resolve => { done = resolve; }));
    this.draftTurns.set(key, turn);
    await before;
    try {
      return await this.saveDraft(intent, plan, steps);
    } finally {
      done();
      if (this.draftTurns.get(key) === turn) this.draftTurns.delete(key);
    }
  }

  private async saveDraft(intent: IntentRecord, plan: DraftPlan, steps: StepRecord[]): Promise<SendOutcome> {
    let chat: EntityRecord;
    try {
      chat = await this.preflight(intent.userId, plan, 'submit');
      const now = await this.readDraft(plan, chat);
      if ((now?.sha256 ?? null) !== (plan.replaces?.sha256 ?? null)) {
        throw new GatewayError('EDIT_CONFLICT', 'The draft of this chat changed since the preview, so it was left as it is. Prepare the draft again: the new preview shows the draft there now.');
      }
      this.assertNotCancelled(intent.id, 'The owner stopped this draft. Nothing was written.');
    } catch (err) {
      this.cancelled.delete(intent.id);
      return this.refused(intent, plan, steps, err);
    }
    this.cancelled.delete(intent.id);
    // From here the request may reach Telegram: this record must exist before the network call.
    this.mark(intent, steps, { state: 'submitting' });
    // A removal is the bare request with empty text: it leaves no reply target or card setting behind.
    const request = plan.text === '' ? new Api.messages.SaveDraft({ peer: toInputPeer(chat), message: '' }) : new Api.messages.SaveDraft({
      peer: toInputPeer(chat), message: plan.text, entities: plan.entities.length ? this.entities(plan.account, plan.entities) : undefined,
      replyTo: plan.reply_to === null ? undefined : new Api.InputReplyToMessage({ replyToMsgId: plan.reply_to }), noWebpage: plan.no_webpage || undefined,
      effect: effectId(plan),
    });
    try {
      await this.deps.tg.invoke(intent.accountId, request, { write: true, singleAttempt: true, expectedTelegramUserId: plan.telegram_user_id,
        beforeInvoke: () => { this.assertNotCancelled(intent.id, 'The owner stopped this draft. Nothing was written.'); this.assertDraftAccess(intent.userId, plan); } });
    } catch (err) {
      if (isGatewayError(err) && !err.outcomeUnknown) return this.refused(intent, plan, steps, err);
      const code = isGatewayError(err) ? err.code : 'UNAVAILABLE';
      this.deps.store.updateSteps(intent.id, steps.map(step => ({ step: step.step, member: step.member, patch: { state: 'unknown' as const, evidence: { code } } })));
      return { state: 'unknown', result: { draft: true, ...(plan.text === '' ? { cleared: true } : {}), code, message: 'Telegram did not return a definitive result.' } };
    }
    try {
      this.mark(intent, steps, { state: 'acknowledged' });
    } catch (err) {
      this.deps.log.error('could not journal a saved draft', { intent: intent.id, error: (err as Error).message });
      throw new GatewayError('UNAVAILABLE', 'Telegram took the draft, but the gateway could not record it. Read it with op=status; do not prepare it again.', { outcomeUnknown: true });
    }
    return this.verifyDraft(intent.userId, plan);
  }

  /** Read the draft back and compare it with the plan. A draft is the account's own: it is read from its dialog, not from the chat. */
  private async verifyDraft(userId: string, plan: DraftPlan): Promise<SendOutcome> {
    const cleared = plan.text === '' ? { cleared: true } : {};
    try {
      const chat = this.deps.chat(userId, plan.account, plan.chat, 'read');
      const read = await this.readDraft(plan, chat);
      // Access may have been revoked while the dialog was read: nothing of it is used afterwards.
      this.deps.chat(userId, plan.account, plan.chat, 'read');
      const differences = draftDifferences(plan, read);
      return { state: differences.length ? 'acknowledged_unverified' : 'verified', result: { draft: true, ...cleared, differences } };
    } catch (err) {
      return { state: 'acknowledged_unverified', result: { draft: true, ...cleared, read_error: isGatewayError(err) ? err.code : 'UNAVAILABLE',
        ...(isGatewayError(err) && err.retryAfter ? { retry_after: err.retryAfter } : {}) } };
    }
  }

  /**
   * Why a part must not be answered yet, or null: it has to read back as it was approved. A link card Telegram is still
   * resolving is no difference. A plan that asks for no read-back goes by Telegram's acknowledgement alone.
   */
  private async unanswerable(userId: string, part: PartPlan, which: string, members: Member[]): Promise<GatewayError | null> {
    if (part.verify !== 'required') return null;
    const unread = (code: GatewayError['code'], retryAfter?: number) => new GatewayError(code, `${which} could not be read back, so it is not certain that it arrived as approved.`, { retryAfter });
    try {
      const chat = this.deps.chat(userId, part.account, part.chat, 'read');
      const ids = members.flatMap(member => member.messageId ?? []);
      // The reading may wait for a busy minute of the account queue, as the part that follows it may: a plan is not cut in two for it.
      const read = await this.messagesById(part.account, chat, ids, { expectedTelegramUserId: part.telegram_user_id, waitBudgetMs: SEND_AFTER_UPLOAD_WAIT_MS });
      const { state, result } = await this.verify(userId, part, members, read.raw as Delivered[]);
      if (state === 'verified') return null;
      if (!Array.isArray(result.differences)) return unread((result.read_error ?? 'UNAVAILABLE') as GatewayError['code']);
      const differences = result.differences.filter(name => name !== 'link_preview_pending');
      return differences.length ? new GatewayError('EDIT_CONFLICT', `${which} differs from the approved plan in: ${differences.join(', ')}.`) : null;
    } catch (err) {
      return unread(isGatewayError(err) ? err.code : 'UNAVAILABLE', isGatewayError(err) ? err.retryAfter : undefined);
    }
  }

  /**
   * Run a plan of several parts. Nothing is sent before every part is ready: the checks of each part and the upload of every
   * file come first, and a failure there leaves the chat as it was. Then the parts are sent in order, each with its own request.
   * A part is sent only after Telegram accepted the part before it and returned every ID of it, and a part that answers an earlier
   * one only after that one was read back as approved. Whatever falls short of that stops the parts after it, and so does the
   * owner. Nothing is sent again and nothing is taken back.
   */
  private async executeParts(intent: IntentRecord, plan: PartsPlan, steps: StepRecord[]): Promise<SendOutcome> {
    try { return await this.runParts(intent, plan, steps); } finally { this.cancelled.delete(intent.id); }
  }

  private async runParts(intent: IntentRecord, plan: PartsPlan, steps: StepRecord[]): Promise<SendOutcome> {
    const of = (index: number): StepRecord[] => steps.filter(step => step.step === index);
    const requests: SendRequest[] = [];
    try {
      const chat = await this.preflight(intent.userId, plan, 'submit');
      const files = planAttachments(plan);
      const meter: UploadMeter = { uploaded: 0, total: files.reduce((parts, file) => parts + Math.ceil(file.bytes / PART_BYTES), 0), first: steps[0]! };
      for (const [index, part] of plan.parts.entries()) requests.push(await inPart(index, () => this.build(intent, part, chat, of(index), meter)));
      // The upload of files took time: the messages the parts quote are read once more, so that an edit made meanwhile is not quoted.
      const quoted = quotedBy(plan);
      if (files.length) for (const [index, part] of plan.parts.entries()) await inPart(index, () => this.assertQuote(intent.userId, part, quoted));
      if (files.length) await this.assertAnswered(intent.userId, plan);
      // So are the comments of the post the parts go to.
      if (files.length) await this.assertPlace(intent.userId, { ...plan, ...routeOf(plan) });
      // Last moment to stop with nothing sent: the next lines open the submission of the first part.
      this.assertNotCancelled(intent.id);
    } catch (err) {
      return this.refused(intent, plan, steps, err);
    }

    /** Each part Telegram accepted whole, as it was sent, with its messages. The first of them is what a later part answers. */
    const accepted: Array<{ plan: PartPlan; members: Member[] }> = [];
    /** Parts that were read back before a later part answered them, with what that reading found. */
    const read = new Map<number, GatewayError | null>();
    const members: Member[] = [];
    /** The part that keeps the parts after it from being sent, and why. */
    let stopped: { part: number; state: PartStop['state']; result: Record<string, unknown>; error?: GatewayError } | null = null;
    const ownerStop = (): void => this.assertNotCancelled(intent.id, 'The owner stopped the request before this part was sent.');
    for (const [index, part] of plan.parts.entries()) {
      const own = of(index);
      const answered = plan.answers[index] ?? null;
      let sentAs: PartPlan = part;
      let problem: unknown = null;
      if (answered !== null) {
        const target = accepted[answered]!;
        if (!read.has(answered)) read.set(answered, await this.unanswerable(intent.userId, target.plan, `Part ${answered + 1}, which this part answers,`, target.members));
        problem = read.get(answered);
        sentAs = { ...part, reply_to: target.members[0]!.messageId };
        (requests[index] as { replyTo?: Api.TypeInputReplyTo }).replyTo = this.replyTo(sentAs, intent.userId);
      }
      try { ownerStop(); } catch (err) { problem = err; }
      // A part after the first waits for a busy minute of the account queue: a plan is not cut in two for it.
      const sent = problem ? this.refused(intent, part, own, problem)
        : await this.submit(intent, sentAs, own, requests[index]!, index > 0 || planAttachments(plan).length > 0, ownerStop);
      if ('state' in sent) { stopped = { part: index, state: sent.error instanceof OwnerStop ? 'owner' : sent.state === 'unknown' ? 'unknown' : 'not_sent', result: sent.result, error: sent.error }; break; }
      const mine = sent.evidence.map((item, member): Member => ({ ...item, evidence: own[member]!.evidence, state: 'acknowledged', intentId: intent.id, step: own[member]!.step, member: own[member]!.member }));
      members.push(...mine);
      accepted.push({ plan: sentAs, members: mine });
      // A video Telegram is still processing is published later, by Telegram: the parts after it would appear before it.
      // A message without an ID may or may not exist: what follows it would stand after a gap nobody has looked at.
      const open = mine.some(item => item.namespace === 'scheduled') ? 'processing' : mine.some(item => item.messageId === null) ? 'incomplete' : null;
      if (open && index < plan.parts.length - 1) { stopped = { part: index, state: open, result: {} }; break; }
    }
    if (stopped) {
      const after = steps.filter(step => step.step > stopped!.part);
      // The parts after the one that stopped were never submitted.
      if (after.length) this.mark(intent, after, { state: 'not_sent', evidence: { skipped_after_part: stopped.part + 1 } });
      if (members.length === 0) {
        // Nothing of the plan exists: the refusal, or the unknown fate, of its first part is the outcome of the plan.
        if (stopped.state === 'owner') {
          const error = new OwnerStop('EDIT_CONFLICT', 'The owner stopped this send. Nothing was sent.');
          return { state: 'not_sent', error, result: { code: error.code, message: error.message } };
        }
        const error = stopped.error ? partError(stopped.part, stopped.error) as GatewayError : undefined;
        return { state: stopped.state === 'unknown' ? 'unknown' : 'not_sent', ...(error ? { error } : {}), result: { ...stopped.result, message: `Part ${stopped.part + 1}: ${String(stopped.result.message ?? '')}` } };
      }
      // The part that stopped the rest is itself not in the chat, unless Telegram accepted it.
      const { code } = stopped.result;
      const own: Pick<Member, 'state' | 'evidence'> | null = stopped.state === 'unknown' ? { state: 'unknown', evidence: { code } }
        : stopped.state === 'not_sent' ? { state: 'not_sent', evidence: { code } } : stopped.state === 'owner' ? { state: 'not_sent' } : null;
      if (own) members.push(...of(stopped.part).map((): Member => ({ messageId: null, namespace: null, ...own })));
      members.push(...after.map((): Member => ({ messageId: null, namespace: null, state: 'not_sent' })));
    }
    const outcome = await this.verify(intent.userId, plan, members);
    const reports = outcome.result.parts as PartReport[];
    const verified = steps.filter(step => reports[step.step]?.state === 'verified');
    if (verified.length) this.noteVerified(intent, verified);
    if (stopped) {
      const { code, message, telegram_code, retry_after }: Record<string, unknown> = stopped.state === 'owner' ? {} : stopped.result;
      outcome.result.stopped = { part: stopped.part + 1, state: stopped.state, ...(code !== undefined ? { code } : {}), ...(message !== undefined ? { message } : {}),
        ...(telegram_code !== undefined ? { telegram_code } : {}), ...(retry_after !== undefined ? { retry_after } : {}) } satisfies PartStop;
    }
    return outcome;
  }

  /**
   * Upload the approved bytes of one file part by part and prove afterwards that what was read is what was approved.
   * Parts yield to interactive calls of the same account and get the longer deadline of file transfers.
   */
  private async upload(intent: IntentRecord, plan: RequestPlan, media: MediaSpec, onPart: () => void): Promise<Api.TypeInputFile> {
    const source = await this.deps.assets.openForSend({ id: media.asset, bytes: media.bytes, sha256: media.sha256 });
    try {
      const file = await uploadParts(this.deps.tg, intent.accountId, source.read, media, {
        expectedTelegramUserId: plan.telegram_user_id, priority: 'background', deadlineMs: 60_000,
        beforeInvoke: () => { this.assertNotCancelled(intent.id); this.assertAccess(intent.userId, plan); },
      }, onPart);
      source.verify();
      return file;
    } finally {
      await source.close().catch(() => undefined);
    }
  }

  /** Daily-limit journal. A storage failure here must not turn a delivered message into an error. */
  private journalWrite(intent: IntentRecord, plan: RequestPlan, messageId: number | null): void {
    try {
      // A comment is journaled as a reply to its post, as tg_reply journals one: both count toward the daily limit of replies.
      const thread = (plan as RouteFields).thread;
      this.deps.journal.recordWrite({ ts: this.deps.now(), userId: intent.userId, accountId: intent.accountId, kind: thread ? 'reply' : 'send',
        chatKey: thread ? thread.channel : plan.chat, postId: thread ? thread.post : null, sentMessageId: messageId });
    } catch (err) {
      this.deps.log.error('could not record a write', { intent: intent.id, error: (err as Error).message });
    }
  }
}
