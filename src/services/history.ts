/**
 * Reads cursor-paginated history, date windows, forum topics, message IDs,
 * surrounding context, and complete albums. History uses GetHistory with
 * offsetId and date bounds; ID lookup uses GetMessages batches of 100.
 */
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import type { AccountIdentity } from '../core/clientPool.js';
import { toInputChannel, toInputPeer } from '../core/entities.js';
import { GatewayError } from '../core/errors.js';
import type { Tg, TgCallOptions } from '../core/tg.js';
import type { EntityRecord } from '../storage/port.js';
import { normalizeMessages, totalCount, type MessageDto } from './messages.js';

/** Telegram page limit for history and GetMessages. */
export const PAGE_MAX = 100;

export interface HistoryParams {
  limit: number;
  /** Read messages older than this ID; zero or undefined starts at the newest. */
  offsetId?: number;
  /** Unix timestamps for oldest and newest allowed messages. */
  minDate?: number;
  maxDate?: number;
  topicId?: number;
  /** In the supergroup of the direct messages of a channel, the reader whose thread is read. */
  reader?: EntityRecord;
  /** Only messages newer than this ID: the read mark of the account, for its unread messages. */
  minId?: number;
  /**
   * Read forward: the messages just after this ID, up to `limit`, in place of the newest. `offsetId` and the date bounds do not
   * apply, and the next page is the one after the newest message read.
   */
  after?: number;
}

export interface HistoryPage {
  messages: MessageDto[];
  /** Raw teleproto messages in the same order, needed for media downloads. */
  raw: unknown[];
  total: number | null;
  /** Next-page ID, or null when there are no more messages. Read forward (`after`), the newest message read. */
  nextOffsetId: number | null;
}

interface RawMessage {
  id?: number;
}

function rawMessages(result: unknown): RawMessage[] {
  const messages = (result as { messages?: unknown } | null)?.messages;
  return Array.isArray(messages) ? (messages as RawMessage[]) : [];
}

export class HistoryService {
  constructor(private readonly tg: Tg) {}

  /** Private outgoing messages omit authors; normalization needs account identity. */
  private async selfIn(accountId: string, chat: EntityRecord): Promise<AccountIdentity | undefined> {
    return chat.kind === 'user' ? this.tg.whoami(accountId) : undefined;
  }

  async page(accountId: string, chat: EntityRecord, params: HistoryParams, options?: TgCallOptions): Promise<HistoryPage> {
    const limit = Math.min(Math.max(1, params.limit), PAGE_MAX);
    const after = params.after;
    // Forward, the window starts `limit` messages newer than the first one older than after + 1, that is than `after` itself.
    const offsetId = after !== undefined ? after + 1 : params.offsetId ?? 0;
    // offsetDate applies only to the first page; later pages use offsetId.
    const offsetDate = after === undefined && offsetId === 0 && params.maxDate ? params.maxDate : 0;
    const peer = toInputPeer(chat);

    const common = {
      peer, offsetId, offsetDate, addOffset: after !== undefined ? -limit : 0, limit, maxId: 0,
      minId: after !== undefined ? Math.max(after, params.minId ?? 0) : params.minId ?? 0, hash: bigInt.zero,
    };
    const { peer: parentPeer, ...from } = common;
    const result = params.reader
      ? await this.tg.invoke(accountId, new Api.messages.GetSavedHistory({ ...from, parentPeer, peer: toInputPeer(params.reader) }), options)
      : params.topicId
        ? await this.tg.invoke(accountId, new Api.messages.GetReplies({ ...common, msgId: params.topicId }), options)
        : await this.tg.invoke(accountId, new Api.messages.GetHistory(common), options);

    const fetched = rawMessages(result);
    const dtos = normalizeMessages(result, chat.peerKey, await this.selfIn(accountId, chat));
    if (after !== undefined) {
      const newest = Math.max(after, ...fetched.map(m => m.id ?? 0));
      return { messages: dtos, raw: fetched, total: totalCount(result), nextOffsetId: fetched.length < limit ? null : newest };
    }

    let reachedMinDate = false;
    let kept = dtos;
    if (params.minDate) {
      kept = dtos.filter(m => m.date >= params.minDate!);
      reachedMinDate = kept.length < dtos.length;
    }
    const keptIds = new Set(kept.map(m => m.id));
    const last = fetched[fetched.length - 1];

    return {
      messages: kept,
      raw: fetched.filter(m => typeof m.id === 'number' && keptIds.has(m.id)),
      total: totalCount(result),
      nextOffsetId: reachedMinDate || fetched.length < limit || typeof last?.id !== 'number' ? null : last.id,
    };
  }

  /** Looks up at most 100 message IDs and filters messages from other chats. */
  async byIds(accountId: string, chat: EntityRecord, ids: number[], options?: TgCallOptions): Promise<HistoryPage> {
    const unique = [...new Set(ids)].filter(id => Number.isInteger(id) && id > 0);
    if (unique.length === 0) return { messages: [], raw: [], total: 0, nextOffsetId: null };
    if (unique.length > PAGE_MAX) {
      throw new GatewayError('INVALID_ARGUMENT', `At most ${PAGE_MAX} message ids per call.`);
    }
    const inputIds = unique.map(id => new Api.InputMessageID({ id }));
    const result =
      chat.kind === 'channel'
        ? await this.tg.invoke(accountId, new Api.channels.GetMessages({ channel: toInputChannel(chat), id: inputIds }), options)
        : await this.tg.invoke(accountId, new Api.messages.GetMessages({ id: inputIds }), options);

    // messages.GetMessages searches IDs across all account private chats and groups;
    // keep only the requested chat to prevent scope bypass.
    const self = await this.selfIn(accountId, chat);
    const dtos = normalizeMessages(result, chat.kind === 'channel' ? chat.peerKey : undefined, self).filter(m => m.chatKey === chat.peerKey);
    const keptIds = new Set(dtos.map(m => m.id));
    return {
      messages: dtos,
      raw: rawMessages(result).filter(m => typeof m.id === 'number' && keptIds.has(m.id)),
      total: dtos.length,
      nextOffsetId: null,
    };
  }

  /**
   * One message whose rich message Telegram returned only in part, read whole with messages.getRichMessage. null when Telegram
   * returns no such message of this chat.
   */
  async richWhole(accountId: string, chat: EntityRecord, id: number, options?: TgCallOptions): Promise<{ raw: unknown; message: MessageDto } | null> {
    const result = await this.tg.invoke(accountId, new Api.messages.GetRichMessage({ peer: toInputPeer(chat), id }), options);
    const message = normalizeMessages(result, chat.peerKey, await this.selfIn(accountId, chat)).find(m => m.id === id && m.chatKey === chat.peerKey);
    const raw = rawMessages(result).find(m => m.id === id);
    return message?.rich && raw ? { raw, message } : null;
  }

  /**
   * A page in which the rich message of `id`, if Telegram returned only its start, is replaced by the whole message. When Telegram
   * refuses that, the page keeps the start, `wholeRichError` says why and `wholeRichCause` is the refusal itself.
   */
  async withWholeRich(accountId: string, chat: EntityRecord, page: HistoryPage, id: number, options?: TgCallOptions): Promise<HistoryPage & { wholeRichError?: string; wholeRichCause?: GatewayError }> {
    if (!page.messages.find(m => m.id === id)?.rich?.part) return page;
    let whole: Awaited<ReturnType<HistoryService['richWhole']>>;
    try {
      whole = await this.richWhole(accountId, chat, id, options);
    } catch (err) {
      if (!(err instanceof GatewayError)) throw err;
      return { ...page, wholeRichError: err.message, wholeRichCause: err };
    }
    if (!whole) return page;
    return { ...page, messages: page.messages.map(m => (m.id === id ? whole.message : m)), raw: page.raw.map(m => ((m as RawMessage).id === id ? whole.raw : m)) };
  }

  /** Message context: `before` older messages and `after` newer messages. */
  async around(
    accountId: string,
    chat: EntityRecord,
    messageId: number,
    before: number,
    after: number,
    topicId?: number,
    options?: TgCallOptions,
  ): Promise<HistoryPage> {
    const b = Math.min(Math.max(0, before), 50);
    const a = Math.min(Math.max(0, after), 50);
    if (a === 0 && b === 0) return this.byIds(accountId, chat, [messageId], options);

    const common = {
      peer: toInputPeer(chat),
      offsetId: messageId,
      // Negative addOffset shifts the window toward newer messages.
      addOffset: -(a + 1),
      offsetDate: 0,
      limit: a + b + 1,
      maxId: 0,
      minId: 0,
      hash: bigInt.zero,
    };
    const result = topicId
      ? await this.tg.invoke(accountId, new Api.messages.GetReplies({ ...common, msgId: topicId }), options)
      : await this.tg.invoke(accountId, new Api.messages.GetHistory(common), options);
    const self = await this.selfIn(accountId, chat);
    return { messages: normalizeMessages(result, chat.peerKey, self), raw: rawMessages(result), total: null, nextOffsetId: null };
  }

  /**
   * Collects an album from one member by neighboring messages with the same groupedId.
   * Albums have at most 10 consecutive messages, so a window of 9 on each side is enough.
   */
  async album(accountId: string, chat: EntityRecord, messageId: number, options?: TgCallOptions): Promise<HistoryPage> {
    const window = await this.around(accountId, chat, messageId, 9, 9, undefined, options);
    const anchor = window.messages.find(m => m.id === messageId);
    if (!anchor) {
      throw new GatewayError('MESSAGE_NOT_FOUND', `Message ${messageId} not found in this chat.`);
    }
    if (anchor.groupedId === null) {
      return { ...window, messages: [anchor], raw: window.raw.filter(m => (m as RawMessage).id === messageId) };
    }
    const messages = window.messages.filter(m => m.groupedId === anchor.groupedId).sort((x, y) => x.id - y.id);
    const ids = new Set(messages.map(m => m.id));
    const raw = window.raw
      .filter(m => typeof (m as RawMessage).id === 'number' && ids.has((m as RawMessage).id!))
      .sort((x, y) => (x as RawMessage).id! - (y as RawMessage).id!);
    return { messages, raw, total: messages.length, nextOffsetId: null };
  }
}
