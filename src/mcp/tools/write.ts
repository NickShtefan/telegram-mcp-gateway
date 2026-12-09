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
import { createEnvelope, unquotable } from '../../policy/envelope.js';
import { messageLink, parseRef } from '../../services/links.js';
import { assertMessageText, isBroadcast, normalizeReactionEmoji } from '../../services/write.js';
import type { ApprovalRecord } from '../../writegate/store.js';
import { CONTENT_EDIT, contentOps, editLeaves, formattedTextEdit } from '../../services/contentEdit.js';
import { MEDIA_EDIT } from '../../services/mediaPayload.js';
import { CARD_EDIT } from '../../services/cardEdit.js';
import { LINK_EDIT } from '../../services/linkEdit.js';
import { contentEdit, postApprovalResult, linkEdit, locatePost, mediaEdit, previewCard, specialEdit } from './postEdit.js';
import { EDIT_CAPABILITIES, EDIT_SETTINGS, SCHEDULED_SCOPE, cardGoes, editSettings, newWordsGo } from './editRequest.js';
import { formatAuthor } from '../format.js';
import { defineTool, type ToolContext, type ToolDef } from '../tool.js';
import { MANAGE_KINDS, type ManageKind } from '../../services/messageActions.js';
import { confirmNote, messageTarget } from './writeNote.js';
import { tgManage } from './manage.js';
import { accountArg, chatArg, chatLabel, locateMessage } from './shared.js';
import { REQUEST_KEYS, SEND_CANCEL, SEND_CHECKLIST, SEND_CONTRACT, SEND_INTENT, sendOps } from '../../services/sendPayload.js';
import { cancelApprovalResult, isMessageLink, sendApprovalResult, structuredSend, withSettings } from './send.js';

const STATE_TEXT: Record<ApprovalRecord['state'], string> = {
  pending: 'waiting for a decision',
  executing: 'being executed',
  executed: 'executed',
  rejected: 'rejected',
  expired: 'expired',
  failed: 'failed',
};

/** The fields of a change of a checklist, for the caller of op=checklist that asked for them with response_format=structured. */
function checklistFields(before: ApprovalRecord, record: ApprovalRecord): { structuredContent?: Record<string, unknown> } {
  if (before.kind !== SEND_CHECKLIST || before.payload.structured !== true) return {};
  const { summary: _summary, ...data } = record.result ?? {};
  return { structuredContent: { operation: 'checklist', contract_version: SEND_CONTRACT, approval_id: record.id, state: record.state, ...data } };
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
const SEND_SETTINGS = Object.fromEntries(REQUEST_KEYS.filter(key => !SEND_ARGUMENTS.has(key)).map(key => [key, z.unknown().optional()]));

const tgSend = defineTool({
  name: 'tg_send',
  toolset: 'write',
  title: 'Send a message',
  description:
    'Prepares a message and returns a preview; nothing is sent until tg_confirm, called after the owner agrees. "chat" is a group, a channel where the account may post, a person, or the t.me link of the message answered (a link to a channel post comments under it). People can be messaged only if the owner opened that chat or allowed private messages (tg_status shows the mode). op=capabilities lists files, polls, drafts and link cards.',
  strictInputHint: 'Settings such as format, silent, quote or schedule are keys of request_json; op=capabilities lists them.',
  input: {
    chat: z.string().optional().describe(chatArg.description!),
    content: z.string().optional().describe('The message in Markdown: **bold** *italic* __underline__ ~~strike~~ ||spoiler|| `code` [label](https://url), > quote. request_json "format" may say "html" or "plain".'),
    text: z.string().optional().describe('The message as plain text, instead of content.'),
    // Advertised as the ID it mostly is; the forms a request takes (a t.me link, "120", {"id":120,"quote":"..."}) are read as well.
    // A flat schema has one type per argument, so the others stay unlisted, as the settings of a request do.
    reply_to: z.unknown().meta({ type: 'integer' }).describe('ID of the message in this chat that this one answers.').optional(),
    request_json: z.string().optional().describe('Settings: a JSON object written as a string, such as {"quote":"exact words","silent":true,"schedule":"2h"}. op=capabilities lists them.'),
    op: z.enum(sendOps).optional().describe('prepare (default), capabilities, preview, status and the like.'),
    account: accountArg,
  },
  hiddenInput: {
    // The older form shows a link card for "true"; a request takes "off", "auto" or a URL.
    link_preview: z.union([z.boolean(), z.string()]).optional(),
    ...SEND_SETTINGS,
    // For programs: adds structuredContent. Not advertised to models.
    response_format: z.enum(['structured']).optional(),
  },
  readOnly: false,
  handler: async (args, ctx) => {
    const { chat: target, text: plain, op, content, request_json, reply_to, link_preview, account, response_format, ...rest } = args;
    const settings = Object.fromEntries(Object.entries(rest).filter(([key, value]) => Object.hasOwn(SEND_SETTINGS, key) && value !== undefined));
    // The older plain form: a chat, a text and a message of that chat answered by its ID. Anything more is a request of op=prepare,
    // so that no setting is lost and the preview shows every one.
    const older = op === undefined && content === undefined && request_json === undefined && Object.keys(settings).length === 0
      && (link_preview === undefined || typeof link_preview === 'boolean')
      && (reply_to === undefined || typeof reply_to === 'number')
      && (target === undefined || !isMessageLink(target));
    if (!older) {
      const operation = op ?? 'prepare';
      if (operation !== 'prepare') {
        // The reference of one kind is asked for with the kind as an argument as well.
        const kind = operation === 'capabilities' ? settings.kind : undefined;
        const other = Object.keys(settings).filter(key => !(operation === 'capabilities' && key === 'kind'));
        const stray = [...(plain !== undefined ? ['text'] : []), ...(reply_to !== undefined ? ['reply_to'] : []), ...(link_preview !== undefined ? ['link_preview'] : []), ...other];
        if (stray.length) throw new GatewayError('INVALID_ARGUMENT', `${stray.map(key => `"${key}"`).join(', ')} ${stray.length === 1 ? 'is a setting' : 'are settings'} of a message to prepare, not of op=${operation}.`);
        return structuredSend(ctx, { op: operation, chat: target, content, request_json: withSettings(request_json, { kind }), account, response_format });
      }
      if (plain !== undefined && content !== undefined) throw new GatewayError('INVALID_ARGUMENT', 'Pass the message once: "content" (Markdown) or "text" (plain).');
      const card = typeof link_preview === 'boolean' ? (link_preview ? 'auto' : 'off') : link_preview;
      // Plain text stays plain unless the request says otherwise.
      // A kind that takes no format is refused for its content, not for a format the call never wrote.
      const json = withSettings(request_json, { ...settings, reply_to, link_preview: card }, plain !== undefined ? { format: 'plain' } : {},
        request => !NO_FORMAT.some(key => request[key] !== undefined || request.kind === key));
      return structuredSend(ctx, { op: 'prepare', chat: target, content: content ?? plain, request_json: json, account, response_format });
    }
    if (response_format !== undefined) throw new GatewayError('INVALID_ARGUMENT', 'Structured output requires op.');
    const { writeGate, history, runtime } = ctx.services;
    const text = assertMessageText(plain);
    if (!target) throw new GatewayError('INVALID_ARGUMENT', 'Pass "chat": the destination.');
    const accountId = ctx.account(account);
    const { chat } = await ctx.openChat(target, accountId, 'write');
    writeGate.write.assertCanMessage(accountId, chat);
    // A post the account may not make is refused now, as op=prepare refuses it, not after the owner approved it.
    if (chat.kind === 'channel' && chat.meta.broadcast === true) {
      await writeGate.send.assertPosts({ account: accountId, telegram_user_id: (await runtime.tg.whoami(accountId)).tgUserId }, chat);
    }

    const replyToId = reply_to as number | undefined;
    if (replyToId !== undefined && !(Number.isInteger(replyToId) && replyToId >= 1 && replyToId <= 2_147_483_647)) {
      throw new GatewayError('INVALID_ARGUMENT', `"reply_to" is the ID of a message: a whole number from 1, not ${replyToId}.`);
    }
    if (replyToId !== undefined) {
      // Check existence only; do not expose message text to the agent here.
      const found = await history.byIds(accountId, chat, [replyToId]);
      if (found.messages.length === 0) {
        throw new GatewayError('MESSAGE_NOT_FOUND', `Message ${replyToId} not found in ${chatLabel(chat)}: it was deleted or the id is wrong.`);
      }
    }
    const linkPreview = link_preview === true;
    const replyLink = replyToId !== undefined ? messageLink({ username: chat.username, peerKey: chat.peerKey, messageId: replyToId }) : null;
    const destination = chat.meta.broadcast === true
      ? `Publish to ${chatLabel(chat)} (channel ID ${chat.peerKey})`
      : `Message to ${chatLabel(chat)}`;
    const approval = writeGate.approvals.request({
      userId: ctx.principal.userId,
      accountId,
      kind: 'send',
      payload: { accountId, chatKey: chat.peerKey, text, ...(replyToId !== undefined ? { replyToId } : {}), ...(linkPreview ? { linkPreview } : {}) },
      title: `${destination}${replyToId !== undefined ? ` in reply to message ${replyLink ?? `#${replyToId}`}` : ''}`,
    });
    return { accountId, peerKey: chat.peerKey, text: `Message to ${chatLabel(chat)} is prepared.\n${confirmNote(approval, ctx)}` };
  },
});

const tgEditPost = defineTool({
  name: 'tg_edit_post',
  toolset: 'write',
  title: 'Edit a post or own message',
  strictInputHint: 'The settings of an op are keys of request_json; op=capabilities lists them.',
  description:
    'Prepares an in-place edit of a channel post or an own message (group, comment, private chat) and returns a preview; nothing changes until tg_confirm, called after the owner agrees. A typo: op=replace_range with request_json {"find":"teh","replacement":"the"}; the formatting stays. Other edits (formatting, the whole text, links, the card, media, a scheduled post): op=capabilities lists them.',
  input: {
    link: z.string().optional().describe('Link to the post or message.'),
    chat: z.string().optional().describe('Chat when using "id".'),
    id: z.number().int().positive().max(2_147_483_647).optional().describe('Message ID when using "chat".'),
    op: z.enum(['capabilities', LINK_EDIT, CARD_EDIT, MEDIA_EDIT, ...contentOps, ...specialOps]).optional().describe('The edit. capabilities lists the request_json of each.'),
    request_json: z.string().optional().describe('Settings of op: a JSON object written as a string.'),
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
    if (input.op === 'capabilities') return { text: EDIT_CAPABILITIES };
    const { request_json, op, ...given } = input;
    if (request_json !== undefined && op === undefined) throw new GatewayError('INVALID_ARGUMENT', 'request_json holds the settings of op: pass op too. op=capabilities lists them.');
    const args = { ...given, op, ...(request_json !== undefined ? editSettings(request_json, given, op) : {}) };
    const { response_format, special_options_json, media_source, media_options_json, preview_mode, preview_url, preview_size, preview_position, ...rest } = args;
    if (response_format !== undefined && op === undefined) throw new GatewayError('INVALID_ARGUMENT','Structured output requires op.');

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
      throw new GatewayError('INVALID_ARGUMENT', 'Pass op, the edit to make (replace_range fixes words and keeps the formatting, set_link_preview changes the link card), with its settings in request_json; op=capabilities lists them.');
    }
    const text = assertMessageText(args.text);
    const target = await locatePost(ctx, args);
    const { accountId, chatKey, postId } = target;
    const { write, approvals } = ctx.services.writeGate;
    // A whole new text that differs from a formatted post in one place changes that place: the formatting stays. Where the change
    // crosses formatting, the older form replaces the whole text and says that the formatting goes.
    if (args.link_preview === undefined) {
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
    if (post.caption && args.link_preview) throw new GatewayError('INVALID_ARGUMENT', 'Link previews apply only to text posts.');
    const linkPreview = args.link_preview ?? post.webpage;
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
  },
});

const tgReact = defineTool({
  name: 'tg_react',
  toolset: 'write',
  title: 'React to a message',
  description:
    'Prepares an emoji reaction to a post, a message or a comment and returns a preview with an approval_id; the reaction is set only after tg_confirm, which you call after the owner agrees. remove=true takes the account\'s reaction off. Only standard emoji: custom and paid reactions are not supported.',
  input: {
    link: z.string().optional().describe('t.me link to the message (a comment link works too).'),
    chat: z.string().optional().describe('Chat, when "link" is not given.'),
    id: z.number().int().positive().max(2_147_483_647).optional().describe('Message id, when "link" is not given.'),
    emoji: z.string().optional().describe('One emoji. Required unless remove=true.'),
    remove: z.boolean().optional().describe('true removes the reaction of the account from this message.'),
    account: accountArg,
  },
  readOnly: false,
  handler: async (args, ctx) => {
    const { writeGate } = ctx.services;
    const emoji = args.remove === true ? null : normalizeReactionEmoji(args.emoji);
    const where = await locateMessage(ctx, args);
    if (emoji !== null) writeGate.write.assertCanReact(where.accountId);

    const waiting = writeGate.approvals.findPending(
      ctx.principal.userId,
      'react',
      p => p.accountId === where.accountId && p.chatKey === where.chat.peerKey && p.messageId === where.messageId,
    );
    if (waiting) {
      throw new GatewayError('LIMIT_REACHED', `A reaction to this message is already prepared (${waiting.id}). Confirm or reject it with tg_confirm first.`);
    }

    const target = messageTarget(where);
    const approval = writeGate.approvals.request({
      userId: ctx.principal.userId,
      accountId: where.accountId,
      kind: 'react',
      payload: { accountId: where.accountId, chatKey: where.chat.peerKey, messageId: where.messageId, emoji, where: target },
      title: emoji !== null ? `Set the reaction ${emoji} on ${target}` : `Remove the account's reaction from ${target}`,
    });
    return { accountId: where.accountId, peerKey: where.chat.peerKey, text: `The reaction is prepared.\n${confirmNote(approval, ctx)}` };
  },
});

const tgJoin = defineTool({
  name: 'tg_join',
  toolset: 'write',
  title: 'Join a chat',
  description:
    'Prepares joining a channel or group (public or by invite link) and returns a preview with an approval_id; the account joins only after tg_confirm, which you call after the owner agrees. Joining does not pass the check of a gatekeeper bot: if the chat has one, tell the owner what it asks.',
  input: { ref: chatArg, account: accountArg },
  readOnly: false,
  handler: async (args, ctx) => {
    const { writeGate, resolver } = ctx.services;
    const accountId = ctx.account(args.account);
    const parsed = parseRef(args.ref);

    let payload: Record<string, unknown>;
    let label: string;
    if (parsed.chat.type === 'invite') {
      const invite = await resolver.invite(accountId, parsed.chat.hash);
      if (invite.member) return { accountId, text: 'The account is already a member of this chat.' };
      label = `the private chat "${unquotable(invite.title, 60) || 'untitled'}"${invite.members ? `, ${invite.members} members` : ''}${invite.requestNeeded ? ' (joining needs an admin to accept the request)' : ''}`;
      payload = { accountId, inviteHash: parsed.chat.hash, label };
    } else {
      const { chat } = await ctx.openChat(args.ref, accountId);
      if (chat.kind !== 'channel') throw new GatewayError('INVALID_ARGUMENT', 'Only channels and supergroups can be joined.');
      const card = await resolver.card(accountId, chat);
      if (card.isMember === true) return { accountId, peerKey: chat.peerKey, text: `The account is already a member of ${chatLabel(chat)}.` };
      label = `${chatLabel(chat)} (${card.type}${card.members !== null ? `, ${card.members} members` : ''})`;
      payload = { accountId, chatKey: chat.peerKey, label };
    }

    const approval = writeGate.approvals.request({ userId: ctx.principal.userId, accountId, kind: 'join', payload, title: `Join ${label}` });
    return { accountId, text: `Joining is prepared.\n${confirmNote(approval, ctx)}` };
  },
});

const tgPressButton = defineTool({
  name: 'tg_press_button',
  toolset: 'write',
  title: 'Press an inline button',
  description:
    'Prepares pressing an inline button under a message and returns a preview with an approval_id; it is pressed only after tg_confirm, which you call after the owner agrees. "row" and "button" are the place printed by tg_get_message: 2.1 is row 2, button 1. Only callback buttons work: links, web apps, logins, payments and games are refused, and links are never opened. The answer of the bot comes back with the confirmation.',
  input: {
    link: z.string().optional().describe('t.me link to the message with the button.'),
    chat: z.string().optional().describe('Chat, when "link" is not given.'),
    id: z.number().int().positive().max(2_147_483_647).optional().describe('Message id, when "link" is not given.'),
    row: z.number().int().min(1).max(100).describe('Row of the button, counted from 1.'),
    button: z.number().int().min(1).max(100).describe('Position of the button in its row, counted from 1.'),
    account: accountArg,
  },
  readOnly: false,
  handler: async (args, ctx) => {
    const { writeGate } = ctx.services;
    const where = await locateMessage(ctx, args);
    const { button, message } = await writeGate.write.findButton(where.accountId, where.chat, where.messageId, args.row, args.button);

    const waiting = writeGate.approvals.findPending(
      ctx.principal.userId,
      'press',
      p => p.accountId === where.accountId && p.chatKey === where.chat.peerKey && p.messageId === where.messageId && p.row === args.row && p.position === args.button,
    );
    if (waiting) {
      throw new GatewayError('LIMIT_REACHED', `Pressing this button is already prepared (${waiting.id}). Confirm or reject it with tg_confirm first.`);
    }

    // Bot-written labels are flattened to one line without markup in the preview.
    const label = unquotable(button.text, 64) || 'no label';
    const target = messageTarget(where);
    const approval = writeGate.approvals.request({
      userId: ctx.principal.userId,
      accountId: where.accountId,
      kind: 'press',
      payload: {
        accountId: where.accountId,
        chatKey: where.chat.peerKey,
        messageId: where.messageId,
        row: args.row,
        position: args.button,
        fingerprint: button.fingerprint,
        label,
        where: target,
      },
      title: `Press the callback button "${label}" (row ${args.row}, button ${args.button}) under ${target}, sent by ${formatAuthor(message.author, message.out)}`,
    });
    return { accountId: where.accountId, peerKey: where.chat.peerKey, text: `Pressing the button is prepared.\n${confirmNote(approval, ctx)}` };
  },
});

const tgConfirm = defineTool({
  name: 'tg_confirm',
  toolset: 'write',
  title: 'Confirm or reject a write request',
  description:
    'Second step of every write tool (tg_send, tg_edit_post, tg_react, tg_join, tg_press_button, tg_manage): those only prepare a request and return a preview with an approval_id, and nothing happens in Telegram until tg_confirm approves it. Call it only after the owner has seen the preview and clearly agreed. A request lives for 30 minutes.',
  input: {
    approval_id: z.string().describe('Request id like ap_1a2b3c4d5e, returned by the write tool.'),
    action: z.enum(['approve', 'reject', 'status']).optional().describe('approve (default), reject, or status (read only).'),
    text: z.string().optional().describe("For approve: the owner's own wording that replaces the prepared text, up to 4096 characters."),
    account: z.string().optional().describe('Not needed: the request knows its account. Another account is refused.'),
  },
  readOnly: false,
  handler: async (args, ctx) => {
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
  },
});

export const WRITE_TOOLS: ToolDef[] = [tgReply, tgSend, tgEditPost, tgReact, tgJoin, tgPressButton, tgManage, tgConfirm] as unknown as ToolDef[];
