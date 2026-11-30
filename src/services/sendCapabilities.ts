/**
 * Reference for structured `tg_send`, served on demand by `op=capabilities`. Field lists and examples
 * live here rather than in the tool description, so sessions that never publish do not pay for them.
 */
import { GatewayError } from '../core/errors.js';
import { RELEASE_VERSION } from '../core/version.js';
import { SEND_CONTRACT, sendKinds, type SendKind } from './sendPayload.js';

/** Pinned MTProto library and schema layer the request builders were written against. */
export const SEND_SDK = 'teleproto 1.229.1, layer 229';

const INDEX = [
  `tg_send contract v${SEND_CONTRACT} (gateway ${RELEASE_VERSION}; ${SEND_SDK}). Nothing reaches Telegram before tg_confirm.`,
  `Kinds in this build: ${sendKinds.join(', ')}.`,
  'op=prepare: chat, content (the text) and optional request_json (a JSON object of settings; unknown keys are refused). Returns the preview.',
  'A long preview continues with op=preview and request_json {"intent_id":"in_...","page":1}. The approval_id arrives with the last page; then tg_confirm.',
  'op=status with request_json {"intent_id":"in_..."} reads the state and re-checks a delivered message. It never sends.',
  'op=capabilities with request_json {"kind":"text"} lists that kind\'s fields with an example; add chat for limits and rights there.',
  'Omit the legacy text, reply_to and link_preview arguments whenever op is set.',
].join('\n');

const KINDS: Record<SendKind, string> = {
  text: [
    'kind=text: one message. content is the text; request_json keys are all optional:',
    'format: "markdown" (default), "html" or "plain".',
    'entities: with "plain" only, an array of {type, offset, length} in UTF-16 units. Types: bold, italic, underline, strike, spoiler, code, pre (language), blockquote (collapsed), text_url (url), mention_name (user_id), custom_emoji (document_id), formatted_date (date, flags). IDs are decimal strings.',
    'link_preview: "off" (default), "auto" (Telegram picks the card; the preview names it) or one https URL. preview_size: "small" or "large". preview_position: "top" or "bottom".',
    'reply_to: message ID in this chat. topic: forum topic ID.',
    'silent: true sends without a notification. clear_draft: true clears the draft of this chat.',
    'schedule: {"at":"2026-12-05T09:00:00Z"} (no zone means UTC) or {"in":"2h"}.',
    'verify: "required" (default) reads the delivered message back; "receipt_only" for a chat this profile may write but not read.',
    'idempotency_key: your own key. Without one, identical content for the same chat within 24 hours returns the earlier result instead of a second message.',
    'Markdown: **bold** *italic* __underline__ ~~strike~~ ||spoiler|| `code`, fenced ```lang blocks, [label](https://url), [name](tg://user?id=1), ![🙂](tg://emoji?id=1), ![label](tg://time?unix=1790000000&format=wDT). Lines starting with > form a quote; a first line "> [!collapsed]" makes it expandable. A backslash escapes a marker. Line breaks are kept. Headings, lists and tables stay literal text.',
    'HTML: b, i, u, s, tg-spoiler, a href, code, pre (optionally <pre><code class="language-x">), blockquote (expandable), tg-emoji emoji-id, tg-time unix format, br. Write < > & as &lt; &gt; &amp;.',
    'Example: {"op":"prepare","chat":"@channel","content":"**Release 1.2**\\nNotes: [changelog](https://example.org/log)","request_json":"{\\"silent\\":true}"}',
  ].join('\n'),
};

export function capabilitiesIndex(): string {
  return INDEX;
}

export function kindReference(kind: string): string {
  if (!Object.hasOwn(KINDS, kind)) {
    throw new GatewayError('INVALID_ARGUMENT', `Kind "${kind}" is not available in this gateway build. Kinds: ${sendKinds.join(', ')}.`);
  }
  return KINDS[kind as SendKind];
}

export interface DestinationFacts {
  destination: string;
  account: string;
  canPost: boolean;
  canVerify: boolean;
  textLimit: number;
  minLeadSeconds: number;
  newDialogsLeft: number | null;
}

/** Facts about one destination for the selected account, each with its source. */
export function destinationReference(facts: DestinationFacts): string {
  return [
    `Destination: ${facts.destination}. Sender: ${facts.account}.`,
    `Posting: ${facts.canPost ? 'allowed for this account' : 'refused, the account lacks the right to post here'} (Telegram participant rights).`,
    `Read-back: ${facts.canVerify ? 'available' : 'unavailable, this profile cannot read the chat; use "verify":"receipt_only"'} (gateway scopes).`,
    `Text limit: ${facts.textLimit} characters per message (Telegram configuration of this account).`,
    `Scheduling: from ${facts.minLeadSeconds} seconds ahead (gateway setting) up to 367 days ahead (Telegram).`,
    ...(facts.newDialogsLeft !== null ? [`New dialogs left today for this account: ${facts.newDialogsLeft} (gateway daily limit).`] : []),
    'Spending: 0 Stars. This build never spends Stars.',
  ].join('\n');
}
