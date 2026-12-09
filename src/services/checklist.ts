/**
 * A checklist that exists: marking its items done or not done, adding items at its end, and, for its author, editing it (title,
 * words of items, items removed, what others may do). Each change is shown to the owner with the items it touches, binds them by
 * ID and title, and is checked again against the checklist as it stands at confirmation. After the change the checklist is read
 * back and the result says what it holds now.
 */
import { Api } from 'teleproto';
import { toInputPeer } from '../core/entities.js';
import { GatewayError, isGatewayError } from '../core/errors.js';
import type { Tg } from '../core/tg.js';
import { quotedLabel } from '../policy/envelope.js';
import type { EntityRecord } from '../storage/port.js';
import type { Approvals } from '../writegate/approvals.js';
import type { HistoryService } from './history.js';
import { describeEntity, entityOf, isAutomatic, type Span } from './postEntities.js';
import { SEND_CHECKLIST, utc, type ChecklistRequest } from './sendPayload.js';
import { describeHidden } from './sendPlan.js';
import { checklistItems, checklistItemsProblem, checklistShown, checklistText, checklistTitleProblem, styledText, type SpecialLimits } from './sendSpecial.js';

/** One item of a checklist as a change reads it. `spans` is its formatting, or null where the gateway cannot write it again. */
export interface ChecklistItemState { id: number; title: string; done: boolean; spans: Span[] | null }
/** A checklist as Telegram returns it, reduced to what a change reads. `own` is a checklist this account sent, `forwarded` one it forwarded. */
export interface ChecklistState { title: string; titleSpans: Span[] | null; items: ChecklistItemState[]; othersCanAdd: boolean; othersCanMark: boolean; own: boolean; forwarded?: boolean }

/** An item as an edit sends it: its ID, its words and their formatting. */
export interface ChecklistEditItem { id: number; title: string; spans: Span[] }
/** The checklist an edit sends in place of the one the owner was shown. */
export interface ChecklistEdit { title: string; titleSpans: Span[]; items: ChecklistEditItem[]; othersCanAdd: boolean; othersCanMark: boolean }

/** One item a change marks: its place from 1, its ID and its title as the owner was shown them, and the state it is to have. */
export interface ChecklistMark { position: number; id: number; title: string; done: boolean }

/** The approved change, carried by its approval. It marks items or adds items, never both. */
export interface ChecklistChange {
  accountId: string;
  telegramUserId: string;
  chatKey: string;
  messageId: number;
  /** What the result calls the message: its link, or its ID and chat. */
  where: string;
  /** The title the owner was shown: a checklist edited into another one since is not changed. */
  title: string;
  marks?: ChecklistMark[];
  /** The texts of new items, in order, as they are sent, and their formatting when any has some. */
  add?: string[];
  addSpans?: Span[][];
  /** The items the checklist held when new items were previewed, by ID and title: the new items are numbered after them. */
  held?: Array<{ id: number; title: string }>;
  /** An edit: the checklist as it is sent, and the one the owner was shown, which has to stand unchanged until then. */
  edit?: ChecklistEdit;
  shown?: { titleSpans: Span[]; items: ChecklistEditItem[]; othersCanAdd: boolean; othersCanMark: boolean };
}

interface RawText { text?: string; entities?: Api.TypeMessageEntity[] }
interface RawTodo {
  className?: string;
  todo?: { title?: RawText; list?: Array<{ id?: number; title?: RawText }>; othersCanAppend?: boolean; othersCanComplete?: boolean };
  completions?: Array<{ id?: number }> | null;
}

/** The formatting of a text as the gateway writes it, or null for formatting it does not describe. Ranges Telegram finds on its own (addresses, hashtags) are not part of it. */
function spansOf(text: RawText | undefined): Span[] | null {
  try {
    return (text?.entities ?? []).map(describeEntity).filter(span => !isAutomatic(span.type));
  } catch {
    return null;
  }
}
/** Ranges of formatting in one written form, whatever order of keys or ranges they came in. */
const canonical = (spans: Span[]): string => JSON.stringify(spans.map(span => JSON.stringify(describeEntity(entityOf(span)))).sort());
const sameSpans = (a: Span[] | null, b: Span[] | null): boolean => a !== null && b !== null && canonical(a) === canonical(b);

/** The checklist of a message as Telegram returns it, or null for a message that holds none. */
export function checklistState(raw: unknown): ChecklistState | null {
  const message = raw as { media?: RawTodo | null; out?: boolean; fwdFrom?: unknown } | null;
  const media = message?.media;
  if (media?.className !== 'MessageMediaToDo' || !media.todo) return null;
  const done = new Set((media.completions ?? []).map(completion => completion.id));
  return {
    title: media.todo.title?.text ?? '',
    titleSpans: spansOf(media.todo.title),
    items: (media.todo.list ?? []).flatMap(item => (typeof item.id === 'number' ? [{ id: item.id, title: item.title?.text ?? '', done: done.has(item.id), spans: spansOf(item.title) }] : [])),
    othersCanAdd: media.todo.othersCanAppend === true,
    othersCanMark: media.todo.othersCanComplete === true,
    own: message!.out === true,
    forwarded: !!message!.fwdFrom,
  };
}

/** A text of a checklist written by anyone, shown on one line in quotes it cannot close. */
const shown = (text: string): string => quotedLabel(text, 200);
/** Items named by their places: "2 and 3", "1, 2 and 4". */
function places(marks: Array<{ position: number }>): string {
  const numbers = marks.map(mark => String(mark.position));
  return numbers.length > 1 ? `${numbers.slice(0, -1).join(', ')} and ${numbers.at(-1)}` : numbers[0] ?? '';
}

/** What a refusal of Telegram means for a change of a checklist, where its code alone would not tell. */
const HINTS: Record<string, string> = {
  PREMIUM_ACCOUNT_REQUIRED: 'Only an account with Telegram Premium marks items of a checklist, adds to it or edits it.',
  TODO_ITEMS_EMPTY: 'A checklist keeps at least one item.',
  MESSAGE_EDIT_TIME_EXPIRED: 'Telegram no longer lets this checklist be edited.',
  TODO_ITEM_DUPLICATE: 'Items were added to the checklist meanwhile. Read it again and prepare the request again.',
  TODO_NOT_MODIFIABLE: 'This checklist does not let this account change it.',
  MESSAGE_ID_INVALID: 'The message is gone, or it is no checklist this account can change.',
};

function hinted(err: unknown): unknown {
  if (!isGatewayError(err) || !err.telegramCode || !HINTS[err.telegramCode]) return err;
  return new GatewayError(err.code, `${HINTS[err.telegramCode]} (Telegram: ${err.telegramCode})`, { telegramCode: err.telegramCode, retryAfter: err.retryAfter, outcomeUnknown: err.outcomeUnknown });
}

export interface ChecklistDeps {
  tg: Tg;
  history: Pick<HistoryService, 'byIds'>;
  approvals: Approvals;
  /** The chat under the rights of the profile, for the action named; a refusal is thrown. */
  chat: (userId: string, accountId: string, chatKey: string, action: 'read' | 'write') => EntityRecord;
  premium: (accountId: string, telegramUserId: string) => Promise<boolean>;
  limits: (accountId: string, telegramUserId: string) => Promise<SpecialLimits>;
  /** Whether the profile may write at all; a read-only profile prepares and confirms nothing. */
  profileCanWrite: (userId: string) => boolean;
}

export class ChecklistChanges {
  constructor(private readonly deps: ChecklistDeps) {}

  /** The checklist of one message, read now. */
  private async read(accountId: string, telegramUserId: string, chat: EntityRecord, messageId: number): Promise<ChecklistState> {
    const found = await this.deps.history.byIds(accountId, chat, [messageId], { expectedTelegramUserId: telegramUserId });
    const raw = found.raw[0];
    if (!raw) {
      throw new GatewayError('MESSAGE_NOT_FOUND', `Message ${messageId} is not in this chat: it was deleted or the ID is wrong. op=checklist changes published messages; a checklist in the schedule queue is changed once it is published.`);
    }
    const state = checklistState(raw);
    if (!state) throw new GatewayError('INVALID_ARGUMENT', `Message ${messageId} is no checklist. tg_get_message shows what it is.`);
    return state;
  }

  /** What the account may not do with this checklist, or null. Telegram lets its author do everything, others what it allows them. */
  private static refusal(state: ChecklistState, action: 'mark' | 'add' | 'edit'): string | null {
    if (action === 'edit' && state.forwarded) return 'This checklist was forwarded: Telegram edits a checklist only in the message its author sent.';
    if (state.own) return null;
    if (action === 'edit') return 'This checklist was sent by someone else: only its author edits its title, items and rights.';
    if (action === 'mark' && !state.othersCanMark) return 'This checklist was sent by someone else and lets only its author mark items.';
    if (action === 'add' && !state.othersCanAdd) return 'This checklist was sent by someone else and lets only its author add items.';
    return null;
  }

  /** Prepares a change for an approval of its own. Nothing is asked of Telegram that changes anything. */
  async prepare(userId: string, input: { accountId: string; telegramUserId: string; chat: EntityRecord; where: string; destination: string; request: ChecklistRequest }): Promise<{ text: string; approval: { id: string; expiresAt: number } }> {
    const { accountId, telegramUserId, chat, request } = input;
    if (!this.deps.profileCanWrite(userId)) throw new GatewayError('ACCESS_DENIED', 'This profile is read-only.');
    const messageId = request.message;
    const waiting = this.deps.approvals.findPending(userId, SEND_CHECKLIST, p => p.accountId === accountId && p.chatKey === chat.peerKey && p.messageId === messageId);
    if (waiting) {
      // Marks, additions and edits are requests of their own; within one of them, one request takes every change of that sort.
      const sort = (change: { marks?: unknown; add?: unknown; edit?: unknown; done?: unknown; undone?: unknown }) =>
        change.edit !== undefined || change.marks === undefined && change.add === undefined && change.done === undefined && change.undone === undefined ? 'edit'
          : change.marks !== undefined || change.done !== undefined || change.undone !== undefined ? 'mark' : 'add';
      const same = sort(waiting.payload) === sort(request);
      const together = { edit: '"title", "edit", "remove" and the rights together', mark: '"done" and "undone" together', add: 'every new item in "add"' }[sort(request)];
      throw new GatewayError('LIMIT_REACHED', `A change of this checklist is already prepared (${waiting.id}). Confirm or reject it with tg_confirm first.`
        + (same ? ` One request takes ${together}: to change more at once, reject it and prepare them as one.` : ''));
    }
    // The checklist is shown to the owner: the profile has to be allowed to read the chat.
    this.deps.chat(userId, accountId, chat.peerKey, 'read');
    const state = await this.read(accountId, telegramUserId, chat, messageId);
    const editing = request.title !== undefined || request.edit !== undefined || request.remove !== undefined || request.others_can_mark !== undefined || request.others_can_add !== undefined;
    const marking = !editing && request.add === undefined;
    const refused = ChecklistChanges.refusal(state, editing ? 'edit' : marking ? 'mark' : 'add');
    if (refused) throw new GatewayError('WRITE_FORBIDDEN', refused);
    if (editing) return this.prepareEdit(userId, input, state);
    let marks: ChecklistMark[] | undefined;
    let add: string[] | undefined;
    let addSpans: Span[][] | undefined;
    const notes: string[] = [];
    if (marking) {
      const wanted = [...(request.done ?? []).map(position => ({ position, done: true })), ...(request.undone ?? []).map(position => ({ position, done: false }))];
      marks = wanted.map(({ position, done }) => {
        const item = state.items[position - 1];
        if (!item) throw new GatewayError('INVALID_ARGUMENT', `The checklist of message ${messageId} has ${state.items.length} items: name items from 1 to ${state.items.length}.`);
        if (item.done === done) throw new GatewayError('INVALID_ARGUMENT', `Item ${position} is ${done ? 'done' : 'not done'} already. Name only items that change.`);
        return { position, id: item.id, title: item.title, done };
      }).sort((a, b) => a.position - b.position);
    } else {
      // New items are written in Markdown, with the styles a checklist keeps.
      const written = request.add!.map((item, index) => checklistText(item.trim(), `request_json.add.${index}`));
      add = written.map(item => item.text);
      if (written.some(item => item.spans.length)) addSpans = written.map(item => item.spans);
      // What is sent and is not seen, or is seen otherwise than it reads, is said, as it is when a checklist is created.
      const seen = state.items.map(item => item.title.trim().toLowerCase());
      add.forEach((item, index) => {
        const place = state.items.length + index + 1;
        if (request.add![index]!.trim() !== request.add![index]) notes.push(`Whitespace at the start or end of new item ${place} was dropped.`);
        const hidden = describeHidden(item);
        if (hidden) notes.push(`In new item ${place}: ${hidden}`);
        const twin = seen.indexOf(item.toLowerCase());
        if (twin >= 0) notes.push(`New item ${place} is written like item ${twin + 1}, which the checklist holds already.`);
        seen.push(item.toLowerCase());
      });
      const limits = await this.deps.limits(accountId, telegramUserId);
      const problem = checklistItemsProblem(add, limits, index => `request_json.add.${index}`, state.items.length);
      if (problem) throw new GatewayError('INVALID_ARGUMENT', problem);
    }
    if (!await this.deps.premium(accountId, telegramUserId)) {
      throw new GatewayError('WRITE_FORBIDDEN', `Only an account with Telegram Premium ${marking ? 'marks items of a checklist' : 'adds items to a checklist'}, and this one has none now.`);
    }
    const done = state.items.filter(item => item.done).length;
    const header = [
      `${marking ? 'Mark items of' : 'Add items to'} the checklist ${shown(state.title)} in message ${messageId} (${input.where}) of ${input.destination}.`,
      `It was sent by ${state.own ? 'this account' : 'someone else'}; it has ${state.items.length} items, ${done} done; ${state.othersCanMark ? 'others may' : 'only its author may'} mark items and ${state.othersCanAdd ? 'others may' : 'only its author may'} add items.`,
    ];
    const lines = marks
      ? [
        ...(marks.some(mark => mark.done) ? [`Mark done: ${marks.filter(mark => mark.done).map(mark => `${mark.position}. ${shown(mark.title)}`).join('  ')}`] : []),
        ...(marks.some(mark => !mark.done) ? [`Mark not done: ${marks.filter(mark => !mark.done).map(mark => `${mark.position}. ${shown(mark.title)}`).join('  ')}`] : []),
      ]
      : [`New items, numbered as they will stand: ${add!.map((item, index) => `${state.items.length + index + 1}. ${checklistShown(item, addSpans?.[index])}`).join('  ')}`];
    const preview = [...header, ...lines, ...notes.map(note => `Note: ${note}`),
      'Titles in quotes are written in Telegram and shown on one line. Telegram adds a service message about the change to the chat.'].join('\n');
    const change: ChecklistChange = { accountId, telegramUserId, chatKey: chat.peerKey, messageId, where: input.where, title: state.title,
      ...(marks ? { marks } : { add: add!, ...(addSpans ? { addSpans } : {}), held: state.items.map(({ id, title }) => ({ id, title })) }) };
    const approval = this.deps.approvals.request({ userId, accountId, kind: SEND_CHECKLIST, payload: { ...change }, title: preview });
    return { approval, text: `${preview}\nNothing is changed yet. Show this preview to the owner in full. Only after they clearly agree: tg_confirm approval_id ${approval.id} (expires ${utc(Math.floor(approval.expiresAt / 1000))} UTC). To leave the checklist as it is: tg_confirm with action=reject.` };
  }

  /** Carries out an approved change: the checklist is read again first, and read back after. */
  async execute(userId: string, change: ChecklistChange): Promise<{ summary: string; data: Record<string, unknown> }> {
    const { accountId, telegramUserId, messageId } = change;
    if (!this.deps.profileCanWrite(userId)) throw new GatewayError('ACCESS_DENIED', 'This profile is read-only.');
    const chat = this.deps.chat(userId, accountId, change.chatKey, 'write');
    this.deps.chat(userId, accountId, change.chatKey, 'read');
    const before = await this.read(accountId, telegramUserId, chat, messageId);
    const refused = ChecklistChanges.refusal(before, change.edit ? 'edit' : change.marks ? 'mark' : 'add');
    if (refused) throw new GatewayError('WRITE_FORBIDDEN', `${refused} Nothing was changed.`);
    if (before.title !== change.title) {
      throw new GatewayError('EDIT_CONFLICT', `The checklist of message ${messageId} was edited since the preview: its title is ${shown(before.title)} now. Nothing was changed. Read it again and prepare the request again.`);
    }
    // New items are numbered after the items the owner was shown: items added, removed or renamed meanwhile would move them.
    const held = change.held;
    if (held && (held.length !== before.items.length || held.some((item, index) => before.items[index]!.id !== item.id || before.items[index]!.title !== item.title))) {
      throw new GatewayError('EDIT_CONFLICT', `Items of the checklist of message ${messageId} were added, removed or changed since the preview, so the new items would not stand where it numbered them. Nothing was changed. Read the checklist again and prepare the request again.`);
    }
    const options = { expectedTelegramUserId: telegramUserId, write: true, singleAttempt: true, beforeInvoke: () => { this.deps.chat(userId, accountId, change.chatKey, 'write'); } };
    if (change.edit) return this.executeEdit(userId, change, chat, before, options);
    if (!await this.deps.premium(accountId, telegramUserId)) {
      throw new GatewayError('WRITE_FORBIDDEN', `Only an account with Telegram Premium ${change.marks ? 'marks items of a checklist' : 'adds items to a checklist'}, and this one has none now. Nothing was changed.`);
    }
    if (change.marks) {
      for (const mark of change.marks) {
        const item = before.items.find(candidate => candidate.id === mark.id);
        if (!item || item.title !== mark.title) {
          throw new GatewayError('EDIT_CONFLICT', `Item ${mark.position} of the checklist is gone or changed since the preview. Nothing was changed. Read the checklist again and prepare the request again.`);
        }
      }
      // Someone may have marked an item meanwhile: it is what was approved, and Telegram would refuse to mark it again.
      const pending = change.marks.filter(mark => before.items.find(item => item.id === mark.id)!.done !== mark.done);
      if (pending.length) {
        try {
          await this.deps.tg.invoke(accountId, new Api.messages.ToggleTodoCompleted({ peer: toInputPeer(chat), msgId: messageId,
            completed: pending.filter(mark => mark.done).map(mark => mark.id), incompleted: pending.filter(mark => !mark.done).map(mark => mark.id) }), options);
        } catch (err) {
          // The items are in the approved state already: someone marked them between the reading above and the request.
          if (!(isGatewayError(err) && err.telegramCode === 'MESSAGE_NOT_MODIFIED')) throw hinted(err);
        }
      }
      return this.marked(userId, change, chat, change.marks, pending.length);
    }
    const add = change.add!;
    const limits = await this.deps.limits(accountId, telegramUserId);
    const problem = checklistItemsProblem(add, limits, index => `Item ${index + 1} to add`, before.items.length);
    if (problem) throw new GatewayError('INVALID_ARGUMENT', `${problem} Nothing was changed.`);
    // The sender numbers new items: after the highest ID the checklist holds now.
    const first = before.items.reduce((highest, item) => Math.max(highest, item.id), 0) + 1;
    try {
      await this.deps.tg.invoke(accountId, new Api.messages.AppendTodoList({ peer: toInputPeer(chat), msgId: messageId, list: checklistItems(add, first, change.addSpans) }), options);
    } catch (err) {
      throw hinted(err);
    }
    return this.added(userId, change, chat, add, first);
  }

  /**
   * Prepares an edit by the author of a checklist. Telegram takes the whole checklist in its place: items kept keep their IDs and
   * marks, an item left out is removed with its mark. Each part that changes is named; a part asked for as it is already is refused.
   */
  private async prepareEdit(userId: string, input: { accountId: string; telegramUserId: string; chat: EntityRecord; where: string; destination: string; request: ChecklistRequest },
    state: ChecklistState): Promise<{ text: string; approval: { id: string; expiresAt: number } }> {
    const { accountId, telegramUserId, chat, request } = input;
    const messageId = request.message;
    const refuse = (message: string): never => { throw new GatewayError('INVALID_ARGUMENT', message); };
    // Formatting the gateway does not describe would be lost by sending the checklist again.
    if (state.titleSpans === null || state.items.some(item => item.spans === null)) {
      refuse(`The checklist of message ${messageId} has formatting the gateway cannot write again, so an edit would lose it. Edit it in Telegram.`);
    }
    const place = (position: number, key: string): ChecklistItemState => state.items[position - 1]
      ?? refuse(`request_json.${key} names item ${position}; the checklist of message ${messageId} has ${state.items.length} items, numbered from 1.`);
    const limits = await this.deps.limits(accountId, telegramUserId);
    const lines: string[] = [];
    const notes: string[] = [];
    let title = { text: state.title, spans: state.titleSpans! };
    if (request.title !== undefined) {
      const written = checklistText(request.title.trim(), 'request_json.title');
      const problem = checklistTitleProblem(written.text, limits);
      if (problem) refuse(problem);
      if (written.text === state.title && sameSpans(written.spans, state.titleSpans)) refuse('The title reads like that already. Name only what changes.');
      lines.push(`Title: ${checklistShown(state.title, state.titleSpans!)} becomes ${checklistShown(written.text, written.spans)}`);
      const hidden = describeHidden(written.text);
      if (hidden) notes.push(`In the new title: ${hidden}`);
      title = written;
    }
    const renamed = new Map<number, { text: string; spans: Span[] }>();
    const keys = Object.keys(request.edit ?? {}).sort((a, b) => Number(a) - Number(b));
    for (const key of keys) {
      const item = place(Number(key), `edit.${key}`);
      const written = checklistText(request.edit![key]!.trim(), `request_json.edit.${key}`);
      if (written.text === item.title && sameSpans(written.spans, item.spans)) refuse(`Item ${key} reads like that already. Name only items that change.`);
      renamed.set(item.id, written);
      lines.push(`Item ${key}: ${checklistShown(item.title, item.spans!)} becomes ${checklistShown(written.text, written.spans)}`);
      const hidden = describeHidden(written.text);
      if (hidden) notes.push(`In item ${key}: ${hidden}`);
    }
    // The number of items does not grow: only the words of each are checked.
    const problem = checklistItemsProblem([...renamed.values()].map(item => item.text), limits, index => `request_json.edit.${keys[index]}`);
    if (problem) refuse(problem);
    const removed = new Set((request.remove ?? []).map(position => place(position, 'remove').id));
    if (removed.size >= state.items.length) refuse('A checklist keeps at least one item. Remove fewer, or delete the message with tg_manage op=delete.');
    for (const position of [...request.remove ?? []].sort((a, b) => a - b)) {
      const item = state.items[position - 1]!;
      lines.push(`Remove item ${position}: ${checklistShown(item.title, item.spans!)}${item.done ? ', which is done' : ''}`);
    }
    const rights = { othersCanMark: request.others_can_mark ?? state.othersCanMark, othersCanAdd: request.others_can_add ?? state.othersCanAdd };
    if (request.others_can_mark !== undefined) {
      if (request.others_can_mark === state.othersCanMark) refuse(`${state.othersCanMark ? 'Others may' : 'Only its author may'} mark items already. Name only what changes.`);
      lines.push(request.others_can_mark ? 'Others may mark items from now on.' : 'Only its author may mark items from now on.');
    }
    if (request.others_can_add !== undefined) {
      if (request.others_can_add === state.othersCanAdd) refuse(`${state.othersCanAdd ? 'Others may' : 'Only its author may'} add items already. Name only what changes.`);
      lines.push(request.others_can_add ? 'Others may add items from now on.' : 'Only its author may add items from now on.');
    }
    const items = state.items.filter(item => !removed.has(item.id)).map(item => ({ id: item.id, ...(renamed.has(item.id)
      ? { title: renamed.get(item.id)!.text, spans: renamed.get(item.id)!.spans } : { title: item.title, spans: item.spans! }) }));
    const done = state.items.filter(item => item.done).length;
    const preview = [
      `Edit the checklist ${shown(state.title)} in message ${messageId} (${input.where}) of ${input.destination}.`,
      `It was sent by this account; it has ${state.items.length} items, ${done} done; ${state.othersCanMark ? 'others may' : 'only its author may'} mark items and ${state.othersCanAdd ? 'others may' : 'only its author may'} add items.`,
      ...lines,
      ...notes.map(note => `Note: ${note}`),
      'Items kept keep their numbers among themselves and their marks; a removed item goes with its mark.',
      'Titles in quotes are written in Telegram and shown on one line; formatting is shown as HTML tags.',
    ].join('\n');
    const change: ChecklistChange = { accountId, telegramUserId, chatKey: chat.peerKey, messageId, where: input.where, title: state.title,
      edit: { title: title.text, titleSpans: title.spans, items, ...rights },
      shown: { titleSpans: state.titleSpans!, items: state.items.map(item => ({ id: item.id, title: item.title, spans: item.spans! })), othersCanAdd: state.othersCanAdd, othersCanMark: state.othersCanMark } };
    const approval = this.deps.approvals.request({ userId, accountId, kind: SEND_CHECKLIST, payload: { ...change }, title: preview });
    return { approval, text: `${preview}\nNothing is changed yet. Show this preview to the owner in full. Only after they clearly agree: tg_confirm approval_id ${approval.id} (expires ${utc(Math.floor(approval.expiresAt / 1000))} UTC). To leave the checklist as it is: tg_confirm with action=reject.` };
  }

  /** Sends an approved edit: the checklist has to read as the owner was shown it, and is read back after. */
  private async executeEdit(userId: string, change: ChecklistChange, chat: EntityRecord, before: ChecklistState,
    options: Parameters<Tg['invoke']>[2]): Promise<{ summary: string; data: Record<string, unknown> }> {
    const { edit, shown: was } = change;
    const same = was !== undefined && sameSpans(before.titleSpans, was.titleSpans) && before.othersCanAdd === was.othersCanAdd && before.othersCanMark === was.othersCanMark
      && before.items.length === was.items.length && before.items.every((item, index) => item.id === was.items[index]!.id && item.title === was.items[index]!.title
        && sameSpans(item.spans, was.items[index]!.spans));
    if (!same) {
      throw new GatewayError('EDIT_CONFLICT', `The checklist of message ${change.messageId} was changed since the preview: items were added, removed or reworded, or its rights changed. Nothing was changed. Read it again and prepare the request again.`);
    }
    const todo = new Api.TodoList({ title: styledText(edit!.title, edit!.titleSpans), list: edit!.items.map(item => new Api.TodoItem({ id: item.id, title: styledText(item.title, item.spans) })),
      othersCanAppend: edit!.othersCanAdd || undefined, othersCanComplete: edit!.othersCanMark || undefined });
    try {
      await this.deps.tg.invoke(change.accountId, new Api.messages.EditMessage({ peer: toInputPeer(chat), id: change.messageId, media: new Api.InputMediaTodo({ todo }) }), options);
    } catch (err) {
      if (!(isGatewayError(err) && err.telegramCode === 'MESSAGE_NOT_MODIFIED')) throw hinted(err);
    }
    const after = await this.readBack(userId, change, chat);
    if (!after) return { summary: `Telegram accepted the edit of the checklist in ${change.where}, but it was not read back.`, data: { message_id: change.messageId, verified: false } };
    // Others who may add items can have added some right after the edit: the approved items still come first, in order.
    const items = after.items.slice(0, edit!.items.length);
    const wrong = after.title !== edit!.title || !sameSpans(after.titleSpans, edit!.titleSpans) || after.othersCanAdd !== edit!.othersCanAdd || after.othersCanMark !== edit!.othersCanMark
      || items.length !== edit!.items.length || (!edit!.othersCanAdd && after.items.length !== edit!.items.length)
      || items.some((item, index) => item.id !== edit!.items[index]!.id || item.title !== edit!.items[index]!.title || !sameSpans(item.spans, edit!.items[index]!.spans));
    const count = after.items.filter(item => item.done).length;
    if (wrong) {
      return { summary: `Telegram accepted the edit of the checklist in ${change.where}, but it does not read back as approved. Read it with tg_get_message; do not repeat the request blindly.`,
        data: { message_id: change.messageId, verified: false, done: count, items: after.items.length } };
    }
    return { summary: `Checklist in ${change.where}: edited. Read back: ${after.items.length} items, ${count} done.`, data: { message_id: change.messageId, verified: true, done: count, items: after.items.length } };
  }

  /** The checklist after it was marked, and what the result says of it. */
  private async marked(userId: string, change: ChecklistChange, chat: EntityRecord, marks: ChecklistMark[], sent: number): Promise<{ summary: string; data: Record<string, unknown> }> {
    const after = await this.readBack(userId, change, chat);
    // The result names each item where it stands now: an item removed above it since the preview moved it up.
    const now = marks.map(mark => {
      const index = after?.items.findIndex(item => item.id === mark.id) ?? -1;
      return { ...mark, position: index >= 0 ? index + 1 : mark.position };
    });
    const done = now.filter(mark => mark.done);
    const undone = now.filter(mark => !mark.done);
    const what = [done.length ? `marked done: item ${places(done)}` : '', undone.length ? `marked not done: item ${places(undone)}` : ''].filter(Boolean).join('; ');
    const already = sent === 0 ? ' Every item was in that state already, so nothing was sent to Telegram.' : '';
    if (!after) return { summary: `Telegram accepted the change of the checklist in ${change.where} (${what}), but it was not read back.${already}`, data: { message_id: change.messageId, verified: false } };
    const wrong = now.filter(mark => after.items.find(item => item.id === mark.id)?.done !== mark.done);
    const count = after.items.filter(item => item.done).length;
    if (wrong.length) {
      return { summary: `Telegram accepted the change of the checklist in ${change.where} (${what}), but item ${places(wrong)} does not read back in the approved state. Read the checklist with tg_get_message; do not repeat the request blindly.`,
        data: { message_id: change.messageId, verified: false, done: count, items: after.items.length } };
    }
    return { summary: `Checklist in ${change.where}: ${what}. Read back: ${count} of ${after.items.length} items done.${already}`, data: { message_id: change.messageId, verified: true, done: count, items: after.items.length } };
  }

  /** The checklist after items were added, and what the result says of it. */
  private async added(userId: string, change: ChecklistChange, chat: EntityRecord, add: string[], first: number): Promise<{ summary: string; data: Record<string, unknown> }> {
    const after = await this.readBack(userId, change, chat);
    const what = `${add.length === 1 ? '1 item' : `${add.length} items`} added`;
    if (!after) return { summary: `Telegram accepted the change of the checklist in ${change.where} (${what}), but it was not read back.`, data: { message_id: change.messageId, verified: false } };
    const missing = add.filter((item, index) => !after.items.some(held => held.id === first + index && held.title === item && sameSpans(held.spans, change.addSpans?.[index] ?? [])));
    const positions = add.map((_item, index) => after.items.findIndex(held => held.id === first + index) + 1).filter(position => position > 0);
    if (missing.length) {
      return { summary: `Telegram accepted the change of the checklist in ${change.where} (${what}), but ${missing.length} of the new items do not read back as approved. Read the checklist with tg_get_message; do not repeat the request blindly.`,
        data: { message_id: change.messageId, verified: false, items: after.items.length } };
    }
    return { summary: `Checklist in ${change.where}: ${what} as item ${places(positions.map(position => ({ position })))}. Read back: ${after.items.length} items, ${after.items.filter(item => item.done).length} done.`,
      data: { message_id: change.messageId, verified: true, items: after.items.length } };
  }

  /** The checklist as it stands after the change, or null when it cannot be read now. The change itself is done by then. */
  private async readBack(userId: string, change: ChecklistChange, chat: EntityRecord): Promise<ChecklistState | null> {
    try {
      this.deps.chat(userId, change.accountId, change.chatKey, 'read');
      return await this.read(change.accountId, change.telegramUserId, chat, change.messageId);
    } catch {
      return null;
    }
  }
}
