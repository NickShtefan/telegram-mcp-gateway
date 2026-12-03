/**
 * Requests the gateway sends to Telegram at most once.
 *
 * When the server reports a new session (`new_session_created`), teleproto sends again every request sent before
 * that session began and still waiting for its answer. The server may have carried such a request out before it
 * lost the old session, so a second copy could repeat a write. A request marked here is not sent again: it ends
 * as a write with an unknown outcome, as it does when the connection drops while it waits.
 */
// The library root loads first: teleproto's network module cannot be the first part of the library to load.
import { Api } from 'teleproto';
import { MTProtoSender } from 'teleproto/network';
import { GatewayError } from './errors.js';

const singleAttempt = new WeakSet<object>();

/** Marks a request the library must never send a second time. */
export function markSingleAttempt(request: Api.AnyRequest): void {
  singleAttempt.add(request);
}

/** The request the caller made, inside the layer and connection wrappers the library adds to its first request. */
function callerRequest(request: unknown): unknown {
  let inner = request;
  while (inner instanceof Api.InvokeWithLayer || inner instanceof Api.InitConnection) inner = inner.query;
  return inner;
}

const resendBefore = MTProtoSender.prototype.resendBefore;
MTProtoSender.prototype.resendBefore = function (this: MTProtoSender, firstMsgId) {
  for (const state of this.pending.values()) {
    const request = callerRequest(state.request);
    const msgId = state.containerId ?? state.msgId;
    if (typeof request !== 'object' || request === null || !singleAttempt.has(request) || !state.msgId || !msgId?.lesser(firstMsgId)) continue;
    this.pending.delete(state.msgId);
    state.reject(new GatewayError('UNAVAILABLE', 'Telegram started a new session while the write waited for its answer. Check its status before preparing it again.', { outcomeUnknown: true }));
  }
  resendBefore.call(this, firstMsgId);
};
