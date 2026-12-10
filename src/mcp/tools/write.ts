import { SPECIAL_EDIT, specialOps } from '../../services/specialPayload.js';
/**
 * `write` toolset: comment replies, messages, reactions, chat joins,
 * and inline-button presses.
 *
 * Writes use two steps (decisions 4 and 23). A tool prepares a request
 * and returns a preview with `approval_id`; the gateway executes it after
 * `tg_confirm`, called by the agent once the owner has consented.
 */
import { z } from 'zod';
import { GatewayError, isGatewayError, type GatewayErrorCode } from '../../core/errors.js';
import { createEnvelope } from '../../policy/envelope.js';
import { messageLink } from '../../services/links.js';
import { assertMessageText, isBroadcast } from '../../services/write.js';
import type { ApprovalRecord } from '../../writegate/store.js';
import { CONTENT_EDIT, contentOps, editLeaves, formattedTextEdit, formattingOf, mergeSpans, type RemovedFormatting } from '../../services/contentEdit.js';
import { compileMarkup } from '../../services/sendMarkup.js';
import { describeEntity, type Span } from '../../services/postEntities.js';
import { MEDIA_EDIT } from '../../services/mediaPayload.js';
import { CARD_EDIT } from '../../services/cardEdit.js';
import { LINK_EDIT } from '../../services/linkEdit.js';
import { contentEdit, postApprovalResult, linkEdit, locatePost, mediaEdit, previewCard, specialEdit } from './postEdit.js';
import { editCapabilities, EDIT_SETTINGS, SCHEDULED_SCOPE, cardGoes, editSettings, newWordsGo } from './editRequest.js';
import { defineTool, formatToolError, type ToolContext, type ToolDef, type ToolOutput } from '../tool.js';
import { MANAGE_KINDS, type ManageKind } from '../../services/messageActions.js';
import { confirmNote } from './writeNote.js';
import { prepareJoin, preparePress, prepareReact, tgManage } from './manage.js';
import { accountArg, chatArg, chatLabel, locateMessage } from './shared.js';
import { botApiHint, REQUEST_KEYS, SCHEDULE_KEYS, SEND_CANCEL, SEND_CHECKLIST, SEND_CONTRACT, SEND_INTENT, SEND_SUGGESTION, sendOps } from '../../services/sendPayload.js';
import { cancelApprovalResult, sendApprovalResult, structuredSend, withSettings } from './send.js';

const STATE_TEXT: Record<ApprovalRecord['state'], string> = {
  pending: 'waiting for a decision',
  executing: 'being executed',
  executed: 'executed',
  rejected: 'rejected',
  expired: 'expired',
  failed: 'failed',
};

/**
 * The fields of a change of a checklist or of an answer to a suggested post, for the caller of op=checklist or op=suggestion that asked
 * for them with response_format=structured.
 */
function checklistFields(before: ApprovalRecord, record: ApprovalRecord): { structuredContent?: Record<string, unknown> } {
  if ((before.kind !== SEND_CHECKLIST && before.kind !== SEND_SUGGESTION) || before.payload.structured !== true) return {};
  const { summary: _summary, ...data } = record.result ?? {};
  return { structuredContent: { operation: before.kind === SEND_SUGGESTION ? 'suggestion' : 'checklist', contract_version: SEND_CONTRACT, approval_id: record.id, state: record.state, ...data } };
}

function outcomeOf(approval: ApprovalRecord): string {
  const result = approval.result ?? {};
  if (typeof result.summary === 'string') return result.summary + botAnswerNote(result);
  if (typeof result.error === 'string') return result.error;
  return '';
}

/**
 * For an action whose outcome is unknown: says so and, for an action of tg_manage, what Telegram shows of its target now. Reads
 * only; the action is never sent again.
 */
async function uncertainNote(ctx: ToolContext, record: ApprovalRecord, detail: string): Promise<string> {
  if (record.state !== 'failed' || record.result?.outcome_unknown !== true) return '';
  // The error of a write cut off by a deadline says already that its outcome is unknown.
  const unknown = /outcome is unknown/i.test(detail) ? '\n' : '\nThe outcome is unknown: Telegram may have done it. ';
  if (!(MANAGE_KINDS as readonly string[]).includes(record.kind)) return `${unknown}Read the chat before preparing it again.`;
  const seen = await ctx.services.writeGate.actions.observe(ctx.principal.userId, record.kind as ManageKind, record.payload).catch(err => {
    // Reading at once would meet the same limit: the wait comes back with its seconds.
    if (isGatewayError(err) && err.code === 'FLOOD_WAIT') {
      throw new GatewayError('FLOOD_WAIT', `The outcome of request ${record.id} is unknown, and Telegram asks to wait ${err.retryAfter ?? 'a while'} seconds before what it did can be read. Ask for the status again after that, before preparing it again.`,
        { retryAfter: err.retryAfter, cause: err });
    }
    return `Telegram could not be read now (${isGatewayError(err) ? err.code : 'error'}): read the chat before preparing it again.`;
  });
  return `${unknown}${seen}`;
}

/** Bot callback response returned inside the untrusted-content boundary. */
function botAnswerNote(result: Record<string, unknown>): string {
  const answer = typeof result.bot_answer === 'string' ? result.bot_answer : '';
  const url = typeof result.bot_url === 'string' ? result.bot_url : '';
  if (!answer && !url) return '';
  const envelope = createEnvelope();
  const lines = ['', envelope.notice()];
  if (answer) lines.push(`The bot answered${result.bot_alert === true ? ' with an alert window' : ''}:`, envelope.inline(answer, 400));
  if (url) lines.push('The bot answered with a link. The gateway does not open links:', envelope.inline(url, 300));
  return lines.join('\n');
}

const linkPreviewArg = z.boolean().optional().describe('true shows a preview card for the first link in the text. Default false.');

const tgReply = defineTool({
  name: 'tg_reply',
  toolset: 'write',
  // tg_send comments under a post with reply_to the link of the post, formatted or quoting: this older call is still answered.
  unlisted: true,
  title: 'Reply in comments to a post',
  description:
    'Prepares a reply in the comments of a channel post and returns a preview with an approval_id. Nothing is posted until tg_confirm, which you call after the owner agrees. A link to the post replies to the post itself; a link to a comment (...?comment=N, as printed by tg_get_comments) replies to that comment.',
  input: {
    link: z.string().optional().describe('t.me link to the post, or to a comment under it to reply to that comment.'),
    chat: z.string().optional().describe('Channel, when "link" is not given.'),
    id: z.number().int().positive().max(2_147_483_647).optional().describe('Post id, when "link" is not given.'),
    text: z.string().describe('Reply text, plain text, up to 4096 characters.'),
    send_as: z.enum(['account', 'channel']).optional().describe('Reply as the account (default) or as the channel, if the account is its admin.'),
    link_preview: linkPreviewArg,
    account: accountArg,
  },
  readOnly: false,
  handler: async (args, ctx) => {
    const { writeGate } = ctx.services;
    const text = assertMessageText(args.text);
    const where = await locateMessage(ctx, args);
    const post = where.commentOf ?? { chat: where.chat, postId: where.messageId };
    if (post.chat.kind !== 'channel') {
      throw new GatewayError('INVALID_ARGUMENT', 'tg_reply answers in the comments of a channel post. For other chats use tg_send.');
    }

    // Reply to the linked comment, not its post; locateMessage already verified thread membership.
    const commentId = where.commentOf ? where.messageId : undefined;

    writeGate.write.assertCanReply(where.accountId);
    const waiting = writeGate.approvals.findPending(
      ctx.principal.userId,
      'reply',
      p => p.accountId === where.accountId && p.chatKey === post.chat.peerKey && p.postId === post.postId && (p.commentId ?? null) === (commentId ?? null),
    );
    if (waiting) {
      throw new GatewayError(
        'LIMIT_REACHED',
        `A reply to this ${commentId ? 'comment' : 'post'} is already prepared (${waiting.id}). Confirm it with tg_confirm (pass "text" to change the wording) or reject it there; do not prepare another one.`,
      );
    }

    const link = messageLink({ username: post.chat.username, peerKey: post.chat.peerKey, messageId: post.postId }) ?? `#${post.postId} in ${chatLabel(post.chat)}`;
    const commentLink = commentId
      ? (messageLink({ username: post.chat.username, peerKey: post.chat.peerKey, messageId: post.postId, commentId }) ?? `#${commentId}`)
      : null;
    const sendAs = args.send_as ?? 'account';
    const linkPreview = args.link_preview === true;
    const approval = writeGate.approvals.request({
      userId: ctx.principal.userId,
      accountId: where.accountId,
      kind: 'reply',
      payload: { accountId: where.accountId, chatKey: post.chat.peerKey, postId: post.postId, text, sendAs, ...(commentId ? { commentId } : {}), ...(linkPreview ? { linkPreview } : {}) },
      title: `${commentLink ? `Reply to comment ${commentLink} under post ${link}` : `Reply in the comments of post ${link}`}${sendAs === 'channel' ? ' (on behalf of the channel)' : ''}`,
    });
    const what = commentId ? `Reply to comment #${commentId} under post #${post.postId}` : `Reply to post #${post.postId}`;
    return { accountId: where.accountId, peerKey: post.chat.peerKey, text: `${what} of ${chatLabel(post.chat)} is prepared.\n${confirmNote(approval, ctx)}` };
  },
});

/** Kinds and keys that take no "format": "text" beside them is no plain content of a text, and a message in parts formats each part. */
const NO_FORMAT = ['forward', 'poll', 'contact', 'location', 'dice', 'story', 'checklist', 'rich', 'parts'];
/** Arguments of tg_send that are no settings of a request. */
const SEND_ARGUMENTS = new Set(['chat', 'text', 'op', 'content', 'request_json', 'reply_to', 'link_preview', 'account', 'response_format']);
/** The settings of a request, taken as arguments of their own too and read as keys of request_json. Not advertised. */
const SEND_SETTINGS = Object.fromEntries([...REQUEST_KEYS.filter(key => !SEND_ARGUMENTS.has(key)), ...SCHEDULE_KEYS].map(key => [key, z.unknown().optional()]));
/** The keys of request_json of the other ops, taken as arguments of their own too, as the settings of a message are. */
const OP_KEYS: Partial<Record<(typeof sendOps)[number], readonly string[]>> = {
  capabilities: ['kind'],
  preview: ['intent_id', 'approval_id', 'page', 'digest'],
  status: ['intent_id', 'approval_id'],
  resume: ['intent_id', 'approval_id'],
  cancel_scheduled: ['intent_id', 'approval_id', 'entries', 'page'],
  checklist: ['message', 'done', 'undone', 'add', 'title', 'edit', 'remove', 'others_can_mark', 'others_can_add'],
  suggestion: ['message', 'answer', 'at', 'comment', 'max_stars'],
  upload_status: ['asset_id'],
  upload_abort: ['asset_id'],
};
const OP_ARGUMENTS = Object.fromEntries(Object.values(OP_KEYS).flat().filter(key => !SEND_ARGUMENTS.has(key) && !Object.hasOwn(SEND_SETTINGS, key))
  .map(key => [key, z.unknown().optional()]));

const tgSend = defineTool({
  name: 'tg_send',
  toolset: 'write',
  title: 'Send a message',
  description:
    'Prepares a message and returns a preview; nothing is sent until tg_confirm, called after the owner agrees. "chat" is a group, a channel where the account may post, a person, or the t.me link of the message answered (a link to a channel post comments under it). People can be messaged only if the owner opened that chat or allowed private messages (tg_status shows the mode). op=capabilities lists files, polls, forwards and copies, drafts and link cards.',
  strictInputHint: 'Settings such as format, silent, quote or schedule are keys of request_json; op=capabilities lists them.',
  argumentHint: botApiHint,
  input: {
    chat: z.string().optional().describe(chatArg.description!),
    content: z.string().optional().describe('The message in Markdown: **bold** *italic* __underline__ ~~strike~~ ||spoiler|| `code` [label](https://url), > quote. request_json "format" may say "html" or "plain".'),
    // Advertised as the ID it mostly is; the forms a request takes (a t.me link, "120", {"id":120,"quote":"..."}) are read as well.
    // A flat schema has one type per argument, so the others stay unlisted, as the settings of a request do.
    reply_to: z.unknown().meta({ type: 'integer' }).describe('ID of the message in this chat that this one answers.').optional(),
    request_json: z.string().optional().describe('Settings: a JSON object written as a string, such as {"media":"https://...","silent":true,"schedule":"2h"}. op=capabilities lists them.'),
    op: z.enum(sendOps).optional().describe('prepare (default), capabilities, preview, status and the like.'),
    account: accountArg,
  },
  hiddenInput: {
    // The message as plain text, the older name of content with format plain: prepared and read back as content is.
    text: z.string().optional(),
    // The older form shows a link card for "true"; a request takes "off", "auto" or a URL.
    link_preview: z.union([z.boolean(), z.string()]).optional(),
    ...SEND_SETTINGS,
    ...OP_ARGUMENTS,
    // For programs: adds structuredContent. Not advertised to models.
    response_format: z.enum(['structured']).optional(),
  },
  readOnly: false,
  handler: async (args, ctx) => {
    const { chat: target, text: plain, op, content, request_json, reply_to, link_preview, account, response_format, ...rest } = args;
    const passed = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined));
    const operation = op ?? 'prepare';
    if (operation !== 'prepare') {
      // The keys of the op's own request_json are taken as arguments as well: {"op":"status","intent_id":"in_..."}.
      const own = OP_KEYS[operation] ?? [];
      const stray = [...(plain !== undefined ? ['text'] : []), ...(reply_to !== undefined ? ['reply_to'] : []), ...(link_preview !== undefined ? ['link_preview'] : []),
        ...Object.keys(passed).filter(key => !own.includes(key))];
      if (stray.length) {
        throw new GatewayError('INVALID_ARGUMENT', `${stray.map(key => `"${key}"`).join(', ')} ${stray.length === 1 ? 'is no key' : 'are no keys'} of op=${operation}`
          + (own.length ? `, which takes ${own.map(key => `"${key}"`).join(', ')}.` : '.'));
      }
      return structuredSend(ctx, { op: operation, chat: target, content, request_json: withSettings(request_json, passed), account, response_format });
    }
    const misplaced = Object.keys(passed).filter(key => !Object.hasOwn(SEND_SETTINGS, key));
    // Words written as "message" are the text of the message, as MTProto names it; the number of a message is a key of op=checklist.
    if (typeof passed.message === 'string') throw new GatewayError('INVALID_ARGUMENT', 'The words of a message go in "content" (Markdown), not in "message".');
    if (misplaced.length) {
      const ops = (key: string) => Object.entries(OP_KEYS).filter(([, keys]) => keys.includes(key)).map(([name]) => `op=${name}`).join(', ');
      // Keys of an answer to a suggested post that a message to prepare could seem to take: what such a message takes instead is said.
      const instead: Record<string, string> = {
        at: ' A message sent later takes "schedule" in request_json, such as {"schedule":"2h"}.',
        comment: ' A comment under a channel post is a message whose "chat" is the t.me link of the post, or request_json "comment_on".',
      };
      throw new GatewayError('INVALID_ARGUMENT', misplaced.map(key => `"${key}" belongs to ${ops(key)}, not to a message to prepare.${instead[key] ?? ''}`).join(' '));
    }
    const settings = passed;
    if (plain !== undefined && content !== undefined) throw new GatewayError('INVALID_ARGUMENT', 'Pass the message once: "content" (Markdown) or "text" (plain).');
    const card = typeof link_preview === 'boolean' ? (link_preview ? 'auto' : 'off') : link_preview;
    // Plain text stays plain unless the request says otherwise.
    // A kind that takes no format is refused for its content, not for a format the call never wrote.
    const json = withSettings(request_json, { ...settings, reply_to, link_preview: card }, plain !== undefined ? { format: 'plain' } : {},
      request => !NO_FORMAT.some(key => request[key] !== undefined || request.kind === key));
    return structuredSend(ctx, { op: 'prepare', chat: target, content: content ?? plain, request_json: json, account, response_format });
  },
});

/**
 * The whole new text of a post as plain text. Where it differs from a formatted post in words it leaves, the formatting stays on them;
 * otherwise the text replaces the whole text and the preview says that the formatting goes.
 */
async function wholeText(ctx: ToolContext, args: { link?: string; chat?: string; id?: number; account?: string; response_format?: 'structured' }, given: string,
  card?: boolean): Promise<ToolOutput> {
  const text = assertMessageText(given);
  const target = await locatePost(ctx, args);
  const { accountId, chatKey, postId } = target;
  const { write, approvals } = ctx.services.writeGate;
  // A whole new text that differs from a formatted post in one place changes that place: the formatting stays. Where the change
  // crosses formatting, the older form replaces the whole text and says that the formatting goes.
  if (card === undefined) {
    const state = await write.readPostEditState(ctx.principal.userId, target);
    const before = state.post.message ?? '';
    // Telegram drops whitespace at the edges of a message: a text that differs only there is the text of the post.
    const wanted = text.trim();
    if (before === wanted) throw new GatewayError('INVALID_ARGUMENT', 'The text is the text of the post as it is: nothing changes. op=capabilities lists the edits of its formatting.');
    // A formatted post keeps its formatting where the new text leaves its words.
    const kept = formattedTextEdit(state, wanted);
    if (kept !== null) {
      try {
        return await contentEdit(ctx, { link: args.link, chat: args.chat, id: args.id, account: args.account, response_format: args.response_format }, kept.args,
          plan => editLeaves(plan, wanted, kept.spans), kept.removed);
      } catch (err) {
        if (!isGatewayError(err, 'INVALID_ARGUMENT')) throw err;
      }
    }
  }
  const post = await write.inspectPost({ accountId, userId: ctx.principal.userId }, chatKey, postId);
  const chat = post.chat;
  if (post.caption && card) throw new GatewayError('INVALID_ARGUMENT', 'Link previews apply only to text posts.');
  const linkPreview = card ?? post.webpage;
  const link = messageLink({ username: chat.username, peerKey: chat.peerKey, messageId: postId });
  const broadcast = isBroadcast(chat);
  const where = broadcast ? `${link} (channel ID ${chat.peerKey})` : `${link ?? `message #${postId}`} of this account in ${chatLabel(chat)} (chat ID ${chat.peerKey})`;
  const approval = approvals.request({
    userId: ctx.principal.userId, accountId, kind: 'edit',
    payload: { accountId, chatKey: chat.peerKey, postId, text, revision: post.revision, linkPreview },
    title: `Replace the ${post.caption ? 'media caption' : 'text'} of ${where} with plain text. Existing formatting and hidden links are removed.${post.webpage && !linkPreview ? ' Remove the existing link preview.' : ''}`,
  });
  const envelope = createEnvelope();
  return { accountId, peerKey: chat.peerKey, text: [
    envelope.notice(), broadcast ? 'Current published text:' : 'Current text:', envelope.block(post.text), '', confirmNote(approval, ctx),
  ].join('\n') };
}

type EditInput = { link?: string; chat?: string; id?: number; account?: string; response_format?: 'structured'; text?: string; link_preview?: boolean }
  & Record<string, unknown>;

/**
 * The whole new text of a post or message in Markdown. Words left as they stand keep their formatting, as the older whole text keeps
 * it; the marks of Markdown add formatting. A scheduled post takes its whole new text with the formatting the Markdown writes.
 */
async function wholeContent(ctx: ToolContext, args: EditInput, content: string, op: string | undefined): Promise<ToolOutput> {
  const invalid = (message: string): never => { throw new GatewayError('INVALID_ARGUMENT', message); };
  if (args.text !== undefined) invalid('"content" and "text" both hold the new text: pass "content".');
  if (args.link_preview !== undefined) invalid(`"link_preview" is not taken with "content": ${cardGoes(op)}.`);
  if (op !== undefined && op !== 'edit_scheduled') invalid(`"content" is the whole new text: pass it without op, or with op=edit_scheduled for a scheduled post. With op=${op}, ${newWordsGo(op)}.`);
  const settings = Object.keys(EDIT_SETTINGS).filter(key => args[key] !== undefined && !(op === 'edit_scheduled' && key === 'special_options_json'));
  if (settings.length) invalid(`"content" is the whole new text, and takes no ${settings.map(key => `"${key}"`).join(', ')}.`);
  const compiled = compileMarkup(content, 'markdown');
  for (const note of compiled.notes ?? []) ctx.note(note);
  const address = { link: args.link, chat: args.chat, id: args.id, account: args.account, response_format: args.response_format };
  const wanted = compiled.text;
  if (!wanted.trim()) invalid(`"content" is empty: it is the whole new text${op === 'edit_scheduled' ? '' : '; op=clear_caption empties the caption of a photo or document'}.`);
  if (op === 'edit_scheduled') {
    return specialEdit(ctx, address, { op, replacement: compiled.text, entities_json: JSON.stringify(compiled.spans),
      ...(typeof args.special_options_json === 'string' ? { special_options_json: args.special_options_json } : {}) });
  }
  // Without marks it is the whole new text of the older call, and is prepared as that one is.
  if (compiled.spans.length === 0) return wholeText(ctx, address, wanted);
  const target = await locatePost(ctx, address);
  const state = await ctx.services.writeGate.write.readPostEditState(ctx.principal.userId, target);
  const before = state.post.message ?? '';
  let original: Span[] = [];
  try { original = (state.post.entities ?? []).map(describeEntity); } catch { /* the post holds an entity the gateway cannot describe: the edit refuses it */ }
  const written = (base: Span[], removed: RemovedFormatting[]) => contentEdit(ctx, address,
    { op: 'replace_content', replacement: wanted, entities_json: JSON.stringify(mergeSpans(base, compiled.spans)) }, undefined, removed);
  if (before === wanted) {
    // The same words with marks: the formatting of the post stays, and the marks add to it.
    const form = (spans: Span[]) => JSON.stringify(mergeSpans(spans, []).map(span => JSON.stringify(span)).sort());
    if (form(original) === form(mergeSpans(original, compiled.spans))) invalid('The text and its formatting are the post as it is: nothing changes.');
    try { return await written(original, []); } catch (err) { if (!isGatewayError(err, 'INVALID_ARGUMENT')) throw err; }
    return written([], formattingOf(before, original));
  }
  // The words left as they stand keep their formatting where the gateway can keep it, as the older whole text does, and the marks add
  // to it. Where the two cannot stand together, as ranges that cross, the text takes only the formatting the marks write.
  const kept = formattedTextEdit(state, wanted);
  if (kept !== null) {
    try { return await written(kept.spans, kept.removed); } catch (err) { if (!isGatewayError(err, 'INVALID_ARGUMENT')) throw err; }
  }
  return written([], formattingOf(before, original));
}

const tgEditPost = defineTool({
  name: 'tg_edit_post',
  toolset: 'write',
  title: 'Edit a post or own message',
  strictInputHint: 'The settings of an op are keys of request_json; op=capabilities lists them.',
  description:
    'Prepares an in-place edit of a channel post or an own message (group, comment, private chat) and returns a preview; nothing changes until tg_confirm, called after the owner agrees. A typo: op=replace_range with request_json {"find":"teh","replacement":"the"}. A whole new text: "content". Formatting stays. op=capabilities lists the other edits.',
  input: {
    link: z.string().optional().describe('Link to the post or message.'),
    chat: z.string().optional().describe('Chat when using "id".'),
    id: z.number().int().positive().max(2_147_483_647).optional().describe('Message ID when using "chat".'),
    op: z.enum(['capabilities', LINK_EDIT, CARD_EDIT, MEDIA_EDIT, ...contentOps, ...specialOps]).optional().describe('The edit. capabilities lists the request_json of each.'),
    request_json: z.string().optional().describe('Settings of op: a JSON object written as a string.'),
    content: z.string().optional().describe('Whole new text in Markdown, without op: unchanged words keep their formatting, **marks** add more.'),
    account: accountArg,
  },
  hiddenInput: {
    // The older form: the settings as arguments of their own, and a plain text that replaces the whole text and its formatting.
    ...EDIT_SETTINGS,
    text: z.string().optional(),
    link_preview: z.boolean().optional(),
    // For programs: adds structuredContent.
    response_format: z.enum(['structured']).optional(),
  },
  readOnly: false,
  handler: async (input, ctx) => {
    if (input.op === 'capabilities') {
      if (input.content !== undefined) throw new GatewayError('INVALID_ARGUMENT', '"content" is the whole new text: pass it without op. op=capabilities alone lists the other edits.');
      return { text: editCapabilities(ctx.services.writeGate.sendPlans.urlFiles) };
    }
    const { request_json, op, ...given } = input;
    if (request_json !== undefined && op === undefined) throw new GatewayError('INVALID_ARGUMENT', 'request_json holds the settings of op: pass op too. op=capabilities lists them.');
    const args = { ...given, op, ...(request_json !== undefined ? editSettings(request_json, given, op) : {}) };
    if (args.content !== undefined) {
      const { content, ...rest } = args;
      return wholeContent(ctx, rest, content, op);
    }
    const { response_format, special_options_json, media_source, media_options_json, preview_mode, preview_url, preview_size, preview_position, ...rest } = args;

    const special = op==='edit_scheduled'||op==='edit_keyboard'||op==='close_poll'||op==='live_location';
    if (!special && special_options_json !== undefined) throw new GatewayError('INVALID_ARGUMENT','Use special_options_json with a special post operation.');
    const cardArgs = { preview_mode, preview_url, preview_size, preview_position };
    if (op === 'edit_scheduled' && [media_source, media_options_json, ...Object.values(cardArgs)].some(v => v !== undefined)) {
      // Not "require op=set_link_preview" or "op=replace_media": with the same chat and id they would change a published post.
      throw new GatewayError('INVALID_ARGUMENT', `${SCHEDULED_SCOPE}; its link card and media are not changed here.`);
    }
    if (op !== MEDIA_EDIT && (media_source !== undefined || media_options_json !== undefined)) {
      throw new GatewayError('INVALID_ARGUMENT','Media source and options require op=replace_media.');
    }
    if (op !== CARD_EDIT && Object.values(cardArgs).some(v => v !== undefined)) {
      throw new GatewayError('INVALID_ARGUMENT', 'Card settings require op=set_link_preview.');
    }
    if (op !== undefined) {
      if (args.text !== undefined || args.link_preview !== undefined) {
        // Not "omit op": without it the plain text replaces the whole text of the post and removes its formatting.
        throw new GatewayError('INVALID_ARGUMENT', [
          ...(args.text !== undefined ? [`text is not taken with op: ${newWordsGo(op)}.`] : []),
          ...(args.link_preview !== undefined ? [`link_preview is not taken with op: ${cardGoes(op)}.`] : []),
        ].join(' '));
      }
      if (special) {
        const {link,chat,id,account,op:_op,replacement,entities_json,...others}=rest;
        if (Object.values(others).some(v=>v!==undefined)) throw new GatewayError('INVALID_ARGUMENT','Use only arguments for the selected special post operation.');
        return specialEdit(ctx,{link,chat,id,account,response_format},{op,replacement,entities_json,special_options_json});
      }
      if (op === MEDIA_EDIT) {
        const { link, chat, id, account, op: _op, ...others } = rest;
        if (Object.values(others).some(v => v !== undefined)) throw new GatewayError('INVALID_ARGUMENT','Use media arguments alone for replace_media.');
        return mediaEdit(ctx,{link,chat,id,account,response_format},{media_source,media_options_json});
      }
      if (op === CARD_EDIT) {
        const { link, chat, id, account, op: _op, ...others } = rest;
        if (Object.values(others).some(v => v !== undefined)) throw new GatewayError('INVALID_ARGUMENT', 'Use card settings alone for set_link_preview.');
        return previewCard(ctx, {link, chat, id, account, response_format}, cardArgs);
      }
      if (op !== LINK_EDIT) {
        const { link, chat, id, account, text: _text, link_preview: _preview, ...edit } = rest;
        return contentEdit(ctx, { link, chat, id, account, response_format }, { ...edit, op: op });
      }
      if ([args.find, args.replacement, args.style, args.entities_json, args.all, args.occurrence].some(v => v !== undefined)) {
        throw new GatewayError('INVALID_ARGUMENT', 'Unexpected arguments for replace_link_url.');
      }
      return linkEdit(ctx, args, false);
    }
    if ([args.old_url, args.new_url, args.selector, args.find, args.replacement, args.style, args.entities_json, args.all, args.occurrence].some(v => v !== undefined)) {
      throw new GatewayError('INVALID_ARGUMENT', 'Edit operation arguments require op.');
    }
    if (args.text === undefined || args.text.trim() === '') {
      // Not "Message text is empty.": that would steer a model to the older plain text, which removes the formatting of the post.
      throw new GatewayError('INVALID_ARGUMENT', 'Pass "content", the whole new text in Markdown, or op, the edit to make (replace_range fixes words and keeps the formatting, set_link_preview changes the link card), with its settings in request_json; op=capabilities lists them.');
    }
    return wholeText(ctx, args, args.text, args.link_preview);
  },
});

// Reacting, joining and pressing a button are ops of tg_manage; these older calls are still answered, unlisted.
const tgReact = defineTool({
  name: 'tg_react',
  toolset: 'write',
  unlisted: true,
  title: 'React to a message',
  description: 'Older form of tg_manage op=react and op=unreact.',
  input: {
    link: z.string().optional(),
    chat: z.string().optional(),
    id: z.number().int().positive().max(2_147_483_647).optional(),
    emoji: z.string().optional(),
    remove: z.boolean().optional(),
    account: accountArg,
  },
  readOnly: false,
  // The older form takes the reaction off with remove=true, whatever emoji is given with it.
  handler: async (args, ctx) => prepareReact(ctx, { ...args, emoji: args.remove === true ? undefined : args.emoji }, args.remove === true),
});

const tgJoin = defineTool({
  name: 'tg_join',
  toolset: 'write',
  unlisted: true,
  title: 'Join a chat',
  description: 'Older form of tg_manage op=join.',
  input: { chat: chatArg.optional(), ref: z.string().optional(), link: z.string().optional(), account: accountArg },
  readOnly: false,
  handler: async (args, ctx) => {
    const named = [args.chat, args.ref, args.link].filter(value => value !== undefined);
    if (named.length !== 1) throw new GatewayError('INVALID_ARGUMENT', 'tg_join takes "chat" once: an @username, a t.me link or an invite link.');
    return prepareJoin(ctx, named[0]!, args.account);
  },
});

const tgPressButton = defineTool({
  name: 'tg_press_button',
  toolset: 'write',
  unlisted: true,
  title: 'Press an inline button',
  description: 'Older form of tg_manage op=press.',
  input: {
    link: z.string().optional(),
    chat: z.string().optional(),
    id: z.number().int().positive().max(2_147_483_647).optional(),
    row: z.number().int().min(1).max(100),
    button: z.number().int().min(1).max(100),
    account: accountArg,
  },
  readOnly: false,
  handler: async (args, ctx) => preparePress(ctx, args, args.row, args.button),
});

interface ConfirmArgs { approval_id: string; action?: 'approve' | 'reject' | 'status' | undefined; account?: string | undefined; text?: string | undefined }

/**
 * Requests the owner agreed to together, in the order given. Approving stops at the first that is not done (an error, a failed or
 * uncertain outcome, one done before or still running), and names the rest as not confirmed; rejecting and reading the status try
 * every request, since neither acts in Telegram.
 */
async function confirmEach(ctx: ToolContext, ids: string[], args: Omit<ConfirmArgs, 'approval_id'>): Promise<ToolOutput> {
  if (new Set(ids).size !== ids.length) throw new GatewayError('INVALID_ARGUMENT', 'Name each request once in "approval_ids".');
  if (args.text !== undefined) throw new GatewayError('INVALID_ARGUMENT', '"text" rewords one request: pass it with "approval_id".');
  const { approvals } = ctx.services.writeGate;
  const userId = ctx.principal.userId;
  // Every request is found, of this profile and of the account named, before any is acted upon.
  const records = ids.map(id => approvals.status(id, userId));
  const other = args.account ? records.find(record => record.accountId !== null && record.accountId !== args.account) : undefined;
  if (other) throw new GatewayError('INVALID_ARGUMENT', `Request ${other.id} was prepared for account ${other.accountId}, not ${args.account}. Nothing was done.`);
  // The audit names the account and the chat the requests share; the approval IDs in its arguments name each one.
  const shared = (values: Array<string | null>): string | null => (new Set(values).size === 1 ? values[0]! : null);
  const audit = { accountId: shared(records.map(record => record.accountId)),
    peerKey: shared(records.map(record => (typeof record.payload.chatKey === 'string' ? record.payload.chatKey : null))) };
  const approving = (args.action ?? 'approve') === 'approve';
  const lines: string[] = [];
  const results: Array<Record<string, unknown>> = [];
  let structured = false;
  let first: GatewayError | undefined;
  for (const [index, id] of ids.entries()) {
    if (approving && ctx.signal?.aborted) {
      first ??= new GatewayError('UNAVAILABLE', 'The call was cancelled.');
      lines.push(`The call was cancelled: ${ids.slice(index).join(', ')} not confirmed. Each still waits.`);
      break;
    }
    let failure: GatewayError | undefined;
    try {
      const done = await confirmOne(ctx, { ...args, approval_id: id });
      lines.push(`${id}: ${done.text}`);
      results.push({ approval_id: id, text: done.text, ...(done.structuredContent ? { structured: done.structuredContent } : {}) });
      structured ||= done.structuredContent !== undefined;
      // A request approved is done only when it ran now or before: failed, rejected, expired or still running stops the rest.
      const now = approvals.status(id, userId);
      const stored = typeof now.result?.code === 'string' ? now.result.code as GatewayErrorCode : 'TELEGRAM_ERROR';
      failure = done.error ?? (approving && now.state !== 'executed'
        ? new GatewayError(now.state === 'executing' ? 'UNAVAILABLE' : now.state === 'failed' ? stored : 'INVALID_ARGUMENT', `Request ${id} is ${STATE_TEXT[now.state]}, not done.`,
          { outcomeUnknown: now.state === 'executing' || now.result?.outcome_unknown === true }) : undefined);
    } catch (err) {
      // A fault of the gateway before anything ran is reported as any other; after, the requests done are named first.
      if (!isGatewayError(err) && lines.length === 0) throw err;
      failure = isGatewayError(err) ? err : new GatewayError('UNAVAILABLE', `Internal gateway error: ${(err as Error)?.message ?? 'unknown'}. This is a bug in the gateway, not in your request.`,
        { outcomeUnknown: approving });
      const text = formatToolError(failure);
      lines.push(`${id}: ${text}`);
      results.push({ approval_id: id, text, error: failure.code });
    }
    if (failure) {
      first ??= failure;
      const rest = ids.slice(index + 1);
      if (approving && rest.length) {
        lines.push(`Not confirmed after ${id}: ${rest.join(', ')}. Each still waits: confirm them without ${id} once it is dealt with`
          + `${failure.outcomeUnknown ? ', after tg_confirm action=status has read what it did' : ''}.`);
      }
      if (approving) break;
    }
  }
  return { ...audit, text: lines.join('\n\n'), ...(structured ? { structuredContent: { results } } : {}), ...(first ? { error: first } : {}) };
}

async function confirmOne(ctx: ToolContext, args: ConfirmArgs): Promise<ToolOutput> {
  const { approvals } = ctx.services.writeGate;
  const userId = ctx.principal.userId;
  const before = approvals.status(args.approval_id, userId);
  const audit = { accountId: before.accountId, peerKey: typeof before.payload.chatKey === 'string' ? before.payload.chatKey : null };
  // Other tools take an account, so a model passes one here too: the one of the request is accepted, another is not acted upon.
  if (args.account && before.accountId !== null && args.account !== before.accountId) {
    throw new GatewayError('INVALID_ARGUMENT', `Request ${before.id} was prepared for account ${before.accountId}, not ${args.account}. Nothing was done.`);
  }

  // An owner can discard their own pending request even after losing the account grant.
  if (args.action === 'reject' && before.state === 'pending') {
    if (args.text !== undefined) throw new GatewayError('INVALID_ARGUMENT', '"text" makes sense only with action=approve.');
    const rejected = approvals.reject(before.id, userId);
    if (before.kind === SEND_INTENT) ctx.services.writeGate.sendPlans.rejected(before.id);
    return { ...audit, text: `Request ${rejected.id} is ${STATE_TEXT[rejected.state]}. Nothing was done in Telegram.` };
  }

  if (before.accountId && !ctx.services.runtime.storage.accounts.hasAccess(userId, before.accountId)) {
    throw new GatewayError('ACCESS_DENIED', 'This account is no longer granted to your profile.');
  }
  if (args.action === 'status' && args.text !== undefined) throw new GatewayError('INVALID_ARGUMENT', 'Status never changes the request.');
  if (before.kind === SEND_INTENT) return { ...audit, ...await sendApprovalResult(ctx, before, args) };
  if (before.kind === SEND_CANCEL) return { ...audit, ...await cancelApprovalResult(ctx, before, args) };
  if (before.kind === LINK_EDIT || before.kind === CONTENT_EDIT || before.kind === CARD_EDIT || before.kind === MEDIA_EDIT || before.kind === SPECIAL_EDIT) return { ...audit, ...await postApprovalResult(ctx, before, args) };
  if (args.action === 'status') {
    const current = approvals.readStatus(before.id, userId);
    // A finished request repeats its outcome, as a repeated approval does.
    const detail = current.state === 'pending' ? '' : outcomeOf(current);
    return { ...audit, text: `Request ${current.id} is ${STATE_TEXT[current.state]}${detail ? `: ${detail}` : '.'}${await uncertainNote(ctx, current, detail)}` };
  }
  if (before.state !== 'pending') {
    // Repeated calls return the stored outcome without executing the action again.
    const detail = outcomeOf(before);
    return { ...audit, ...checklistFields(before, before),
      text: `Request ${before.id} is already ${STATE_TEXT[before.state]}${detail ? `: ${detail}` : '.'}${await uncertainNote(ctx, before, detail)}\nNothing was done by this call.` };
  }

  const after = await approvals.confirm(before.id, userId, args.text);
  if (after.state === 'executed') return { ...audit, ...checklistFields(before, after), text: `Done: ${outcomeOf(after)}` };
  if (after.state === 'failed') {
    const result = after.result ?? {};
    const code = (typeof result.code === 'string' ? result.code : 'TELEGRAM_ERROR') as GatewayErrorCode;
    throw new GatewayError(code, `The action was confirmed but failed: ${typeof result.message === 'string' ? result.message : outcomeOf(after)}`, {
      retryAfter: typeof result.retry_after === 'number' ? result.retry_after : undefined,
      outcomeUnknown: result.outcome_unknown === true,
    });
  }
  // A concurrent confirmation has already claimed execution.
  return { ...audit, text: `Request ${after.id} is ${STATE_TEXT[after.state]}. Call tg_confirm with this id again to read the outcome.` };
}

const tgConfirm = defineTool({
  name: 'tg_confirm',
  toolset: 'write',
  title: 'Confirm or reject a write request',
  description:
    'Second step of every write tool (tg_send, tg_edit_post, tg_manage): those only prepare a request and return a preview with an approval_id, and nothing happens in Telegram until tg_confirm approves it. Call it only after the owner has seen the preview and clearly agreed. A request lives for 30 minutes.',
  input: {
    approval_id: z.string().optional().describe('Request id like ap_1a2b3c4d5e, returned by the write tool.'),
    approval_ids: z.array(z.string()).min(1).max(20).optional().describe('Several requests the owner agreed to together, confirmed in turn.'),
    action: z.enum(['approve', 'reject', 'status']).optional().describe('approve (default), reject, or status (read only).'),
  },
  hiddenInput: {
    // The request knows its account; another one is refused.
    account: z.string().optional(),
    // The owner's own wording for a request of the older reply and edit forms. A message prepared by tg_send is sent as it was
    // shown, so the argument is not advertised.
    text: z.string().optional(),
  },
  readOnly: false,
  handler: async (args, ctx) => {
    const { approval_id, approval_ids, ...rest } = args;
    if ((approval_id === undefined) === (approval_ids === undefined)) {
      throw new GatewayError('INVALID_ARGUMENT', 'Pass "approval_id", or "approval_ids" for several requests the owner agreed to together.');
    }
    return approval_ids !== undefined ? confirmEach(ctx, approval_ids, rest) : confirmOne(ctx, { ...rest, approval_id: approval_id! });
  },
});

export const WRITE_TOOLS: ToolDef[] = [tgReply, tgSend, tgEditPost, tgReact, tgJoin, tgPressButton, tgManage, tgConfirm] as unknown as ToolDef[];
