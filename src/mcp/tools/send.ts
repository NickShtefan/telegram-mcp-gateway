/**
 * Structured `tg_send`: `op` selects preparation, preview pages, status or the on-demand reference.
 * Every response names the operation, contract version and intent, so a client can tell this
 * contract from a legacy plain-text preparation made by an older gateway.
 */
import { GatewayError } from '../../core/errors.js';
import { safeLabel } from '../../policy/envelope.js';
import { chatTypeOf } from '../../services/resolve.js';
import { capabilitiesIndex, destinationReference, kindReference } from '../../services/sendCapabilities.js';
import { parseCapabilitiesRequest, parseLookupRequest, parsePrepareRequest, SEND_CONTRACT, type SendOp } from '../../services/sendPayload.js';
import { describeOutcome, INTENT_STATE_TEXT, outcomeError, type PreviewPage } from '../../services/sendPlan.js';
import type { EntityRecord } from '../../storage/port.js';
import type { IntentRecord } from '../../writegate/sendStore.js';
import type { ApprovalRecord } from '../../writegate/store.js';
import type { ToolContext, ToolOutput } from '../tool.js';

export interface SendArgs {
  op: SendOp;
  chat?: string;
  content?: string;
  request_json?: string;
  account?: string;
  text?: string;
  reply_to?: number;
  link_preview?: boolean;
}

function invalid(message: string): never { throw new GatewayError('INVALID_ARGUMENT', message); }

/** Gateway-written destination line: handle or quoted title, chat type and the numeric ID that is actually bound. */
function destinationLabel(chat: EntityRecord): string {
  const name = chat.username ? `@${safeLabel(chat.username, 40)}` : `"${safeLabel(chat.title, 60) || 'untitled'}"`;
  return `${name} (${chatTypeOf(chat)}, ID ${chat.peerKey})`;
}

/** Positive markers of this contract, also for clients that only show structured results. */
function markers(operation: SendOp, intent?: IntentRecord, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    operation, contract_version: SEND_CONTRACT,
    ...(intent ? { kind: intent.kind, intent_id: intent.id, digest: intent.digest.slice(0, 12), state: intent.state } : {}),
    ...extra,
  };
}

function pageOutput(operation: SendOp, page: PreviewPage): ToolOutput {
  const { intent } = page;
  return {
    accountId: intent.accountId, peerKey: intent.chatKey, text: page.text,
    structuredContent: markers(operation, intent, {
      page: page.page, pages: intent.pages, all_pages_issued: intent.pagesIssued >= intent.pages,
      ...(page.approvalId ? { approval_id: page.approvalId, expires_at: Math.floor(intent.expiresAt / 1000) } : {}),
    }),
  };
}

function stateLine(intent: IntentRecord): string {
  if (intent.state === 'prepared') {
    return intent.approvalId
      ? `prepared. approval_id ${intent.approvalId} waits for the owner's decision. Re-read the preview with op=preview and "page":0.`
      : `prepared. Preview pages issued: ${intent.pagesIssued} of ${intent.pages}; continue with op=preview and "page":${intent.pagesIssued}.`;
  }
  if (['verified', 'scheduled_verified', 'acknowledged_unverified', 'unknown', 'not_sent'].includes(intent.state)) return describeOutcome(intent.state, intent.result);
  return `${INTENT_STATE_TEXT[intent.state]}.`;
}

function intentOutput(operation: SendOp, intent: IntentRecord, lead: string, extra: string[] = []): ToolOutput {
  const result = intent.result ?? {};
  return {
    accountId: intent.accountId, peerKey: intent.chatKey,
    text: [`${lead} intent ${intent.id} (tg_send v${intent.contract}, kind=${intent.kind}, digest ${intent.digest.slice(0, 12)}): ${stateLine(intent)}`, ...extra].join('\n'),
    structuredContent: markers(operation, intent, {
      ...(intent.approvalId ? { approval_id: intent.approvalId } : {}),
      ...(typeof result.message_id === 'number' ? { message_id: result.message_id, namespace: result.namespace } : {}),
      ...(typeof result.link === 'string' ? { link: result.link } : {}),
      ...(Array.isArray(result.differences) ? { differences: result.differences } : {}),
    }),
  };
}

export async function structuredSend(ctx: ToolContext, args: SendArgs): Promise<ToolOutput> {
  const { sendPlans, send, write } = ctx.services.writeGate;
  const userId = ctx.principal.userId;
  if (args.text !== undefined || args.reply_to !== undefined || args.link_preview !== undefined) {
    invalid('With op, omit the legacy text, reply_to and link_preview arguments. Pass the text in "content" and settings in request_json.');
  }

  if (args.op === 'capabilities') {
    if (args.content !== undefined) invalid('op=capabilities takes no content.');
    const { kind } = parseCapabilitiesRequest(args.request_json);
    const parts = [kind ? kindReference(kind) : capabilitiesIndex()];
    if (args.chat === undefined) return { text: parts.join('\n'), structuredContent: markers('capabilities') };
    const accountId = ctx.account(args.account);
    const { chat } = await ctx.openChat(args.chat, accountId, 'write');
    const identity = { account: accountId, telegram_user_id: (await ctx.services.runtime.tg.whoami(accountId)).tgUserId };
    parts.push(destinationReference({
      destination: destinationLabel(chat), account: `account ${accountId}, Telegram ID ${identity.telegram_user_id}`,
      canPost: await send.canPost(identity, chat), canVerify: send.canVerify(userId, { account: accountId, chat: chat.peerKey }),
      textLimit: await send.textLimit(identity), minLeadSeconds: send.minLeadSeconds, newDialogsLeft: write.newDialogsLeft(accountId, chat),
    }));
    return { accountId, peerKey: chat.peerKey, text: parts.join('\n'), structuredContent: markers('capabilities') };
  }

  if (args.op === 'prepare') {
    if (!args.chat) invalid('op=prepare needs "chat": the destination.');
    // Refuse a malformed request before any Telegram call.
    const request = parsePrepareRequest(args.request_json);
    const accountId = ctx.account(args.account);
    const { chat } = await ctx.openChat(args.chat, accountId, 'write');
    const prepared = await sendPlans.prepare({ userId, accountId, chat, destination: destinationLabel(chat), content: args.content, request });
    if (prepared.fresh) return pageOutput('prepare', prepared.page);
    const sent = ['verified', 'scheduled_verified', 'acknowledged_unverified', 'unknown'].includes(prepared.intent.state);
    return intentOutput('prepare', prepared.intent, 'Nothing new was prepared. This request repeats', sent
      ? ['To send the same content once more on purpose, add "idempotency_key" with any new value to request_json.'] : []);
  }

  if (args.chat !== undefined || args.content !== undefined) invalid(`op=${args.op} takes request_json with "intent_id" only.`);
  const lookup = parseLookupRequest(args.request_json);
  if (args.op === 'preview') return pageOutput('preview', sendPlans.preview(userId, lookup.intent_id, lookup.page, lookup.digest));
  if (lookup.page !== undefined) invalid('op=status takes no page.');
  const { intent } = await sendPlans.status(userId, lookup.intent_id);
  return intentOutput('status', intent, 'Status of');
}

/** `tg_confirm` for the approval of a structured send. The approved plan can be run or declined, never reworded. */
export async function sendApprovalResult(ctx: ToolContext, before: ApprovalRecord, args: { action?: string; text?: string }): Promise<ToolOutput> {
  const { approvals, sendPlans } = ctx.services.writeGate;
  const userId = ctx.principal.userId;
  if (args.text !== undefined) invalid('A structured send cannot be reworded at confirmation. Prepare the new content and show its preview.');
  const planned = sendPlans.byApproval(before.id, userId);
  if (args.action === 'status' || before.state !== 'pending') {
    const { intent } = await sendPlans.status(userId, planned.id);
    return intentOutput('status', intent, args.action === 'status' ? 'Status of' : 'Nothing was done by this call. Recorded outcome of');
  }
  const after = await approvals.confirm(before.id, userId);
  const intent = sendPlans.byApproval(before.id, userId);
  const error = outcomeError(intent);
  if (error) throw error;
  if (after.state === 'failed') {
    const result = after.result ?? {};
    throw new GatewayError((typeof result.code === 'string' ? result.code : 'UNAVAILABLE') as GatewayError['code'],
      `Nothing was sent: ${typeof result.message === 'string' ? result.message : String(result.error ?? 'the plan could not be executed.')}`);
  }
  // A concurrent confirmation owns the execution: report its progress instead of a second run.
  return intentOutput('status', intent, after.state === 'executed' ? 'Done:' : 'In progress:');
}
