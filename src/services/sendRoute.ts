/**
 * Where a reply leads inside the message it answers, and where a comment stands: one answer of a poll, one item of a checklist,
 * the thread of a channel post. Pure readings of messages as Telegram returns them.
 */
import { GatewayError } from '../core/errors.js';
import { safeLabel } from '../policy/envelope.js';
import type { ChecklistItemTarget, PollOptionTarget } from './sendPayload.js';

/** A message as Telegram returns it, with the parts a route reads. */
export interface RouteSource {
  className?: string;
  id?: number;
  media?: {
    className?: string;
    poll?: { answers?: Array<{ text?: { text?: string } | string; option?: Uint8Array }> };
    todo?: { list?: Array<{ id?: number; title?: { text?: string } | string }> };
  } | null;
  replyTo?: { className?: string; replyToMsgId?: number; replyToTopId?: number } | null;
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

/** The thread a message of a discussion group belongs to: the copy of the channel post its comments answer, or null. */
export function threadOf(message: RouteSource): number | null {
  const reply = message.replyTo?.className === 'MessageReplyHeader' ? message.replyTo : null;
  return reply ? reply.replyToTopId ?? reply.replyToMsgId ?? null : null;
}

/** Words written by others, shown in a line of the preview: one line, at most `max` characters, without quotes of their own. */
export function shownWords(text: string, max = 80): string {
  return `"${safeLabel(text, max).replace(/"/g, "'")}"`;
}
