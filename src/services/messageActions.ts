/**
 * Actions on a message or a chat that the owner asks for: delete a message this account sent, pin or unpin a message, vote in a
 * poll, mark a chat read, leave a group or channel. Each is prepared with a preview and runs once after tg_confirm. At confirmation
 * the message or chat is read again: a message that changed since the preview, a poll whose answers changed or that closed, a vote
 * of the account other than the preview showed, stop the action with nothing done. Nothing is retried after Telegram may have acted.
 */
import { Api } from 'teleproto';
import bigInt from 'big-integer';
import { sha256Hex } from '../core/crypto.js';
import { parsePeerKey } from '../core/chatId.js';
import { entityFromApi, toInputChannel, toInputPeer } from '../core/entities.js';
import { GatewayError, isGatewayError } from '../core/errors.js';
import type { Tg, TgCallOptions } from '../core/tg.js';
import type { ScopeAction } from '../policy/scopes.js';
import type { EntityRecord } from '../storage/port.js';
import type { WriteRecord } from '../writegate/store.js';
import type { DialogsService, ReadMark } from './dialogs.js';
import type { HistoryService } from './history.js';
import type { MessageDto, PollDto } from './messages.js';

/** Approval kinds of the actions, one each; unpinning is a pin with `unpin`. */
export const MANAGE_KINDS = ['delete', 'pin', 'vote', 'mark_read', 'leave'] as const;
export type ManageKind = (typeof MANAGE_KINDS)[number];

interface Target {
  accountId: string;
  chatKey: string;
  /** The Telegram user the account was signed in as at the preview: message IDs of private chats and basic groups are that user's. */
  telegramUserId?: string | null;
}
export interface DeletePlan extends Target {
  messageId: number; revision?: string; where: string;
  /** Several messages of the chat deleted together, each with the revision the preview showed; messageId is then the first. */
  messages?: Array<{ id: number; revision: string }>;
}
export interface PinPlan extends Target { messageId: number; revision: string; unpin: boolean; notify: boolean; where: string }
export interface VotePlan extends Target {
  messageId: number; poll: string; options: string[]; answers: number[]; where: string;
  /** The answers the account had voted for at the preview, or null when Telegram did not say. */
  chosen?: number[] | null;
}
export interface ReadPlan extends Target { maxId: number; topicId: number | null; where: string; marked?: boolean }
export interface LeavePlan extends Target {
  label: string;
  /** The role of the account as the preview named it; 'unknown' when Telegram did not say. */
  role?: ChatRole | 'unknown';
  /** Whether the chat had a public username at the preview, so that coming back needs no invite link. */
  public?: boolean;
}

/** Errors after which the gateway cannot tell anything about the chat: they stop the action rather than being read as an answer. */
const BLOCKING = new Set(['FLOOD_WAIT', 'UNAVAILABLE', 'EDIT_CONFLICT']);

/** The role of the account in a group or channel, when it has one. */
export type ChatRole = 'owner' | 'admin' | null;

/** Whether the account is in a group or channel (null when Telegram does not say), and its role there. */
export interface Standing { member: boolean | null; role: ChatRole }

export interface MessageActionsDeps {
  tg: Tg;
  history: HistoryService;
  dialogs: DialogsService;
  /** The chat after the current account-grant and scope checks. */
  chat(userId: string, accountId: string, chatKey: string, action: ScopeAction): EntityRecord;
  profileCanWrite(userId: string): boolean;
  record(entry: WriteRecord): void;
  now(): number;
}

/** What a preview approved of a message: its words, its last edit and what it holds. Counters and reactions change on their own. */
export function messageRevision(m: MessageDto): string {
  return sha256Hex(JSON.stringify([m.text, m.editDate, m.media?.kind ?? null, m.groupedId, m.rich?.markdown ?? null]));
}

/** What a vote was approved for: the question and the answers with their bytes, and how the poll is voted in. Votes are not part of it. */
export function pollRevision(poll: PollDto): string {
  return sha256Hex(JSON.stringify([poll.question, poll.answers.map(answer => [answer.text, answer.option]), poll.quiz, poll.multiple, poll.revoteDisabled]));
}

/** Whether a poll takes no more votes: by its flag, or by its closing time, which Telegram marks a little later. */
export function pollClosed(poll: PollDto, nowSeconds: number): boolean {
  return poll.closed || (poll.closeDate !== null && poll.closeDate <= nowSeconds);
}

/** Places of the answers this account voted for, from 1, or null when Telegram did not say. */
export function chosenPlaces(poll: PollDto): number[] | null {
  return poll.ownVoteKnown ? poll.answers.flatMap((answer, index) => (answer.chosen ? [index + 1] : [])) : null;
}

/** "Message #5 in @chat" or "Message https://t.me/chat/5": the subject of a sentence about the message. */
function subject(where: string): string {
  return /^message /.test(where) ? `M${where.slice(1)}` : `Message ${where}`;
}

/** The service message Telegram added about a pin, from the reply to the pin, or null. */
function pinNotice(result: unknown): number | null {
  const updates = (result as { updates?: Array<{ message?: { className?: string; id?: number; action?: { className?: string } } }> } | null)?.updates ?? [];
  const notice = updates.find(u => u.message?.className === 'MessageService' && u.message.action?.className === 'MessageActionPinMessage');
  return typeof notice?.message?.id === 'number' ? notice.message.id : null;
}

export class MessageActions {
  constructor(private readonly deps: MessageActionsDeps) {}

  /** A profile that may not write may not prepare these actions either. */
  assertWrites(userId: string): void {
    if (!this.deps.profileCanWrite(userId)) throw new GatewayError('ACCESS_DENIED', 'This profile is read-only.');
  }

  /** A message of the chat as it is now, or null when it is gone. */
  async message(accountId: string, chat: EntityRecord, id: number, options?: TgCallOptions): Promise<MessageDto | null> {
    const found = await this.deps.history.byIds(accountId, chat, [id], options);
    return found.messages.find(m => m.id === id && m.chatKey === chat.peerKey) ?? null;
  }

  /** Messages of the chat as they are now; those that are gone are left out. */
  async messages(accountId: string, chat: EntityRecord, ids: number[], options?: TgCallOptions): Promise<MessageDto[]> {
    const found = await this.deps.history.byIds(accountId, chat, ids, options);
    return found.messages.filter(m => ids.includes(m.id) && m.chatKey === chat.peerKey);
  }

  /** The read mark of a chat or of one topic of a forum. */
  readMark(accountId: string, chat: EntityRecord, topicId: number | null, options?: TgCallOptions): Promise<ReadMark | null> {
    return this.deps.dialogs.readMark(accountId, chat, topicId ?? undefined, options);
  }

  /**
   * Whether the account is in a group or channel, and whether it owns or administers it, read from Telegram. A basic group the
   * account left stays visible to it, marked as left.
   */
  async standing(accountId: string, chat: EntityRecord, telegramUserId: string | null, options?: TgCallOptions): Promise<Standing> {
    try {
      if (chat.kind === 'channel') {
        const { participant } = await this.deps.tg.invoke(accountId, new Api.channels.GetParticipant({ channel: toInputChannel(chat), participant: new Api.InputPeerSelf() }), options);
        if (participant.className === 'ChannelParticipantLeft') return { member: false, role: null };
        // A ban that takes away reading the chat removes the account from it.
        if (participant.className === 'ChannelParticipantBanned') return { member: participant.left !== true && participant.bannedRights?.viewMessages !== true, role: null };
        return { member: true, role: participant.className === 'ChannelParticipantCreator' ? 'owner' : participant.className === 'ChannelParticipantAdmin' ? 'admin' : null };
      }
      if (chat.kind === 'chat') {
        const id = parsePeerKey(chat.peerKey).id.toString();
        const full = await this.deps.tg.invoke(accountId, new Api.messages.GetFullChat({ chatId: bigInt(id) }), options);
        const own = (full.chats ?? []).find(c => c.id?.toString() === id) as { className?: string; left?: boolean } | undefined;
        if (own?.className === 'ChatForbidden' || own?.left === true) return { member: false, role: null };
        const participants = (full.fullChat as { participants?: { participants?: Array<{ className?: string; userId?: { toString(): string } }> } }).participants?.participants ?? [];
        const self = telegramUserId ? participants.find(p => p.userId?.toString() === telegramUserId) : undefined;
        return { member: own?.className === 'Chat' ? true : null,
          role: self?.className === 'ChatParticipantCreator' ? 'owner' : self?.className === 'ChatParticipantAdmin' ? 'admin' : null };
      }
    } catch (err) {
      // Telegram answers for a chat the account is not in with an error; any other error is passed on.
      if (isGatewayError(err) && (err.telegramCode === 'USER_NOT_PARTICIPANT' || err.telegramCode === 'CHANNEL_PRIVATE' || err.telegramCode === 'CHAT_FORBIDDEN')) return { member: false, role: null };
      throw err;
    }
    return { member: null, role: null };
  }

  /** The chat at confirmation: the account still granted, the chat still readable and writable by this profile. */
  private chat(userId: string, plan: Target): EntityRecord {
    this.assertWrites(userId);
    this.deps.chat(userId, plan.accountId, plan.chatKey, 'read');
    return this.deps.chat(userId, plan.accountId, plan.chatKey, 'write');
  }

  private bound(plan: Target, extra: TgCallOptions = {}): TgCallOptions {
    return { ...extra, ...(plan.telegramUserId ? { expectedTelegramUserId: plan.telegramUserId } : {}) };
  }

  /**
   * Sends one write. An error after which Telegram may have acted is journaled as a write and passed on with its unknown outcome;
   * the gateway never sends it again. `retries` keeps teleproto's own retries, for a write that is the same at any repetition.
   */
  private async send(userId: string, plan: Target, kind: WriteRecord['kind'], messageId: number | number[] | null, request: Api.AnyRequest, retries = false): Promise<unknown> {
    try {
      return await this.deps.tg.invoke(plan.accountId, request as never, this.bound(plan, { write: true, ...(retries ? {} : { singleAttempt: true }) }));
    } catch (err) {
      if (isGatewayError(err) && err.outcomeUnknown) for (const id of Array.isArray(messageId) ? messageId : [messageId]) this.record(userId, plan, kind, id);
      throw err;
    }
  }

  private async approvedMessage(chat: EntityRecord, plan: Target & { messageId: number; revision: string }, what: string): Promise<MessageDto> {
    const message = await this.message(plan.accountId, chat, plan.messageId, this.bound(plan));
    if (!message) throw new GatewayError('MESSAGE_NOT_FOUND', `Message #${plan.messageId} is gone: it was deleted. Nothing was ${what}.`);
    if (messageRevision(message) !== plan.revision) {
      throw new GatewayError('EDIT_CONFLICT', `Message #${plan.messageId} changed since the preview. Nothing was ${what}. Read it again and prepare a new request.`);
    }
    return message;
  }

  private record(userId: string, plan: Target, kind: WriteRecord['kind'], messageId: number | null): void {
    this.deps.record({ ts: this.deps.now(), userId, accountId: plan.accountId, kind, chatKey: plan.chatKey, postId: messageId, sentMessageId: null });
  }

  async delete(userId: string, plan: DeletePlan): Promise<{ summary: string; data?: Record<string, unknown> }> {
    if (plan.messages) return this.deleteMany(userId, plan, plan.messages);
    const chat = this.chat(userId, plan);
    const message = await this.approvedMessage(chat, { ...plan, revision: plan.revision ?? '' }, 'deleted');
    if (!message.out) throw new GatewayError('WRITE_FORBIDDEN', `Message #${plan.messageId} was not sent by this account. Nothing was deleted.`);
    const request = chat.kind === 'channel'
      ? new Api.channels.DeleteMessages({ channel: toInputChannel(chat), id: [plan.messageId] })
      // In a private chat and a basic group the message goes for everyone, as the preview says.
      : new Api.messages.DeleteMessages({ id: [plan.messageId], revoke: true });
    await this.send(userId, plan, 'delete', plan.messageId, request);
    this.record(userId, plan, 'delete', plan.messageId);
    const left = await this.message(plan.accountId, chat, plan.messageId, this.bound(plan)).catch(() => undefined);
    const summary = left === null ? `${subject(plan.where)} is deleted. Read back: the message is gone.`
      : left === undefined ? `${subject(plan.where)} is deleted. It was not read back.`
        : `Telegram accepted the deletion of ${plan.where}, but still returns the message: read the chat.`;
    return { summary, data: { message_id: plan.messageId, verified: left === null } };
  }

  /** Messages of one chat deleted in one request, after each is found as the preview showed it: one changed or gone stops them all. */
  private async deleteMany(userId: string, plan: DeletePlan, approved: Array<{ id: number; revision: string }>): Promise<{ summary: string; data?: Record<string, unknown> }> {
    const chat = this.chat(userId, plan);
    const ids = approved.map(m => m.id);
    const found = await this.messages(plan.accountId, chat, ids, this.bound(plan));
    for (const { id, revision } of approved) {
      const message = found.find(m => m.id === id);
      if (!message) throw new GatewayError('MESSAGE_NOT_FOUND', `Message #${id} is gone: it was deleted. Nothing was deleted. Prepare the others again.`);
      if (messageRevision(message) !== revision) {
        throw new GatewayError('EDIT_CONFLICT', `Message #${id} changed since the preview. Nothing was deleted. Read it again and prepare a new request.`);
      }
      if (!message.out) throw new GatewayError('WRITE_FORBIDDEN', `Message #${id} was not sent by this account. Nothing was deleted.`);
    }
    const request = chat.kind === 'channel'
      ? new Api.channels.DeleteMessages({ channel: toInputChannel(chat), id: ids })
      : new Api.messages.DeleteMessages({ id: ids, revoke: true });
    await this.send(userId, plan, 'delete', ids, request);
    for (const id of ids) this.record(userId, plan, 'delete', id);
    const left = await this.messages(plan.accountId, chat, ids, this.bound(plan)).then(list => list.map(m => m.id)).catch(() => undefined);
    const summary = left === undefined ? `The ${plan.where} are deleted. They were not read back.`
      : left.length === 0 ? `The ${plan.where} are deleted. Read back: they are gone.`
        : `Telegram accepted the deletion of the ${plan.where}, but still returns #${left.join(', #')}: read the chat.`;
    return { summary, data: { message_ids: ids, verified: left !== undefined && left.length === 0 } };
  }

  async pin(userId: string, plan: PinPlan): Promise<{ summary: string; data?: Record<string, unknown> }> {
    const chat = this.chat(userId, plan);
    const message = await this.approvedMessage(chat, plan, plan.unpin ? 'unpinned' : 'pinned');
    if (message.pinned === !plan.unpin) {
      return { summary: `${subject(plan.where)} was already ${plan.unpin ? 'not pinned' : 'pinned'}, so nothing was sent.`, data: { message_id: plan.messageId, changed: false } };
    }
    const reply = await this.send(userId, plan, 'pin', plan.messageId, new Api.messages.UpdatePinnedMessage({
      peer: toInputPeer(chat), id: plan.messageId, unpin: plan.unpin || undefined, silent: plan.unpin || !plan.notify ? true : undefined,
    }));
    this.record(userId, plan, 'pin', plan.messageId);
    const notice = plan.unpin ? null : pinNotice(reply);
    const after = await this.message(plan.accountId, chat, plan.messageId, this.bound(plan)).catch(() => undefined);
    const readBack = after === undefined ? 'It was not read back.' : after === null ? 'Read back: Telegram no longer returns the message.'
      : after.pinned === !plan.unpin ? `Read back: the message is ${plan.unpin ? 'not pinned' : 'pinned'}.` : 'Read back: Telegram does not show the change yet; read the chat.';
    // The notice is a message of the chat like any other: op=delete removes it.
    const added = notice !== null ? ` Telegram added service message #${notice} about the pin.` : '';
    return { summary: `${subject(plan.where)} is ${plan.unpin ? 'unpinned' : 'pinned'}. ${readBack}${added}`,
      data: { message_id: plan.messageId, changed: true, ...(notice !== null ? { service_message_id: notice } : {}) } };
  }

  async vote(userId: string, plan: VotePlan): Promise<{ summary: string; data?: Record<string, unknown> }> {
    const chat = this.chat(userId, plan);
    const message = await this.message(plan.accountId, chat, plan.messageId, this.bound(plan));
    const poll = message?.media?.poll;
    if (!message || !poll) throw new GatewayError('MESSAGE_NOT_FOUND', `The poll of message #${plan.messageId} is gone. Nothing was voted.`);
    if (pollRevision(poll) !== plan.poll) {
      throw new GatewayError('EDIT_CONFLICT', 'The poll changed since the preview. Nothing was voted. Read it again and prepare a new vote.');
    }
    if (pollClosed(poll, Math.floor(this.deps.now() / 1000))) throw new GatewayError('INVALID_ARGUMENT', 'The poll closed since the preview. Nothing was voted.');
    // The preview said which vote this one replaces: a vote changed meanwhile, in a Telegram app say, is not replaced unseen.
    const current = chosenPlaces(poll);
    if (plan.chosen === null && current !== null) {
      // The preview could not check the account's vote: Telegram names it now, and the checks of a preview apply.
      if (current.join(',') === plan.answers.join(',')) {
        return { summary: `${plan.answers.length ? `This account already voted for ${current.join(', ')}` : 'This account has no vote'} in the poll of ${plan.where}, so nothing was sent.`,
          data: { message_id: plan.messageId, answers: plan.answers, chosen: current, changed: false } };
      }
      if (current.length > 0 && (poll.quiz || poll.revoteDisabled)) {
        throw new GatewayError('INVALID_ARGUMENT', `This account already voted for ${current.join(', ')}, and a vote in this ${poll.quiz ? 'quiz' : 'poll'} cannot be changed or taken back. Nothing was voted.`);
      }
    }
    if (plan.chosen !== undefined && plan.chosen !== null) {
      if (current === null) {
        throw new GatewayError('EDIT_CONFLICT', 'Telegram does not say now how this account voted, so a change since the preview cannot be ruled out. Nothing was voted. Read the poll again and prepare a new vote.');
      }
      if (current.join(',') !== plan.chosen.join(',')) {
        throw new GatewayError('EDIT_CONFLICT', `The vote of this account changed since the preview (${current.length ? `now for ${current.join(', ')}` : 'now none'}). Nothing was voted. Prepare a new vote.`);
      }
    }
    await this.send(userId, plan, 'vote', plan.messageId, new Api.messages.SendVote({
      peer: toInputPeer(chat), msgId: plan.messageId, options: plan.options.map(hex => Buffer.from(hex, 'hex')),
    }));
    this.record(userId, plan, 'vote', plan.messageId);
    const after = (await this.message(plan.accountId, chat, plan.messageId, this.bound(plan)).catch(() => undefined))?.media?.poll;
    const chosen = after ? chosenPlaces(after) : null;
    const what = plan.answers.length ? `voted for ${plan.answers.join(', ')}` : 'took its vote back';
    const readBack = !after ? 'It was not read back.' : chosen === null ? 'Read back: Telegram did not say how this account voted.'
      : chosen.join(',') === plan.answers.join(',') ? `Read back: ${chosen.length ? `this account voted for ${chosen.join(', ')}` : 'this account has no vote'}.`
        : `Read back: Telegram shows ${chosen.length ? `a vote for ${chosen.join(', ')}` : 'no vote'}; read the poll again.`;
    return { summary: `This account ${what} in the poll of ${plan.where}. ${readBack}`, data: { message_id: plan.messageId, answers: plan.answers, ...(chosen ? { chosen } : {}) } };
  }

  async markRead(userId: string, plan: ReadPlan): Promise<{ summary: string; data?: Record<string, unknown> }> {
    const chat = this.chat(userId, plan);
    // Reading is the same at any repetition: teleproto's own retries are kept.
    if (plan.topicId !== null) {
      await this.send(userId, plan, 'mark_read', null, new Api.messages.ReadDiscussion({ peer: toInputPeer(chat), msgId: plan.topicId, readMaxId: plan.maxId }), true);
    } else if (chat.kind === 'channel') {
      await this.send(userId, plan, 'mark_read', null, new Api.channels.ReadHistory({ channel: toInputChannel(chat), maxId: plan.maxId }), true);
    } else {
      await this.send(userId, plan, 'mark_read', null, new Api.messages.ReadHistory({ peer: toInputPeer(chat), maxId: plan.maxId }), true);
    }
    this.record(userId, plan, 'mark_read', null);
    const mark = await this.readMark(plan.accountId, chat, plan.topicId, this.bound(plan)).catch(() => null);
    // The mark "unread" the preview named is taken off, as Telegram apps do when the chat is read. One set after the preview stays.
    let unmarked = '';
    // A read mark that could not be read back may still carry the mark: taking it off again changes nothing.
    if (plan.marked === true && plan.topicId === null && (mark === null || mark.marked)) {
      unmarked = await this.deps.tg.invoke(plan.accountId, new Api.messages.MarkDialogUnread({ peer: new Api.InputDialogPeer({ peer: toInputPeer(chat) }) as never, unread: undefined }),
        this.bound(plan, { write: true }))
        .then(() => ' The mark "unread" is taken off.', err => isGatewayError(err) && err.outcomeUnknown
          ? ' Telegram may have taken off the mark "unread": its reply was lost. Read the chat list.'
          : ` The mark "unread" stays: Telegram did not take it off (${isGatewayError(err) ? err.code : 'error'}).`);
    } else if (mark?.marked) {
      unmarked = ' The chat keeps the mark "unread", which the preview did not show.';
    }
    const readBack = mark ? `Read back: ${mark.unread} unread left${mark.unread > 0 && mark.top !== null && mark.top > plan.maxId ? ', newer than the preview' : ''}.` : 'It was not read back.';
    return { summary: `${plan.where} is read up to #${plan.maxId}. ${readBack}${unmarked}`, data: { max_id: plan.maxId, ...(mark ? { unread: mark.unread } : {}) } };
  }

  async leave(userId: string, plan: LeavePlan): Promise<{ summary: string; data?: Record<string, unknown> }> {
    const chat = this.chat(userId, plan);
    // What the preview said of the chat is read again: a role gained or a public username lost since then stops the leave.
    // A request without these facts says nothing of them: it is held to the strictest reading.
    const before = plan.role ?? null;
    const now = await this.standing(plan.accountId, chat, plan.telegramUserId ?? null, this.bound(plan)).catch(err => {
      if (!isGatewayError(err) || BLOCKING.has(err.code)) throw err;
      // A role Telegram did not name at the preview either is no change; one it named has to be read again.
      if (before === 'unknown') return null;
      throw new GatewayError(err.code, `Telegram did not say whether the account is still in ${plan.label}, or its role there (${err.telegramCode ?? err.code}). Nothing was done. Read the chat and prepare a new request.`, { cause: err });
    });
    if (now?.member === false) return { summary: `The account is no longer a member of ${plan.label}, so nothing was sent.`, data: { outcome: 'already' } };
    // Any role other than the one the preview named: an owner who handed the chat over is an admin whose rights end, unannounced.
    if (now && now.role !== null && now.role !== before) {
      throw new GatewayError('EDIT_CONFLICT', `The account is ${now.role === 'owner' ? 'the owner' : 'an admin'} of ${plan.label} now, which the preview did not say. Nothing was done. Prepare a new request: its preview says what leaving takes away.`);
    }
    if (plan.public !== false && chat.kind === 'channel') {
      const found = await this.deps.tg.invoke(plan.accountId, new Api.channels.GetChannels({ id: [toInputChannel(chat)] }), this.bound(plan));
      const info = (found.chats ?? []).map(c => entityFromApi(c)).find(e => e?.peerKey === chat.peerKey);
      if (info && !info.username) {
        throw new GatewayError('EDIT_CONFLICT', `${plan.label} has no public username any more: coming back would take an invite link, which the preview did not say. Nothing was done. Prepare a new request.`);
      }
    }
    let outcome: 'left' | 'already' = 'left';
    try {
      if (chat.kind === 'channel') {
        await this.send(userId, plan, 'leave', null, new Api.channels.LeaveChannel({ channel: toInputChannel(chat) }));
      } else if (chat.kind === 'chat') {
        const ref = parsePeerKey(chat.peerKey);
        await this.send(userId, plan, 'leave', null, new Api.messages.DeleteChatUser({ chatId: bigInt(ref.id.toString()), userId: new Api.InputUserSelf() }));
      } else {
        throw new GatewayError('INVALID_ARGUMENT', 'Only a group or a channel can be left. Nothing was done.');
      }
    } catch (err) {
      // Telegram reports a chat the account is no longer in as an error.
      if (!isGatewayError(err) || (err.telegramCode !== 'USER_NOT_PARTICIPANT' && err.telegramCode !== 'CHANNEL_PRIVATE')) throw err;
      outcome = 'already';
    }
    if (outcome === 'left') this.record(userId, plan, 'leave', null);
    return { summary: outcome === 'left' ? `The account left ${plan.label}.` : `Telegram answered that the account is not a member of ${plan.label}: nothing changed.`, data: { outcome } };
  }

  /**
   * What Telegram shows now of the target of an action whose outcome is unknown: whether the message is gone, pinned or voted in,
   * how far the chat is read, whether the account is a member. Reads only.
   */
  async observe(userId: string, kind: ManageKind, payload: Record<string, unknown>): Promise<string> {
    const plan = payload as unknown as Target & { messageId?: number; unpin?: boolean; maxId?: number; topicId?: number | null; answers?: number[] };
    const chat = this.deps.chat(userId, plan.accountId, plan.chatKey, 'read');
    const options = this.bound(plan);
    if (kind === 'leave') {
      const { member } = await this.standing(plan.accountId, chat, plan.telegramUserId ?? null, options);
      return member === false ? 'Telegram shows the account outside the chat: it was left, or the account was removed meanwhile.'
        : member === true ? 'Telegram shows the account still in the chat: it was not left.' : 'Telegram did not say whether the account is a member.';
    }
    if (kind === 'mark_read') {
      const mark = await this.readMark(plan.accountId, chat, plan.topicId ?? null, options);
      if (!mark) return 'Telegram did not return the read mark.';
      return `Telegram shows it read up to #${mark.readInboxMaxId}: it was ${mark.readInboxMaxId >= (plan.maxId ?? 0) ? 'done' : 'not done'}.`;
    }
    if (kind === 'delete' && Array.isArray(payload.messages)) {
      const ids = (payload.messages as Array<{ id: number }>).map(m => m.id);
      const left = (await this.messages(plan.accountId, chat, ids, options)).map(m => m.id);
      return left.length === 0 ? 'Telegram no longer returns the messages: they were deleted.'
        : `Telegram still returns #${left.join(', #')}: ${left.length === ids.length ? 'they were not deleted' : 'those were not deleted'}.`;
    }
    const message = await this.message(plan.accountId, chat, plan.messageId ?? 0, options);
    if (kind === 'delete') return message === null ? 'Telegram no longer returns the message: it was deleted.' : 'Telegram still returns the message: it was not deleted.';
    if (!message) return 'Telegram no longer returns the message.';
    if (kind === 'pin') return message.pinned === !plan.unpin ? `The message is ${plan.unpin ? 'not pinned' : 'pinned'}: it was done.` : `The message is ${plan.unpin ? 'still pinned' : 'not pinned'}: it was not done.`;
    const chosen = message.media?.poll ? chosenPlaces(message.media.poll) : null;
    if (chosen === null) return 'Telegram did not say how this account voted.';
    return `Telegram shows ${chosen.length ? `a vote for ${chosen.join(', ')}` : 'no vote'}: it was ${chosen.join(',') === (plan.answers ?? []).join(',') ? 'done' : 'not done'}.`;
  }
}
