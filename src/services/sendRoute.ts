/**
 * Where a reply leads inside the message it answers, and where a comment stands: one answer of a poll, one item of a checklist,
 * the thread of a channel post. Pure readings of messages as Telegram returns them.
 */
import { createHash } from 'node:crypto';
import { peerKeyOfPeer } from '../core/entities.js';
import { GatewayError } from '../core/errors.js';
import { safeLabel } from '../policy/envelope.js';
import type { ChecklistItemTarget, PollOptionTarget } from './sendPayload.js';

/** A message as Telegram returns it, with the parts a route reads. */
export interface RouteSource {
  className?: string;
  id?: number;
  message?: string;
  entities?: Array<{ className?: string; offset?: number; length?: number }>;
  noforwards?: boolean;
  media?: {
    className?: string;
    photo?: unknown;
    document?: unknown;
    poll?: { answers?: Array<{ text?: { text?: string } | string; option?: Uint8Array }> };
    todo?: { list?: Array<{ id?: number; title?: { text?: string } | string }> };
  } | null;
  replyTo?: { className?: string; replyToMsgId?: number; replyToTopId?: number } | null;
  /** The thread of the direct messages of a channel a message stands in: the reader it belongs to. */
  savedPeerId?: unknown;
}

function invalid(message: string): never { throw new GatewayError('INVALID_ARGUMENT', message); }

/** The text of an answer or an item: Telegram gives it with its formatting, which the reply does not carry. */
function plain(text: { text?: string } | string | undefined): string {
  return typeof text === 'string' ? text : text?.text ?? '';
}

/** Base64 of the bytes Telegram identifies an answer of a poll by. */
function bytesOf(option: Uint8Array | undefined): string {
  return option ? Buffer.from(option).toString('base64') : '';
}

/** The answer of the poll in `message` at `position`, counted from 1, as the reply binds it. */
export function pollOptionOf(message: RouteSource, position: number): PollOptionTarget {
  const answers = message.media?.className === 'MessageMediaPoll' ? message.media.poll?.answers ?? [] : null;
  if (answers === null) invalid(`Message ${message.id} is not a poll: poll_option picks an answer of a poll.`);
  const answer = answers[position - 1];
  if (!answer || !answer.option?.length) invalid(`The poll of message ${message.id} has ${answers.length} answers: poll_option is a number from 1 to ${answers.length}.`);
  return { position, option: bytesOf(answer.option), text: plain(answer.text) };
}

/** The item of the checklist in `message` at `position`, counted from 1, as the reply binds it. */
export function checklistItemOf(message: RouteSource, position: number): ChecklistItemTarget {
  const items = message.media?.className === 'MessageMediaToDo' ? message.media.todo?.list ?? [] : null;
  if (items === null) invalid(`Message ${message.id} is not a checklist: checklist_item picks an item of a checklist.`);
  const item = items[position - 1];
  if (!item || typeof item.id !== 'number') invalid(`The checklist of message ${message.id} has ${items.length} items: checklist_item is a number from 1 to ${items.length}.`);
  return { position, id: item.id, title: plain(item.title) };
}

/**
 * Whether the answer the reply was approved for is still in the poll, with the same bytes and words. Its place may move only if the
 * poll was replaced, which Telegram does not allow; it is still compared by its bytes, not its place.
 */
export function samePollOption(message: RouteSource, target: PollOptionTarget): boolean {
  const answers = message.media?.className === 'MessageMediaPoll' ? message.media.poll?.answers ?? [] : [];
  return answers.some(answer => bytesOf(answer.option) === target.option && plain(answer.text) === target.text);
}

/** Whether the item the reply was approved for is still in the checklist, under the same ID and title. */
export function sameChecklistItem(message: RouteSource, target: ChecklistItemTarget): boolean {
  const items = message.media?.className === 'MessageMediaToDo' ? message.media.todo?.list ?? [] : [];
  return items.some(item => item.id === target.id && plain(item.title) === target.title);
}

/** The reader whose thread of the direct messages of a channel a message stands in, by key, or null. */
export function savedPeerOf(message: RouteSource): string | null {
  return message.savedPeerId ? peerKeyOfPeer(message.savedPeerId) : null;
}

/** The thread a message of a discussion group belongs to: the copy of the channel post its comments answer, or null. */
export function threadOf(message: RouteSource): number | null {
  const reply = message.replyTo?.className === 'MessageReplyHeader' ? message.replyTo : null;
  return reply ? reply.replyToTopId ?? reply.replyToMsgId ?? null : null;
}

/**
 * What Telegram shows of a message of another chat above a reply to it: its words and their ranges, and its attachment (its author never changes).
 * Telegram's own edits (the comments it opens, the date of a hidden edit) are not part of it, so they do not count as a change.
 */
export function answeredDigest(message: RouteSource): string {
  const media = message.media;
  const file = (media?.photo as { id?: unknown } | null | undefined)?.id ?? (media?.document as { id?: unknown } | null | undefined)?.id;
  return createHash('sha256').update(JSON.stringify({
    text: message.message ?? '',
    entities: (message.entities ?? []).map(entity => `${entity.className}:${entity.offset}:${entity.length}`).sort(),
    media: media ? `${media.className ?? ''}:${file === undefined || file === null ? '' : String(file)}` : null,
  })).digest('hex');
}

/** Why a message of another chat cannot be answered from this one, or null: Telegram keeps protected content inside its chat. */
export function protectedAnswer(message: RouteSource, chatProtects: unknown, id: number, label: string): string | null {
  return message.noforwards === true || chatProtects === true
    ? `Message ${id} of ${label} has protected content: Telegram does not let it be shown in another chat. Answer it in its own chat.` : null;
}

/**
 * Words written by others, shown in a line of the preview: one line, at most `max` characters (an answer of a poll has up to 100),
 * with every kind of double quote turned into a single one, so that they cannot close the quotes the gateway puts around them.
 */
export function shownWords(text: string, max = 100): string {
  return `"${safeLabel(text, max).replace(/["\u201C\u201D\u201E\u201F\u00AB\u00BB\u2033\uFF02]/g, "'")}"`;
}
