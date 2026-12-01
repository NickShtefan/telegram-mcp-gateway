import type bigInt from 'big-integer';
import { Api } from 'teleproto';

/** The part of a forward request the double looks at. */
export interface ForwardRequest {
  dropAuthor?: boolean;
  dropMediaCaptions?: boolean;
  silent?: boolean;
  scheduleDate?: number;
}

/**
 * What Telegram makes of one source message when it is forwarded: a new message of the destination with
 * the same text, formatting and attachment. It names its origin unless the request asks for a copy, and
 * it loses its caption when the request drops the captions of attachments.
 */
export function forwardedMessage(original: Api.Message, request: ForwardRequest,
  made: { id: number; peerId: Api.TypePeer; now: number; origin: Api.TypePeer; groupedId?: bigInt.BigInteger; /** The account that forwards, where the destination is not a channel. */ sender?: Api.TypePeer }): Api.Message {
  const attached = original.media !== undefined && original.media !== null;
  const dropped = request.dropMediaCaptions === true && attached;
  return new Api.Message({
    id: made.id, peerId: made.peerId, date: request.scheduleDate ?? made.now, out: true, post: made.sender === undefined, fromId: made.sender, silent: request.silent,
    message: dropped ? '' : original.message, entities: dropped ? undefined : original.entities, media: original.media, groupedId: made.groupedId,
    fwdFrom: request.dropAuthor === true ? undefined : new Api.MessageFwdHeader({ date: original.date, fromId: made.origin, channelPost: original.id }),
  });
}
