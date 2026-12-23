import { SpecialPostService, type SpecialPlan } from '../services/specialPost.js';
import { SPECIAL_EDIT } from '../services/specialPayload.js';
/**
 * Write gateway for actions that change Telegram state. Each action starts
 * as a request with a preview and executes after `tg_confirm`.
 * The gateway does not write or launch anything autonomously.
 */
import { GatewayError } from '../core/errors.js';
import { ScopePolicy, type ScopeAction } from '../policy/scopes.js';
import type { Runtime } from '../runtime.js';
import type { CommentsService } from '../services/comments.js';
import type { DialogsService } from '../services/dialogs.js';
import type { DirectService } from '../services/direct.js';
import type { HistoryService } from '../services/history.js';
import { PostMediaService, type MediaPlan } from '../services/postMedia.js';
import { MEDIA_EDIT } from '../services/mediaPayload.js';
import { lockScope, WriteService } from '../services/write.js';
import { MessageActions, type DeletePlan, type LeavePlan, type PinPlan, type ReadPlan, type VotePlan } from '../services/messageActions.js';
import { CARD_EDIT, type CardPlan } from '../services/cardEdit.js';
import { CONTENT_EDIT, type ContentPlan } from '../services/contentEdit.js';
import { LINK_EDIT, type LinkPlan } from '../services/linkEdit.js';
import type { EntityRecord } from '../storage/port.js';
import { SqliteStorage } from '../storage/sqlite.js';
import { DEFAULT_PARTS_MAX, DEFAULT_SCHEDULE_LEAD_SECONDS } from '../core/config.js';
import { SendService } from '../services/send.js';
import { SendCancel, type CancelPlan } from '../services/sendCancel.js';
import { SEND_CANCEL, SEND_CHECKLIST, SEND_INTENT, SEND_SUGGESTION } from '../services/sendPayload.js';
import { ChecklistChanges, type ChecklistChange } from '../services/checklist.js';
import { SuggestionAnswers, type SuggestionAnswer } from '../services/suggestion.js';
import { SendPlans, type SendPlansDeps } from '../services/sendPlan.js';
import { join } from 'node:path';
import { AssetService } from '../services/assets.js';
import { Approvals } from './approvals.js';
import { AssetStore } from './assetStore.js';
import { SendStore } from './sendStore.js';
import { QueuePublished } from './queuePublished.js';
import { peerKeyOfPeer } from '../core/entities.js';
import { WriteStore } from './store.js';
import type { OpenUrl } from '../services/urlFile.js';

export interface WriteGate {
  store: WriteStore;
  approvals: Approvals;
  write: WriteService;
  media: PostMediaService;
  special: SpecialPostService;
  /** Structured publishing: immutable intents, their previews and delivery journal. */
  sendPlans: SendPlans;
  sendCancel: SendCancel;
  /** Marking and adding items of a checklist that exists. */
  checklists: ChecklistChanges;
  /** Approving and declining posts suggested in the direct messages of a channel. */
  suggestions: SuggestionAnswers;
  send: SendService;
  sendStore: SendStore;
  /** Files staged by clients for publishing. */
  assets: AssetService;
  /** Deleting, pinning, voting, marking read and leaving. */
  actions: MessageActions;
  /** What Telegram says of queue entries it published: a processed video of a request becomes its post. */
  queuePublished: QueuePublished;
}

export interface WriteGateDeps {
  ownerToolsets?: boolean;
  runtime: Runtime;
  comments: CommentsService;
  direct: DirectService;
  history: HistoryService;
  dialogs: DialogsService;
  now?: () => number;
  /** Opens the connection of a download of a file a request names by URL. Tests replace it. */
  openUrl?: OpenUrl;
  /** Records a download of a file a request names by URL in the audit journal. */
  audit?: SendPlansDeps['audit'];
}

export function buildWriteGate(deps: WriteGateDeps): WriteGate {
  const { runtime } = deps;
  const { storage, log } = runtime;
  if (!(storage instanceof SqliteStorage)) {
    throw new GatewayError('UNAVAILABLE', 'The write gate needs the SQLite storage.');
  }
  const now = deps.now ?? (() => Date.now());
  const store = new WriteStore(storage, now);
  const approvals = new Approvals({ store, log: log.child('approvals'), now });

  // Recheck scopes at execution: between preview and confirmation,
  // the owner may have closed the chat or changed private-chat access.
  const scopes = new ScopePolicy(storage);
  const chatOf = (approval: { userId: string }, accountId: string, chatKey: string, action: ScopeAction): EntityRecord => {
    if (!storage.accounts.hasAccess(approval.userId, accountId)) throw new GatewayError('ACCESS_DENIED', 'This account is no longer granted to your profile.');
    const chat = storage.entities.get(accountId, chatKey);
    if (!chat) throw new GatewayError('CHAT_NOT_FOUND', `Chat ${chatKey} is no longer known to account ${accountId}.`);
    scopes.assertAllowed(approval.userId, accountId, chat, action);
    return chat;
  };

  const profileCanWrite = (userId: string): boolean => !deps.ownerToolsets || storage.users.get(userId)?.managedWrites === true;
  const write = new WriteService({ tg: runtime.tg, store, comments: deps.comments, history: deps.history,
    mentionUser: (accountId, id) => storage.entities.get(accountId, id),
    profileCanWrite,
    postChat: (context, key) => chatOf(context, context.accountId, key, 'read'),
    limits: runtime.config.writeLimits, now, log: log.child('write') });

  const media = new PostMediaService({ write, history:deps.history, store, home:runtime.config.home, tg:runtime.tg,
    // The asset service is made further down; it is reached only when an edit is prepared or confirmed.
    assets: { resolve: (...args) => assets.resolve(...args), openForSend: record => assets.openForSend(record), delivered: (...args) => assets.delivered(...args) },
    chat:(userId, target) => chatOf({userId},target.accountId,target.chatKey,'read') });
  const special = new SpecialPostService({write,tg:runtime.tg,store,now,
    chat:(userId,target)=>chatOf({userId},target.accountId,target.chatKey,'read'),
    queueEntryMoves:(telegramUserId,chatKey,entry,until)=>new SendStore(storage, now).keepEntryUntil(telegramUserId,chatKey,entry,until),
    queueEntryMoved:(telegramUserId,chatKey,entry,due,certain)=>new SendStore(storage, now).entryMoved(telegramUserId,chatKey,entry,due,certain)});
  approvals.register(SPECIAL_EDIT,approval=>special.execute(approval.userId,approval.payload as unknown as SpecialPlan,approval.id));
  approvals.register(MEDIA_EDIT, approval => media.execute(approval.userId,approval.payload as unknown as MediaPlan,approval.id));

  approvals.register(
    'reply',
    async approval => {
      const p = approval.payload as { accountId: string; chatKey: string; postId: number; text: string; sendAs?: 'account' | 'channel'; commentId?: number; linkPreview?: boolean };
      const sent = await write.reply({ userId: approval.userId, accountId: p.accountId }, chatOf(approval, p.accountId, p.chatKey, 'read'), p.postId, p.text, {
        sendAs: p.sendAs,
        commentId: p.commentId,
        linkPreview: p.linkPreview,
      });
      return { summary: sent.link ? `Sent: ${sent.link}` : 'Sent', data: { link: sent.link, message_id: sent.messageId } };
    },
    { editable: true },
  );


  approvals.register('edit', async approval => {
    const p = approval.payload as { accountId: string; chatKey: string; postId: number; revision: string; text: string; linkPreview: boolean };
    const { changed, link } = await write.editPost({ userId: approval.userId, accountId: p.accountId }, p.chatKey, p.postId, p.revision, p.text, p.linkPreview);
    return { summary: `${changed ? 'Edited' : 'Already up to date'}: ${link ?? `message #${p.postId} (chat ID ${p.chatKey})`}`, data: { message_id: p.postId, link, changed } };
  }, { editable: true });

  approvals.register(LINK_EDIT, approval => write.executePostEdit(approval.userId, approval.payload as unknown as LinkPlan, approval.id));

  approvals.register(CARD_EDIT, approval => write.executePostEdit(approval.userId, approval.payload as unknown as CardPlan, approval.id));

  approvals.register(CONTENT_EDIT, approval => write.executePostEdit(approval.userId, approval.payload as unknown as ContentPlan, approval.id));

  approvals.register('react', async approval => {
    const p = approval.payload as { accountId: string; chatKey: string; telegramUserId?: string; messageId: number; emoji: string | null; where: string };
    await write.react({ userId: approval.userId, accountId: p.accountId, telegramUserId: p.telegramUserId }, chatOf(approval, p.accountId, p.chatKey, 'read'), p.messageId, p.emoji);
    return { summary: p.emoji ? `Reaction ${p.emoji} is set on ${p.where}` : `The reaction is removed from ${p.where}` };
  });

  approvals.register('join', async approval => {
    const p = approval.payload as { accountId: string; chatKey?: string; inviteHash?: string; telegramUserId?: string; label: string };
    const joined = await write.join(
      { userId: approval.userId, accountId: p.accountId, telegramUserId: p.telegramUserId },
      { chat: p.chatKey ? chatOf(approval, p.accountId, p.chatKey, 'read') : undefined, inviteHash: p.inviteHash },
    );
    if (joined.outcome === 'requested') return { summary: `A join request to ${p.label} is sent: an admin of the chat has to accept it.`, data: { outcome: joined.outcome } };
    if (joined.outcome === 'already') return { summary: `The account is already a member of ${p.label}.`, data: { outcome: joined.outcome } };
    return { summary: `The account joined ${p.label}. If a gatekeeper bot asks for a check there, tell the owner: such checks usually expire within a minute.`, data: { outcome: joined.outcome } };
  });

  approvals.register('press', async approval => {
    const p = approval.payload as { accountId: string; chatKey: string; telegramUserId?: string; messageId: number; row: number; position: number; fingerprint: string; label: string; where: string };
    const pressed = await write.press({ userId: approval.userId, accountId: p.accountId, telegramUserId: p.telegramUserId }, chatOf(approval, p.accountId, p.chatKey, 'read'), {
      messageId: p.messageId,
      row: p.row,
      position: p.position,
      fingerprint: p.fingerprint,
    });
    const what = `The button "${p.label}" under ${p.where} is pressed`;
    if (pressed.botSilent) {
      return { summary: `${what}, but the bot did not answer in time. Read the chat to see whether anything changed; do not press it again blindly.`, data: { bot_silent: true } };
    }
    // Bot responses are untrusted text returned inside the untrusted-content boundary.
    return { summary: `${what}.`, data: { bot_answer: pressed.answer, bot_alert: pressed.alert, bot_url: pressed.url } };
  });

  const actions = new MessageActions({ tg: runtime.tg, history: deps.history, dialogs: deps.dialogs, now, profileCanWrite,
    chat: (userId, accountId, chatKey, action) => chatOf({ userId }, accountId, chatKey, action),
    record: entry => {
      // A journal entry that cannot be written must not turn a completed action into an error that prompts a second one.
      try { store.recordWrite(entry); } catch (err) { log.error('could not record a completed action', { kind: entry.kind, error: (err as Error).message }); }
    } });
  approvals.register('delete', approval => actions.delete(approval.userId, approval.payload as unknown as DeletePlan));
  approvals.register('pin', approval => actions.pin(approval.userId, approval.payload as unknown as PinPlan));
  approvals.register('vote', approval => actions.vote(approval.userId, approval.payload as unknown as VotePlan));
  approvals.register('mark_read', approval => actions.markRead(approval.userId, approval.payload as unknown as ReadPlan));
  approvals.register('leave', approval => actions.leave(approval.userId, approval.payload as unknown as LeavePlan));

  const assetStore = new AssetStore(storage, now);
  const assets = new AssetService({
    store: assetStore, dir: join(runtime.config.home, 'staging'), policy: runtime.config.uploads, now, log: log.child('assets'),
    urlFiles: () => runtime.config.urlFiles === true,
    // Checked on every staging request: a revoked grant stops the next chunk.
    authorize: (userId, accountId) => {
      if (!storage.accounts.hasAccess(userId, accountId)) throw new GatewayError('ACCESS_DENIED', 'This account is not granted to your profile.');
      if (!profileCanWrite(userId)) throw new GatewayError('ACCESS_DENIED', 'This profile is read-only.');
    },
  });
  const accountLabel = (accountId: string): string => {
    const account = storage.accounts.get(accountId);
    return `account ${accountId}${account?.username ? ` (@${account.username})` : ''}`;
  };
  const sendStore = new SendStore(storage, now);
  // Telegram's word about entries of a schedule queue that left it: a message it held for a request of the gateway, a video it processed, becomes its post.
  const queuePublished = new QueuePublished({ store: sendStore, now, log: log.child('send') });
  runtime.pool.observeQueue?.((accountId, telegramUserId, update) => {
    const chatKey = peerKeyOfPeer(update.peer);
    if (chatKey) queuePublished.observe(accountId, telegramUserId, chatKey, update.messages, update.sentMessages);
  });
  const send = new SendService({ tg: runtime.tg, store: sendStore, journal: store, write, history: deps.history, direct: deps.direct, profileCanWrite, now, assets,
    chat: (userId, accountId, chatKey, action) => chatOf({ userId }, accountId, chatKey, action),
    mentionUser: (accountId, id) => storage.entities.get(accountId, id),
    minLeadSeconds: runtime.config.scheduleMinLeadSeconds ?? DEFAULT_SCHEDULE_LEAD_SECONDS, log: log.child('send'),
    starsDayMax: () => runtime.config.starsDayMax ?? 0,
    queueJournaled: (accountId, telegramUserId, chatKey, since) => queuePublished.replay(accountId, telegramUserId, chatKey, since) });
  // Assigned below: both need what the other one knows, and neither is used before both exist.
  let sendCancel!: SendCancel;
  const sendPlans = new SendPlans({ healCancellation: (userId, intentId) => sendCancel.heal(userId, intentId), partsMax: runtime.config.sendPartsMax ?? DEFAULT_PARTS_MAX, urlFiles: () => runtime.config.urlFiles === true, starsDayMax: () => runtime.config.starsDayMax ?? 0, send, store: sendStore, approvals, tg: runtime.tg, history: deps.history, now, log: log.child('send'),
    transaction: fn => storage.transaction(fn),
    hasAccount: (userId, accountId) => storage.accounts.hasAccess(userId, accountId),
    holdAssets: (intentId, assetIds) => assetStore.hold(intentId, assetIds), assets, ...(deps.openUrl ? { openUrl: deps.openUrl } : {}), ...(deps.audit ? { audit: deps.audit } : {}),
    stagedAs: (userId, accountId, file) => assetStore.matching(userId, accountId, file),
    assetsDelivered: intentId => assets.delivered(assetStore.assetsOf(intentId)),
    accountLabel });
  // The approval carries identifiers only; the plan and its text cannot be replaced at confirmation.
  approvals.register(SEND_INTENT, approval => sendPlans.execute(approval.id, approval.userId));
  sendCancel = new SendCancel({ store: sendStore, approvals, tg: runtime.tg, now, log: log.child('send'), profileCanWrite,
    transaction: fn => storage.transaction(fn), executed: userId => store.listApprovals(userId, ['executed']).filter(approval => approval.kind === SEND_CANCEL),
    // The lock that edits of the queue take: neither can change an entry the other has just checked.
    withQueueLock: (telegramUserId, chatKey, entries, work) => write.withPostLocks(`${lockScope(telegramUserId, chatKey)}/scheduled`, entries, work),
    own: (userId, intentId) => sendPlans.own(intentId, userId),
    chat: (userId, accountId, chatKey, action) => chatOf({ userId }, accountId, chatKey, action), accountLabel });
  approvals.register(SEND_CANCEL, approval => sendCancel.execute(approval.id, approval.userId, approval.payload as unknown as CancelPlan));
  const checklists = new ChecklistChanges({ tg: runtime.tg, history: deps.history, approvals,
    chat: (userId, accountId, chatKey, action) => chatOf({ userId }, accountId, chatKey, action),
    premium: (account, telegramUserId) => send.accountPremium({ account, telegram_user_id: telegramUserId }),
    limits: (accountId, telegramUserId) => write.specialLimits(accountId, telegramUserId), profileCanWrite });
  approvals.register(SEND_CHECKLIST, approval => checklists.execute(approval.userId, approval.payload as unknown as ChecklistChange));
  const suggestions = new SuggestionAnswers({ tg: runtime.tg, history: deps.history, approvals, store: sendStore,
    chat: (userId, accountId, chatKey, action) => chatOf({ userId }, accountId, chatKey, action),
    limits: (accountId, telegramUserId) => write.suggestLimits(accountId, telegramUserId),
    balance: (account, telegramUserId) => send.starsBalance({ account, telegram_user_id: telegramUserId }),
    starsDayMax: () => runtime.config.starsDayMax ?? 0, profileCanWrite, now, log: log.child('suggestion') });
  approvals.register(SEND_SUGGESTION, approval => suggestions.execute(approval.id, approval.userId, approval.payload as unknown as SuggestionAnswer));

  return { store, approvals, write, media, special, sendPlans, send, sendCancel, checklists, suggestions, sendStore, assets, actions, queuePublished };
}
