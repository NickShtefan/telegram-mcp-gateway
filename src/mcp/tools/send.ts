/**
 * Structured `tg_send`: `op` selects preparation, preview pages, status or the on-demand reference.
 * Every response names the operation, contract version and intent, so a client can tell this
 * contract from a legacy plain-text preparation made by an older gateway.
 */
import { GatewayError, type GatewayErrorCode } from '../../core/errors.js';
import { safeLabel, unquotable } from '../../policy/envelope.js';
import { chatTypeOf } from '../../services/resolve.js';
import { capabilitiesIndex, destinationReference, kindReference } from '../../services/sendCapabilities.js';
import type { AssetView } from '../../services/assets.js';
import { PART_BYTES, UPLOAD_PARTS_PER_MINUTE } from '../../services/sendMedia.js';
import { checkRoute, parseStrictJson, parseAssetRequest, parseCapabilitiesRequest, parseChecklistRequest, parseLookupRequest, parsePrepareRequest, parseQueueCancelRequest, parseSuggestionRequest, SEND_CONTRACT, type PrepareRequest, type SendOp } from '../../services/sendPayload.js';
import { messageLink, parseRef, type ParsedRef } from '../../services/links.js';
import { describeAsset } from '../../transport/upload.js';
import { journaledParts } from '../../services/send.js';
import { cancelAgain, cancellationOf, cancellationState, cancellationView, describeCancellation, type Cancellation, type CancelPlan, type EntryOutcome } from '../../services/sendCancel.js';
import { describeOutcome, INTENT_STATE_TEXT, outcomeError, partIds, type PreviewPage } from '../../services/sendPlan.js';
import type { EntityRecord } from '../../storage/port.js';
import type { IntentRecord, IntentState, StepRecord } from '../../writegate/sendStore.js';
import type { ApprovalRecord } from '../../writegate/store.js';
import { assertNotDirect, type ToolContext, type ToolOutput } from '../tool.js';

export interface SendArgs {
  op: SendOp;
  chat?: string;
  content?: string;
  request_json?: string;
  account?: string;
  /** Also return the fields of the reply as structuredContent, for programs. */
  response_format?: 'structured';
}

function invalid(message: string): never { throw new GatewayError('INVALID_ARGUMENT', message); }

/** Gateway-written destination line: handle or quoted title, chat type and the numeric ID that is actually bound. */
function destinationLabel(chat: EntityRecord): string {
  // A title is written by the chat's owner: it must not be able to close its own quotes and imitate the rest of the line.
  const name = chat.username ? `@${safeLabel(chat.username, 40)}` : `"${unquotable(chat.title, 60) || 'untitled'}"`;
  return `${name} (${chatTypeOf(chat)}, ID ${chat.peerKey})`;
}

/**
 * A chat the request reads besides its destination: resolved afresh and readable by the profile. `refusal` is said of a link to one
 * message. The destination itself, named again, needs no right to read: it is opened for writing already.
 */
async function openReadable(ctx: ToolContext, ref: string, accountId: string, refusal: (messageId: number) => string, destination?: EntityRecord): Promise<EntityRecord> {
  const found = await ctx.findChat(ref, accountId, 'write');
  if (found.chat.peerKey !== destination?.peerKey) ctx.services.scopes.assertAllowed(ctx.principal.userId, accountId, found.chat, 'read');
  assertNotDirect(found.chat);
  // A link to one message would be read as its chat, and the message it names silently dropped.
  if (found.parsed.messageId !== undefined) invalid(refusal(found.parsed.messageId));
  return found.chat;
}

/** The source chat of a forward. */
function openSource(ctx: ToolContext, ref: string, accountId: string): Promise<EntityRecord> {
  return openReadable(ctx, ref, accountId, id => `request_json.forward.from is the source chat, not a message. Give the chat there and message ${id} in "ids".`);
}

/**
 * The comments of a post of the channel in "chat": the channel is read under the read rights of the profile, and the message goes to
 * the copy of the post in the discussion group. The group is checked like any destination when the request is prepared.
 */
async function openThread(ctx: ToolContext, ref: string, accountId: string, post: number): Promise<{ group: EntityRecord; channel: EntityRecord; root: number }> {
  // The group a comment is written to follows from the channel: its handle is looked up afresh, as a destination's is.
  const channel = await openReadable(ctx, ref, accountId, id => `"chat" is the channel whose post is commented, not a link to post ${id}. Give the channel as "chat" and the post as "comment_on".`);
  if (channel.kind !== 'channel' || channel.meta.broadcast !== true) invalid('request_json.comment_on is a post of a channel: "chat" names the channel whose post is commented.');
  const { discussion, rootId } = await ctx.services.comments.root(accountId, channel, post);
  return { group: discussion, channel, root: rootId };
}

/**
 * The direct messages of the channel in "chat": the channel is read afresh under the read rights of the profile, and the message goes
 * to the supergroup that holds them. `true` writes there as a reader. A reader named instead is answered in that reader's thread, as
 * the channel, by an account that manages them; the thread is a conversation with a person and is opened as a private chat is.
 */
async function openDirect(ctx: ToolContext, ref: string, accountId: string, written: true | string | number): Promise<{ monoforum: EntityRecord; channel: EntityRecord; reader?: EntityRecord; label: string; stars?: number }> {
  const channel = await openReadable(ctx, ref, accountId, id => `"chat" is the channel whose direct messages the message goes to, not a link to message ${id}. Give the channel as "chat".`);
  if (channel.kind !== 'channel' || channel.meta.broadcast !== true) invalid('request_json.direct goes to the direct messages of a channel: "chat" names the channel.');
  const facts = await ctx.services.direct.of(accountId, channel, 'write');
  const where = `the direct messages of ${destinationLabel(channel)}`;
  if (written === true) {
    if (facts.manages) {
      invalid(`This account manages ${where}: it answers a reader there, as the channel. Name the reader: {"direct":"@reader"} or the user ID. tg_read_history with "direct":"all" lists the threads of readers.`);
    }
    // A reader pays the channel for each message where it asks for Stars: the plan says how much, within what the request allows.
    return { monoforum: facts.monoforum, channel, label: where, stars: facts.stars };
  }
  if (!facts.manages) throw new GatewayError('WRITE_FORBIDDEN', `This account does not manage ${where}: it writes there as a reader, with {"direct":true}.`);
  const reader = (await ctx.services.resolver.resolve(accountId, String(written), { refreshUsername: true })).chat;
  if (reader.kind !== 'user') invalid('request_json.direct names a reader of the channel: a person, as "@username" or a user ID.');
  // The thread of a reader is a conversation with a person: the profile writes there as it may write to that person.
  ctx.services.scopes.assertAllowed(ctx.principal.userId, accountId, reader, 'write');
  if (!await ctx.services.direct.hasThread(accountId, facts.monoforum, reader)) {
    throw new GatewayError('MESSAGE_NOT_FOUND', `${destinationLabel(reader)} has no thread in ${where}: the channel answers a reader who wrote to it.`);
  }
  return { monoforum: facts.monoforum, channel, reader, label: `the thread of ${destinationLabel(reader)} in ${where}` };
}

/** What the account can do in the direct messages of a channel, or null when it has none. A failed reading leaves the line out. */
async function directFacts(ctx: ToolContext, accountId: string, channel: EntityRecord): Promise<{ open: boolean; stars: number; manages: boolean } | null | undefined> {
  try {
    const facts = await ctx.services.direct.of(accountId, channel, 'read');
    return { open: facts.open, stars: facts.stars, manages: facts.manages };
  } catch (err) {
    // The line is a hint, as the senders are: a reading that fails leaves it out, not the reference.
    return err instanceof GatewayError && err.code === 'NOT_FOUND' ? null : undefined;
  }
}

/** Positive markers of this contract, in structuredContent for a caller that asks for it. The first line of every text names them too. */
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

const SETTLED: IntentState[] = ['verified', 'scheduled_verified', 'acknowledged_unverified', 'partial', 'unknown', 'not_sent', 'cancelled'];
/** States in which Telegram holds at least one message of the plan. */
const DELIVERED: IntentState[] = ['verified', 'scheduled_verified', 'acknowledged_unverified', 'partial'];

function stateLine(intent: IntentRecord, now: number, steps: StepRecord[] = []): string {
  if (intent.state === 'executing') {
    // What is in the chat already is told while the rest still waits for its turn, and what can still be stopped.
    const sent = intent.kind === 'parts' ? journaledParts(steps, true).filter(part => part.state !== 'prepared' && part.state !== 'executing') : [];
    if (sent.length) {
      return `being executed: Telegram accepted ${sent.map(partIds).join('; ')}. tg_confirm action=reject stops the parts that were not sent yet. `
        + 'Read it again with op=status; do not confirm or prepare it again.';
    }
    const progress = steps[0]?.evidence;
    const uploading = typeof progress?.uploaded_parts === 'number' && typeof progress.parts === 'number' && steps[0]!.state === 'planned';
    const left = uploading ? Math.ceil(((progress.parts as number) - (progress.uploaded_parts as number)) / UPLOAD_PARTS_PER_MINUTE) : 0;
    return `being executed${uploading ? `: uploaded ${progress.uploaded_parts} of ${progress.parts} file parts, about ${left} min left; tg_confirm action=reject stops it before the message is sent` : ''}. `
      + 'Read it again with op=status; do not confirm or prepare it again.';
  }
  if (intent.state === 'prepared') {
    return intent.approvalId
      ? `prepared. approval_id ${intent.approvalId} waits for the owner's decision. Re-read the preview with op=preview and "page":0.`
      : `prepared. Preview pages issued: ${intent.pagesIssued} of ${intent.pages}; continue with op=preview and "page":${intent.pagesIssued}.`;
  }
  if (SETTLED.includes(intent.state)) return describeOutcome(intent.state, intent.result, now);
  return `${INTENT_STATE_TEXT[intent.state]}.`;
}

function intentOutput(operation: SendOp, intent: IntentRecord, lead: string, now: number, extra: string[] = [], steps: StepRecord[] = []): ToolOutput {
  const result = intent.result ?? {};
  return {
    accountId: intent.accountId, peerKey: intent.chatKey,
    text: [`${lead} intent ${intent.id} (tg_send v${intent.contract}, kind=${intent.kind}, digest ${intent.digest.slice(0, 12)}): ${stateLine(intent, now, steps)}`, ...extra].join('\n'),
    structuredContent: markers(operation, intent, {
      ...(intent.approvalId ? { approval_id: intent.approvalId } : {}),
      // Once a cancellation was attempted, queue IDs stand only in its record, which says what became of each.
      ...(result.cancellation ? { cancellation: cancellationView(result.cancellation as Cancellation) } : {
        ...(typeof result.message_id === 'number' ? { message_id: result.message_id, namespace: result.namespace } : {}),
        // An album: one ID per item in the order of the plan, null for an item Telegram returned no ID for.
        ...(Array.isArray(result.message_ids) ? { message_ids: result.message_ids } : {}),
        ...(Array.isArray(result.missing_items) ? { missing_items: result.missing_items } : {}),
        // A message Telegram still holds in the queue to publish it itself, and whether it said that it is processing its video; an entry
        // that left the queue without its word (of an album, which items); and per item the queue entry it is or was published from.
        ...(result.processing_pending === true ? { processing_pending: true } : {}),
        ...(result.processing_done === true ? { processing_done: true } : {}),
        ...(result.video_processing_pending === true ? { video_processing_pending: true } : {}),
        ...(Array.isArray(result.gone_items) ? { gone_items: result.gone_items } : {}),
        // Telegram did not return a rich message that waits in the queue, or not whole: the rest was not compared, and nothing differs for that.
        ...(result.rich_unreadable_in_queue === true ? { rich_unreadable_in_queue: true } : {}),
        ...(Array.isArray(result.queue_ids) ? { queue_ids: result.queue_ids } : {}),
      }),
      // A plan of several parts: the state and the IDs of each part in order, and the part that stopped the ones after it.
      ...(Array.isArray(result.parts) ? { parts: result.parts }
        : intent.kind === 'parts' && intent.state === 'executing' && steps.some(step => step.state !== 'planned') ? { parts: journaledParts(steps, true) } : {}),
      ...(result.stopped !== null && typeof result.stopped === 'object' ? { stopped: result.stopped } : {}),
      ...(typeof result.resumed_by === 'string' ? { resumed_by: result.resumed_by } : {}),
      // A draft is no message: the result says it is one, and whether it removed the draft.
      ...(result.draft === true ? { draft: true, ...(result.cleared === true ? { cleared: true } : {}) } : {}),
      ...(typeof result.link === 'string' ? { link: result.link } : {}),
      ...(Array.isArray(result.links) ? { links: result.links } : {}),
      ...(Array.isArray(result.differences) ? { differences: result.differences } : {}),
      ...(typeof result.dice_value === 'number' ? { dice_value: result.dice_value } : {}),
      // A suggested post waits for the other side: its Stars, the time it is to be published, and who pays.
      ...(result.suggestion && typeof result.suggestion === 'object' ? { suggestion: result.suggestion } : {}),
      // Stars the request paid, and Stars a request whose outcome is unknown may have paid.
      ...(result.stars && typeof result.stars === 'object' ? { stars: result.stars } : {}),
      ...(intent.state === 'not_sent' && typeof result.code === 'string' ? { code: result.code } : {}),
      ...(intent.state === 'not_sent' && typeof result.retry_after === 'number' ? { retry_after: result.retry_after } : {}),
    }),
  };
}

/** One line about a staged file: what it is, how far it is and how long the gateway keeps it. */
function assetLine(view: AssetView): string {
  const facts = describeAsset(view);
  const { record } = view;
  const shape = [facts.type, facts.width !== undefined ? `${facts.width}x${facts.height}` : '', facts.duration !== undefined ? `${facts.duration} s` : ''].filter(Boolean).join(' ');
  return `Asset ${record.id}: ${view.lifecycle}${view.holders.length ? `, held by ${view.holders.join(', ')}` : ''}. ${JSON.stringify(record.filename)}, `
    + `${record.state === 'uploading' ? `${record.received} of ` : ''}${record.bytes} bytes${shape ? `, ${shape}` : ''}, SHA-256 ${record.sha256.slice(0, 16)}, `
    + `kept until ${new Date(record.expiresAt).toISOString().slice(0, 16).replace('T', ' ')} UTC${view.holders.length ? ' or as long as a plan holds it' : ''}.`;
}

/**
 * A reply as its text alone. Some clients give the model only structuredContent when a result carries it, others the text and
 * structuredContent both: without it, every model reads the preview, once.
 */
function textOnly(output: ToolOutput): ToolOutput {
  const { structuredContent: _fields, ...text } = output;
  return text;
}

/**
 * request_json with the settings a call passed as arguments of their own: a setting is read as the key of the same name. One given
 * both ways is refused, so the request shown is the one that was meant.
 */
/** `defaults` apply to a request that has none of those keys and for which `applies` holds. */
export function withSettings(json: string | undefined, settings: Record<string, unknown>, defaults: Record<string, unknown> = {},
  applies: (request: Record<string, unknown>) => boolean = () => true): string | undefined {
  const given = Object.entries(settings).filter(([, value]) => value !== undefined);
  if (given.length === 0 && Object.keys(defaults).length === 0) return json;
  const parsed = json === undefined || json.trim() === '' ? {} : parseStrictJson(json);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) invalid('request_json must be a JSON object.');
  const request = parsed as Record<string, unknown>;
  for (const [key, value] of given) {
    if (request[key] !== undefined) invalid(`"${key}" is given both as an argument and in request_json. Pass it once.`);
    request[key] = value;
  }
  if (applies(request)) for (const [key, value] of Object.entries(defaults)) if (request[key] === undefined) request[key] = value;
  return JSON.stringify(request);
}

/** The message a reference names, when it is a t.me link to one message; null for a chat, a title or anything else. */
function messageOf(ref: string): (ParsedRef & { messageId: number }) | null {
  let parsed: ParsedRef;
  try { parsed = parseRef(ref); } catch { return null; }
  return parsed.messageId === undefined ? null : parsed as ParsedRef & { messageId: number };
}

/**
 * Whether "chat" names the chat of a link as the link does: the same handle, written as one, or the same ID. A bare word may also be
 * the title of a chat of the account, so it is looked up as any "chat" is.
 */
function sameChat(chat: string, link: ParsedRef): boolean {
  let named: ParsedRef;
  try { named = parseRef(chat); } catch { return false; }
  if (named.messageId !== undefined) return false;
  if (named.chat.type === 'username' && link.chat.type === 'username') {
    return !/^\w+$/.test(chat.trim()) && named.chat.username.toLowerCase() === link.chat.username.toLowerCase();
  }
  return named.chat.type === 'peer' && link.chat.type === 'peer' && named.chat.peerKey === link.chat.peerKey;
}

/**
 * Where a t.me link to the answered message leads, with "chat" the destination as written, if it was. A link to a post of a channel
 * comments under the post, unless "chat" names that channel, and one to a comment answers that comment in the comments; a link to a
 * message of the chat answers it there. With "chat" naming another chat, the message goes there and answers the message of the link, as {"chat","id"} does.
 */
async function followLink(ctx: ToolContext, accountId: string, request: PrepareRequest, chat: string | undefined): Promise<{ request: PrepareRequest; chat: string }> {
  const { reply_link: link, ...rest } = request;
  const parsed = messageOf(link!)!;
  // parseRef gives a message ID only for a link with a handle or a chat ID, never for an invite.
  const ref = parsed.chat.type === 'username' ? `@${parsed.chat.username}` : parsed.chat.type === 'peer' ? parsed.chat.peerKey : invalid('request_json.reply_to is a link to a chat.');
  const of = (await ctx.findChat(ref, accountId, 'write')).chat;
  // The chat named as "chat" is often the chat of the link itself: it is looked up once.
  const destination = chat === undefined || sameChat(chat, parsed) ? of : (await ctx.findChat(chat, accountId, 'write')).chat;
  // A post of a channel is answered in its comments, unless "chat" names that channel itself: then the post is answered in the
  // channel, as its ID would be.
  const broadcast = of.kind === 'channel' && of.meta.broadcast === true;
  const inChannel = broadcast && chat !== undefined && destination.peerKey === of.peerKey && parsed.commentId === undefined;
  // The rights of the profile on the chat of the link come before anything the link says of it: a chat it may not use stays unnamed.
  // A message of the destination is answered there, under the right to write to it; a post or a message elsewhere is read.
  const there = destination.peerKey === of.peerKey && parsed.commentId === undefined && (!broadcast || inChannel);
  ctx.services.scopes.assertAllowed(ctx.principal.userId, accountId, of, there ? 'write' : 'read');
  let routed: PrepareRequest;
  if (destination.peerKey !== of.peerKey) {
    if (parsed.commentId !== undefined) {
      invalid(`request_json.reply_to is comment ${parsed.commentId} under post ${parsed.messageId} of ${destinationLabel(of)}: the reply goes to the comments of that post. Leave "chat" out, or name that channel.`);
    }
    routed = { ...rest, reply_to: parsed.messageId, reply_chat: of.peerKey };
  } else if (parsed.commentId !== undefined) {
    routed = { ...rest, comment_on: parsed.messageId, reply_to: parsed.commentId };
  } else if (broadcast && !inChannel) {
    routed = { ...rest, comment_on: parsed.messageId };
  } else {
    // The topic of a link counts in a forum; elsewhere a thread of replies is no place a message is sent to.
    const topic = of.meta.forum === true ? parsed.topicId : undefined;
    if (topic !== undefined && rest.topic !== undefined && rest.topic !== topic) {
      invalid(`request_json.reply_to is a message of topic ${topic}, and "topic" names topic ${rest.topic}. Give one of them.`);
    }
    routed = { ...rest, reply_to: parsed.messageId, ...(topic !== undefined ? { topic } : {}) };
  }
  checkRoute(routed);
  return { request: routed, chat: destination.peerKey };
}

export async function structuredSend(ctx: ToolContext, args: SendArgs): Promise<ToolOutput> {
  const output = await sendReply(ctx, args);
  const structured = args.response_format === 'structured';
  // tg_confirm answers an approval in the form of the last call that showed it: its caller is the one about to confirm.
  const approval = output.structuredContent?.approval_id;
  if (typeof approval === 'string') ctx.services.writeGate.approvals.answerIn(approval, ctx.principal.userId, structured);
  return structured ? output : textOnly(output);
}

async function sendReply(ctx: ToolContext, args: SendArgs): Promise<ToolOutput> {
  const { sendPlans, send, write, assets } = ctx.services.writeGate;
  const userId = ctx.principal.userId;

  if (args.op === 'upload_status' || args.op === 'upload_abort') {
    if (args.chat !== undefined || args.content !== undefined) invalid(`op=${args.op} takes request_json only.`);
    // Staging is local to the gateway: none of these operations contacts Telegram.
    const { asset_id } = parseAssetRequest(args.request_json);
    if (asset_id === undefined) {
      if (args.op === 'upload_abort') invalid('op=upload_abort needs request_json {"asset_id":"as_..."}. op=upload_status without it lists the staged files.');
      const { assets: views, bytes, quotaBytes } = assets.list(userId);
      return { count: views.length, structuredContent: { operation: args.op, contract_version: SEND_CONTRACT, bytes, quota_bytes: quotaBytes, assets: views.map(describeAsset) },
        text: [`Staged files of this profile: ${views.length}, ${bytes} of ${quotaBytes} bytes used.`, ...views.map(assetLine)].join('\n') };
    }
    const view = args.op === 'upload_abort' ? await assets.abort(userId, asset_id) : assets.status(userId, asset_id);
    return { accountId: view.record.accountId, structuredContent: { operation: args.op, contract_version: SEND_CONTRACT, ...describeAsset(view), ...(args.op === 'upload_abort' ? { state: 'removed' } : {}) },
      text: args.op === 'upload_abort' ? `Asset ${asset_id} was removed from the gateway staging. The source file and Telegram are untouched.` : assetLine(view) };
  }

  if (args.op === 'capabilities') {
    if (args.content !== undefined) invalid('op=capabilities takes no content.');
    const asked = parseCapabilitiesRequest(args.request_json).kind;
    // A paid post is photos or videos with a price: its reference and the facts of the chat are those of kind=media.
    const kind = asked === 'paid' || asked === 'price_stars' ? 'media' : asked;
    // The JSON blocks and the HTML of a rich message are a rich message too: with a chat they carry its limits.
    const rich = kind === 'rich' || kind === 'rich_json' || kind === 'rich_html';
    // Without a kind: the index, with a call of each kind; the reference of one kind holds the rest of its keys.
    const parts = [asked ? kindReference(asked, sendPlans.partsMax, sendPlans.urlFiles) : capabilitiesIndex(sendPlans.urlFiles)];
    if (args.chat === undefined) return { text: parts.join('\n'), structuredContent: markers('capabilities') };
    const accountId = ctx.account(args.account);
    const { chat } = await ctx.openChat(args.chat, accountId, 'write');
    const identity = { account: accountId, telegram_user_id: (await ctx.services.runtime.tg.whoami(accountId)).tgUserId };
    const broadcast = chat.kind === 'channel' && chat.meta.broadcast === true;
    // A poll takes a description and files, so it has the caption and upload limits too. When Telegram's configuration holds no usable
    // caption limit, a poll without either still works: its other facts are stated and this one is left out.
    const limits = kind === 'media' || kind === 'album' || kind === 'parts' ? await write.mediaLimits(accountId, identity.telegram_user_id)
      : kind === 'poll' ? await write.mediaLimits(accountId, identity.telegram_user_id).catch(err => { if (err instanceof GatewayError && err.code === 'UNAVAILABLE') return null; throw err; }) : null;
    // One reading of the account configuration serves both kinds of limit.
    const special = kind === 'poll' || kind === 'checklist' || kind === 'dice' ? await write.specialLimits(accountId, identity.telegram_user_id, limits?.app) : null;
    const rights = special && kind === 'poll' ? await send.pollRights(identity, chat) : null;
    parts.push(destinationReference({
      destination: destinationLabel(chat), account: `account ${accountId}, Telegram ID ${identity.telegram_user_id}`,
      // Only a broadcast channel has a posting right the gateway can read in advance.
      canPost: broadcast ? await send.canPost(identity, chat) : null, broadcast, canVerify: send.canVerify(userId, { account: accountId, chat: chat.peerKey }),
      ...(limits ? { media: { caption: limits.caption, uploadBytes: limits.parts * PART_BYTES, premium: limits.premium,
        stagingFileBytes: assets.policy.fileMaxBytes, stagingQuotaBytes: assets.policy.quotaBytes },
      // A part can be a text as well as a file with a caption.
      ...(kind === 'parts' ? { textLimit: await send.textLimit(identity) } : {}) }
        : kind === 'poll' || kind === 'checklist' || kind === 'contact' || kind === 'location' || kind === 'dice' || kind === 'story' || kind === 'forward' || rich ? {} : { textLimit: await send.textLimit(identity) }),
      ...(special && kind === 'poll' ? { poll: { answers: special.pollAnswers, closeSeconds: special.pollClosePeriod, countries: special.pollCountries,
        allowed: rights?.allowed ?? null, forbiddenFiles: rights?.forbidden ?? [] } } : {}),
      ...(special && kind === 'checklist' ? { checklist: { items: special.checklistItems, title: special.checklistTitle, item: special.checklistItem,
        premium: await send.accountPremium(identity), channel: broadcast } } : {}),
      ...(special && kind === 'dice' ? { dice: special.dice } : {}),
      ...(rich ? { rich: { limits: await send.richLimits(identity), premium: await send.accountPremium(identity) } } : {}),
      minLeadSeconds: kind === 'parts' || kind === 'draft' ? null : send.minLeadSeconds, newDialogsLeft: write.newDialogsLeft(accountId, chat),
      // A draft has no sender of its own: it waits in the input field of the account.
      // The senders are a hint: a group that does not answer for them leaves the line out, not the reference.
      // Only senders this profile may write as are offered.
      ...(kind === 'draft' ? {} : { sendAs: send.openSenders(userId, identity, await send.sendAsOptions(identity, chat).catch(() => []))
        .map(option => send.senderLabel(accountId, option.peerKey, chat.peerKey, option.premium)) }),
      // The direct messages of a channel, for the references that take them.
      ...(broadcast && (kind === undefined || kind === 'text' || kind === 'routes') ? { direct: await directFacts(ctx, accountId, chat) } : {}),
      // Whether the channel takes paid posts is a hint, as the senders are: a reading that fails leaves the line out.
      ...(broadcast && (kind === 'media' || kind === 'album') ? { paid: { allowed: await send.paidPosts(identity, chat).catch(() => null),
        max: limits ? await write.paidPostMax(accountId, identity.telegram_user_id, limits.app).catch(() => null) : null } } : {}),
      // The price is read where the record of the chat says messages cost Stars; it is a hint, as the senders are: a reading that fails
      // leaves the price out, not the reference. A draft is never paid for.
      ...(kind === 'draft' ? {} : { spending: { price: Number(chat.meta.stars ?? 0) > 0 ? await send.messagePrice(userId, { ...identity, chat: chat.peerKey }, chat).catch(() => null) : null,
        dayMax: sendPlans.starsDayMax, usedToday: (({ settled, reserved }) => settled + reserved)(sendPlans.starsToday(accountId)) } }),
    }));
    return { accountId, peerKey: chat.peerKey, text: parts.join('\n'), structuredContent: markers('capabilities') };
  }

  if (args.op === 'prepare') {
    // A link to one message given as the chat is the message the new one answers, as a link in reply_to is.
    const named = args.chat === undefined ? undefined : messageOf(args.chat);
    // Refuse a malformed request before any Telegram call.
    let request = parsePrepareRequest(args.request_json, named ? { link: args.chat!, messageId: named.messageId } : undefined);
    let target = named ? undefined : args.chat;
    if (target === undefined && request.reply_link === undefined) invalid('op=prepare needs "chat": the destination, or a t.me link to the message it answers.');
    const accountId = ctx.account(args.account);
    if (request.reply_link !== undefined) ({ request, chat: target } = await followLink(ctx, accountId, request, target));
    const destination = target!;
    // A comment goes to the discussion group of the channel: the group is the destination, found from the post before anything else.
    const thread = request.comment_on !== undefined ? await openThread(ctx, destination, accountId, request.comment_on) : undefined;
    // So do the direct messages of a channel: the supergroup that holds them is the destination.
    const direct = request.direct !== undefined ? await openDirect(ctx, destination, accountId, request.direct) : undefined;
    const chat = thread?.group ?? direct?.monoforum ?? (await ctx.openChat(destination, accountId, 'write')).chat;
    // The source of a forward is opened under the read rights of the profile, like any chat it reads.
    // Its handle is looked up afresh, as the destination's is: a name that moved to another chat must not point at the former one.
    const source = request.kind === 'forward' ? await openSource(ctx, String(request.forward!.from), accountId)
      // So is the poster of a story the message shows.
      : request.kind === 'story' ? await openReadable(ctx, String(request.story!.from), accountId,
        id => `request_json.story.from is the person or channel that posted the story, not a link to message ${id}. Give the poster there and the story ID as "id".`)
        : undefined;
    // So is the chat of a message elsewhere that the reply answers. Named as the destination itself, it is an ordinary reply.
    const other = request.reply_chat === undefined ? undefined
      : await openReadable(ctx, String(request.reply_chat), accountId, id => `request_json.reply_to.chat is the chat of the answered message, not a link to it. Give the chat there and ${id} as "id".`, chat);
    const replyChat = other && other.peerKey !== chat.peerKey ? other : undefined;
    const prepared = await sendPlans.prepare({ userId, accountId, chat, destination: direct?.label ?? destinationLabel(chat), content: args.content, request,
      ...(source ? { source: { chat: source, describe: destinationLabel } } : {}),
      ...(replyChat ? { replyChat: { chat: replyChat, label: destinationLabel(replyChat) } } : {}),
      ...(thread ? { thread: { channel: thread.channel, post: request.comment_on!, root: thread.root, label: destinationLabel(thread.channel) } } : {}),
      ...(direct ? { direct: { channel: direct.channel, ...(direct.reader ? { reader: direct.reader } : {}), ...(direct.stars !== undefined ? { stars: direct.stars } : {}) } } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}) });
    if (prepared.fresh) return pageOutput('prepare', prepared.page);
    const sent = DELIVERED.includes(prepared.intent.state) || prepared.intent.state === 'unknown';
    return intentOutput('prepare', prepared.intent, 'Nothing new was prepared. This request repeats', ctx.now(), sent
      ? ['To send the same content once more on purpose, add "idempotency_key" with a new value to request_json.'] : []);
  }

  if (args.op === 'checklist') {
    if (!args.chat) invalid('op=checklist needs "chat": the link of the checklist message, or its chat and request_json "message", for example {"message":211,"done":[1]}.');
    if (args.content !== undefined) invalid('op=checklist takes no content: new items stand in request_json "add", a new title in "title".');
    const request = parseChecklistRequest(args.request_json);
    const accountId = ctx.account(args.account);
    const { chat, parsed } = await ctx.openChat(args.chat, accountId, 'write');
    // A link names the message of the checklist, as the links that reads print do; a comment link names a message of another chat.
    if (parsed.commentId !== undefined || parsed.topicId !== undefined && parsed.messageId === undefined) {
      invalid('"chat" is the link of the checklist message itself, or its chat with request_json "message". A comment under a post stands in the discussion group: give that group and the ID of the message there.');
    }
    if (parsed.messageId !== undefined && request.message !== undefined && request.message !== parsed.messageId) {
      invalid(`"chat" links to message ${parsed.messageId}, and request_json "message" is ${request.message}: pass one.`);
    }
    const message = request.message ?? parsed.messageId;
    if (message === undefined) invalid('op=checklist needs the message: "chat" as its t.me link, or request_json "message", for example {"message":211,"done":[1]}.');
    if (chat.kind === 'channel' && chat.meta.broadcast === true) {
      invalid('A channel holds no checklist. A checklist under a post stands in the discussion group of the channel: give that group as "chat" and the ID of the message there.');
    }
    const telegramUserId = (await ctx.services.runtime.tg.whoami(accountId)).tgUserId;
    const link = messageLink({ username: chat.username, peerKey: chat.peerKey, messageId: message });
    const prepared = await ctx.services.writeGate.checklists.prepare(userId, { accountId, telegramUserId, chat, request: { ...request, message },
      where: link ?? `message ${message}`, destination: destinationLabel(chat) });
    return { accountId, peerKey: chat.peerKey, text: prepared.text,
      structuredContent: markers('checklist', undefined, { message_id: message, approval_id: prepared.approval.id, expires_at: Math.floor(prepared.approval.expiresAt / 1000) }) };
  }

  if (args.op === 'suggestion') {
    // A post suggested in the direct messages of the channel in "chat": approved or declined by the side that did not suggest it.
    const usage = 'op=suggestion needs "chat", the channel, and request_json with the suggestion and the answer, for example {"message":7000,"answer":"approve"}.';
    if (!args.chat) invalid(usage);
    if (args.content !== undefined) invalid('op=suggestion takes no content: a comment of a decline stands in request_json "comment".');
    const request = parseSuggestionRequest(args.request_json);
    if (request.message === undefined) invalid(usage);
    const accountId = ctx.account(args.account);
    const channel = await openReadable(ctx, args.chat, accountId, id => `"chat" is the channel whose direct messages hold the suggestion. Give the channel as "chat" and ${id} as request_json "message", if that is the suggestion.`);
    if (channel.kind !== 'channel' || channel.meta.broadcast !== true) invalid('A post is suggested in the direct messages of a channel: "chat" names the channel.');
    const facts = await ctx.services.direct.of(accountId, channel, 'write');
    const telegramUserId = (await ctx.services.runtime.tg.whoami(accountId)).tgUserId;
    const describe = (peerKey: string): string => {
      const known = ctx.services.runtime.storage.entities.get(accountId, peerKey);
      return known ? destinationLabel(known) : peerKey;
    };
    const prepared = await ctx.services.writeGate.suggestions.prepare(userId, { accountId, telegramUserId, channel, chat: facts.monoforum, manages: facts.manages,
      where: `${request.message} in the direct messages of ${destinationLabel(channel)}`, request: { ...request, message: request.message }, describe });
    return { accountId, peerKey: facts.monoforum.peerKey, text: prepared.text,
      structuredContent: markers('suggestion', undefined, { message_id: request.message, approval_id: prepared.approval.id, expires_at: Math.floor(prepared.approval.expiresAt / 1000) }) };
  }

  if (args.op === 'cancel_scheduled' && args.chat !== undefined) {
    // Entries of the schedule queue named by their queue IDs, whoever scheduled them.
    if (args.content !== undefined) invalid('op=cancel_scheduled takes no content: the queue IDs stand in request_json "entries".');
    const request = parseQueueCancelRequest(args.request_json);
    const accountId = ctx.account(args.account);
    const { chat, parsed } = await ctx.openChat(args.chat, accountId, 'write');
    if (parsed.messageId !== undefined) invalid(`"chat" is the chat of the schedule queue, not a link to message ${parsed.messageId}. Name the queue entries in request_json "entries".`);
    const telegramUserId = (await ctx.services.runtime.tg.whoami(accountId)).tgUserId;
    const named = await ctx.services.writeGate.sendCancel.prepareEntries(userId, { accountId, telegramUserId, chatKey: chat.peerKey }, request.entries, request.page ?? 0, destinationLabel);
    if ('follow' in named) {
      // Entries a request of this account scheduled are cancelled through that request, which keeps its record.
      const byRequest = await ctx.services.writeGate.sendCancel.prepare(userId, named.follow, 0, destinationLabel, accountId);
      const asked = [...new Set(request.entries)];
      const more = byRequest.entries.filter(id => !asked.includes(id));
      const note = `Queue ${asked.length === 1 ? `entry ${asked[0]} was` : `entries ${asked.join(', ')} were`} scheduled through this gateway by intent ${named.follow}: `
        + `the cancellation goes through that request, which keeps its record${more.length ? `, and takes its other ${more.length === 1 ? 'entry' : 'entries'} ${more.join(', ')} too` : ''}.`;
      const [first, ...rest] = byRequest.text.split('\n');
      return { accountId: byRequest.intent.accountId, peerKey: byRequest.intent.chatKey, text: [first, note, ...rest].join('\n'),
        structuredContent: markers('cancel_scheduled', byRequest.intent, { entries: byRequest.entries, page: byRequest.page, pages: byRequest.pages, all_pages_issued: byRequest.approval !== null,
          ...(byRequest.approval ? { approval_id: byRequest.approval.id, expires_at: Math.floor(byRequest.approval.expiresAt / 1000) } : {}) }) };
    }
    const { approval, entries, page, pages } = named;
    return { accountId, peerKey: chat.peerKey, text: named.text,
      structuredContent: markers('cancel_scheduled', undefined, { chat: chat.peerKey, entries, page, pages, all_pages_issued: approval !== null,
        ...(approval ? { approval_id: approval.id, expires_at: Math.floor(approval.expiresAt / 1000) } : {}) }) };
  }
  if (args.chat !== undefined || args.content !== undefined) {
    invalid(args.op === 'cancel_scheduled' ? 'op=cancel_scheduled takes request_json with "intent_id", or "chat" with request_json {"entries":[12]} (queue IDs).'
      : `op=${args.op} takes request_json with "intent_id" only.`);
  }
  if (args.op === 'cancel_scheduled' && typeof args.request_json === 'string' && /"entries"\s*:/.test(args.request_json)) {
    invalid('request_json "entries" goes with "chat", the chat of the schedule queue: op=cancel_scheduled, "chat" and request_json {"entries":[12]}.');
  }
  const written = parseLookupRequest(args.request_json);
  // The approval of a preview names its intent as well.
  const lookup = { ...written, intent_id: written.intent_id ?? sendPlans.journal(written.approval_id!, userId).intent.id };
  if (args.op === 'cancel_scheduled') {
    if (lookup.digest !== undefined) invalid('op=cancel_scheduled takes "intent_id", and "page" for the pages after the first.');
    const shown = await ctx.services.writeGate.sendCancel.prepare(userId, lookup.intent_id, lookup.page ?? 0, destinationLabel, args.account === undefined ? undefined : ctx.account(args.account));
    const { intent, approval, entries, page, pages } = shown;
    return { accountId: intent.accountId, peerKey: intent.chatKey, text: shown.text,
      structuredContent: markers('cancel_scheduled', intent, { entries, page, pages, all_pages_issued: approval !== null,
        ...(approval ? { approval_id: approval.id, expires_at: Math.floor(approval.expiresAt / 1000) } : {}) }) };
  }
  if (args.op === 'resume') {
    if (lookup.page !== undefined || lookup.digest !== undefined) invalid('op=resume takes "intent_id" only. The pages of its preview are read with op=preview and the intent_id it returns.');
    const resumed = await sendPlans.resume(userId, lookup.intent_id, destinationLabel, args.account === undefined ? undefined : ctx.account(args.account));
    return resumed.fresh ? pageOutput('resume', resumed.page)
      : intentOutput('resume', resumed.intent, `Nothing new was prepared. The rest of intent ${lookup.intent_id} was taken over by`, ctx.now(), [], resumed.steps);
  }
  if (args.op === 'preview') return pageOutput('preview', sendPlans.preview(userId, lookup.intent_id, lookup.page, lookup.digest));
  if (lookup.page !== undefined) invalid('op=status takes no page.');
  const { intent, steps } = await sendPlans.status(userId, lookup.intent_id);
  return intentOutput('status', intent, 'Status of', ctx.now(), [], steps);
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
/** tg_confirm of a send answers as the call that issued its approval asked to be answered. */
export async function sendApprovalResult(ctx: ToolContext, before: ApprovalRecord, args: { action?: string; text?: string }): Promise<ToolOutput> {
  const output = await sendApprovalReply(ctx, before, args);
  return before.payload.structured === true ? output : textOnly(output);
}

async function sendApprovalReply(ctx: ToolContext, before: ApprovalRecord, args: { action?: string; text?: string }): Promise<ToolOutput> {
  const { approvals, sendPlans } = ctx.services.writeGate;
  const userId = ctx.principal.userId;
  const now = ctx.now();
  if (args.text !== undefined) invalid('A structured send cannot be reworded at confirmation. Prepare the new content and show its preview.');
  const planned = sendPlans.journal(before.id, userId).intent;
  if (args.action === 'reject' && before.state !== 'pending' && sendPlans.cancel(before.id, userId)) {
    // The file is still being uploaded, or parts still wait for their turn: the executor stops before the next send request.
    const { steps } = sendPlans.journal(before.id, userId);
    const started = planned.kind === 'parts' && steps.some(step => step.state !== 'planned');
    return intentOutput('status', planned, 'Stopping', now, [started
      ? 'The parts that were not sent yet are being stopped, unless one left at this very moment. What was sent stays in the chat. Read the result with op=status.'
      : 'The upload is being stopped and no message is sent, unless the send request left at this very moment. Read the result with op=status.'], steps);
  }
  if (args.action === 'status' || before.state !== 'pending') {
    const { intent, steps } = await sendPlans.status(userId, planned.id);
    return intentOutput('status', intent, args.action === 'status' ? 'Status of' : 'Nothing was done by this call. Recorded outcome of', now, [], steps);
  }

  let after: ApprovalRecord | undefined;
  let failure: unknown;
  // A large file takes longer to upload than a tool call may last: the confirmed plan keeps running and this call reports progress.
  const running = approvals.confirm(before.id, userId).then(record => { after = record; }, err => { failure = err; });
  let timer: NodeJS.Timeout | undefined;
  const finished = await Promise.race([running.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), sendPlans.confirmWaitMs); })]);
  clearTimeout(timer);
  if (!finished) {
    const current = sendPlans.journal(before.id, userId);
    return intentOutput('status', current.intent, 'Confirmed and still running:', now, [], current.steps);
  }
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
  // Storage failed after Telegram accepted a later part: what the execution itself still knew, such as its ID, is passed on.
  if (record && DELIVERED.includes(record.intent.state)) return intentOutput('status', record.intent, 'Done:', now, after?.result?.outcome_unknown === true ? [cause] : []);
  // A concurrent confirmation owns the execution: report its progress instead of a second run.
  if (!failure && after?.state === 'executing') return intentOutput('status', record?.intent ?? planned, 'In progress:', now, [], record?.steps ?? []);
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

/** `tg_confirm` for the approval of a cancellation: approve it, or read what became of it. */
/** tg_confirm of a cancellation answers as the call that issued its approval asked to be answered. */
export async function cancelApprovalResult(ctx: ToolContext, before: ApprovalRecord, args: { action?: string; text?: string }): Promise<ToolOutput> {
  const output = await cancelApprovalReply(ctx, before, args);
  return before.payload.structured === true ? output : textOnly(output);
}

async function cancelApprovalReply(ctx: ToolContext, before: ApprovalRecord, args: { action?: string; text?: string }): Promise<ToolOutput> {
  const { approvals, sendCancel, sendPlans } = ctx.services.writeGate;
  const userId = ctx.principal.userId;
  if (args.text !== undefined) invalid('A cancellation has no text to replace. Confirm it as it was shown, or reject it.');
  const plan = before.payload as unknown as CancelPlan;
  if (plan.intentId === undefined) return entriesApprovalReply(ctx, before, args, plan);
  const intentId = plan.intentId;
  /** The approval in a word, and the record of the request, which holds what is known of every entry. */
  const recorded = async (lead: string, approval: ApprovalRecord): Promise<ToolOutput> => {
    let intent: IntentRecord | undefined;
    // The record is replaced when the same message was scheduled again after its cancellation.
    try { ({ intent } = await sendPlans.status(userId, intentId)); } catch (err) { if (!(err instanceof GatewayError && err.code === 'NOT_FOUND')) throw err; }
    const record = intent?.result?.cancellation as Cancellation | undefined;
    const said = (approval.result?.outcomes as Cancellation['entries'] | undefined) ?? null;
    const what = record ? describeCancellation(record) : said ? describeCancellation(cancellationOf(plan, said))
      : approval.state === 'executing' ? 'It is being executed. Read it again in a moment; do not confirm it again.'
        : approval.state === 'pending' ? 'It waits for the decision of the owner.'
          : approval.state === 'failed' ? `It cancelled nothing: ${String(approval.result?.message ?? approval.result?.error ?? 'it failed')}` : 'Nothing was cancelled.';
    return { accountId: before.accountId, peerKey: plan.chatKey, text: `${lead} cancellation ${approval.id} of intent ${intentId} (tg_send v${SEND_CONTRACT}, approval ${approval.state}): ${what}`,
      structuredContent: markers('cancel_scheduled', intent, { intent_id: intentId, approval_id: approval.id, approval_state: approval.state,
        ...(record ?? said ? { cancellation: cancellationView(record ?? cancellationOf(plan, said!)) } : {}) }) };
  };
  if (args.action === 'status') return recorded('Status of', approvals.readStatus(before.id, userId));
  if (before.state !== 'pending') return recorded('Nothing was done by this call. Recorded outcome of', before);
  const after = await approvals.confirm(before.id, userId);
  // What the execution of this call learned is the best evidence: it does not depend on what storage kept afterwards.
  const outcomes = sendCancel.takeOutcome(before.id);
  if (outcomes) {
    const all = outcomes.every(item => item.outcome === 'cancelled');
    let intent: IntentRecord | undefined;
    try { intent = sendPlans.own(intentId, userId); } catch { /* Told from what is known here. */ }
    // The record of the request also covers its other entries. Should it lack what this call learned, that is added here.
    const of = cancellationOf(plan, outcomes, intent?.result?.cancellation as Cancellation | undefined);
    return { accountId: before.accountId, peerKey: plan.chatKey,
      text: `${all ? 'Done' : 'Confirmed, with another outcome'}: cancellation ${before.id} of intent ${intentId} (tg_send v${SEND_CONTRACT}, ${cancellationState(of)}): ${describeCancellation(of)}`,
      structuredContent: markers('cancel_scheduled', intent, { intent_id: intentId, approval_id: before.id, state: cancellationState(of), cancellation: cancellationView(of) }) };
  }
  if (after.state === 'failed') {
    const result = after.result ?? {};
    throw new GatewayError((typeof result.code === 'string' ? result.code : 'UNAVAILABLE') as GatewayErrorCode, String(result.message ?? result.error ?? 'The cancellation failed. Call op=cancel_scheduled again to see what is left.'), {
      retryAfter: typeof result.retry_after === 'number' ? result.retry_after : undefined, outcomeUnknown: result.outcome_unknown === true });
  }
  return recorded('State of', after);
}

/** tg_confirm of a cancellation of entries named by their queue IDs: the approval holds what became of them. */
async function entriesApprovalReply(ctx: ToolContext, before: ApprovalRecord, args: { action?: string }, plan: CancelPlan): Promise<ToolOutput> {
  const { approvals, sendCancel } = ctx.services.writeGate;
  const userId = ctx.principal.userId;
  const ids = plan.entries.map(entry => entry.id);
  if (args.action === 'status' || before.state !== 'pending') {
    // What became of the entries is read only while the profile may still read the chat.
    const chat = ctx.services.runtime.storage.entities.get(plan.accountId, plan.chatKey);
    if (!chat) throw new GatewayError('CHAT_NOT_FOUND', 'The chat of this cancellation is no longer available.');
    ctx.services.scopes.assertAllowed(userId, plan.accountId, chat, 'read');
  }
  const named = `queue ${ids.length === 1 ? 'entry' : 'entries'} ${ids.join(', ')}`;
  const again = `${cancelAgain(plan)}: it reads the queue and shows what still waits.`;
  const reply = (lead: string, approval: ApprovalRecord, outcomes?: EntryOutcome[]): ToolOutput => {
    const said = outcomes ?? (approval.result?.outcomes as EntryOutcome[] | undefined);
    const result = approval.result ?? {};
    const error = String(result.message ?? result.error ?? 'it failed');
    const what = said ? describeCancellation(cancellationOf(plan, said), cancelAgain(plan))
      : approval.state === 'executing' ? 'It is being executed. Read it again in a moment; do not confirm it again.'
        : approval.state === 'pending' ? 'It waits for the decision of the owner.'
          : approval.state === 'failed' && result.outcome_unknown === true
            ? (error.startsWith('It is not known') ? error : `It is not known whether ${named} ${ids.length === 1 ? 'was' : 'were'} cancelled: ${error} ${again}`)
            : approval.state === 'failed' ? `It cancelled nothing: ${error}` : 'Nothing was cancelled.';
    const of = said ? cancellationOf(plan, said) : undefined;
    return { accountId: before.accountId, peerKey: plan.chatKey, text: `${lead} cancellation ${approval.id} of ${named} (tg_send v${SEND_CONTRACT}, approval ${approval.state}): ${what}`,
      structuredContent: markers('cancel_scheduled', undefined, { chat: plan.chatKey, entries: ids, approval_id: approval.id, approval_state: approval.state,
        ...(of ? { state: cancellationState(of), cancellation: cancellationView(of) } : {}) }) };
  };
  if (args.action === 'status') return reply('Status of', approvals.readStatus(before.id, userId));
  if (before.state !== 'pending') return reply('Nothing was done by this call. Recorded outcome of', before);
  const after = await approvals.confirm(before.id, userId);
  // What the execution of this call learned is the best evidence: it does not depend on what storage kept afterwards.
  const outcomes = sendCancel.takeOutcome(before.id);
  if (outcomes) return reply(outcomes.every(item => item.outcome === 'cancelled') ? 'Done:' : 'Confirmed, with another outcome:', after, outcomes);
  if (after.state === 'failed') {
    const result = after.result ?? {};
    throw new GatewayError((typeof result.code === 'string' ? result.code : 'UNAVAILABLE') as GatewayErrorCode, String(result.message ?? result.error ?? `The cancellation failed. ${again}`), {
      retryAfter: typeof result.retry_after === 'number' ? result.retry_after : undefined, outcomeUnknown: result.outcome_unknown === true });
  }
  return reply('State of', after);
}
