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
import { allowsCaption, heldMedia, mediaDifferences, named, PART_BYTES, uploadedMedia, uploadMinutes, uploadParts, type HeldCompanions, type StoredCompanions } from './sendMedia.js';
import { forwardDifferences, forwardHint, sourceMessage, type ForwardedMessage, type SourceMessage } from './sendForward.js';
import { quoteDifferences, quoteHint, sourceDigest } from './sendQuote.js';
import { planAttachments, planMessages, SCHEDULE_HORIZON_SECONDS, utc, type AlbumPlan, type ForwardItem, type ForwardPlan, type MediaPlan, type MediaSpec, type SendPlan } from './sendPayload.js';
import { assertOpens, checkSpecial, listedDice, pollFilePlaces, pollFileProblem, specialDifferences, specialHint, specialMedia, storedId, uploadTimeProblem, type PollFileIds, type PollFiles, type SpecialLimits } from './sendSpecial.js';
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
/** A plan that becomes exactly one message the gateway writes. */
type SinglePlan = Exclude<SendPlan, AlbumPlan | ForwardPlan>;
type SendRequest = Api.messages.SendMessage | Api.messages.SendMedia | Api.messages.SendMultiMedia | Api.messages.ForwardMessages;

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
interface StepNotes { poll_files?: PollFileIds; companions?: StoredCompanions }

/** Rights a group can take from a member, as Telegram names them in the banned rights of a chat. */
type GroupRight = 'sendPolls' | 'sendPhotos' | 'sendVideos' | 'sendGifs' | 'sendAudios' | 'sendDocs' | 'sendStickers';
/** The right a file of a poll needs in a group, by what the file is shown as. Only the right of that very kind is read: a group that sets it forbids the file for certain. */
const FILE_RIGHT: Partial<Record<MediaSpec['as'], GroupRight>> = { photo: 'sendPhotos', video: 'sendVideos', animation: 'sendGifs', audio: 'sendAudios', document: 'sendDocs', sticker: 'sendStickers' };

/** Names of plan fields the delivered message does not match. Counters, file references and the card's site content are not compared. */
export function planDifferences(plan: SinglePlan, message: Delivered, namespace: 'published' | 'scheduled', kept: StepNotes | null = null): string[] {
  const diff: string[] = [];
  // The text of a poll's message is its description: a difference there is named so.
  if (message.message !== plan.text) diff.push(plan.kind === 'poll' ? 'description' : 'text');
  const manual = manualEntities(message.entities);
  if (!manual || JSON.stringify(fingerprints(manual)) !== JSON.stringify(fingerprints(plan.entities.map(entityOf)))) diff.push(plan.kind === 'poll' ? 'description_formatting' : 'entities');
  const media = message.media;
  if (plan.kind === 'media') {
    diff.push(...mediaDifferences(plan.media, media, kept?.companions ?? {}));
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

/** Where and how a message arrived: its reply target, topic, sender, notification and date. The same for a message the gateway wrote and for a forward. */
function deliveryDifferences(plan: Pick<SendPlan, 'reply_to' | 'quote' | 'topic' | 'telegram_user_id' | 'silent' | 'schedule_at'>, message: Delivered, namespace: 'published' | 'scheduled'): string[] {
  const diff: string[] = [];
  const reply = message.replyTo?.className === 'MessageReplyHeader' ? message.replyTo : undefined;
  if (plan.reply_to !== null && reply?.replyToMsgId !== plan.reply_to) diff.push('reply_to');
  // A reply the gateway wrote quotes what was approved and nothing else. A forward keeps whatever reply header its source has.
  else if (plan.reply_to !== null) diff.push(...quoteDifferences(plan.quote, reply, (plan.quote?.entities ?? []).map(entityOf)));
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
  private async shown(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>, chat: EntityRecord): Promise<Api.Channel | Api.Chat | undefined> {
    const options = { expectedTelegramUserId: plan.telegram_user_id };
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
  async assertWholeAlbums(userId: string, plan: Pick<ForwardPlan, 'account' | 'telegram_user_id' | 'source'>, items: ForwardItem[]): Promise<void> {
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

  /**
   * Everything that can refuse a plan without sending it: grants, scopes, daily caps, verification
   * policy, schedule window, channel rights, the account text limit and entity eligibility.
   * `known` are limits of the account the caller has just read: they are not asked for again.
   */
  async preflight(userId: string, plan: SendPlan, phase: 'prepare' | 'submit', known?: SpecialLimits, app?: Api.help.TypeAppConfig): Promise<EntityRecord> {
    let chat = this.assertAccess(userId, plan);
    // A quote is read from the chat: without the right to read it, declining the read-back does not help.
    if (plan.quote && !this.canVerify(userId, plan)) {
      throw new GatewayError('ACCESS_DENIED', 'The reply quotes a message of this chat, and this profile cannot read the chat. Prepare the request again without "quote".');
    }
    if (plan.verify === 'required' && !this.canVerify(userId, plan)) {
      throw new GatewayError('ACCESS_DENIED', 'This profile may send to this chat but not read it, so the delivered message cannot be read back. '
        + 'Add "verify":"receipt_only" to request_json to send with an acknowledgement only.');
    }
    this.checkSchedule(plan, phase);
    // At preparation the quote was taken from the message a moment ago; at confirmation the message is read again.
    if (phase === 'submit') await this.assertQuote(userId, plan);
    const messages = planMessages(plan);
    for (const message of messages) checkSpans(message.text, message.entities);
    if (!await this.canPost(plan, chat)) {
      throw new GatewayError('WRITE_FORBIDDEN', 'This Telegram account cannot post to this channel. It needs to be the creator or an admin with the Post Messages right.');
    }
    if (plan.kind === 'text') {
      const length = [...plan.text].length;
      const limit = await this.textLimit(plan);
      if (length > limit) throw new GatewayError('INVALID_ARGUMENT', `The text is ${length} characters; this account's limit for one message is ${limit}.`);
    } else if (plan.kind === 'forward') {
      // At preparation the plan was made of the source a moment ago; at confirmation the source is read again.
      if (phase === 'submit') await this.assertSource(userId, plan, chat);
    } else if (plan.kind !== 'media' && plan.kind !== 'album') {
      const places = plan.kind === 'poll' ? pollFilePlaces(plan.poll) : [];
      // The description of a poll is the text of a message that carries media: Telegram bounds it like a caption, and the files by the
      // upload limit, both by the configuration of the account. A poll without either asks for neither.
      const media = plan.kind === 'poll' && (plan.text !== '' || places.length) ? await this.deps.write.mediaLimits(plan.account, plan.telegram_user_id, app) : null;
      // A poll and a dice have limits in the same configuration, which is read once; a contact and a location need none of it.
      const limits = plan.kind === 'poll' || plan.kind === 'dice' ? known ?? await this.deps.write.specialLimits(plan.account, plan.telegram_user_id, media?.app ?? app) : null;
      // The moment is taken after the readings above: they take time.
      const now = Math.floor(this.deps.now() / 1000);
      checkSpecial(plan, limits, chat, now);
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
      const limits = await this.deps.write.mediaLimits(plan.account, plan.telegram_user_id, app);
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
    // The network checks above take time: grants may have changed meanwhile.
    chat = this.assertAccess(userId, plan);
    return chat;
  }

  private replyTo(plan: SendPlan): Api.InputReplyToMessage | undefined {
    if (plan.reply_to === null) return plan.topic !== null ? new Api.InputReplyToMessage({ replyToMsgId: plan.topic }) : undefined;
    const quote = plan.quote;
    const ranges = quote ? this.entities(plan.account, quote.entities) : [];
    return new Api.InputReplyToMessage({ replyToMsgId: plan.reply_to, topMsgId: plan.topic ?? undefined,
      // The quote goes out with the place it has in the answered message: Telegram looks for it there.
      ...(quote ? { quoteText: quote.text, quoteOffset: quote.offset, quoteEntities: ranges.length ? ranges : undefined } : {}) });
  }

  /** The configuration of the sending account and the longest quote it allows, in characters. The configuration is handed on to the checks that follow. */
  async quoteLimit(plan: Pick<SendPlan, 'account' | 'telegram_user_id'>): Promise<{ limit: number; app: Api.help.TypeAppConfig }> {
    const app = await this.deps.write.appConfig(plan.account, plan.telegram_user_id);
    return { limit: this.deps.write.quoteLimit(app), app };
  }

  /**
   * The answered message still says what the reply quotes. It is read again at confirmation, under the read rights of the
   * profile: a message that was edited or deleted since the preview is not the one whose words were approved.
   */
  private async assertQuote(userId: string, plan: SendPlan): Promise<void> {
    if (!plan.quote || plan.reply_to === null) return;
    const chat = this.deps.chat(userId, plan.account, plan.chat, 'read');
    const page = await this.deps.history.byIds(plan.account, chat, [plan.reply_to], { expectedTelegramUserId: plan.telegram_user_id });
    // Access may have been revoked while the read was in flight: nothing of the message is used afterwards.
    this.deps.chat(userId, plan.account, plan.chat, 'read');
    const source = (page.raw as Delivered[]).find(message => message.className === 'Message' && message.id === plan.reply_to);
    if (!source) throw new GatewayError('MESSAGE_NOT_FOUND', `Message ${plan.reply_to}, which the reply quotes, no longer exists. Prepare the request again without the quote, or answer another message.`);
    if (sourceDigest(source) !== plan.quote.source_sha256) {
      throw new GatewayError('EDIT_CONFLICT', `Message ${plan.reply_to}, which the reply quotes, changed since the preview. Prepare the request again.`);
    }
  }

  private request(plan: SinglePlan, chat: EntityRecord, randomId: string, file?: Api.TypeInputFile, pollFiles?: PollFiles, companions?: HeldCompanions): Api.messages.SendMessage | Api.messages.SendMedia {
    const entities = this.entities(plan.account, plan.entities);
    const common = {
      peer: toInputPeer(chat), message: plan.text, randomId: bigInt(randomId), entities: entities.length ? entities : undefined,
      silent: plan.silent || undefined, clearDraft: plan.clear_draft || undefined, replyTo: this.replyTo(plan), scheduleDate: plan.schedule_at ?? undefined,
    };
    if (plan.kind === 'media') {
      return new Api.messages.SendMedia({ ...common, media: uploadedMedia(plan.media, file!, companions), invertMedia: plan.caption_above || undefined });
    }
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
  private async build(intent: IntentRecord, plan: SendPlan, chat: EntityRecord, steps: StepRecord[]): Promise<SendRequest> {
    if (plan.kind === 'forward') {
      // One request ID per source message, in the same order: Telegram answers each with the ID of the message it made.
      const source = this.sourceOf(intent.userId, plan);
      return new Api.messages.ForwardMessages({
        fromPeer: toInputPeer(source), id: plan.items.map(item => item.id), randomId: steps.map(step => bigInt(step.randomId)), toPeer: toInputPeer(chat),
        silent: plan.silent || undefined, dropAuthor: plan.copy || undefined, dropMediaCaptions: plan.drop_captions || undefined,
        topMsgId: plan.topic ?? undefined, scheduleDate: plan.schedule_at ?? undefined,
      });
    }
    const attachments = planAttachments(plan);
    if (plan.kind !== 'media' && plan.kind !== 'album' && attachments.length === 0) return this.request(plan, chat, steps[0]!.randomId);
    const total = attachments.reduce((parts, file) => parts + Math.ceil(file.bytes / PART_BYTES), 0);
    let uploaded = 0;
    /** What is journaled on the first step with the progress of the upload. */
    const notes: StepNotes = {};
    const onPart = (): void => {
      uploaded++;
      // Progress for status calls, counted over every file of the plan; a lost note costs nothing.
      if (uploaded % 8 === 0 || uploaded === total) {
        try { this.deps.store.updateStep(intent.id, steps[0]!.step, steps[0]!.member, { evidence: { ...notes, uploaded_parts: uploaded, parts: total } }); } catch { /* best effort */ }
      }
    };
    /** Journal what Telegram stored for a step before its message is sent: the read-back, now or after a restart, compares with it. */
    const journal = (index: number, noted: StepNotes): void => {
      const evidence = index === 0 ? { ...Object.assign(notes, noted), uploaded_parts: uploaded, parts: total } : { ...noted };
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
      return this.request(plan, chat, steps[0]!.randomId, await this.upload(intent, plan, plan.media, onPart), undefined, second?.held);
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
      return this.request(plan, chat, steps[0]!.randomId, undefined, files);
    }
    if (plan.kind !== 'album') throw new GatewayError('UNAVAILABLE', 'This kind of message takes no file.');
    const held: Api.TypeInputMedia[] = [];
    for (const [index, item] of plan.items.entries()) {
      const second = await companions(item.media, `Item ${index + 1}: `);
      if (second) journal(index, { companions: second.ids });
      held.push((await hold(item.media, `Item ${index + 1}`, second?.held)).input);
    }
    return new Api.messages.SendMultiMedia({
      peer: toInputPeer(chat), silent: plan.silent || undefined, clearDraft: plan.clear_draft || undefined, replyTo: this.replyTo(plan),
      scheduleDate: plan.schedule_at ?? undefined, invertMedia: plan.caption_above || undefined,
      multiMedia: plan.items.map((item, index) => {
        const entities = this.entities(plan.account, item.entities);
        return new Api.InputSingleMedia({ media: held[index]!, randomId: bigInt(steps[index]!.randomId), message: item.text, entities: entities.length ? entities : undefined });
      }),
    });
  }

  private link(chat: EntityRecord, evidence: { messageId: number | null; namespace: string | null }): string | null {
    if (evidence.messageId === null || evidence.namespace !== 'published' || chat.kind !== 'channel') return null;
    return messageLink({ username: chat.username, peerKey: chat.peerKey, messageId: evidence.messageId });
  }

  /**
   * Read the exact delivered IDs in their own ID space and compare each message with the plan.
   * `members` are the messages of the plan in order: one, or one per item of an album.
   */
  async verify(userId: string, plan: SendPlan, members: Array<Pick<StepRecord, 'messageId' | 'namespace'> & { evidence?: StepRecord['evidence'] }>): Promise<SendOutcome> {
    // What Telegram stored for the files of a poll, for a cover or for the moving part of a Live Photo was journaled on the step of its message before that was sent.
    const noted = (index: number): StepNotes | null => (members[index]?.evidence ?? null) as StepNotes | null;
    // An album and a forward are several messages, each with its own ID.
    const album = plan.kind === 'album' || plan.kind === 'forward';
    const ids = members.map(member => member.messageId);
    const delivered = ids.filter((id): id is number => id !== null);
    const spaces = new Set(members.filter(member => member.messageId !== null).map(member => member.namespace));
    const namespace = spaces.size === 1 ? [...spaces][0] ?? null : null;
    // Items of an album that came back without an ID: what exists is reported as it is, and nothing is sent again.
    const missing = album && delivered.length > 0 ? ids.flatMap((id, index) => (id === null ? [index + 1] : [])) : [];
    const base = { message_id: delivered[0] ?? null, ...(album ? { message_ids: ids } : {}), ...(plan.kind === 'forward' ? { forwarded: ids.length } : {}), namespace: namespace ?? members[0]?.namespace ?? null,
      ...(plan.schedule_at !== null ? { schedule_date: plan.schedule_at } : {}), ...(missing.length ? { missing_items: missing } : {}) };
    const settled = (state: IntentState): IntentState => (missing.length ? 'partial' : state);
    const unverified = (extra: Record<string, unknown>): SendOutcome => ({ state: settled('acknowledged_unverified'), result: { ...base, ...extra } });
    if (delivered.length === 0) return unverified({ reason: 'Telegram acknowledged the request without returning a message ID.' });
    if (namespace === null) return unverified({ reason: `Telegram returned the ${plan.kind === 'forward' ? 'messages' : 'items of the album'} in different ID spaces.` });
    // An unscheduled message that came back as a queue entry: Telegram is still processing its video and publishes it itself.
    const processing = plan.schedule_at === null && namespace === 'scheduled';
    if (plan.verify === 'receipt_only') return unverified({ reason: processing ? PROCESSING : 'receipt_only', ...(processing ? { processing_pending: true } : {}) });
    try {
      const chat = this.deps.chat(userId, plan.account, plan.chat, 'read');
      const options = { expectedTelegramUserId: plan.telegram_user_id };
      let messages: Delivered[];
      if (namespace === 'scheduled') {
        const queue = await this.deps.tg.invoke(plan.account, new Api.messages.GetScheduledMessages({ peer: toInputPeer(chat), id: delivered }), options);
        messages = ('messages' in queue ? queue.messages : []).filter((m): m is Api.Message => m.className === 'Message' && delivered.includes(m.id) && peerKeyOfPeer(m.peerId) === plan.chat);
        if (processing) {
          this.deps.chat(userId, plan.account, plan.chat, 'read');
          // The queue ID is not the ID of the post, so the published message cannot be named from here.
          return unverified(messages.length ? { reason: PROCESSING, processing_pending: true }
            : { reason: 'Telegram finished processing the video and published the message under a new ID. Read the chat to see it' });
        }
      } else {
        const page = await this.deps.history.byIds(plan.account, chat, delivered, options);
        messages = (page.raw as Delivered[]).filter(m => m.className === 'Message' && delivered.includes(m.id));
      }
      // Access may have been revoked while the read was in flight: never report content afterwards.
      this.deps.chat(userId, plan.account, plan.chat, 'read');
      // One link per item, in the order of message_ids: an item without an ID has none.
      const links = ids.map(id => (id === null ? null : this.link(chat, { messageId: id, namespace })));
      const first = links.find(link => link !== null);
      const linked = first ? { link: first, ...(album ? { links } : {}) } : {};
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
            ...deliveryDifferences(plan, message, namespace).filter(name => !(kept && name === 'reply_to'))];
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
      if (differences.length) return unverified({ differences, ...linked });
      // What Telegram decided at delivery is part of the result: the value a dice rolled.
      const rolled = plan.kind === 'dice' && found[0]?.media?.className === 'MessageMediaDice' && namespace === 'published' ? { dice_value: found[0].media.value } : {};
      return { state: settled(namespace === 'scheduled' ? 'scheduled_verified' : 'verified'), result: { ...base, differences: [], ...linked, ...rolled } };
    } catch (err) {
      return unverified({ read_error: isGatewayError(err) ? err.code : 'UNAVAILABLE', ...(isGatewayError(err) && err.retryAfter ? { retry_after: err.retryAfter } : {}) });
    }
  }

  /**
   * Run a claimed intent. The caller has already moved it to `executing`, so exactly one executor
   * exists for these steps. An album is one request that creates one message per item.
   */
  async execute(intent: IntentRecord, plan: SendPlan): Promise<SendOutcome> {
    const { store } = this.deps;
    const steps = store.steps(intent.id);
    if (steps.length !== planMessages(plan).length || steps.some(step => step.state !== 'planned')) {
      return { state: 'unknown', result: { message: 'This plan has no unsent step to execute.' } };
    }
    // Every message of the plan crosses a boundary in the same write.
    const mark = (patch: Parameters<SendStore['updateStep']>[3]): void => store.updateSteps(intent.id, steps.map(step => ({ step: step.step, member: step.member, patch })));
    const refused = (err: unknown): SendOutcome => {
      // An unexpected error may name files of the gateway: its text goes to the log, never to the client.
      if (!isGatewayError(err)) this.deps.log.error('a send failed before submission', { intent: intent.id, error: (err as Error)?.stack ?? String(err) });
      const raw = isGatewayError(err) ? err : new GatewayError('UNAVAILABLE', 'The gateway could not prepare the request (details are in its log). Nothing was sent.');
      // A refusal of a poll, contact, location or dice whose Telegram code says little is answered with what it means for the request.
      const hint = (plan.kind === 'poll' || plan.kind === 'contact' || plan.kind === 'location' || plan.kind === 'dice' ? specialHint(raw.telegramCode)
        : plan.kind === 'forward' ? forwardHint(raw.telegramCode) : undefined) ?? (plan.quote ? quoteHint(raw.telegramCode) : undefined);
      const error = hint ? new GatewayError(raw.code, `${hint} (Telegram: ${raw.telegramCode})`, { telegramCode: raw.telegramCode, retryAfter: raw.retryAfter }) : raw;
      mark({ state: 'not_sent', evidence: { code: error.code, telegram_code: error.telegramCode ?? null } });
      return { state: 'not_sent', error, result: { code: error.code, message: error.message,
        ...(error.telegramCode ? { telegram_code: error.telegramCode } : {}), ...(error.retryAfter !== undefined ? { retry_after: error.retryAfter } : {}) } };
    };

    let request: SendRequest;
    try {
      const chat = await this.preflight(intent.userId, plan, 'submit');
      request = await this.build(intent, plan, chat, steps);
      // The upload of files took time: the answered message is read once more, so that an edit made meanwhile is not quoted.
      if (plan.quote && planAttachments(plan).length) await this.assertQuote(intent.userId, plan);
      // Last moment to stop: the next line opens the submission.
      this.assertNotCancelled(intent.id);
    } catch (err) {
      this.cancelled.delete(intent.id);
      return refused(err);
    }
    this.cancelled.delete(intent.id);

    // From here the request may reach Telegram: this record must exist before the network call.
    mark({ state: 'submitting' });
    let reply: unknown;
    try {
      reply = await this.deps.tg.invoke(intent.accountId, request, {
        write: true, singleAttempt: true, expectedTelegramUserId: plan.telegram_user_id,
        // A finished transfer is not thrown away for a busy minute of the queue: the send may wait for the next one.
        ...(planAttachments(plan).length ? { waitBudgetMs: SEND_AFTER_UPLOAD_WAIT_MS } : {}),
        beforeInvoke: () => {
          this.assertAccess(intent.userId, plan);
          // A forward reads its source to the last moment under the rights of the profile, and so does a reply that quotes.
          if (plan.kind === 'forward') this.sourceOf(intent.userId, plan);
          if (plan.quote) this.deps.chat(intent.userId, plan.account, plan.chat, 'read');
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
        return { state: 'unknown', result: { code: isGatewayError(err) ? err.code : 'UNAVAILABLE',
          message: duplicate ? 'Telegram reports this request ID as already used, without returning the message.' : 'Telegram did not return a definitive result.' } };
      }
      return refused(err);
    }

    const evidence = steps.map(step => sendEvidence(reply, step.randomId, plan.schedule_at !== null));
    // Telegram accepted the request: its messages count against the day whatever happens to the records below.
    for (const item of evidence) this.journalWrite(intent, plan, item.messageId);
    try {
      // Persist the acknowledgement before the next network call: recovery then verifies instead of guessing.
      store.updateSteps(intent.id, steps.map((step, index) => ({ step: step.step, member: step.member,
        patch: { state: 'acknowledged' as const, messageId: evidence[index]!.messageId, namespace: evidence[index]!.namespace } })));
    } catch (err) {
      this.deps.log.error('could not journal an acknowledged send', { intent: intent.id, error: (err as Error).message });
      const ids = evidence.flatMap(item => item.messageId ?? []);
      throw new GatewayError('UNAVAILABLE', `Telegram accepted the message${ids.length ? ` as ID ${ids.join(', ')}` : ''}, but the gateway could not record it. Do not send it again; check the chat.`, { outcomeUnknown: true });
    }
    const outcome = await this.verify(intent.userId, plan, evidence.map((item, index) => ({ ...item, evidence: steps[index]!.evidence })));
    // The value a dice rolled comes with Telegram's acknowledgement: it is reported also when the message is not read back.
    if (plan.kind === 'dice' && outcome.result.dice_value === undefined && evidence[0]!.namespace === 'published') {
      const carried = (reply as UpdatesLike | null)?.updates?.find(update => update?.message?.id === evidence[0]!.messageId)?.message as { media?: { className?: string; value?: unknown } } | undefined;
      if (carried?.media?.className === 'MessageMediaDice' && typeof carried.media.value === 'number') outcome.result.dice_value = carried.media.value;
    }
    if (outcome.state === 'verified' || outcome.state === 'scheduled_verified') {
      try {
        mark({ state: 'verified' });
      } catch (err) {
        // The acknowledgement is already journaled; the outcome stands whether or not this note is kept.
        this.deps.log.error('could not journal a verified send', { intent: intent.id, error: (err as Error).message });
      }
    }
    return outcome;
  }

  /**
   * Upload the approved bytes of one file part by part and prove afterwards that what was read is what was approved.
   * Parts yield to interactive calls of the same account and get the longer deadline of file transfers.
   */
  private async upload(intent: IntentRecord, plan: SendPlan, media: MediaSpec, onPart: () => void): Promise<Api.TypeInputFile> {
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
  private journalWrite(intent: IntentRecord, plan: SendPlan, messageId: number | null): void {
    try {
      this.deps.journal.recordWrite({ ts: this.deps.now(), userId: intent.userId, accountId: intent.accountId, kind: 'send', chatKey: plan.chat, postId: null, sentMessageId: messageId });
    } catch (err) {
      this.deps.log.error('could not record a write', { intent: intent.id, error: (err as Error).message });
    }
  }
}
