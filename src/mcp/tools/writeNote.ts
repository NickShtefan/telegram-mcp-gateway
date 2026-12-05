/** Text of a write preview shared by the write tools: what will be done, by which account, and how to confirm it. */
import { messageLink } from '../../services/links.js';
import type { ApprovalRecord } from '../../writegate/store.js';
import { formatDate } from '../format.js';
import type { ToolContext } from '../tool.js';
import { chatLabel, type MessageLocation } from './shared.js';

/** Write tool response: the exact proposed action and next steps. */
export function confirmNote(approval: ApprovalRecord, ctx: ToolContext): string {
  const account = approval.accountId ? ctx.services.runtime.storage.accounts.get(approval.accountId) : null;
  const lines = ['Nothing has been done in Telegram yet. This is what will be done:', approval.preview];
  if (account) lines.push(`Account: ${account.id}${account.username ? ` (@${account.username})` : ''}`);
  const text = approval.payload.text;
  const hasText = typeof text === 'string' && text !== '';
  if (hasText) lines.push('Text, exactly as it will be sent:', text);
  if (approval.payload.linkPreview === true) lines.push('Link preview: on (Telegram adds a preview card for the first link in the text).');
  lines.push(
    '',
    `Show this to the owner. Only after the owner clearly agrees, call tg_confirm with approval_id ${approval.id}.`,
    // Only actions containing text permit wording changes; reactions and joins do not.
    hasText ? 'If the owner wants other wording, pass it to tg_confirm as "text". To cancel: tg_confirm with action=reject.' : 'To cancel: tg_confirm with action=reject.',
    `The request expires at ${formatDate(Math.floor(approval.expiresAt / 1000))} UTC. Do not repeat the write call itself.`,
  );
  return lines.join('\n');
}

/** Preview message reference: link, or message number and chat when links are unavailable. */
export function messageTarget(where: MessageLocation): string {
  const link = where.commentOf
    ? messageLink({ username: where.commentOf.chat.username, peerKey: where.commentOf.chat.peerKey, messageId: where.commentOf.postId, commentId: where.messageId })
    : messageLink({ username: where.chat.username, peerKey: where.chat.peerKey, messageId: where.messageId });
  return link ?? `message #${where.messageId} in ${chatLabel(where.chat)}`;
}
