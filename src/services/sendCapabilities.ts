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
  `Kinds in this build: ${sendKinds.join(', ')}. op=capabilities with request_json {"kind":"..."} returns one kind; add chat for limits and rights there.`,
  'op=prepare: chat, content (the text) and optional request_json (a JSON object written as a string; unknown keys are refused). Returns the preview.',
  'A long preview continues with op=preview and request_json {"intent_id":"in_...","page":1}. The approval_id arrives with the last page; then tg_confirm.',
  'op=status with request_json {"intent_id":"in_..."} reads the state and re-checks a delivered message. It never sends.',
  'Files: run "tg-mcp upload --client <codex|claude|cursor|hermes|opencode|openclaw> <file>..." in a shell, naming the client you run in; it prints one asset ID (as_...) per file for "kind":"media" or "album". op=upload_status lists the staged files, or one with request_json {"asset_id":"as_..."}; op=upload_abort removes one.',
  'Omit the legacy text, reply_to and link_preview arguments whenever op is set.',
].join('\n');

const KINDS: Record<SendKind, string> = {
  text: [
    'kind=text: one message. content is the text; request_json keys are all optional:',
    'format: "markdown" (default), "html" or "plain".',
    'entities: with "plain" only, an array of {type, offset, length} in UTF-16 units. Types: bold, italic, underline, strike, spoiler, code, pre (language), blockquote (collapsed), text_url (url), mention_name (user_id), custom_emoji (document_id), formatted_date (date, flags). IDs are decimal strings.',
    'link_preview: "off" (default), "auto" (Telegram picks the card; the preview names it) or one https URL. preview_size: "small" or "large". preview_position: "top" or "bottom".',
    'reply_to: message ID in this chat. topic: forum topic ID from tg_list_topics.',
    'silent: true sends without a notification. clear_draft: true clears the draft of this chat.',
    'schedule: {"in":"2h"} (units m, h, d, w) or {"at":"YYYY-MM-DDTHH:MM:SSZ"} (no zone means UTC; Unix seconds also work).',
    'verify: "required" (default) reads the delivered message back; "receipt_only" for a chat this profile may write but not read.',
    'idempotency_key: your own key. Without one, an identical request for the same chat within 24 hours returns the earlier result instead of a second message.',
    'Markdown: **bold** *italic* __underline__ ~~strike~~ ||spoiler|| `code`, fenced ```lang blocks, [label](https://url), [name](tg://user?id=1), ![🙂](tg://emoji?id=1), ![label](tg://time?unix=1790000000&format=wDT). Lines starting with > form a quote; a first line "> [!collapsed]" makes it expandable. A backslash escapes a marker. Line breaks are kept. Web addresses and file paths are never changed. Headings, lists and tables stay literal text. Styles do not apply inside code.',
    'HTML: b, i, u, s, tg-spoiler, a href, code, pre (optionally <pre><code class="language-x">), blockquote (expandable), tg-emoji emoji-id, tg-time unix format, br. Write < > & as &lt; &gt; &amp;.',
    'Example: {"op":"prepare","chat":"@channel","content":"**Release 1.2**\\nNotes: [changelog](https://example.org/log)","request_json":"{\\"silent\\":true}"}',
  ].join('\n'),
  media: [
    'kind=media: one message with one attachment. Stage the file first with tg-mcp upload (op=capabilities without a kind gives the command) and use the asset ID it prints; a staged file is kept 24 hours, or 1 hour once its message is delivered. content is the caption (optional). request_json keys:',
    'media: the asset ID (required; it also selects this kind).',
    'as: photo, video, animation, document, audio, voice, video_note or sticker. Default from the file content: JPEG and PNG photo, MP4 and MOV with video video, GIF animation, MP3, M4A and OGG audio, anything else document. "document" delivers the original file; a photo is recompressed by Telegram.',
    'spoiler: true hides a photo, video or animation until tapped. caption_above: true puts the caption above one of those.',
    'filename: display name of a document, audio, video or animation. mime: type of a document or audio file when the detected one is wrong. title, performer: audio tags.',
    'width, height, duration (seconds): only for a file that does not state them; a video, animation or video note needs all three. A GIF takes none.',
    'ttl_seconds: 1 to 60, a self-destructing photo or video in a private chat with a person; it cannot be scheduled.',
    'Caption: format and entities as in kind=text, up to the account caption limit. A video note and a sticker take no caption. There is no link_preview.',
    'reply_to, topic, silent, clear_draft, schedule, verify and idempotency_key work as in kind=text.',
    'The file reaches Telegram only after tg_confirm, at about 24 MiB per minute; the preview states the time. When that outlasts the call, tg_confirm answers "Confirmed and still running": read the result with op=status and do not confirm again. tg_confirm action=reject stops an upload.',
    'Example: {"op":"prepare","chat":"@channel","content":"**Chart of the week**","request_json":"{\\"media\\":\\"as_1a2b3c4d5e6f\\",\\"spoiler\\":true}"}',
  ].join('\n'),
  album: [
    'kind=album: 2 to 10 staged files as one grouped post. Each item becomes a message with its own ID. Stage the files with tg-mcp upload as for kind=media. request_json keys:',
    'album: the items in the order shown (required; it also selects this kind). An item is an asset ID, or an object {"media":"as_...", ...} with its own as, caption, spoiler, filename, mime, title, performer, width, height, duration, meaning what they mean in kind=media.',
    'Groups Telegram accepts: photos and videos together, or only documents, or only audio files. "as" is photo, video, document or audio. A GIF animation, voice message, video note or sticker goes on its own.',
    'content is the caption of the first item (or give "caption" in that item, not both). One caption in an album of photos and videos shows under the whole album; with several, each shows when its item is opened. Documents and audio show each caption below its file.',
    'caption_above: true puts the caption above an album of photos and videos. format applies to every caption; with "plain" an item takes its own "entities", also for a first caption written in content.',
    'reply_to, topic, silent, clear_draft, schedule, verify and idempotency_key work as in kind=text. There is no ttl_seconds and no link_preview.',
    'The result lists message_ids and links in item order. State "partial": Telegram returned IDs for some items only (null for the rest). Check the chat; nothing is resent.',
    'Example: {"op":"prepare","chat":"@channel","content":"**Three charts**","request_json":"{\\"album\\":[\\"as_1a2b3c4d5e6f\\",\\"as_2b3c4d5e6f7a\\",{\\"media\\":\\"as_3c4d5e6f7a8b\\",\\"spoiler\\":true}]}"}',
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
  /** null: this chat type has no posting right the gateway can read in advance. */
  canPost: boolean | null;
  canVerify: boolean;
  /** Text limit of a message, or the caption and upload limits when the reference is about media. */
  textLimit?: number;
  media?: { caption: number; uploadBytes: number; premium: boolean; stagingFileBytes: number; stagingQuotaBytes: number };
  minLeadSeconds: number;
  newDialogsLeft: number | null;
}

/** Facts about one destination for the selected account, each with its source. */
export function destinationReference(facts: DestinationFacts): string {
  return [
    `Destination: ${facts.destination}. Sender: ${facts.account}.`,
    facts.canPost === null ? 'Posting: decided by Telegram when the message is sent; this chat type has no right to read in advance.'
      : `Posting: ${facts.canPost ? 'allowed for this account' : 'refused, the account lacks the right to post here'} (Telegram participant rights).`,
    `Read-back: ${facts.canVerify ? 'available' : 'unavailable, this profile cannot read the chat; use "verify":"receipt_only"'} (gateway scopes).`,
    ...(facts.textLimit !== undefined ? [`Text limit: ${facts.textLimit} characters per message (Telegram configuration of this account).`] : []),
    ...(facts.media ? [
      `Caption limit: ${facts.media.caption} characters (Telegram configuration of this ${facts.media.premium ? 'Premium ' : ''}account).`,
      `Upload limit: ${facts.media.uploadBytes} bytes per file (Telegram), ${facts.media.stagingFileBytes} bytes per staged file and ${facts.media.stagingQuotaBytes} bytes staged per profile (gateway owner settings).`,
    ] : []),
    `Scheduling: from ${facts.minLeadSeconds} seconds ahead (gateway setting) up to 367 days ahead (Telegram).`,
    ...(facts.newDialogsLeft !== null ? [`New dialogs left today for this account: ${facts.newDialogsLeft} (gateway daily limit).`] : []),
    'Spending: 0 Stars. This build never spends Stars.',
  ].join('\n');
}
