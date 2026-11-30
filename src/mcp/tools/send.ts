/**
 * Structured `tg_send`: `op` selects preparation, preview pages, status or the on-demand reference.
 * Every response names the operation, contract version and intent, so a client can tell this
 * contract from a legacy plain-text preparation made by an older gateway.
 */
import { GatewayError, type GatewayErrorCode } from '../../core/errors.js';
import { safeLabel } from '../../policy/envelope.js';
import { chatTypeOf } from '../../services/resolve.js';
import { capabilitiesIndex, destinationReference, kindReference } from '../../services/sendCapabilities.js';
import { parseCapabilitiesRequest, parseLookupRequest, parsePrepareRequest, SEND_CONTRACT, type SendOp } from '../../services/sendPayload.js';
import { describeOutcome, INTENT_STATE_TEXT, outcomeError, type PreviewPage } from '../../services/sendPlan.js';
import type { EntityRecord } from '../../storage/port.js';
import type { IntentRecord, IntentState, StepRecord } from '../../writegate/sendStore.js';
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
  // A title is written by the chat's owner: it must not be able to close its own quotes and imitate the rest of the line.
  const name = chat.username ? `@${safeLabel(chat.username, 40)}` : `"${safeLabel(chat.title, 60).replace(/"/g, "'") || 'untitled'}"`;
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

const SETTLED: IntentState[] = ['verified', 'scheduled_verified', 'acknowledged_unverified', 'unknown', 'not_sent'];
const DELIVERED: IntentState[] = ['verified', 'scheduled_verified', 'acknowledged_unverified'];

function stateLine(intent: IntentRecord, now: number): string {
  if (intent.state === 'prepared') {
    return intent.approvalId
      ? `prepared. approval_id ${intent.approvalId} waits for the owner's decision. Re-read the preview with op=preview and "page":0.`
      : `prepared. Preview pages issued: ${intent.pagesIssued} of ${intent.pages}; continue with op=preview and "page":${intent.pagesIssued}.`;
  }
  if (SETTLED.includes(intent.state)) return describeOutcome(intent.state, intent.result, now);
  return `${INTENT_STATE_TEXT[intent.state]}.`;
}

function intentOutput(operation: SendOp, intent: IntentRecord, lead: string, now: number, extra: string[] = []): ToolOutput {
  const result = intent.result ?? {};
  return {
    accountId: intent.accountId, peerKey: intent.chatKey,
    text: [`${lead} intent ${intent.id} (tg_send v${intent.contract}, kind=${intent.kind}, digest ${intent.digest.slice(0, 12)}): ${stateLine(intent, now)}`, ...extra].join('\n'),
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
    // Without a kind: the index and the reference of the common kind, so one call is enough to write a post.
    const parts = kind ? [kindReference(kind)] : [capabilitiesIndex(), kindReference('text')];
    if (args.chat === undefined) return { text: parts.join('\n'), structuredContent: markers('capabilities') };
    const accountId = ctx.account(args.account);
    const { chat } = await ctx.openChat(args.chat, accountId, 'write');
    const identity = { account: accountId, telegram_user_id: (await ctx.services.runtime.tg.whoami(accountId)).tgUserId };
    const broadcast = chat.kind === 'channel' && chat.meta.broadcast === true;
    parts.push(destinationReference({
      destination: destinationLabel(chat), account: `account ${accountId}, Telegram ID ${identity.telegram_user_id}`,
      // Only a broadcast channel has a posting right the gateway can read in advance.
      canPost: broadcast ? await send.canPost(identity, chat) : null, canVerify: send.canVerify(userId, { account: accountId, chat: chat.peerKey }),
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
    const sent = DELIVERED.includes(prepared.intent.state) || prepared.intent.state === 'unknown';
    return intentOutput('prepare', prepared.intent, 'Nothing new was prepared. This request repeats', ctx.now(), sent
      ? ['To send the same content once more on purpose, add "idempotency_key" with a new value to request_json.'] : []);
  }

  if (args.chat !== undefined || args.content !== undefined) invalid(`op=${args.op} takes request_json with "intent_id" only.`);
  const lookup = parseLookupRequest(args.request_json);
  if (args.op === 'preview') return pageOutput('preview', sendPlans.preview(userId, lookup.intent_id, lookup.page, lookup.digest));
  if (lookup.page !== undefined) invalid('op=status takes no page.');
  const { intent } = await sendPlans.status(userId, lookup.intent_id);
  return intentOutput('status', intent, 'Status of', ctx.now());
}

/** What the step journal proves about one execution, whatever happened to the records around it. */
function journalError(steps: StepRecord[], cause: string): GatewayError | undefined {
  const accepted = steps.find(step => step.state === 'acknowledged' || step.state === 'verified');
  if (accepted) {
    return new GatewayError('UNAVAILABLE', `Telegram accepted the message${accepted.messageId !== null ? ` as ID ${accepted.messageId}` : ''}, but the gateway could not finish recording it (${cause}). `
      + 'Do not send it again. Read its state with tg_confirm action=status.', { outcomeUnknown: true });
  }
  if (steps.some(step => step.state === 'submitting' || step.state === 'unknown')) {
    return new GatewayError('UNAVAILABLE', `The request may have reached Telegram, and the gateway could not record its result (${cause}). Check the chat before preparing this content again.`, { outcomeUnknown: true });
  }
  return undefined;
}

/** `tg_confirm` for the approval of a structured send. The approved plan can be run or declined, never reworded. */
export async function sendApprovalResult(ctx: ToolContext, before: ApprovalRecord, args: { action?: string; text?: string }): Promise<ToolOutput> {
  const { approvals, sendPlans } = ctx.services.writeGate;
  const userId = ctx.principal.userId;
  const now = ctx.now();
  if (args.text !== undefined) invalid('A structured send cannot be reworded at confirmation. Prepare the new content and show its preview.');
  const planned = sendPlans.journal(before.id, userId).intent;
  if (args.action === 'status' || before.state !== 'pending') {
    const { intent } = await sendPlans.status(userId, planned.id);
    return intentOutput('status', intent, args.action === 'status' ? 'Status of' : 'Nothing was done by this call. Recorded outcome of', now);
  }

  let after: ApprovalRecord | undefined;
  let failure: unknown;
  try { after = await approvals.confirm(before.id, userId); } catch (err) { failure = err; }
  // An outcome computed by this very call is the best evidence: it does not depend on what storage kept afterwards.
  const ran = sendPlans.takeOutcome(before.id);
  if (ran) {
    const error = outcomeError(ran.state, ran.result);
    if (error) throw error;
    return intentOutput('status', { ...planned, state: ran.state, result: ran.result }, 'Done:', now);
  }
  let record: { intent: IntentRecord; steps: StepRecord[] } | undefined;
  try { record = sendPlans.journal(before.id, userId); } catch { record = undefined; }
  const cause = failure ? (failure as Error).message : String(after?.result?.message ?? after?.result?.error ?? 'storage error');
  if (record && DELIVERED.includes(record.intent.state)) return intentOutput('status', record.intent, 'Done:', now);
  // A concurrent confirmation owns the execution: report its progress instead of a second run.
  if (!failure && after?.state === 'executing') return intentOutput('status', record?.intent ?? planned, 'In progress:', now);
  const uncertain = record ? journalError(record.steps, cause) : undefined;
  if (uncertain) throw uncertain;
  // Nothing in the journal left the gateway: an expired approval, a refusal before the plan started, or storage that failed first.
  if (failure) throw failure;
  const settled = record ? outcomeError(record.intent.state, record.intent.result) : undefined;
  if (settled) throw settled;
  if (after?.state === 'failed') {
    const result = after.result ?? {};
    throw new GatewayError((typeof result.code === 'string' ? result.code : 'UNAVAILABLE') as GatewayErrorCode, `Nothing was sent: ${cause}`);
  }
  return intentOutput('status', record?.intent ?? planned, 'Recorded state of', now);
}
