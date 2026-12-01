/**
 * Delivery of an approved publishing plan. The request is built only from the immutable plan. The
 * submission boundary is journaled before the network call, Telegram's acknowledgement is journaled
 * before any read-back, and the delivered message is compared with the plan. Nothing here retries:
 * an uncertain submission stays uncertain until evidence resolves it.
 */
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { peerKeyOfPeer, toInputChannel, toInputPeer, toInputUser } from '../core/entities.js';
import { GatewayError, isGatewayError } from '../core/errors.js';
import type { Logger } from '../core/log.js';
import type { Tg, TgCallOptions } from '../core/tg.js';
import type { ScopeAction } from '../policy/scopes.js';
import type { EntityRecord } from '../storage/port.js';
import type { IntentRecord, IntentState, SendStore, StepRecord } from '../writegate/sendStore.js';
import type { WriteStore } from '../writegate/store.js';
import type { HistoryService } from './history.js';
import { entityFingerprints } from './linkEdit.js';
import { messageLink } from './links.js';
import type { AssetService } from './assets.js';
import { checkSpans, coverageEntities, describeEntity, entityOf, isAutomatic, type Span } from './postEntities.js';
import { allowsCaption, mediaDifferences, PART_BYTES, uploadedMedia, uploadParts } from './sendMedia.js';
import { SCHEDULE_HORIZON_SECONDS, type SendPlan } from './sendPayload.js';
import { cardMedia, readCard, sameCardUrl } from './webPreview.js';
import type { WriteService } from './write.js';

export interface SendDeps {
  tg: Tg;
  store: SendStore;
  journal: WriteStore;
  write: WriteService;
  history: HistoryService;
  assets: AssetService;
  /** The approved chat after the current account-grant and scope checks. Never resolves a username. */
  chat(userId: string, accountId: string, chatKey: string, action: ScopeAction): EntityRecord;
  profileCanWrite(userId: string): boolean;
  mentionUser(accountId: string, id: string): EntityRecord | null;
  now(): number;
  /** Seconds a schedule date must still be ahead when the send request leaves. */
  minLeadSeconds: number;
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

/** Why an unscheduled message has a queue ID instead of a message ID. */
const PROCESSING = 'Telegram is still processing the video and publishes the message itself when that is done. The ID is a queue entry, not a post; read the chat later';

interface Evidence { messageId: number | null; namespace: 'published' | 'scheduled' }

interface UpdatesLike {
  className?: string;
  id?: number;
  updates?: Array<{ className?: string; id?: number; randomId?: { toString(): string }; message?: { id?: number } }>;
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
  return { messageId: bound.id!, namespace };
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

type Delivered = Api.Message & { invertMedia?: boolean; silent?: boolean };

/** Names of plan fields the delivered message does not match. Counters, file references and the card's site content are not compared. */
export function planDifferences(plan: SendPlan, message: Delivered, namespace: 'published' | 'scheduled'): string[] {
  const diff: string[] = [];
  if (message.message !== plan.text) diff.push('text');
  const manual = manualEntities(message.entities);
  if (!manual || JSON.stringify(fingerprints(manual)) !== JSON.stringify(fingerprints(plan.entities.map(entityOf)))) diff.push('entities');
  const media = message.media;
  if (plan.kind === 'media') {
    diff.push(...mediaDifferences(plan.media, media));
    if ((message.invertMedia === true) !== plan.caption_above) diff.push('caption_position');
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
  const reply = message.replyTo?.className === 'MessageReplyHeader' ? message.replyTo : undefined;
  if (plan.reply_to !== null && reply?.replyToMsgId !== plan.reply_to) diff.push('reply_to');
  // A message is in a topic only when Telegram marks the reply header as a forum topic.
  if (plan.topic !== null && (reply?.forumTopic !== true || (reply.replyToTopId ?? reply.replyToMsgId) !== plan.topic)) diff.push('topic');
  if (plan.reply_to === null && plan.topic === null && reply?.replyToMsgId !== undefined) diff.push('reply_to');
  // A channel post carries no author. Elsewhere the author must be the previewed account, not a channel it sends as.
  if (message.post !== true && message.fromId && peerKeyOfPeer(message.fromId) !== plan.telegram_user_id) diff.push('sender');
  if ((message.silent === true) !== plan.silent) diff.push('silent');
  if (namespace === 'scheduled' && message.date !== plan.schedule_at) diff.push('schedule');
  if (namespace === 'published' && plan.schedule_at !== null) diff.push('schedule');
  return diff;
}

export class SendService {
  constructor(private readonly deps: SendDeps) {}

  /** Seconds a schedule date must be ahead of the send request (gateway setting). */
  get minLeadSeconds(): number {
    return this.deps.minLeadSeconds;
  }

  /** A schedule date that is too near would be published at once by Telegram instead of queued. */
  checkSchedule(plan: SendPlan, phase: 'prepare' | 'submit'): void {
    if (plan.schedule_at === null) return;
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

  private entities(plan: SendPlan): Api.TypeMessageEntity[] {
    return plan.entities.map(span => {
      const entity = entityOf(span);
      if (entity.className !== 'MessageEntityMentionName') return entity;
      const user = this.deps.mentionUser(plan.account, entity.userId.toString());
      if (!user?.accessHash) throw new GatewayError('INVALID_ARGUMENT', `User ${span.user_id} is not known to this account. Resolve them with tg_resolve first, then prepare again.`);
      return new Api.InputMessageEntityMentionName({ offset: span.offset, length: span.length, userId: toInputUser(user) });
    });
  }

  private readonly cancelled = new Set<string>();

  /** Ask the executor of this intent to stop before its send request. Has no effect once that request has left. */
  cancel(intentId: string): void {
    this.cancelled.add(intentId);
  }

  private assertNotCancelled(intentId: string): void {
    if (this.cancelled.has(intentId)) throw new GatewayError('EDIT_CONFLICT', 'The owner stopped this send while the file was being uploaded. Nothing was sent.');
  }

  /** A finalized staged asset of this profile and account. */
  asset(userId: string, accountId: string, assetId: string) {
    return this.deps.assets.resolve(userId, accountId, [assetId])[0]!;
  }

  /** Whether this profile can read the destination and so verify a delivered message. */
  canVerify(userId: string, plan: Pick<SendPlan, 'account' | 'chat'>): boolean {
    try {
      this.deps.chat(userId, plan.account, plan.chat, 'read');
      return true;
    } catch {
      return false;
    }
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

  /**
   * Everything that can refuse a plan without sending it: grants, scopes, daily caps, verification
   * policy, schedule window, channel rights, the account text limit and entity eligibility.
   */
  async preflight(userId: string, plan: SendPlan, phase: 'prepare' | 'submit'): Promise<EntityRecord> {
    let chat = this.assertAccess(userId, plan);
    if (plan.verify === 'required' && !this.canVerify(userId, plan)) {
      throw new GatewayError('ACCESS_DENIED', 'This profile may send to this chat but not read it, so the delivered message cannot be read back. '
        + 'Add "verify":"receipt_only" to request_json to send with an acknowledgement only.');
    }
    this.checkSchedule(plan, phase);
    checkSpans(plan.text, plan.entities);
    if (!await this.canPost(plan, chat)) {
      throw new GatewayError('WRITE_FORBIDDEN', 'This Telegram account cannot post to this channel. It needs to be the creator or an admin with the Post Messages right.');
    }
    const length = [...plan.text].length;
    if (plan.kind === 'media') {
      // The staged bytes must still be the approved ones, and still held for this profile and account.
      const [asset] = this.deps.assets.resolve(userId, plan.account, [plan.media.asset]);
      if (asset!.sha256 !== plan.media.sha256 || asset!.bytes !== plan.media.bytes) throw new GatewayError('EDIT_CONFLICT', 'The staged file is not the approved one. Prepare the request again.');
      if (length > 0 && !allowsCaption(plan.media.as)) throw new GatewayError('INVALID_ARGUMENT', `A ${plan.media.as.replace('_', ' ')} takes no caption. Omit content.`);
      const limits = await this.deps.write.mediaLimits(plan.account, plan.telegram_user_id);
      if (length > limits.caption) throw new GatewayError('INVALID_ARGUMENT', `The caption is ${length} characters; this account's caption limit is ${limits.caption}.`);
      if (Math.ceil(plan.media.bytes / PART_BYTES) > limits.parts) {
        throw new GatewayError('INVALID_ARGUMENT', `The file has ${plan.media.bytes} bytes; this account may upload up to ${limits.parts * PART_BYTES} bytes${limits.premium ? '' : ' (Telegram Premium doubles that)'}.`);
      }
    } else {
      const limit = await this.textLimit(plan);
      if (length > limit) throw new GatewayError('INVALID_ARGUMENT', `The text is ${length} characters; this account's limit for one message is ${limit}.`);
    }
    await this.deps.write.checkOutgoingEntities({ accountId: plan.account, telegramUserId: plan.telegram_user_id }, plan.text, plan.entities, undefined, 'message');
    this.entities(plan);
    // The network checks above take time: grants may have changed meanwhile.
    chat = this.assertAccess(userId, plan);
    return chat;
  }

  private request(plan: SendPlan, chat: EntityRecord, randomId: string, file?: Api.TypeInputFile): Api.messages.SendMessage | Api.messages.SendMedia {
    const entities = this.entities(plan);
    const replyTo = plan.reply_to !== null
      ? new Api.InputReplyToMessage({ replyToMsgId: plan.reply_to, topMsgId: plan.topic ?? undefined })
      : plan.topic !== null ? new Api.InputReplyToMessage({ replyToMsgId: plan.topic }) : undefined;
    const common = {
      peer: toInputPeer(chat), message: plan.text, randomId: bigInt(randomId), entities: entities.length ? entities : undefined,
      silent: plan.silent || undefined, clearDraft: plan.clear_draft || undefined, replyTo, scheduleDate: plan.schedule_at ?? undefined,
    };
    if (plan.kind === 'media') {
      return new Api.messages.SendMedia({ ...common, media: uploadedMedia(plan.media, file!), invertMedia: plan.caption_above || undefined });
    }
    if (!plan.link_preview) return new Api.messages.SendMessage({ ...common, noWebpage: true });
    return new Api.messages.SendMedia({ ...common, media: cardMedia(plan.link_preview.url, plan.link_preview.size),
      invertMedia: plan.link_preview.position === 'top' || undefined });
  }

  private link(chat: EntityRecord, evidence: { messageId: number | null; namespace: string | null }): string | null {
    if (evidence.messageId === null || evidence.namespace !== 'published' || chat.kind !== 'channel') return null;
    return messageLink({ username: chat.username, peerKey: chat.peerKey, messageId: evidence.messageId });
  }

  /** Read the exact delivered ID in its own ID space and compare it with the plan. */
  async verify(userId: string, plan: SendPlan, step: Pick<StepRecord, 'messageId' | 'namespace'>): Promise<SendOutcome> {
    const base = { message_id: step.messageId, namespace: step.namespace, ...(plan.schedule_at !== null ? { schedule_date: plan.schedule_at } : {}) };
    const unverified = (extra: Record<string, unknown>): SendOutcome => ({ state: 'acknowledged_unverified', result: { ...base, ...extra } });
    if (step.messageId === null || step.namespace === null) return unverified({ reason: 'Telegram acknowledged the request without returning a message ID.' });
    // An unscheduled message that came back as a queue entry: Telegram is still processing its video and publishes it itself.
    const processing = plan.schedule_at === null && step.namespace === 'scheduled';
    if (plan.verify === 'receipt_only') return unverified({ reason: processing ? PROCESSING : 'receipt_only', ...(processing ? { processing_pending: true } : {}) });
    try {
      const chat = this.deps.chat(userId, plan.account, plan.chat, 'read');
      const options = { expectedTelegramUserId: plan.telegram_user_id };
      let found: Delivered | undefined;
      if (step.namespace === 'scheduled') {
        const queue = await this.deps.tg.invoke(plan.account, new Api.messages.GetScheduledMessages({ peer: toInputPeer(chat), id: [step.messageId] }), options);
        const messages = 'messages' in queue ? queue.messages : [];
        found = messages.find((m): m is Api.Message => m.className === 'Message' && m.id === step.messageId && peerKeyOfPeer(m.peerId) === plan.chat);
        if (processing) {
          this.deps.chat(userId, plan.account, plan.chat, 'read');
          // The queue ID is not the ID of the post, so the published message cannot be named from here.
          return unverified(found ? { reason: PROCESSING, processing_pending: true }
            : { reason: 'Telegram finished processing the video and published the message under a new ID. Read the chat to see it' });
        }
      } else {
        const page = await this.deps.history.byIds(plan.account, chat, [step.messageId], options);
        found = (page.raw as Delivered[]).find(m => m.className === 'Message' && m.id === step.messageId);
      }
      // Access may have been revoked while the read was in flight: never report content afterwards.
      this.deps.chat(userId, plan.account, plan.chat, 'read');
      const link = this.link(chat, step);
      if (!found) return unverified({ read_error: 'MESSAGE_NOT_FOUND', ...(link ? { link } : {}) });
      const differences = planDifferences(plan, found, step.namespace);
      if (differences.length) return unverified({ differences, ...(link ? { link } : {}) });
      return { state: step.namespace === 'scheduled' ? 'scheduled_verified' : 'verified', result: { ...base, differences: [], ...(link ? { link } : {}) } };
    } catch (err) {
      return unverified({ read_error: isGatewayError(err) ? err.code : 'UNAVAILABLE', ...(isGatewayError(err) && err.retryAfter ? { retry_after: err.retryAfter } : {}) });
    }
  }

  /**
   * Run a claimed intent. The caller has already moved it to `executing`, so exactly one executor
   * exists for these steps.
   */
  async execute(intent: IntentRecord, plan: SendPlan): Promise<SendOutcome> {
    const { store } = this.deps;
    const step = store.steps(intent.id)[0];
    if (!step || step.state !== 'planned') {
      return { state: 'unknown', result: { message: 'This plan has no unsent step to execute.' } };
    }
    const refused = (err: unknown): SendOutcome => {
      // An unexpected error may name files of the gateway: its text goes to the log, never to the client.
      if (!isGatewayError(err)) this.deps.log.error('a send failed before submission', { intent: intent.id, error: (err as Error)?.stack ?? String(err) });
      const error = isGatewayError(err) ? err : new GatewayError('UNAVAILABLE', 'The gateway could not prepare the request (details are in its log). Nothing was sent.');
      store.updateStep(intent.id, step.step, step.member, { state: 'not_sent', evidence: { code: error.code, telegram_code: error.telegramCode ?? null } });
      return { state: 'not_sent', error, result: { code: error.code, message: error.message,
        ...(error.telegramCode ? { telegram_code: error.telegramCode } : {}), ...(error.retryAfter !== undefined ? { retry_after: error.retryAfter } : {}) } };
    };

    let chat: EntityRecord;
    let request: Api.messages.SendMessage | Api.messages.SendMedia;
    try {
      chat = await this.preflight(intent.userId, plan, 'submit');
      // Uploaded parts are not a message: a failure here leaves nothing visible in Telegram.
      const file = plan.kind === 'media' ? await this.upload(intent, plan, step) : undefined;
      request = this.request(plan, chat, step.randomId, file);
      // Last moment to stop: the next line opens the submission.
      this.assertNotCancelled(intent.id);
    } catch (err) {
      this.cancelled.delete(intent.id);
      return refused(err);
    }
    this.cancelled.delete(intent.id);

    // From here the request may reach Telegram: this record must exist before the network call.
    store.updateStep(intent.id, step.step, step.member, { state: 'submitting' });
    let reply: unknown;
    try {
      reply = await this.deps.tg.invoke(intent.accountId, request, {
        write: true, singleAttempt: true, expectedTelegramUserId: plan.telegram_user_id,
        // A finished transfer is not thrown away for a busy minute of the queue: the send may wait for the next one.
        ...(plan.kind === 'media' ? { waitBudgetMs: SEND_AFTER_UPLOAD_WAIT_MS } : {}),
        beforeInvoke: () => { this.assertAccess(intent.userId, plan); this.checkSchedule(plan, 'submit'); },
      });
    } catch (err) {
      const duplicate = isGatewayError(err) && err.telegramCode === 'RANDOM_ID_DUPLICATE';
      if (duplicate || (isGatewayError(err) && err.outcomeUnknown) || !isGatewayError(err)) {
        // No message ID came back, so delivery is neither proven nor excluded.
        store.updateStep(intent.id, step.step, step.member, { state: 'unknown', evidence: { code: isGatewayError(err) ? err.code : 'UNAVAILABLE', duplicate } });
        // The message may be in the chat: count it against the daily limits as if it were.
        this.journalWrite(intent, plan, null);
        return { state: 'unknown', result: { code: isGatewayError(err) ? err.code : 'UNAVAILABLE',
          message: duplicate ? 'Telegram reports this request ID as already used, without returning the message.' : 'Telegram did not return a definitive result.' } };
      }
      return refused(err);
    }

    const evidence = sendEvidence(reply, step.randomId, plan.schedule_at !== null);
    try {
      // Persist the acknowledgement before the next network call: recovery then verifies instead of guessing.
      store.updateStep(intent.id, step.step, step.member, { state: 'acknowledged', messageId: evidence.messageId, namespace: evidence.namespace });
    } catch (err) {
      this.deps.log.error('could not journal an acknowledged send', { intent: intent.id, error: (err as Error).message });
      throw new GatewayError('UNAVAILABLE', `Telegram accepted the message${evidence.messageId !== null ? ` as ID ${evidence.messageId}` : ''}, but the gateway could not record it. Do not send it again; check the chat.`, { outcomeUnknown: true });
    }
    this.journalWrite(intent, plan, evidence.messageId);
    const outcome = await this.verify(intent.userId, plan, evidence);
    if (outcome.state !== 'acknowledged_unverified') {
      try {
        store.updateStep(intent.id, step.step, step.member, { state: 'verified' });
      } catch (err) {
        // The acknowledgement is already journaled; the outcome stands whether or not this note is kept.
        this.deps.log.error('could not journal a verified send', { intent: intent.id, error: (err as Error).message });
      }
    }
    return outcome;
  }

  /**
   * Upload the approved bytes part by part and prove afterwards that what was read is what was approved.
   * Parts yield to interactive calls of the same account and get the longer deadline of file transfers.
   */
  private async upload(intent: IntentRecord, plan: Extract<SendPlan, { kind: 'media' }>, step: StepRecord): Promise<Api.TypeInputFile> {
    const source = await this.deps.assets.openForSend({ id: plan.media.asset, bytes: plan.media.bytes, sha256: plan.media.sha256 });
    try {
      const file = await uploadParts(this.deps.tg, intent.accountId, source.read, plan.media, {
        expectedTelegramUserId: plan.telegram_user_id, priority: 'background', deadlineMs: 60_000,
        beforeInvoke: () => { this.assertNotCancelled(intent.id); this.assertAccess(intent.userId, plan); },
      }, progress => {
        // Progress for status calls; a lost note costs nothing.
        if (progress.uploaded % 8 === 0 || progress.uploaded === progress.parts) {
          try { this.deps.store.updateStep(intent.id, step.step, step.member, { evidence: { uploaded_parts: progress.uploaded, parts: progress.parts } }); } catch { /* best effort */ }
        }
      });
      source.verify();
      return file;
    } finally {
      await source.close().catch(() => undefined);
    }
  }

  /** Daily-limit journal. A storage failure here must not turn a delivered message into an error. */
  private journalWrite(intent: IntentRecord, plan: SendPlan, messageId: number | null): void {
    try {
      this.deps.journal.recordWrite({ ts: this.deps.now(), userId: intent.userId, accountId: intent.accountId, kind: 'send', chatKey: plan.chat, postId: null, sentMessageId: messageId });
    } catch (err) {
      this.deps.log.error('could not record a write', { intent: intent.id, error: (err as Error).message });
    }
  }
}
