/**
 * The direct messages of a broadcast channel live in a supergroup Telegram links to it, its monoforum. A reader writes there as in
 * any group and sees only the own conversation with the channel. An admin who manages them sees one thread per reader, answers a
 * reader in that thread, and Telegram signs the answer with the channel.
 */
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { peerKeyOfPeer, toInputChannel, toInputPeer } from '../core/entities.js';
import { GatewayError } from '../core/errors.js';
import type { Tg, TgCallOptions } from '../core/tg.js';
import type { EntitiesRepo, EntityRecord } from '../storage/port.js';
import { normalizeMessages, type MessageDto } from './messages.js';

/** What Telegram shows the account of the direct messages of a channel. */
export interface DirectFacts {
  /** The supergroup that holds them, as the cache of the account knows it. */
  monoforum: EntityRecord;
  /** The channel takes them now. Closed ones can still be read. */
  open: boolean;
  /** The account manages them: it answers readers as the channel. Otherwise it writes there as a reader. */
  manages: boolean;
  /** Stars a reader pays for each message, 0 when they are free. */
  stars: number;
}

/** One thread of the direct messages: the reader, the newest message and what the account has not read of it. */
export interface DirectThread {
  readerKey: string;
  reader: EntityRecord | null;
  unread: number;
  last: MessageDto | null;
  /** Where the next page of threads starts after this one. */
  position: { date: number; id: number; peerKey: string };
}

const channelKey = (id: unknown): string | null => peerKeyOfPeer({ channelId: id });

export class DirectService {
  constructor(private readonly tg: Tg, private readonly entities: Pick<EntitiesRepo, 'get'>) {}

  /**
   * The direct messages of `channel`, read afresh: where they are, what they cost and whether the account manages them. To write
   * there, the channel must take them now; to read, it is enough that it once did and the supergroup is still linked.
   */
  async of(accountId: string, channel: EntityRecord, purpose: 'read' | 'write', options?: TgCallOptions): Promise<DirectFacts> {
    if (channel.kind !== 'channel' || channel.meta.broadcast !== true) {
      throw new GatewayError('INVALID_ARGUMENT', 'Direct messages belong to a channel: "chat" names the channel.');
    }
    const full = await this.tg.invoke(accountId, new Api.channels.GetFullChannel({ channel: toInputChannel(channel) }), options);
    const own = (full.chats as Api.TypeChat[]).find((chat): chat is Api.Channel => chat.className === 'Channel' && channelKey(chat.id) === channel.peerKey);
    if (!own) throw new GatewayError('UNAVAILABLE', 'Telegram did not show this channel to the account.');
    const linked = own.linkedMonoforumId !== undefined && own.linkedMonoforumId !== null ? channelKey(own.linkedMonoforumId) : null;
    if (purpose === 'write' && (!linked || own.broadcastMessagesAllowed !== true)) {
      throw new GatewayError('WRITE_FORBIDDEN', 'This channel takes no direct messages: its admins have not opened them.');
    }
    if (!linked) throw new GatewayError('NOT_FOUND', 'This channel has no direct messages: its admins have not opened them.');
    // Telegram hands the supergroup over with the channel; the gateway keeps it in the cache of the account as it does every chat.
    const monoforum = this.entities.get(accountId, linked);
    if (!monoforum || monoforum.accessHash === null) throw new GatewayError('UNAVAILABLE', 'Telegram did not show the direct messages of this channel to the account.');
    // The price stands on the channel, its full record or the supergroup itself: the highest one counts.
    const held = (full.chats as Api.TypeChat[]).find((chat): chat is Api.Channel => chat.className === 'Channel' && channelKey(chat.id) === linked);
    const prices = [own.sendPaidMessagesStars, full.fullChat.className === 'ChannelFull' ? full.fullChat.sendPaidMessagesStars : undefined, held?.sendPaidMessagesStars]
      .map(price => (price === undefined || price === null ? 0 : Number(String(price))));
    const stars = Math.max(...prices.map(price => (Number.isFinite(price) ? price : 0)));
    return { monoforum, open: own.broadcastMessagesAllowed === true, manages: own.creator === true || own.adminRights?.manageDirectMessages === true, stars };
  }

  /** Whether the reader has a thread in these direct messages: an admin answers a reader who wrote, not anyone. */
  async hasThread(accountId: string, monoforum: EntityRecord, reader: EntityRecord, options?: TgCallOptions): Promise<boolean> {
    const found = await this.tg.invoke(accountId, new Api.messages.GetSavedDialogsByID({ parentPeer: toInputPeer(monoforum), ids: [toInputPeer(reader)] }), options);
    const dialogs = 'dialogs' in found ? found.dialogs : [];
    return dialogs.some(dialog => peerKeyOfPeer(dialog.peer) === reader.peerKey);
  }

  /** A page of threads, newest first, for an account that manages the direct messages. */
  async threads(accountId: string, monoforum: EntityRecord, limit: number, after: DirectThread['position'] | null, options?: TgCallOptions): Promise<{ threads: DirectThread[]; total: number | null; more: boolean }> {
    const offsetPeer = after ? this.entities.get(accountId, after.peerKey) : null;
    const result = await this.tg.invoke(accountId, new Api.messages.GetSavedDialogs({
      parentPeer: toInputPeer(monoforum), offsetDate: after?.date ?? 0, offsetId: after?.id ?? 0,
      offsetPeer: offsetPeer ? toInputPeer(offsetPeer) : new Api.InputPeerEmpty(), limit, hash: bigInt.zero,
    }), options);
    if (!('dialogs' in result)) return { threads: [], total: result.count, more: false };
    const messages = normalizeMessages(result, monoforum.peerKey);
    const threads = result.dialogs.flatMap((dialog): DirectThread[] => {
      const readerKey = peerKeyOfPeer(dialog.peer);
      if (!readerKey) return [];
      const last = messages.find(message => message.id === dialog.topMessage) ?? null;
      return [{ readerKey, reader: this.entities.get(accountId, readerKey), unread: dialog.className === 'MonoForumDialog' ? dialog.unreadCount : 0, last,
        position: { date: last?.date ?? 0, id: dialog.topMessage, peerKey: readerKey } }];
    });
    const total = result.className === 'messages.SavedDialogsSlice' ? result.count : null;
    return { threads, total, more: result.className === 'messages.SavedDialogsSlice' && result.dialogs.length >= limit };
  }
}
