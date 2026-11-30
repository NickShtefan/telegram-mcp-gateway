/**
 * Publishing intents: an exact request becomes one immutable plan with a digest, a paged preview
 * and, once every page has been issued, a single approval. Confirmation executes the plan once;
 * status and recovery only observe.
 */
import { randomBytes } from 'node:crypto';
import { Api } from 'teleproto';
import { GatewayError, type GatewayErrorCode } from '../core/errors.js';
import type { Logger } from '../core/log.js';
import type { Tg } from '../core/tg.js';
import { hidingCharacters } from '../policy/envelope.js';
import type { EntityRecord } from '../storage/port.js';
import type { Approvals } from '../writegate/approvals.js';
import type { IntentRecord, IntentState, SendStore, StepRecord } from '../writegate/sendStore.js';
import type { HistoryService } from './history.js';
import { entityOf, parseSpans, type Span } from './postEntities.js';
import type { SendOutcome, SendService } from './send.js';
import { compileMarkup, normalizeCompiled, renderHtml } from './sendMarkup.js';
import { AUTO_DEDUPE_MS, autoKey, idempotencyLookups, planDigest, resolveSchedule, retainedSince, SEND_CONTRACT, SEND_INTENT,
  type PrepareRequest, type SendPlan, type TextPlan } from './sendPayload.js';
import { httpUrl, readCard, sameCardUrl, type Size } from './webPreview.js';

function invalid(message: string): never { throw new GatewayError('INVALID_ARGUMENT', message); }

/** Body bytes of one preview page: below the output limits of common MCP clients. */
const PAGE_BYTES = 8 * 1024;
/** Private plan and preview text of a settled intent are dropped after this long. */
const CONTENT_RETENTION_MS = 7 * 86_400_000;
/** Compact intent rows one profile may hold; new preparations are refused beyond it. */
export const INTENT_QUOTA = 5000;

export interface PrepareInput {
  userId: string;
  accountId: string;
  chat: EntityRecord;
  /** Gateway-written description of the destination for the preview. */
  destination: string;
  content: string | undefined;
  request: PrepareRequest;
}

export interface PreviewPage {
  intent: IntentRecord;
  page: number;
  text: string;
  /** Present once every page has been issued. */
  approvalId: string | null;
}

export type PrepareResult = { fresh: true; page: PreviewPage } | { fresh: false; intent: IntentRecord; steps: StepRecord[] };

export interface SendPlansDeps {
  send: SendService;
  store: SendStore;
  approvals: Approvals;
  tg: Tg;
  history: HistoryService;
  accountLabel(accountId: string): string;
  transaction<T>(fn: () => T): T;
  now(): number;
  log: Logger;
}

function utc(unix: number): string {
  return new Date(unix * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

/** The same moment on the gateway host's clock, when that differs from UTC. */
function hostTime(unix: number): string {
  const offset = -new Date(unix * 1000).getTimezoneOffset();
  if (offset === 0) return '';
  const abs = Math.abs(offset);
  const zone = `${offset > 0 ? '+' : '-'}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  return `, ${utc(unix + offset * 60).slice(11)} UTC${zone} on the gateway host`;
}

function bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/** Split at line breaks; a single line longer than a page is cut between code points. */
export function paginate(body: string, firstBudget: number, budget: number): string[] {
  const pages: string[] = [];
  let current = '';
  const room = () => (pages.length === 0 ? firstBudget : budget);
  for (const line of body.split('\n')) {
    let rest = line;
    for (;;) {
      const piece = current === '' ? rest : `${current}\n${rest}`;
      if (bytes(piece) <= room()) { current = piece; break; }
      if (current !== '') { pages.push(current); current = ''; continue; }
      let cut = '';
      for (const ch of rest) {
        if (bytes(cut + ch) > room()) break;
        cut += ch;
      }
      // Always make progress, even when one character exceeds a tiny budget.
      if (cut === '') cut = String.fromCodePoint(rest.codePointAt(0)!);
      pages.push(cut);
      rest = rest.slice(cut.length);
      if (rest === '') break;
    }
  }
  if (current !== '' || pages.length === 0) pages.push(current);
  return pages;
}

function describeHidden(text: string): string | null {
  const counts = new Map<string, number>();
  for (const ch of hidingCharacters(text)) {
    const code = 'U+' + ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  if (counts.size === 0) return null;
  return `Invisible characters are kept as written: ${[...counts].map(([code, n]) => `${code} x${n}`).join(', ')}.`;
}

export class SendPlans {
  constructor(private readonly deps: SendPlansDeps) {}

  // ---------- plan construction ----------

  private async linkPreview(plan: TextPlan, request: PrepareRequest): Promise<TextPlan['link_preview']> {
    const requested = request.link_preview;
    if (requested === undefined || requested === 'off') return null;
    const size: Size = request.preview_size ?? 'auto';
    const position = request.preview_position ?? 'bottom';
    const automatic = requested === 'auto';
    if (!automatic && !httpUrl(requested)) invalid('link_preview is "off", "auto" or one absolute http(s) URL without credentials.');
    const linkEntities = plan.entities.filter(s => s.type === 'text_url').map(entityOf);
    const probe = await this.deps.tg.invoke(plan.account, new Api.messages.GetWebPagePreview(
      automatic ? { message: plan.text, entities: linkEntities } : { message: requested }), { expectedTelegramUserId: plan.telegram_user_id });
    const card = readCard(probe.media);
    if (card.kind === 'off') {
      invalid(automatic ? 'Telegram found no link to preview in this text. Use "link_preview":"off" or pass the URL.' : 'Telegram has no preview card for this URL.');
    }
    if (card.kind !== 'ready') invalid(`${card.reason} ${card.pending ? 'Prepare again in a few seconds.' : 'Use "link_preview":"off" or another URL.'}`);
    // Never substitute a different page for the one the author named.
    if (!automatic && !sameCardUrl(card.settings.url, requested)) {
      invalid(`Telegram resolves this link to ${card.settings.url}. Pass that URL as link_preview to use its card.`);
    }
    if (size !== 'auto' && !card.resizable) invalid('Telegram does not allow a forced media size for this preview card. Omit preview_size.');
    return { url: automatic ? card.settings.url : requested, size, position };
  }

  private async textPlan(input: PrepareInput, telegramUserId: string): Promise<{ plan: TextPlan; notes: string[] }> {
    const { content, request, chat } = input;
    if (content === undefined || content === '') invalid('op=prepare with kind=text needs "content": the message text.');
    if (content.includes('\r')) invalid('content contains carriage returns. Use \\n line breaks.');
    if (/\p{Cs}/u.test(content)) invalid('content contains an unpaired UTF-16 surrogate.');
    const format = request.format ?? 'markdown';
    for (const entity of request.entities ?? []) {
      if (entity.type === 'text_url' && !entity.url) invalid('request_json.entities: text_url needs "url".');
    }
    const compiled = format === 'plain'
      ? normalizeCompiled({ text: content, spans: request.entities ? parseSpans(JSON.stringify(request.entities)) : [] })
      : compileMarkup(content, format);
    if (compiled.text === '') invalid('The message text is empty.');
    const notes: string[] = [];
    if (content.trim() !== content) notes.push('Whitespace at the start or end was dropped: Telegram does not keep it.');
    const hidden = describeHidden(compiled.text);
    if (hidden) notes.push(hidden);
    if (format === 'markdown' && /^(?:#{1,6} \S|\|.+\|[ \t]*$)/m.test(compiled.text)) {
      notes.push('Heading and table syntax stays literal text in kind=text.');
    }
    if (request.topic !== undefined && chat.meta.forum !== true) invalid('topic applies to forum chats only.');
    const plan: TextPlan = {
      contract: SEND_CONTRACT, kind: 'text', account: input.accountId, telegram_user_id: telegramUserId, chat: chat.peerKey,
      text: compiled.text, entities: compiled.spans as Span[], link_preview: null,
      reply_to: request.reply_to ?? null, topic: request.topic ?? null,
      silent: request.silent === true, clear_draft: request.clear_draft === true,
      schedule_at: request.schedule ? resolveSchedule(request.schedule, this.deps.now()) : null,
      verify: request.verify ?? 'required', max_stars: 0,
    };
    plan.link_preview = await this.linkPreview(plan, request);
    return { plan, notes };
  }

  private previewPages(plan: SendPlan, intentId: string, digest: string, input: PrepareInput, notes: string[]): string[] {
    const options = [
      plan.link_preview ? `link preview ${plan.link_preview.url} (${plan.link_preview.position}${plan.link_preview.size === 'auto' ? '' : ', ' + plan.link_preview.size})` : 'link preview off',
      ...(plan.reply_to !== null ? [`reply to message ${plan.reply_to}`] : []), ...(plan.topic !== null ? [`forum topic ${plan.topic}`] : []),
      ...(plan.silent ? ['silent'] : []), ...(plan.clear_draft ? ['clears the chat draft'] : []),
      ...(plan.verify === 'receipt_only' ? ['no read-back (receipt only)'] : []),
    ];
    const length = [...plan.text].length;
    const header = [
      `Prepared, nothing sent yet: tg_send v${plan.contract} kind=${plan.kind}, intent ${intentId}, digest ${digest.slice(0, 12)}.`,
      `To: ${input.destination}. From: ${this.deps.accountLabel(plan.account)}, Telegram ID ${plan.telegram_user_id}.`,
      plan.schedule_at === null ? 'When: immediately after confirmation. Result: 1 message.'
        : `When: scheduled for ${utc(plan.schedule_at)} UTC${hostTime(plan.schedule_at)}. Result: 1 entry in the Telegram schedule queue, published at that time.`,
      `Options: ${options.join('; ')}.`,
      ...notes.map(note => `Note: ${note}`),
      plan.entities.length
        ? `Text, ${length} characters, ${plan.entities.length} formatted ranges shown as HTML tags:`
        : `Text, ${length} characters, no formatting:`,
    ].join('\n');
    const body = plan.entities.length ? renderHtml(plan.text, plan.entities) : plan.text;
    const chunks = paginate(body, Math.max(1024, PAGE_BYTES - bytes(header)), PAGE_BYTES);
    return chunks.map((chunk, index) => {
      const head = index === 0 ? header : `Preview of intent ${intentId}, page ${index + 1} of ${chunks.length}. The text continues:`;
      return `${head}\n<<<\n${chunk}\n>>>`;
    });
  }

  // ---------- preparation ----------

  /** An earlier intent this request repeats, under its client key or as identical gateway-keyed content. */
  private existing(input: PrepareInput, chatKey: string, digest: string): { found: IntentRecord | null; key: string; auto: boolean } {
    const now = this.deps.now();
    const supplied = input.request.idempotency_key;
    if (supplied === undefined) {
      const recent = this.deps.store.latestAuto(input.userId, input.accountId, chatKey, digest, now - AUTO_DEDUPE_MS);
      const current = recent ? this.expireIfDue(recent) : null;
      // A refused, rejected or lapsed preview never reached Telegram: the same content may be prepared again.
      const live = current && !['not_sent', 'rejected', 'expired'].includes(current.state) ? current : null;
      return { found: live, key: autoKey(digest, now, randomBytes(6).toString('hex')), auto: true };
    }
    const { create, lookups } = idempotencyLookups(supplied, now);
    for (const key of lookups) {
      const found = this.deps.store.byKey(input.userId, input.accountId, chatKey, key);
      if (!found) continue;
      if (found.digest !== digest) {
        throw new GatewayError('IDEMPOTENCY_CONFLICT', `idempotency_key "${supplied}" already belongs to intent ${found.id} with different content or options. Use a new key for a new request.`);
      }
      return { found: this.expireIfDue(found), key, auto: false };
    }
    return { found: null, key: create, auto: false };
  }

  private expireIfDue(intent: IntentRecord): IntentRecord {
    if (intent.state !== 'prepared' || intent.expiresAt > this.deps.now()) return intent;
    this.deps.store.transition(intent.id, ['prepared'], 'expired');
    return this.deps.store.get(intent.id)!;
  }

  async prepare(input: PrepareInput): Promise<PrepareResult> {
    const { store, send } = this.deps;
    const kind = input.request.kind ?? 'text';
    send.assertAccess(input.userId, { account: input.accountId, chat: input.chat.peerKey });
    const telegramUserId = (await this.deps.tg.whoami(input.accountId)).tgUserId;
    const { plan, notes } = await this.textPlan(input, telegramUserId);
    if (plan.kind !== kind) invalid(`Kind "${kind}" is not available in this gateway build.`);
    if (plan.reply_to !== null) {
      // Existence only: the text of the target is not shown here.
      const found = await this.deps.history.byIds(plan.account, input.chat, [plan.reply_to], { expectedTelegramUserId: telegramUserId });
      if (found.messages.length === 0) throw new GatewayError('MESSAGE_NOT_FOUND', `Message ${plan.reply_to} was not found in this chat: it was deleted or the ID is wrong.`);
    }
    await send.preflight(input.userId, plan, 'prepare');

    const digest = planDigest(plan);
    const now = this.deps.now();
    // Lookup and insert are one synchronous transaction: two identical requests cannot both create an intent.
    const { intent, fresh } = this.deps.transaction(() => {
      const earlier = this.existing(input, plan.chat, digest);
      if (earlier.found) return { intent: earlier.found, fresh: false };
      if (store.count(input.userId) >= INTENT_QUOTA) {
        throw new GatewayError('LIMIT_REACHED', `This profile holds ${INTENT_QUOTA} publishing records, the gateway limit. Older records are removed as their retention ends.`);
      }
      const id = `in_${randomBytes(6).toString('hex')}`;
      return { fresh: true, intent: store.create({
        id, userId: input.userId, accountId: plan.account, telegramUserId, chatKey: plan.chat, kind: plan.kind, contract: plan.contract,
        digest, idemKey: earlier.key, idemAuto: earlier.auto, expiresAt: now + this.deps.approvals.ttl,
        plan: plan as unknown as Record<string, unknown>, preview: this.previewPages(plan, id, digest, input, notes),
        // Chosen once, before any network attempt, and reused by every later observation of this step.
        randomIds: [[randomBytes(8).readBigInt64BE().toString()]],
      }) };
    });
    if (!fresh) return { fresh: false, intent, steps: store.steps(intent.id) };
    return { fresh: true, page: this.issue(intent, 0) };
  }

  // ---------- preview ----------

  private own(intentId: string, userId: string): IntentRecord {
    const intent = this.deps.store.get(intentId);
    // Another profile's intent is indistinguishable from a missing one.
    if (!intent || intent.userId !== userId) throw new GatewayError('NOT_FOUND', `Intent "${intentId}" not found.`);
    return intent;
  }

  /** Hand one page to the client and, with the last page, the approval that can execute the plan. */
  private issue(intent: IntentRecord, page: number): PreviewPage {
    const { store, approvals } = this.deps;
    const pages = intent.preview!;
    store.issuePage(intent.id, page);
    let current = store.get(intent.id)!;
    if (current.pagesIssued >= current.pages && current.approvalId === null) {
      const plan = current.plan as unknown as SendPlan;
      const approval = approvals.request({
        userId: current.userId, accountId: current.accountId, kind: SEND_INTENT,
        payload: { intentId: current.id, accountId: current.accountId, chatKey: current.chatKey, digest: current.digest },
        title: `Send the approved ${plan.kind} plan ${current.id} (digest ${current.digest.slice(0, 12)}).`,
      });
      // A concurrent reader of the last page may have bound its own approval first: keep exactly one.
      if (!store.bindApproval(current.id, approval.id, approval.expiresAt)) approvals.reject(approval.id, current.userId);
      current = store.get(intent.id)!;
    }
    const last = page === current.pages - 1;
    const footer = current.approvalId !== null && last
      ? `Show this preview to the owner in full. Only after they clearly agree: tg_confirm approval_id ${current.approvalId} (expires ${utc(Math.floor(current.expiresAt / 1000))} UTC). To cancel: tg_confirm with action=reject.`
      : `Page ${page + 1} of ${current.pages}. Continue with tg_send op=preview request_json {"intent_id":"${current.id}","page":${page + 1}}. The approval_id is issued with the last page.`;
    return { intent: current, page, text: `${pages[page]}\n${footer}`, approvalId: last ? current.approvalId : null };
  }

  /** Re-read an issued page or take the next one. Local only: no Telegram call. */
  preview(userId: string, intentId: string, page: number | undefined, digest?: string): PreviewPage {
    const intent = this.expireIfDue(this.own(intentId, userId));
    if (digest !== undefined && !intent.digest.startsWith(digest)) {
      throw new GatewayError('EDIT_CONFLICT', 'This digest does not belong to the intent. Prepare the request again.');
    }
    if (intent.preview === null) throw new GatewayError('NOT_FOUND', `The preview of intent ${intent.id} is no longer stored. Its state is ${intent.state}.`);
    if (intent.state === 'expired') throw new GatewayError('LIMIT_REACHED', `Intent ${intent.id} expired before confirmation. Nothing was sent: prepare it again.`);
    const wanted = page ?? Math.min(intent.pagesIssued, intent.pages - 1);
    if (wanted >= intent.pages) invalid(`Intent ${intent.id} has ${intent.pages} preview page(s), numbered from 0.`);
    if (wanted > intent.pagesIssued) {
      throw new GatewayError('INVALID_ARGUMENT', `Pages are issued in order. The next page of intent ${intent.id} is ${intent.pagesIssued}.`);
    }
    if (intent.state !== 'prepared') {
      // Settled plans stay readable, but reading them never creates an approval.
      return { intent, page: wanted, text: `${intent.preview[wanted]}\nThis intent is ${intent.state}; the preview is shown for reference.`, approvalId: null };
    }
    return this.issue(intent, wanted);
  }

  // ---------- execution ----------

  private settle(intent: IntentRecord, outcome: SendOutcome): void {
    this.deps.store.transition(intent.id, ['executing'], outcome.state, outcome.result);
  }

  /** Executor of the approval: runs the plan exactly once. */
  async execute(approvalId: string, userId: string): Promise<{ summary: string; data: Record<string, unknown> }> {
    const { store } = this.deps;
    const intent = store.byApproval(approvalId);
    if (!intent || intent.userId !== userId || intent.plan === null) throw new GatewayError('NOT_FOUND', 'The approved plan no longer exists. Prepare it again.');
    const plan = intent.plan as unknown as SendPlan;
    if (planDigest(plan) !== intent.digest) throw new GatewayError('EDIT_CONFLICT', 'The stored plan does not match its approved digest. Nothing was sent.');
    if (!store.transition(intent.id, ['prepared'], 'executing')) {
      throw new GatewayError('EDIT_CONFLICT', `Intent ${intent.id} is ${store.get(intent.id)?.state ?? 'gone'}; it cannot be executed again.`);
    }
    let outcome: SendOutcome;
    try {
      outcome = await this.deps.send.execute(intent, plan);
    } catch (err) {
      // The executor journals every step before it can throw; an escaped error leaves the journal as the truth.
      this.recoverOne(store.get(intent.id)!);
      throw err;
    }
    this.settle(intent, outcome);
    if (outcome.error) throw outcome.error;
    const data = { intent_id: intent.id, state: outcome.state, ...outcome.result };
    if (outcome.state === 'unknown') return { summary: 'The outcome is unknown.', data: { ...data, outcome: 'outcome_unknown' } };
    return { summary: describeOutcome(outcome.state, outcome.result), data };
  }

  /** The owner declined the approval: the plan can never run. */
  rejected(approvalId: string): void {
    const intent = this.deps.store.byApproval(approvalId);
    if (intent) this.deps.store.transition(intent.id, ['prepared'], 'rejected');
  }

  // ---------- status and recovery ----------

  /**
   * Current state of an intent. A delivered message whose read-back is still missing is read again;
   * nothing is ever submitted from here.
   */
  async status(userId: string, intentId: string): Promise<{ intent: IntentRecord; steps: StepRecord[] }> {
    const { store } = this.deps;
    let intent = this.expireIfDue(this.own(intentId, userId));
    const step = store.steps(intent.id)[0];
    if (intent.state === 'acknowledged_unverified' && intent.plan && step?.messageId != null && step.namespace) {
      const plan = intent.plan as unknown as SendPlan;
      if (plan.verify === 'required') {
        const outcome = await this.deps.send.verify(userId, plan, step);
        const result = { ...intent.result, ...outcome.result };
        if (outcome.state !== 'acknowledged_unverified') {
          if (store.transition(intent.id, ['acknowledged_unverified'], outcome.state, result)) store.updateStep(intent.id, step.step, step.member, { state: 'verified' });
        } else {
          store.transition(intent.id, ['acknowledged_unverified'], 'acknowledged_unverified', result);
        }
        intent = store.get(intent.id)!;
      }
    }
    return { intent, steps: store.steps(intent.id) };
  }

  byApproval(approvalId: string, userId: string): IntentRecord {
    const intent = this.deps.store.byApproval(approvalId);
    if (!intent || intent.userId !== userId) throw new GatewayError('NOT_FOUND', 'The plan of this approval no longer exists.');
    return intent;
  }

  /** Decide an interrupted execution from its journal alone. */
  private recoverOne(intent: IntentRecord): void {
    if (intent.state !== 'executing') return;
    const step = this.deps.store.steps(intent.id)[0];
    const outcome: SendOutcome = !step || step.state === 'planned' || step.state === 'not_sent'
      ? { state: 'not_sent', result: { code: 'UNAVAILABLE', message: 'Interrupted before the request was submitted. Nothing was sent.' } }
      : step.state === 'submitting' || step.state === 'unknown'
        ? { state: 'unknown', result: { code: 'UNAVAILABLE', message: 'Interrupted while the request was being submitted. Telegram may or may not have received it.' } }
        : { state: 'acknowledged_unverified', result: { message_id: step.messageId, namespace: step.namespace, reason: 'Interrupted before the delivered message was read back.' } };
    this.settle(intent, outcome);
  }

  /** After a restart no executor is alive: settle every claimed intent without contacting Telegram. */
  recover(): number {
    const stuck = this.deps.store.inState('executing');
    for (const intent of stuck) this.recoverOne(intent);
    return stuck.length;
  }

  /** Housekeeping: lapse unconfirmed previews, drop old private content, then old compact rows. */
  sweep(): void {
    const now = this.deps.now();
    this.deps.store.expire();
    this.deps.store.pruneContent(now - CONTENT_RETENTION_MS);
    this.deps.store.pruneTombstones(retainedSince(now));
  }
}

const STATE_TEXT: Record<IntentState, string> = {
  prepared: 'prepared, waiting for the owner', executing: 'being executed', not_sent: 'not sent', rejected: 'rejected', expired: 'expired',
  acknowledged_unverified: 'accepted by Telegram, not verified', verified: 'verified', scheduled_verified: 'scheduled and verified', unknown: 'unknown',
};

/** One line for the agent about a settled intent. */
export function describeOutcome(state: IntentState, result: Record<string, unknown> | null): string {
  const r = result ?? {};
  const id = typeof r.message_id === 'number' ? r.message_id : null;
  const link = typeof r.link === 'string' ? ` ${r.link}` : '';
  if (state === 'verified') return `verified. Message ${id}${link} was read back and matches the approved plan.`;
  if (state === 'scheduled_verified') {
    return `scheduled_verified. Queue entry ${id} for ${utc(Number(r.schedule_date))} UTC matches the approved plan. It is not published yet; queue IDs are not post IDs.`;
  }
  if (state === 'acknowledged_unverified') {
    const why = Array.isArray(r.differences) && r.differences.length ? `the read-back differs in: ${r.differences.join(', ')}`
      : typeof r.read_error === 'string' ? `the read-back failed (${r.read_error})`
        : r.reason === 'receipt_only' ? 'read-back was not requested (receipt only)' : String(r.reason ?? 'no read-back yet');
    return `acknowledged_unverified. Telegram accepted ${r.namespace === 'scheduled' ? 'queue entry' : 'message'} ${id ?? '(no ID returned)'}${link}; ${why}. Do not send it again.`;
  }
  if (state === 'unknown') return `unknown. ${String(r.message ?? '')} Check the chat before preparing this content again; the gateway will not resend it.`;
  if (state === 'not_sent') return `not_sent. ${String(r.message ?? 'The request was refused.')}`;
  return `${STATE_TEXT[state]}.`;
}

/** Error the confirming caller receives for an intent that did not end in a delivery. */
export function outcomeError(intent: IntentRecord): GatewayError | undefined {
  const r = intent.result ?? {};
  if (intent.state === 'not_sent') {
    return new GatewayError((typeof r.code === 'string' ? r.code : 'UNAVAILABLE') as GatewayErrorCode, `Nothing was sent: ${String(r.message ?? 'the request was refused.')}`, {
      retryAfter: typeof r.retry_after === 'number' ? r.retry_after : undefined, telegramCode: typeof r.telegram_code === 'string' ? r.telegram_code : undefined,
    });
  }
  if (intent.state === 'unknown') {
    return new GatewayError('UNAVAILABLE', `${String(r.message ?? 'Telegram did not return a definitive result.')} Check the chat before preparing this content again; the gateway will not resend it.`, { outcomeUnknown: true });
  }
  return undefined;
}

export { STATE_TEXT as INTENT_STATE_TEXT };
