/**
 * `tg_manage`: delete messages this account sent, cancel an entry of the schedule queue, pin or unpin a message, react, vote in a
 * poll, press a callback button, join or leave a chat, mark a chat read. Like every write, it prepares a request and returns a preview with `approval_id`; the gateway acts after `tg_confirm`,
 * called by the agent once the owner has consented.
 */
import { z } from 'zod';
import { GatewayError, isGatewayError } from '../../core/errors.js';
import { createEnvelope, unquotable } from '../../policy/envelope.js';
import type { EntityRecord } from '../../storage/port.js';
import { chatTitleOf, parseRef } from '../../services/links.js';
import { chosenPlaces, messageRevision, pollClosed, pollRevision, type ManageKind } from '../../services/messageActions.js';
import type { MessageDto } from '../../services/messages.js';
import { chatTypeOf } from '../../services/resolve.js';
import { normalizeReactionEmoji } from '../../services/write.js';
import { formatAuthor, formatDate, formatMessage } from '../format.js';
import { defineTool, type ToolContext, type ToolOutput } from '../tool.js';
import { accountArg, chatLabel, locateMessage, type MessageLocation } from './shared.js';
import { confirmNote, messageTarget } from './writeNote.js';
import { structuredSend } from './send.js';

const OPS = ['delete', 'cancel_scheduled', 'pin', 'unpin', 'react', 'unreact', 'vote', 'press', 'join', 'mark_read', 'leave', 'capabilities'] as const;
type Op = (typeof OPS)[number];
interface Args {
  op: Op; link?: string; chat?: string; id?: number; ids?: number[]; topic?: number; answers?: number[]; notify?: boolean; emoji?: string;
  row?: number; button?: number; account?: string;
}

/** What each op takes, for a model that asks: the description names them, this says how. */
const MANAGE_CAPABILITIES = [
  'tg_manage prepares one action and returns a preview; nothing happens until tg_confirm, called after the owner agrees. A message is named by "link", or by "chat" and "id".',
  '- delete: a message this account sent, for everyone. It cannot be undone. "chat" and "ids" delete up to 100 messages of that chat under one approval.',
  '- cancel_scheduled: "chat" and "id", the ID of an entry of its schedule queue (tg_get_message view=scheduled lists them). A message already published is never deleted by it.',
  '- pin, unpin: any message the account may pin; "notify":true notifies the members.',
  '- react: "emoji", one standard emoji (custom and paid reactions are not supported); unreact takes the reaction of the account off.',
  '- vote: "answers", the numbers of the answers as tg_get_message shows them, such as [2]; [] takes the vote back.',
  '- press: a callback button, by "row" and "button" as tg_get_message prints its place (2.1 is row 2, button 1). Links, web apps, logins, payments and games are refused, and links are never opened. The answer of the bot comes back with the confirmation.',
  '- join: "chat" alone, a public channel or supergroup, or an invite link. Joining does not pass the check of a gatekeeper bot: if the chat has one, tell the owner what it asks.',
  '- mark_read: "chat" (a topic link, or "topic", in a forum) and optional "id", the last message to mark read.',
  '- leave: "chat" alone, a group or channel.',
].join('\n');

/** Arguments that belong to some ops only: any other op refuses them rather than ignoring them. */
const OWN: Record<'answers' | 'notify' | 'topic' | 'emoji' | 'row' | 'button' | 'ids', Op[]> = {
  answers: ['vote'], notify: ['pin'], topic: ['mark_read'], emoji: ['react', 'unreact'], row: ['press'], button: ['press'], ids: ['delete'],
};

function invalid(message: string): never {
  throw new GatewayError('INVALID_ARGUMENT', message);
}

/** One request of a kind for one target at a time: a second would act twice. Nothing is awaited between this check and the request. */
function assertNoneWaiting(ctx: ToolContext, kind: ManageKind, match: (payload: Record<string, unknown>) => boolean, what: string): void {
  const waiting = ctx.services.writeGate.approvals.findPending(ctx.principal.userId, kind, match);
  if (waiting) invalid(`${what} is already prepared (${waiting.id}). Confirm or reject it with tg_confirm first.`);
}

/** The Telegram user the account is signed in as, the one that reads the preview: the request is carried out only by the same one. */
async function telegramUserOf(ctx: ToolContext, accountId: string): Promise<string> {
  return (await ctx.services.runtime.tg.whoami(accountId)).tgUserId;
}

/**
 * The chat of an action, found as a write finds it (a username looked up again) and checked both ways: each action reads the chat
 * and changes it.
 */
async function openTarget(ctx: ToolContext, ref: string, accountId: string) {
  const found = await ctx.openChat(ref, accountId, 'write');
  ctx.services.scopes.assertAllowed(ctx.principal.userId, accountId, found.chat, 'read');
  return found;
}

/** A preview and, below it, the message as it is now, inside the untrusted-content boundary. */
function prepared(ctx: ToolContext, what: string, approval: Parameters<typeof confirmNote>[0], message: MessageDto | null, where?: MessageLocation): ToolOutput {
  const lines = [`${what} is prepared.`, confirmNote(approval, ctx)];
  if (message) {
    const envelope = createEnvelope();
    lines.push('', envelope.notice(), 'The message as it is now:',
      formatMessage(message, { mode: 'full', envelope, now: Math.floor(ctx.now() / 1000), showAuthor: where?.chat.meta.broadcast !== true }));
  }
  return { accountId: approval.accountId ?? undefined, peerKey: typeof approval.payload.chatKey === 'string' ? approval.payload.chatKey : undefined, text: lines.join('\n') };
}

/** Where a message goes when it is deleted: from both sides of a private chat, from the channel, or for everyone in a group. */
function deletedFrom(chat: EntityRecord): string {
  if (chat.kind === 'user') return 'for both sides of the private chat';
  return chat.meta.broadcast === true ? 'from the channel' : 'for everyone in the chat';
}

async function messageOf(ctx: ToolContext, where: MessageLocation, deleting = false): Promise<MessageDto> {
  const message = await ctx.services.writeGate.actions.message(where.accountId, where.chat, where.messageId);
  if (!message) {
    throw new GatewayError('MESSAGE_NOT_FOUND', `Message #${where.messageId} not found in ${chatLabel(where.chat)}: it was deleted or the ID is wrong.`
      // A model that deletes by the ID of a queue entry is told where that ID belongs.
      + (deleting ? ' An entry of the schedule queue is no message yet: op=cancel_scheduled removes it by its queue ID.' : ''));
  }
  return message;
}

/** The messages a waiting deletion names: one, or several of one chat. */
function deleting(payload: Record<string, unknown>): number[] {
  return Array.isArray(payload.messages) ? (payload.messages as Array<{ id: number }>).map(m => m.id) : [payload.messageId as number];
}

/** Messages of one chat that this account sent, deleted together under one approval. */
async function prepareDeleteMany(ctx: ToolContext, args: Args, ids: number[]): Promise<ToolOutput> {
  if (args.link !== undefined || args.id !== undefined || args.chat === undefined) invalid('"ids" takes "chat", the chat of the messages, without "link" or "id".');
  if (new Set(ids).size !== ids.length) invalid('Name each message once in "ids".');
  const accountId = ctx.account(args.account);
  const { chat, parsed } = await openTarget(ctx, args.chat, accountId);
  if (parsed.messageId !== undefined) invalid('With "ids", "chat" is the chat of the messages, not a link to one of them.');
  ctx.services.scopes.assertAllowed(ctx.principal.userId, accountId, chat, 'write');
  const found = await ctx.services.writeGate.actions.messages(accountId, chat, ids);
  const missing = ids.filter(id => !found.some(m => m.id === id));
  if (missing.length) {
    throw new GatewayError('MESSAGE_NOT_FOUND', `${missing.length === 1 ? `Message #${missing[0]} was` : `Messages #${missing.join(', #')} were`} not found in ${chatLabel(chat)}: deleted, or the ID is wrong. `
      + 'An entry of the schedule queue is no message yet: op=cancel_scheduled removes it by its queue ID. Nothing was prepared.');
  }
  const others = found.filter(m => !m.out).map(m => m.id);
  if (others.length) invalid(`${others.length === 1 ? `Message #${others[0]} was` : `Messages #${others.join(', #')} were`} not sent by this account: tg_manage deletes only messages this account sent. Nothing was prepared.`);
  const telegramUserId = await telegramUserOf(ctx, accountId);
  assertNoneWaiting(ctx, 'delete', p => p.accountId === accountId && p.chatKey === chat.peerKey && deleting(p).some(id => ids.includes(id)), 'Deleting some of these messages');
  const sorted = [...found].sort((a, b) => a.id - b.id);
  const where = `${ids.length} messages in ${chatLabel(chat)}`;
  const albums = sorted.some(m => m.groupedId !== null) ? ' Some are items of an album: its items not named here stay.' : '';
  const approval = ctx.services.writeGate.approvals.request({
    userId: ctx.principal.userId, accountId, kind: 'delete',
    payload: { accountId, chatKey: chat.peerKey, telegramUserId, messageId: sorted[0]!.id,
      messages: sorted.map(m => ({ id: m.id, revision: messageRevision(m) })), where },
    title: `Delete ${where}, all sent by this account: #${sorted.map(m => m.id).join(', #')}, ${deletedFrom(chat)}. It cannot be undone.${albums}`,
  });
  const envelope = createEnvelope();
  const now = Math.floor(ctx.now() / 1000);
  const lines = ['Deleting the messages is prepared.', confirmNote(approval, ctx), '', envelope.notice(), 'The messages as they are now:',
    ...sorted.map(m => formatMessage(m, { mode: 'brief', envelope, now, showAuthor: false }))];
  return { accountId, peerKey: chat.peerKey, text: lines.join('\n') };
}

async function prepareDelete(ctx: ToolContext, where: MessageLocation): Promise<ToolOutput> {
  const message = await messageOf(ctx, where, true);
  if (!message.out) invalid(`Message #${where.messageId} was not sent by this account: tg_manage deletes only messages this account sent.`);
  const telegramUserId = await telegramUserOf(ctx, where.accountId);
  assertNoneWaiting(ctx, 'delete', p => p.accountId === where.accountId && p.chatKey === where.chat.peerKey && deleting(p).includes(where.messageId), 'Deleting this message');
  const target = messageTarget(where);
  const approval = ctx.services.writeGate.approvals.request({
    userId: ctx.principal.userId, accountId: where.accountId, kind: 'delete',
    payload: { accountId: where.accountId, chatKey: where.chat.peerKey, telegramUserId, messageId: where.messageId,
      revision: messageRevision(message), where: target },
    title: `Delete ${target}, sent by this account ${formatDate(message.date)} UTC, ${deletedFrom(where.chat)}. It cannot be undone.`
      + (message.groupedId !== null ? ' It is one item of an album: the other items stay.' : ''),
  });
  return prepared(ctx, 'Deleting the message', approval, message, where);
}

async function preparePin(ctx: ToolContext, where: MessageLocation, unpin: boolean, notify: boolean): Promise<ToolOutput> {
  const message = await messageOf(ctx, where);
  const target = messageTarget(where);
  if (message.pinned === !unpin) return { accountId: where.accountId, peerKey: where.chat.peerKey, text: `${target} is already ${unpin ? 'not pinned' : 'pinned'}. Nothing was prepared.` };
  const telegramUserId = await telegramUserOf(ctx, where.accountId);
  assertNoneWaiting(ctx, 'pin', p => p.accountId === where.accountId && p.chatKey === where.chat.peerKey && p.messageId === where.messageId, 'Pinning or unpinning this message');
  const both = where.chat.kind === 'user' ? ' for both sides of the private chat' : '';
  const approval = ctx.services.writeGate.approvals.request({
    userId: ctx.principal.userId, accountId: where.accountId, kind: 'pin',
    payload: { accountId: where.accountId, chatKey: where.chat.peerKey, telegramUserId, messageId: where.messageId,
      revision: messageRevision(message), unpin, notify, where: target },
    title: unpin ? `Unpin ${target}${both}.`
      : `Pin ${target}${both}, ${notify ? 'notifying the members' : 'without notifying the members (notify=true notifies them)'}. Telegram also adds a service message about the pin to the chat.`,
  });
  return prepared(ctx, unpin ? 'Unpinning the message' : 'Pinning the message', approval, message, where);
}

async function prepareVote(ctx: ToolContext, where: MessageLocation, answers: number[] | undefined): Promise<ToolOutput> {
  if (answers === undefined) invalid('op=vote takes "answers": the numbers of the answers as tg_get_message shows them, such as [2]; [] takes the vote back.');
  const message = await messageOf(ctx, where);
  const poll = message.media?.poll;
  if (!poll) invalid(`Message #${where.messageId} holds no poll.`);
  if (pollClosed(poll, Math.floor(ctx.now() / 1000))) invalid('The poll is closed: it takes no more votes.');
  const places = [...new Set(answers)].sort((a, b) => a - b);
  if (places.length !== answers.length) invalid('Name each answer once.');
  const beyond = places.filter(place => place > poll.answers.length);
  if (beyond.length) invalid(`The poll has ${poll.answers.length} answers: there is no answer ${beyond.join(', ')}.`);
  if (places.length > 1 && !poll.multiple) invalid('The poll takes one answer per voter.');
  const chosen = chosenPlaces(poll);
  const voted = chosen !== null && chosen.length > 0;
  if (places.length === 0 && chosen !== null && !voted) invalid('This account has no vote in this poll: there is nothing to take back.');
  if ((voted || places.length === 0) && (poll.quiz || poll.revoteDisabled)) invalid(`A vote in this ${poll.quiz ? 'quiz' : 'poll'} cannot be changed or taken back.`);
  if (voted && chosen.join(',') === places.join(',')) invalid(`This account already voted for ${chosen.join(', ')}.`);
  const options = places.map(place => poll.answers[place - 1]!.option);
  if (options.some(option => !/^(?:[0-9a-f]{2})+$/.test(option))) invalid('Telegram gave this poll in a form the gateway cannot vote in.');
  const telegramUserId = await telegramUserOf(ctx, where.accountId);
  assertNoneWaiting(ctx, 'vote', p => p.accountId === where.accountId && p.chatKey === where.chat.peerKey && p.messageId === where.messageId, 'A vote in this poll');
  const target = messageTarget(where);
  // The words of the answers are Telegram's: the preview names them by number, and the message below shows them inside its markers.
  const facts = [
    ...(poll.publicVoters ? ['votes are public: members see this choice'] : []),
    ...(poll.quiz || poll.revoteDisabled ? ['the vote cannot be changed afterwards'] : []),
    ...(voted && places.length ? [`it replaces the vote for ${chosen.join(', ')}`] : chosen === null ? ['Telegram did not say whether this account voted'] : []),
  ];
  const approval = ctx.services.writeGate.approvals.request({
    userId: ctx.principal.userId, accountId: where.accountId, kind: 'vote',
    payload: { accountId: where.accountId, chatKey: where.chat.peerKey, telegramUserId, messageId: where.messageId,
      poll: pollRevision(poll), options, answers: places, chosen, where: target },
    title: `${places.length ? `Vote for answer${places.length > 1 ? 's' : ''} ${places.join(', ')}` : `Take back the vote of this account${voted ? ` for ${chosen.join(', ')}` : ''}`}`
      + ` in the ${poll.quiz ? 'quiz' : 'poll'} of ${target}${facts.length ? `; ${facts.join('; ')}` : ''}. The answers are numbered in the message below.`,
  });
  return prepared(ctx, places.length ? 'The vote' : 'Taking the vote back', approval, message, where);
}

async function prepareRead(ctx: ToolContext, args: Args): Promise<ToolOutput> {
  if (!args.chat) invalid('op=mark_read takes "chat", and in a forum "topic"; "id" reads up to that message.');
  const accountId = ctx.account(args.account);
  const { chat, parsed } = await openTarget(ctx, args.chat, accountId);
  if (parsed.commentId !== undefined) invalid('"chat" links to a comment: op=mark_read marks a chat or a topic, not the comments of a post.');
  const forum = chat.meta.forum === true;
  // Telegram's link to a topic, t.me/forum/5, names the topic by its first message; a link to a message of a topic names both.
  const linkTopic = parsed.topicId ?? (forum && parsed.messageId !== undefined ? parsed.messageId : undefined);
  if (linkTopic !== undefined && args.topic !== undefined && linkTopic !== args.topic) {
    invalid(`"chat" links to topic ${linkTopic}, and "topic" is ${args.topic}: pass one, or "topic" and "id" for a message of a topic.`);
  }
  const topicId = args.topic ?? linkTopic ?? null;
  if (forum && topicId === null) {
    invalid(`${chatLabel(chat)} is a forum: each topic has a read mark of its own. Pass "topic"; tg_list_topics shows the unread count of each.`);
  }
  if (!forum && topicId !== null) {
    invalid(`${chatLabel(chat)} is not a forum: thread ${topicId} has no read mark of its own. Pass the chat alone.`);
  }
  // A link to a message reads up to that message; in a forum, a link with one number is the topic itself.
  const linked = forum && parsed.topicId === undefined ? undefined : parsed.messageId;
  if (linked !== undefined && args.id !== undefined && linked !== args.id) invalid(`"chat" links to message ${linked}, and "id" is ${args.id}: pass one.`);
  const where = `${chatLabel(chat)}${topicId !== null ? `, topic ${topicId}` : ''}`;
  const mark = await ctx.services.writeGate.actions.readMark(accountId, chat, topicId);
  if (!mark) {
    invalid(topicId !== null ? `${where} was not found: tg_list_topics shows the topics of the forum.` : `${where} is not in the chat list of the account: there is nothing to mark read.`);
  }
  const maxId = args.id ?? linked ?? mark.top;
  if (maxId === null) invalid(`Telegram did not name the newest message of ${where}: pass "id".`);
  if (mark.top !== null && maxId > mark.top) invalid(`The newest message of ${where} is #${mark.top}: "id" goes up to it.`);
  if (maxId <= mark.readInboxMaxId && !mark.marked) {
    return { accountId, peerKey: chat.peerKey, text: `${where} is already read up to #${mark.readInboxMaxId}${mark.unread ? `; Telegram counts ${mark.unread} unread` : ''}. Nothing was prepared.` };
  }
  const telegramUserId = await telegramUserOf(ctx, accountId);
  assertNoneWaiting(ctx, 'mark_read', p => p.accountId === accountId && p.chatKey === chat.peerKey && (p.topicId ?? null) === topicId, 'Marking this chat read');
  const seen = chat.kind === 'user' ? ' The other side sees that its messages were read.' : '';
  const approval = ctx.services.writeGate.approvals.request({
    userId: ctx.principal.userId, accountId, kind: 'mark_read',
    payload: { accountId, chatKey: chat.peerKey, telegramUserId, maxId, topicId, where, marked: mark.marked },
    title: `Mark ${where} read up to #${maxId}: ${mark.unread} unread now${mark.marked ? ', and the mark "unread" set by hand is taken off' : ''}.${seen}`,
  });
  return prepared(ctx, 'Marking read', approval, null);
}

async function prepareLeave(ctx: ToolContext, args: Args): Promise<ToolOutput> {
  if (!args.chat) invalid('op=leave takes "chat": the group or channel to leave.');
  const accountId = ctx.account(args.account);
  const { chat, parsed } = await openTarget(ctx, args.chat, accountId);
  if (parsed.messageId !== undefined) invalid('"chat" is the group or channel to leave, not a link to a message.');
  if (chat.kind === 'user') invalid('A private chat cannot be left: only a group or a channel.');
  const { actions, approvals } = ctx.services.writeGate;
  // The card reads the chat from Telegram: its name and username as they are now, not as they were cached.
  const card = await ctx.services.resolver.card(accountId, chat);
  const fresh = ctx.services.runtime.storage.entities.get(accountId, chat.peerKey) ?? chat;
  const telegramUserId = await telegramUserOf(ctx, accountId);
  // A basic group the account left stays in its list: Telegram marks it as left. A role Telegram does not name is said to be unknown.
  const standing = await actions.standing(accountId, fresh, telegramUserId).catch(err => {
    if (isGatewayError(err) && !['FLOOD_WAIT', 'UNAVAILABLE', 'EDIT_CONFLICT'].includes(err.code)) return null;
    throw err;
  });
  if (card.isMember === false || standing?.member === false) return { accountId, peerKey: chat.peerKey, text: `The account is not a member of ${chatLabel(fresh)}. Nothing was prepared.` };
  const role = standing ? standing.role : 'unknown';
  assertNoneWaiting(ctx, 'leave', p => p.accountId === accountId && p.chatKey === chat.peerKey, 'Leaving this chat');
  const label = `${chatLabel(fresh)} (${chatTypeOf(fresh)}${card.members !== null ? `, ${card.members} members` : ''})`;
  const approval = approvals.request({
    userId: ctx.principal.userId, accountId, kind: 'leave',
    payload: { accountId, chatKey: chat.peerKey, telegramUserId, label, role, public: Boolean(card.username) },
    title: `Leave ${label}.${card.username ? '' : ' It has no public username: coming back takes an invite link.'}`
      + (role === 'owner' ? ' The account is its owner.' : role === 'admin' ? ' The account is an admin of it: leaving drops its admin rights, and joining again does not bring them back.'
        : role === 'unknown' ? ' Telegram did not say whether the account is an admin of it.' : ''),
  });
  return prepared(ctx, 'Leaving', approval, null);
}

/** A reaction to a message, or taking the reaction of the account off it. */
export async function prepareReact(ctx: ToolContext, args: { link?: string; chat?: string; id?: number; emoji?: string; account?: string }, remove: boolean): Promise<ToolOutput> {
  const { writeGate } = ctx.services;
  if (remove && args.emoji !== undefined) ctx.note('op=unreact takes off the reaction of the account, whichever it is: "emoji" is not needed.');
  const emoji = remove ? null : normalizeReactionEmoji(args.emoji);
  const where = await locateMessage(ctx, args, 'write');
  if (emoji !== null) writeGate.write.assertCanReact(where.accountId);
  const telegramUserId = await telegramUserOf(ctx, where.accountId);
  const waiting = writeGate.approvals.findPending(ctx.principal.userId, 'react',
    p => p.accountId === where.accountId && p.chatKey === where.chat.peerKey && p.messageId === where.messageId);
  if (waiting) throw new GatewayError('LIMIT_REACHED', `A reaction to this message is already prepared (${waiting.id}). Confirm or reject it with tg_confirm first.`);
  const target = messageTarget(where);
  const approval = writeGate.approvals.request({
    userId: ctx.principal.userId, accountId: where.accountId, kind: 'react',
    payload: { accountId: where.accountId, chatKey: where.chat.peerKey, telegramUserId, messageId: where.messageId, emoji, where: target },
    title: emoji !== null ? `Set the reaction ${emoji} on ${target}` : `Remove the account's reaction from ${target}`,
  });
  return { accountId: where.accountId, peerKey: where.chat.peerKey, text: `The reaction is prepared.\n${confirmNote(approval, ctx)}` };
}

/** Joining a public channel or supergroup, or a chat by its invite link. */
export async function prepareJoin(ctx: ToolContext, ref: string, account: string | undefined): Promise<ToolOutput> {
  const { writeGate, resolver } = ctx.services;
  const accountId = ctx.account(account);
  const parsed = parseRef(ref);
  let payload: Record<string, unknown>;
  let label: string;
  if (parsed.chat.type === 'invite') {
    const invite = await resolver.invite(accountId, parsed.chat.hash);
    if (invite.member) return { accountId, text: 'The account is already a member of this chat.' };
    label = `the private chat "${unquotable(invite.title, 60) || 'untitled'}"${invite.members ? `, ${invite.members} members` : ''}${invite.requestNeeded ? ' (joining needs an admin to accept the request)' : ''}`;
    payload = { accountId, inviteHash: parsed.chat.hash, label };
  } else {
    const { chat } = await ctx.openChat(ref, accountId, 'write');
    if (chat.kind !== 'channel') invalid('Only channels and supergroups can be joined.');
    const card = await resolver.card(accountId, chat);
    if (card.isMember === true) return { accountId, peerKey: chat.peerKey, text: `The account is already a member of ${chatLabel(chat)}.` };
    label = `${chatLabel(chat)} (${card.type}${card.members !== null ? `, ${card.members} members` : ''})`;
    payload = { accountId, chatKey: chat.peerKey, label };
  }
  const telegramUserId = await telegramUserOf(ctx, accountId);
  const same = (p: Record<string, unknown>) => p.accountId === accountId
    && (payload.inviteHash !== undefined ? p.inviteHash === payload.inviteHash : p.chatKey === payload.chatKey);
  const waiting = writeGate.approvals.findPending(ctx.principal.userId, 'join', same);
  if (waiting) invalid(`Joining this chat is already prepared (${waiting.id}). Confirm or reject it with tg_confirm first.`);
  const approval = writeGate.approvals.request({ userId: ctx.principal.userId, accountId, kind: 'join', payload: { ...payload, telegramUserId }, title: `Join ${label}` });
  return { accountId, text: `Joining is prepared.\n${confirmNote(approval, ctx)}` };
}

/** Pressing a callback button under a message, at the place tg_get_message prints: row 2, button 1 for 2.1. */
export async function preparePress(ctx: ToolContext, args: { link?: string; chat?: string; id?: number; account?: string }, row: number, position: number): Promise<ToolOutput> {
  const { writeGate } = ctx.services;
  const where = await locateMessage(ctx, args, 'write');
  const { button, message } = await writeGate.write.findButton(where.accountId, where.chat, where.messageId, row, position);
  const waiting = writeGate.approvals.findPending(ctx.principal.userId, 'press',
    p => p.accountId === where.accountId && p.chatKey === where.chat.peerKey && p.messageId === where.messageId && p.row === row && p.position === position);
  if (waiting) throw new GatewayError('LIMIT_REACHED', `Pressing this button is already prepared (${waiting.id}). Confirm or reject it with tg_confirm first.`);
  // Bot-written labels are flattened to one line without markup in the preview.
  const label = unquotable(button.text, 64) || 'no label';
  const target = messageTarget(where);
  const telegramUserId = await telegramUserOf(ctx, where.accountId);
  const approval = writeGate.approvals.request({
    userId: ctx.principal.userId, accountId: where.accountId, kind: 'press',
    payload: { accountId: where.accountId, chatKey: where.chat.peerKey, telegramUserId, messageId: where.messageId, row, position, fingerprint: button.fingerprint, label, where: target },
    title: `Press the callback button "${label}" (row ${row}, button ${position}) under ${target}, sent by ${formatAuthor(message.author, message.out)}`,
  });
  return { accountId: where.accountId, peerKey: where.chat.peerKey, text: `Pressing the button is prepared.\n${confirmNote(approval, ctx)}` };
}

export const tgManage = defineTool({
  name: 'tg_manage',
  toolset: 'write',
  title: 'Delete, pin, react, vote, press a button, join, leave or mark read',
  description:
    'Prepares an action and returns a preview; nothing happens until tg_confirm, after the owner agrees. delete: messages this account sent, for everyone. cancel_scheduled: a schedule queue entry, its ID as "id". pin, unpin. react, unreact. vote. press: a callback button. join: a chat, also by invite link. leave. mark_read: a chat or topic. op=capabilities: what each takes.',
  input: {
    op: z.enum(OPS).describe('The action.'),
    link: z.string().optional().describe('t.me link to the message (a comment link works too).'),
    chat: z.string().optional().describe('Chat, when "link" is not given; the chat itself for mark_read and leave.'),
    id: z.number().int().positive().max(2_147_483_647).optional().describe('Message ID, when "link" is not given; for mark_read the last one to mark, for cancel_scheduled the queue ID.'),
    ids: z.array(z.number().int().positive().max(2_147_483_647)).min(1).max(100).optional().describe('For delete: several messages of "chat", under one approval.'),
    topic: z.number().int().positive().max(2_147_483_647).optional().describe('For mark_read in a forum: the topic, as tg_list_topics shows it.'),
    answers: z.array(z.number().int().min(1).max(100)).max(100).optional().describe('For vote: numbers of the answers, from 1; [] takes the vote back.'),
    notify: z.boolean().optional().describe('For pin: true notifies the members. Default false.'),
    emoji: z.string().optional().describe('For react: one standard emoji.'),
    row: z.number().int().min(1).max(100).optional().describe('For press: the row of the button, from 1 (2.1 is row 2, button 1).'),
    button: z.number().int().min(1).max(100).optional().describe('For press: the button in its row, from 1.'),
    account: accountArg,
  },
  readOnly: false,
  handler: async (args, ctx) => {
    for (const [key, ops] of Object.entries(OWN) as Array<[keyof typeof OWN, Op[]]>) {
      if (args[key] !== undefined && !ops.includes(args.op)) invalid(`"${key}" belongs to op=${ops.join(', op=')}, not op=${args.op}.`);
    }
    if (args.op === 'capabilities') return { text: MANAGE_CAPABILITIES };
    ctx.services.writeGate.actions.assertWrites(ctx.principal.userId);
    if (args.op === 'cancel_scheduled') {
      // The cancellation tg_send prepares with op=cancel_scheduled: an entry of the queue is no message of the chat, so its ID is
      // never looked up as one.
      if (args.link !== undefined || args.chat === undefined || args.id === undefined) invalid('op=cancel_scheduled takes "chat" and "id", the queue ID that tg_get_message view=scheduled shows.');
      // An entry of the queue has no link: a link names a published message, which this op never removes.
      let linked: number | undefined;
      try { linked = parseRef(args.chat).messageId; } catch { /* a title or another form: looked up as "chat" is */ }
      if (linked !== undefined) invalid(`"chat" is the chat of the schedule queue, not a link to message ${linked}: give the chat, and the queue ID as "id". A published message is deleted with op=delete.`);
      return structuredSend(ctx, { op: 'cancel_scheduled', chat: args.chat, request_json: JSON.stringify({ entries: [args.id] }), account: args.account });
    }
    if (args.op === 'mark_read') {
      if (args.link !== undefined) invalid('op=mark_read takes "chat" (a topic link reads that topic) and "id", not "link".');
      return prepareRead(ctx, args);
    }
    if (args.op === 'leave') {
      if (args.link !== undefined || args.id !== undefined) invalid('op=leave takes "chat" alone.');
      return prepareLeave(ctx, args);
    }
    if (args.op === 'join') {
      // An invite link is a chat as well: either argument names it, once.
      const named = [args.chat, args.link].filter(value => value !== undefined);
      if (named.length !== 1 || args.id !== undefined) invalid('op=join takes "chat" alone: an @username, a t.me link or an invite link.');
      return prepareJoin(ctx, named[0]!, args.account);
    }
    if (args.op === 'delete' && args.ids !== undefined) {
      if (args.link !== undefined || args.id !== undefined || args.chat === undefined) invalid('"ids" takes "chat", the chat of the messages, without "link" or "id".');
      // One message named in "ids" is deleted as one named by "id" is.
      if (args.ids.length === 1) args = { ...args, id: args.ids[0]!, ids: undefined };
      else return prepareDeleteMany(ctx, args, args.ids);
    }
    if (args.op === 'press' && (args.row === undefined || args.button === undefined)) {
      invalid('op=press takes "row" and "button", the place tg_get_message prints for the button: 2.1 is row 2, button 1.');
    }
    // One message, named one way: a link, or a chat and an ID. A chat given as a link to a message is that link.
    if (args.link !== undefined && (args.chat !== undefined || args.id !== undefined)) invalid('Pass "link", or "chat" and "id", not both.');
    // A chat named by its title carries no message: only a reference is parsed.
    // A link to a comment names the comment, not the post it is under.
    const ref = args.chat !== undefined && chatTitleOf(args.chat) === null ? parseRef(args.chat) : undefined;
    const linked = ref?.commentId ?? ref?.messageId;
    if (linked !== undefined && args.id !== undefined && linked !== args.id) invalid(`"chat" links to message ${linked}, and "id" is ${args.id}: pass one.`);
    const address = linked !== undefined ? { link: args.chat, account: args.account } : args;
    // A reaction and a button press find their message as tg_react and tg_press_button did.
    if (args.op === 'react' || args.op === 'unreact') return prepareReact(ctx, { ...address, emoji: args.emoji }, args.op === 'unreact');
    if (args.op === 'press') return preparePress(ctx, address, args.row!, args.button!);
    const where = await locateMessage(ctx, address, 'write');
    // Each action reads the message, and changes the chat as others see it.
    ctx.services.scopes.assertAllowed(ctx.principal.userId, where.accountId, where.chat, 'read');
    ctx.services.scopes.assertAllowed(ctx.principal.userId, where.accountId, where.chat, 'write');
    if (args.op === 'delete') return prepareDelete(ctx, where);
    if (args.op === 'vote') return prepareVote(ctx, where, args.answers);
    return preparePin(ctx, where, args.op === 'unpin', args.notify === true);
  },
});
