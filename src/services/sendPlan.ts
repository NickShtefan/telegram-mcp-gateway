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
import { compileMarkup, normalizeCompiled, renderHtml, type Compiled } from './sendMarkup.js';
import { allowsCaption, describeMedia, mediaSpec, uploadMinutes } from './sendMedia.js';
import { AUTO_DEDUPE_MS, autoKey, idempotencyLookups, MAX_TEXT_CONTENT, planDigest, requestFingerprint, resolveSchedule, retainedSince, SEND_CONTRACT,
  SEND_INTENT, type MediaPlan, type PrepareRequest, type SendPlan, type TextPlan } from './sendPayload.js';
import { httpUrl, readCard, sameCardUrl, type Size } from './webPreview.js';

function invalid(message: string): never { throw new GatewayError('INVALID_ARGUMENT', message); }

/** Text bytes of one preview page. A classic message of 4096 Cyrillic characters fits one page. */
const PAGE_BYTES = 12 * 1024;
/** Private plan and preview text of a settled intent are dropped after this long. */
const CONTENT_RETENTION_MS = 7 * 86_400_000;
/** Compact intent rows one profile may hold; new preparations are refused beyond it. */
export const INTENT_QUOTA = 5000;
/** Plans that never reached Telegram: their content may be prepared again. */
const NEVER_SENT: IntentState[] = ['not_sent', 'rejected', 'expired'];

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
  /** Whether the profile still holds the account grant. */
  hasAccount(userId: string, accountId: string): boolean;
  /** Bind staged assets to a new plan. Runs inside the transaction that creates it; false when a file is gone. */
  holdAssets(intentId: string, assetIds: string[]): boolean;
  /** The plan delivered its message: its staged files need not be kept for it any longer. */
  assetsDelivered(intentId: string): void;
  transaction<T>(fn: () => T): T;
  now(): number;
  log: Logger;
}

/** UTC date and time; seconds appear only when they are not zero. */
function utc(unix: number): string {
  const iso = new Date(unix * 1000).toISOString();
  return iso.slice(0, unix % 60 === 0 ? 16 : 19).replace('T', ' ');
}

/** The same moment on the gateway host's clock, when that differs from UTC. */
function hostTime(unix: number): string {
  const offset = -new Date(unix * 1000).getTimezoneOffset();
  if (offset === 0) return '';
  const abs = Math.abs(offset);
  const zone = `${offset > 0 ? '+' : '-'}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  return `, ${utc(unix + offset * 60)} UTC${zone} on the gateway host`;
}

function bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

export interface PagePiece {
  text: string;
  /** The page ended at a line break that is not part of `text`; otherwise the next page continues the same line. */
  breakAfter: boolean;
}

/**
 * Cut a text into pages without losing a character: joining the pieces, with one line break after
 * every piece marked `breakAfter`, gives the text back exactly. A page ends at a line break when it can.
 */
export function paginate(body: string, firstBudget: number, budget: number): PagePiece[] {
  const pieces: PagePiece[] = [];
  let rest = body;
  for (;;) {
    const room = pieces.length === 0 ? firstBudget : budget;
    if (bytes(rest) <= room) { pieces.push({ text: rest, breakAfter: false }); return pieces; }
    let prefix = '';
    let used = 0;
    for (const ch of rest) {
      const size = bytes(ch);
      if (used + size > room) break;
      prefix += ch;
      used += size;
    }
    // Always make progress, even when one character exceeds a tiny budget.
    if (prefix === '') prefix = String.fromCodePoint(rest.codePointAt(0)!);
    if (rest[prefix.length] === '\n') {
      // The page is full exactly at the end of a line.
      pieces.push({ text: prefix, breakAfter: true });
      rest = rest.slice(prefix.length + 1);
      continue;
    }
    const lineBreak = prefix.lastIndexOf('\n');
    if (lineBreak > 0) {
      pieces.push({ text: rest.slice(0, lineBreak), breakAfter: true });
      rest = rest.slice(lineBreak + 1);
    } else {
      pieces.push({ text: prefix, breakAfter: false });
      rest = rest.slice(prefix.length);
    }
  }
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

interface Draft { text: string; spans: Span[]; notes: string[] }

export class SendPlans {
  /** Outcomes computed in this process, by approval: the caller's reply does not depend on storage surviving. */
  private readonly outcomes = new Map<string, SendOutcome>();
  /** How long a confirming call waits for its plan before it reports progress instead of the outcome. */
  confirmWaitMs = 25_000;

  constructor(private readonly deps: SendPlansDeps) {}

  // ---------- plan construction ----------

  /** Everything about the text that needs no network: compile, bound, and note what was adjusted. */
  private draft(input: PrepareInput): Draft {
    const { content, request } = input;
    if (content === undefined || content === '') {
      // A media message may go without a caption; a text message is its text.
      if (request.kind === 'media') {
        if (request.entities?.length) invalid('request_json.entities needs a caption in "content".');
        return { text: '', spans: [], notes: [] };
      }
      invalid('op=prepare with kind=text needs "content": the message text.');
    }
    if (content.length > MAX_TEXT_CONTENT) invalid(`content is ${content.length} characters; a text message with its markup fits in ${MAX_TEXT_CONTENT}.`);
    if (/\p{Cs}/u.test(content)) invalid('content contains an unpaired UTF-16 surrogate.');
    const format = request.format ?? 'markdown';
    let compiled: Compiled;
    if (format === 'plain') {
      for (const [index, entity] of (request.entities ?? []).entries()) {
        if (entity.type === 'text_url' && !entity.url) invalid(`request_json.entities.${index}: text_url needs "url".`);
        if (entity.offset + entity.length > content.length) {
          invalid(`request_json.entities.${index}: the range ends at ${entity.offset + entity.length}, beyond the text of ${content.length} UTF-16 units.`);
        }
      }
      compiled = normalizeCompiled({ text: content, spans: request.entities ? parseSpans(JSON.stringify(request.entities)) : [] });
    } else {
      compiled = compileMarkup(content, format);
    }
    // A numeric character reference can smuggle in what the raw content may not contain.
    if (compiled.text.includes('\r')) invalid('The text contains carriage returns. Use \\n line breaks.');
    if (compiled.text === '' && request.kind !== 'media') invalid('The message text is empty.');
    const notes = [...(compiled.notes ?? [])];
    if (content.trim() !== content) notes.push('Whitespace at the start or end was dropped: Telegram does not keep it.');
    const hidden = describeHidden(compiled.text);
    if (hidden) notes.push(hidden);
    if (format === 'markdown' && /^(?:#{1,6} \S|\|.+\|[ \t]*$)/m.test(compiled.text)) {
      notes.push(`Heading and table syntax stays literal text in kind=${request.kind ?? 'text'}.`);
    }
    for (const span of compiled.spans.filter(s => s.type === 'formatted_date').slice(0, 5)) {
      notes.push(`Date ${span.date} is ${utc(span.date ?? 0)} UTC; readers see it in their own format instead of the label.`);
    }
    return { text: compiled.text, spans: compiled.spans, notes };
  }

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

  private previewPages(plan: SendPlan, intentId: string, digest: string, input: PrepareInput, notes: string[]): string[] {
    const options = [
      ...(plan.kind === 'media' ? [plan.caption_above ? 'caption above the attachment' : 'caption below the attachment']
        : [plan.link_preview ? `link preview ${plan.link_preview.url} (${plan.link_preview.position}${plan.link_preview.size === 'auto' ? '' : ', ' + plan.link_preview.size})` : 'link preview off']),
      ...(plan.reply_to !== null ? [`reply to message ${plan.reply_to}`] : []), ...(plan.topic !== null ? [`forum topic ${plan.topic}`] : []),
      ...(plan.silent ? ['silent'] : []), ...(plan.clear_draft ? ['clears the chat draft'] : []),
      ...(plan.verify === 'receipt_only' ? ['no read-back (receipt only)'] : []),
    ];
    const length = [...plan.text].length;
    const upload = plan.kind === 'media' ? uploadMinutes(plan.media.bytes) : 0;
    // Markers the text cannot contain: they are chosen after the text was written.
    const mark = randomBytes(3).toString('hex');
    const header = [
      `Prepared, nothing sent yet: tg_send v${plan.contract} kind=${plan.kind}, intent ${intentId}, digest ${digest.slice(0, 12)}.`,
      `To: ${input.destination}. From: ${this.deps.accountLabel(plan.account)}, Telegram ID ${plan.telegram_user_id}.`,
      plan.schedule_at === null ? `When: ${upload > 1 ? `after confirmation and the upload of the file, about ${upload} minutes` : 'immediately after confirmation'}. Result: 1 message${plan.kind === 'media' ? ' with 1 attachment' : ''}.`
        : `When: scheduled for ${utc(plan.schedule_at)} UTC${hostTime(plan.schedule_at)}. Result: 1 entry in the Telegram schedule queue, published at that time.`,
      ...(plan.kind === 'media' ? [`Attachment: ${describeMedia(plan.media)}. The file is uploaded to Telegram only after confirmation${
        upload > 1 ? `; that takes about ${upload} minutes and can be stopped with tg_confirm action=reject until the message is sent` : ''}.`] : []),
      `Options: ${options.join('; ')}.`,
      ...notes.map(note => `Note: ${note}`),
      ...(plan.kind === 'media' && plan.text === '' ? ['No caption.'] : [
        `${plan.kind === 'media' ? 'Caption' : 'Text'}, ${length} characters, ${plan.entities.length ? `${plan.entities.length} formatted ranges shown as HTML tags` : 'no formatting'}. It is everything between the lines <<<${mark} and ${mark}>>>:`]),
    ].join('\n');
    if (plan.kind === 'media' && plan.text === '') return [header];
    const body = plan.entities.length ? renderHtml(plan.text, plan.entities) : plan.text;
    const pieces = paginate(body, Math.max(1024, PAGE_BYTES - bytes(header)), PAGE_BYTES);
    return pieces.map((piece, index) => {
      const head = index === 0 ? header : `Preview of intent ${intentId}, page ${index + 1} of ${pieces.length}. The text continues between <<<${mark} and ${mark}>>>:`;
      const more = index === pieces.length - 1 ? ''
        : `\nThe text continues on the next page, ${piece.breakAfter ? 'starting on a new line' : 'in the same line, without a break'}.`;
      return `${head}\n<<<${mark}\n${piece.text}\n${mark}>>>${more}`;
    });
  }

  // ---------- preparation ----------

  private expireIfDue(intent: IntentRecord): IntentRecord {
    if (intent.state !== 'prepared' || intent.expiresAt > this.deps.now()) return intent;
    this.deps.store.transition(intent.id, ['prepared'], 'expired');
    return this.deps.store.get(intent.id)!;
  }

  /**
   * An earlier intent this request repeats, under its client key or as an identical gateway-keyed
   * request. `replace` names a keyed plan that never reached Telegram and gives way to a fresh preview.
   */
  private existing(input: PrepareInput, chatKey: string, fingerprint: string): { found: IntentRecord | null; key: string; auto: boolean; replace?: string } {
    const now = this.deps.now();
    const supplied = input.request.idempotency_key;
    if (supplied === undefined) {
      const recent = this.deps.store.latestAuto(input.userId, input.accountId, chatKey, fingerprint, now - AUTO_DEDUPE_MS);
      const current = recent ? this.expireIfDue(recent) : null;
      const live = current && !NEVER_SENT.includes(current.state) ? current : null;
      return { found: live, key: autoKey(fingerprint, now, randomBytes(6).toString('hex')), auto: true };
    }
    const { create, lookups } = idempotencyLookups(supplied, now);
    for (const key of lookups) {
      const found = this.deps.store.byKey(input.userId, input.accountId, chatKey, key);
      if (!found) continue;
      if (found.requestDigest !== fingerprint) {
        throw new GatewayError('IDEMPOTENCY_CONFLICT', `idempotency_key "${supplied}" already belongs to intent ${found.id} with different content or options. Use a new key for a new request.`);
      }
      const current = this.expireIfDue(found);
      // The same request under the same key, and the earlier plan never reached Telegram: preview it again.
      if (NEVER_SENT.includes(current.state)) return { found: null, key, auto: false, replace: current.id };
      return { found: current, key, auto: false };
    }
    return { found: null, key: create, auto: false };
  }

  async prepare(input: PrepareInput): Promise<PrepareResult> {
    const { store, send } = this.deps;
    const { request, chat } = input;
    send.assertAccess(input.userId, { account: input.accountId, chat: chat.peerKey });
    const draft = this.draft(input);

    if (request.topic !== undefined && chat.meta.forum !== true) invalid('topic applies to forum chats only.');
    const telegramUserId = (await this.deps.tg.whoami(input.accountId)).tgUserId;
    // The staged file is identified by its content: staging the same bytes again is the same request.
    const staged = request.kind === 'media' ? send.asset(input.userId, input.accountId, request.media!) : null;
    const fingerprint = requestFingerprint({ account: input.accountId, telegramUserId, chat: chat.peerKey, text: draft.text, entities: draft.spans, request,
      ...(staged ? { file: { sha256: staged.sha256, bytes: staged.bytes, filename: staged.filename } } : {}) });

    // A repeated request is answered from the record before any Telegram call and before checks
    // that only make sense for a new plan, such as a schedule time that has since passed.
    const earlier = this.deps.transaction(() => this.existing(input, chat.peerKey, fingerprint));
    if (earlier.found) return { fresh: false, intent: earlier.found, steps: store.steps(earlier.found.id) };

    // Checked before anything is asked of Telegram: the file fits the presentation and every option applies to it.
    const attachment = staged ? mediaSpec(staged, request, {
      privateChat: chat.kind === 'user' && chat.meta.bot !== true && chat.peerKey !== telegramUserId, caption: draft.text !== '' }) : null;
    const media = attachment?.spec ?? null;
    if (media && draft.text !== '' && !allowsCaption(media.as)) invalid(`A ${media.as.replace('_', ' ')} takes no caption. Omit content.`);

    const common = {
      contract: SEND_CONTRACT, account: input.accountId, telegram_user_id: telegramUserId, chat: chat.peerKey,
      text: draft.text, entities: draft.spans,
      reply_to: request.reply_to ?? null, topic: request.topic ?? null,
      silent: request.silent === true, clear_draft: request.clear_draft === true,
      schedule_at: request.schedule ? resolveSchedule(request.schedule, this.deps.now()) : null,
      verify: request.verify ?? 'required', max_stars: 0,
    } as const;
    const plan: SendPlan = media
      ? { ...common, kind: 'media', media, caption_above: request.caption_above === true } satisfies MediaPlan
      : { ...common, kind: 'text', link_preview: null } satisfies TextPlan;
    send.checkSchedule(plan, 'prepare');
    if (plan.kind === 'media' && plan.schedule_at !== null) {
      // The file is uploaded between confirmation and the send request: a date inside that time can only be missed.
      const needed = uploadMinutes(plan.media.bytes) * 60 + send.minLeadSeconds;
      if (plan.schedule_at - Math.floor(this.deps.now() / 1000) < needed) {
        invalid(`The upload of this file takes about ${uploadMinutes(plan.media.bytes)} minutes after confirmation. Schedule the message at least ${Math.ceil(needed / 60) + 1} minutes ahead.`);
      }
    }
    const notes = [...draft.notes, ...(attachment?.notes ?? [])];
    if (media) {
      const hidden = describeHidden([media.filename, media.title ?? '', media.performer ?? ''].join(''));
      if (hidden) notes.push(`In the file name or audio tags: ${hidden}`);
    }
    if (plan.kind === 'text') plan.link_preview = await this.linkPreview(plan, request);
    if (plan.topic !== null) await send.assertTopic(plan, chat);
    if (plan.reply_to !== null) {
      if (send.canVerify(input.userId, plan)) {
        // Existence only: the text of the target is not shown here.
        const found = await this.deps.history.byIds(plan.account, chat, [plan.reply_to], { expectedTelegramUserId: telegramUserId });
        if (found.messages.length === 0) throw new GatewayError('MESSAGE_NOT_FOUND', `Message ${plan.reply_to} was not found in this chat: it was deleted or the ID is wrong.`);
      } else {
        // A profile that may only write to this chat learns nothing about its messages, not even whether an ID exists.
        notes.push('The reply target was not checked: this profile cannot read the chat. Telegram refuses the send if it does not exist.');
      }
    }
    await send.preflight(input.userId, plan, 'prepare');

    const digest = planDigest(plan);
    const now = this.deps.now();
    // Lookup and insert are one synchronous transaction: two identical requests cannot both create an intent.
    const { intent, fresh } = this.deps.transaction(() => {
      const again = this.existing(input, plan.chat, fingerprint);
      if (again.found) return { intent: again.found, fresh: false };
      if (again.replace) store.remove(again.replace);
      if (store.count(input.userId) >= INTENT_QUOTA) {
        throw new GatewayError('LIMIT_REACHED', `This profile holds ${INTENT_QUOTA} publishing records, the gateway limit. Records are removed about 30 to 60 days after they are created.`);
      }
      const id = `in_${randomBytes(6).toString('hex')}`;
      // The plan holds its staged file from the moment it exists: the bytes cannot be removed beneath it.
      const hold = () => {
        if (plan.kind === 'media' && !this.deps.holdAssets(id, [plan.media.asset])) {
          // Thrown inside the transaction: the plan that was just written is rolled back with it.
          throw new GatewayError('NOT_FOUND', `Asset ${plan.media.asset} was removed while this request was prepared. Run tg-mcp upload for the file again.`);
        }
      };
      const created = store.create({
        id, userId: input.userId, accountId: plan.account, telegramUserId, chatKey: plan.chat, kind: plan.kind, contract: plan.contract,
        digest, requestDigest: fingerprint, idemKey: again.key, idemAuto: again.auto, expiresAt: now + this.deps.approvals.ttl,
        plan: plan as unknown as Record<string, unknown>, preview: this.previewPages(plan, id, digest, input, notes),
        // Chosen once, before any network attempt, and reused by every later observation of this step.
        randomIds: [[randomBytes(8).readBigInt64BE().toString()]],
      });
      hold();
      return { fresh: true, intent: created };
    });
    if (!fresh) return { fresh: false, intent, steps: store.steps(intent.id) };
    return { fresh: true, page: this.issue(intent, 0) };
  }

  // ---------- preview ----------

  private own(intentId: string, userId: string): IntentRecord {
    const intent = this.deps.store.get(intentId);
    // Another profile's intent is indistinguishable from a missing one.
    if (!intent || intent.userId !== userId) throw new GatewayError('NOT_FOUND', `Intent "${intentId}" not found.`);
    // A plan and its outcome belong to an account: without the grant neither is shown.
    if (!this.deps.hasAccount(userId, intent.accountId)) throw new GatewayError('ACCESS_DENIED', 'This account is no longer granted to your profile.');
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
    // A queue entry is identified by this row until its date has passed.
    if (outcome.state === 'scheduled_verified' && typeof outcome.result.schedule_date === 'number') {
      this.deps.store.keepUntil(intent.id, outcome.result.schedule_date * 1000);
    }
    if (intent.kind === 'media' && ['verified', 'scheduled_verified', 'acknowledged_unverified'].includes(outcome.state)) {
      try { this.deps.assetsDelivered(intent.id); } catch (err) {
        this.deps.log.warn('could not shorten the staging of a delivered file', { intent: intent.id, error: (err as Error).message });
      }
    }
  }

  /** Executor of the approval: runs the plan exactly once. */
  async execute(approvalId: string, userId: string): Promise<{ summary: string; data: Record<string, unknown> }> {
    const { store } = this.deps;
    const intent = store.byApproval(approvalId);
    if (!intent || intent.userId !== userId) throw new GatewayError('NOT_FOUND', 'The approved plan no longer exists. Prepare it again.');
    const plan = intent.plan as unknown as SendPlan | null;
    if (plan === null || planDigest(plan) !== intent.digest) {
      // The approved content is gone or no longer the approved one: this plan can never run.
      const error = new GatewayError('EDIT_CONFLICT', 'The stored plan does not match its approved digest. Prepare the request again.');
      store.transition(intent.id, ['prepared'], 'not_sent', { code: error.code, message: error.message });
      throw error;
    }
    if (!store.transition(intent.id, ['prepared'], 'executing')) {
      throw new GatewayError('EDIT_CONFLICT', `Intent ${intent.id} is ${store.get(intent.id)?.state ?? 'gone'}; it cannot be executed again.`);
    }
    let outcome: SendOutcome;
    try {
      outcome = await this.deps.send.execute(intent, plan);
    } catch (err) {
      // The executor journals every step before it can throw: settle from that journal, never from the error.
      try { this.recoverOne(store.get(intent.id)!); } catch (failure) {
        this.deps.log.error('could not settle a failed execution', { intent: intent.id, error: (failure as Error).message });
      }
      throw err;
    }
    // The caller's reply comes from this outcome even when recording it fails below.
    this.outcomes.set(approvalId, outcome);
    if (this.outcomes.size > 200) this.outcomes.delete(this.outcomes.keys().next().value!);
    try {
      this.settle(intent, outcome);
    } catch (err) {
      // The step journal already holds the truth; a restart settles the intent from it.
      this.deps.log.error('could not record the outcome of a send', { intent: intent.id, state: outcome.state, error: (err as Error).message });
    }
    if (outcome.error) throw outcome.error;
    const data = { intent_id: intent.id, state: outcome.state, ...outcome.result };
    if (outcome.state === 'unknown') return { summary: 'The outcome is unknown.', data: { ...data, outcome: 'outcome_unknown' } };
    return { summary: describeOutcome(outcome.state, outcome.result, this.deps.now()), data };
  }

  /** The outcome of the execution this process just ran for an approval, if any. Read once. */
  takeOutcome(approvalId: string): SendOutcome | undefined {
    const outcome = this.outcomes.get(approvalId);
    this.outcomes.delete(approvalId);
    return outcome;
  }

  /** The owner declined the approval: the plan can never run. */
  rejected(approvalId: string): void {
    const intent = this.deps.store.byApproval(approvalId);
    if (intent) this.deps.store.transition(intent.id, ['prepared'], 'rejected');
  }

  /**
   * The owner changed their mind while the file is still being uploaded. The executor stops before
   * the send request; once that request has left, nothing can be taken back and this returns false.
   */
  cancel(approvalId: string, userId: string): boolean {
    const { intent, steps } = this.journal(approvalId, userId);
    if (intent.state !== 'executing' || steps[0]?.state !== 'planned') return false;
    this.deps.send.cancel(intent.id);
    return true;
  }

  // ---------- status and recovery ----------

  /**
   * Current state of an intent. A delivered message whose read-back is still missing is read again;
   * nothing is ever submitted from here.
   */
  async status(userId: string, intentId: string): Promise<{ intent: IntentRecord; steps: StepRecord[] }> {
    const { store } = this.deps;
    let intent = this.expireIfDue(this.own(intentId, userId));
    const finished = intent.state === 'executing' && intent.approvalId ? this.outcomes.get(intent.approvalId) : undefined;
    if (finished) {
      // The execution ended in this process, but its outcome could not be recorded then: record it now, and report it either way.
      try { this.settle(intent, finished); } catch (err) {
        this.deps.log.error('could not record the outcome of a send', { intent: intent.id, state: finished.state, error: (err as Error).message });
      }
      const recorded = store.get(intent.id)!;
      intent = recorded.state === 'executing' ? { ...recorded, state: finished.state, result: finished.result } : recorded;
    }
    const step = store.steps(intent.id)[0];
    if (intent.state === 'acknowledged_unverified' && intent.plan && step?.messageId != null && step.namespace) {
      const plan = intent.plan as unknown as SendPlan;
      if (plan.verify === 'required') {
        const outcome = await this.deps.send.verify(userId, plan, step);
        // Differences of an earlier read are replaced by what was observed now.
        const { differences: _differences, read_error: _error, reason: _reason, retry_after: _retry, ...kept } = intent.result ?? {};
        const result = { ...kept, ...outcome.result };
        if (outcome.state !== 'acknowledged_unverified') {
          if (store.transition(intent.id, ['acknowledged_unverified'], outcome.state, result)) {
            store.updateStep(intent.id, step.step, step.member, { state: 'verified' });
            if (outcome.state === 'scheduled_verified' && plan.schedule_at !== null) store.keepUntil(intent.id, plan.schedule_at * 1000);
          }
        } else {
          store.transition(intent.id, ['acknowledged_unverified'], 'acknowledged_unverified', result);
        }
        intent = store.get(intent.id)!;
      }
    }
    return { intent, steps: store.steps(intent.id) };
  }

  /** The intent of an approval with its step journal, for the confirming profile. */
  journal(approvalId: string, userId: string): { intent: IntentRecord; steps: StepRecord[] } {
    const intent = this.deps.store.byApproval(approvalId);
    if (!intent || intent.userId !== userId) throw new GatewayError('NOT_FOUND', 'The plan of this approval no longer exists.');
    return { intent, steps: this.deps.store.steps(intent.id) };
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

  /** Housekeeping: lapse unconfirmed previews, drop old private content, then old settled rows. */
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
export function describeOutcome(state: IntentState, result: Record<string, unknown> | null, nowMs: number): string {
  const r = result ?? {};
  const id = typeof r.message_id === 'number' ? r.message_id : null;
  const link = typeof r.link === 'string' ? ` ${r.link}` : '';
  if (state === 'verified') return `verified. Message ${id}${link} was read back and matches the approved plan.`;
  if (state === 'scheduled_verified') {
    const date = Number(r.schedule_date);
    return date * 1000 > nowMs
      ? `scheduled_verified. Queue entry ${id} for ${utc(date)} UTC matches the approved plan. It is not published yet; queue IDs are not post IDs.`
      : `scheduled_verified. Queue entry ${id} matched the approved plan for ${utc(date)} UTC. That time has passed: Telegram has published or dropped it since, and the gateway did not follow it. Read the chat for the post.`;
  }
  if (state === 'acknowledged_unverified') {
    const why = Array.isArray(r.differences) && r.differences.length ? `the read-back differs in: ${r.differences.join(', ')}`
      : typeof r.read_error === 'string' ? `the read-back failed (${r.read_error})`
        : r.reason === 'receipt_only' ? 'read-back was not requested (receipt only)' : String(r.reason ?? 'no read-back yet').replace(/\.$/, '');
    return `acknowledged_unverified. Telegram accepted ${r.namespace === 'scheduled' ? 'queue entry' : 'message'} ${id ?? '(no ID returned)'}${link}; ${why}. Do not send it again.`;
  }
  if (state === 'unknown') return `unknown. ${String(r.message ?? '')} Check the chat before preparing this content again; the gateway will not resend it.`;
  if (state === 'not_sent') {
    // The same facts an attached confirmation gets as an error: the code and how long to wait.
    const facts = [typeof r.code === 'string' ? r.code : '', typeof r.retry_after === 'number' ? `retry_after: ${r.retry_after}` : ''].filter(Boolean).join(', ');
    return `not_sent. ${String(r.message ?? 'The request was refused.')}${facts ? ` (${facts})` : ''}`;
  }
  return `${STATE_TEXT[state]}.`;
}

/** Error the confirming caller receives for an outcome that did not end in a delivery. */
export function outcomeError(state: IntentState, result: Record<string, unknown> | null): GatewayError | undefined {
  const r = result ?? {};
  if (state === 'not_sent') {
    return new GatewayError((typeof r.code === 'string' ? r.code : 'UNAVAILABLE') as GatewayErrorCode, `Nothing was sent: ${String(r.message ?? 'the request was refused.')}`, {
      retryAfter: typeof r.retry_after === 'number' ? r.retry_after : undefined, telegramCode: typeof r.telegram_code === 'string' ? r.telegram_code : undefined,
    });
  }
  if (state === 'unknown') {
    return new GatewayError('UNAVAILABLE', `${String(r.message ?? 'Telegram did not return a definitive result.')} Check the chat before preparing this content again; the gateway will not resend it.`, { outcomeUnknown: true });
  }
  return undefined;
}

export { STATE_TEXT as INTENT_STATE_TEXT };
