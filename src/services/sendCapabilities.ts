/**
 * Reference for structured `tg_send`, served on demand by `op=capabilities`. Field lists and examples
 * live here rather than in the tool description, so sessions that never publish do not pay for them.
 */
import { GatewayError } from '../core/errors.js';
import { RELEASE_VERSION } from '../core/version.js';
import { PAID_KIND, partsRange, REQUEST_KEYS, SEND_CONTRACT, sendKinds, type SendKind } from './sendPayload.js';
import { span } from './sendSpecial.js';
import type { RichLimits } from './richMessage.js';

/** Pinned MTProto library and schema layer the request builders were written against. */
export const SEND_SDK = 'teleproto 1.234.0, layer 234';

/** One call of each kind, as short as it can be written. The reference of a kind holds the rest of its keys. */
const EXAMPLES: Record<SendKind, string> = {
  text: 'content "**Release 1.2** is out"; request_json may be left out',
  rich: '{"kind":"rich"}, content in rich Markdown: headings, lists, tables, files, buttons',
  media: '{"media":"https://a.example/chart.png"} or an asset ID; content is the caption',
  album: '{"album":["as_1a2b3c4d5e6f","https://a.example/2.jpg"]}',
  poll: '{"poll":{"answers":["Yes","No"]}}; content is the question',
  checklist: '{"checklist":{"items":["Freeze","Test"]}}; content is the title',
  contact: '{"contact":{"phone":"+15550100","first_name":"Ann"}}',
  location: '{"location":{"lat":52.52,"lon":13.405}}',
  dice: '{"dice":"\u{1F3B2}"}',
  story: '{"story":{"from":"@channel","id":5}}',
  forward: '{"forward":{"from":"@source","ids":[120,121]}}',
  parts: '{"parts":[{"text":"First"},{"media":"as_1a2b3c4d5e6f","text":"Second"}]}: several messages under one approval',
  draft: '{"draft":true}: content goes into the input field of the chat, not sent',
};

const URL_SENTENCE = 'An https URL of a file stands in place of an ID.';

const INDEX = [
  `tg_send contract v${SEND_CONTRACT} (gateway ${RELEASE_VERSION}; ${SEND_SDK}). Nothing reaches Telegram before tg_confirm.`,
  'op=prepare: chat, content (the text, in Markdown) and request_json (a JSON object written as a string; unknown keys are refused). It returns the preview; tg_confirm with its approval_id after the owner agrees.',
  'Kinds, with request_json of each; op=capabilities with request_json {"kind":"..."} gives all keys of one, and a top-level "chat" adds the limits and rights there:',
  ...sendKinds.map(kind => `- ${kind}: ${EXAMPLES[kind]}`),
  'Settings most kinds take (the reference of a kind says which): reply_to (a message ID or its link; quote: exact words of it), silent: true, schedule: "2h", "2030-01-15T09:00:00Z" or {"in":"2h","repeat":"1w"} (a repeat needs Premium), effect: an emoji, in a private chat, link_preview: "auto" for a link card (off by default), topic, send_as, idempotency_key, max_stars (in a chat that charges Stars). Markdown, HTML, entities and link cards: {"kind":"text"}. Comments, direct messages and other reply targets: {"kind":"routes"}.',
  'A long preview continues with op=preview and request_json {"intent_id":"in_...","page":1}. The approval_id arrives with the last page; then tg_confirm.',
  'op=status with request_json {"intent_id":"in_..."} (or the {"approval_id":"ap_..."} of its preview) reads the state and re-checks a delivered message. It never sends. op=cancel_scheduled with the same, or "chat" + {"entries":[12]} (queue IDs), prepares a removal from the schedule queue.',
  'Files: run "tg-mcp upload --client <codex|claude|cursor|hermes|opencode|openclaw> <file>..." in a shell, naming the client you run in; it prints one asset ID (as_...) per file. An https URL of a file stands in place of an ID. op=upload_status lists the staged files, or one with request_json {"asset_id":"as_..."}; op=upload_abort removes one.',
  'Keys of request_json are also taken as arguments of their own; "text" is plain content.',
].join('\n');

const KINDS: Record<SendKind, string> = {
  text: [
    'kind=text: one message. content is the text; request_json keys are all optional:',
    'format: "markdown" (default), "html" or "plain".',
    'entities: with "plain" only, an array of {type, offset, length} in UTF-16 units. Types: bold, italic, underline, strike, spoiler, code, pre (language), blockquote (collapsed), text_url (url), mention_name (user_id), custom_emoji (document_id), formatted_date (date, flags). IDs are decimal strings.',
    'link_preview: "off" (default), "auto" (Telegram picks the card; the preview names it) or one https URL. preview_size: "small" or "large". preview_position: "top" or "bottom".',
    'reply_to: message ID in this chat, or its t.me link (then "chat" may be left out); a link to a channel post comments under it. quote: exact words of that message to show above the reply. topic: forum topic ID from tg_list_topics. Comments, other chats, stories, poll answers, checklist items: {"kind":"routes"}.',
    'silent: true sends without a notification. clear_draft: true clears the draft of this chat. send_as: in a group, a channel to post as (op=capabilities with the chat lists them).',
    'effect: in a private chat, an emoji such as "\u{1F389}" Telegram animates when the message is opened; most need Premium. Not with parts; a forward of one message only.',
    'schedule: "2h" or {"in":"2h"} (units m, h, d, w), or a date "YYYY-MM-DDTHH:MM:SSZ" or {"at":...} (no zone means UTC; Unix seconds also work); "when_online" in a private chat; '
      + '"repeat":"1w" next to "at" or "in" repeats with no end (Premium).',
    'verify: "required" reads the delivered message back, the default where this profile may read the chat; "receipt_only", the default elsewhere, checks Telegram\'s receipt alone.',
    'idempotency_key: your own key. Without one, an identical request for the same chat within 24 hours returns the earlier result instead of a second message.',
    'max_stars: in a chat that charges Stars, the most the request may spend; the preview states the price.',
    'Markdown: **bold** *italic* __underline__ ~~strike~~ ||spoiler|| `code`, fenced ```lang blocks, [label](https://url), [name](tg://user?id=1), ![🙂](tg://emoji?id=1), ![label](tg://time?unix=1790000000&format=wDT). Lines starting with > form a quote; a first line "> [!collapsed]" makes it expandable. A backslash escapes a marker. Line breaks are kept. Web addresses and file paths are never changed. Headings, lists and tables stay literal text. Styles do not apply inside code.',
    'HTML: b, i, u, s, tg-spoiler, a href, code, pre (optionally <pre><code class="language-x">), blockquote (expandable), tg-emoji emoji-id, tg-time unix format, br. Write < > & as &lt; &gt; &amp;.',
    'Example: {"op":"prepare","chat":"@channel","content":"**Release 1.2**\\nNotes: [changelog](https://example.org/log)","request_json":"{\\"silent\\":true}"}',
  ].join('\n'),
  rich: [
    'kind=rich: one message built of blocks: headings, paragraphs, lists, quotes, tables, code, formulas, photos and other files, collages, slideshows and maps. "kind":"rich" or the key "rich" selects it. content is the message in the Markdown below, or with "format":"html" in the rich HTML of Telegram; or request_json rich.blocks gives the blocks as JSON (one of them).',
    'request_json key "rich", optional: direction "ltr" (default) or "rtl"; automatic_detection false stops Telegram from making links of @mentions, #hashtags, $cashtags, /commands, web addresses, emails and phone numbers (default true: write those as plain text and Telegram links them).',
    'Blocks: # to ###### headings. Paragraphs keep their line breaks. Lists with - * + or 1. markers; "[ ]" or "[x]" after the marker makes a checkbox; indent under an item to nest. > quotes ("> [!collapsed]" as the first line folds one). ``` or ~~~ code with a language. $$ formula $$ on one line, or between $$ lines. --- divider. A line {#name} is an anchor. Pipe tables with a header row; :--, :-: and --: align a column.',
    'Files: stage each with tg-mcp upload as for kind=media, then put ![caption](as_... or https://...) on a line of its own; ![caption](as_... "credit") adds a credit. It is shown as what it holds: JPEG and PNG photo, MP4 and MOV with video a video, GIF animation, MP3, M4A and OGG audio, anything else a file. A file may stand in several places; it is uploaded once. tg-mcp upload --client <name> --rich post.md stages the files a saved post (Markdown, HTML or JSON) names by paths and prints it with their IDs. "::: collage | Caption" or "::: slideshow | Caption" around file lines shows photos, videos and GIFs together.',
    'Directives, each closed by a line ":::" and nestable: "::: details | Title" (open before | shows it unfolded), "::: quote | Credit" (collapsed folds it), "::: pullquote | Credit" around one paragraph, "::: footer" around one paragraph, "::: table bordered striped compact | Caption" around one pipe table, "::: buttons center" around 1 to 8 buttons, one per line (left, center, right, or none for the full width), "::: json" around one JSON block or an array of them.',
    'Inline: as in kind=text (**bold** *italic* __underline__ ~~strike~~ ||spoiler|| `code`, links, tg://user, tg://emoji, tg://time), plus ==marked==, ~sub~, ^sup^ (a space in them is \\ ), $formula$, [words](#name) to an anchor, {#name} or [words]{#name} as an anchor, [mail](mailto:a@example.org), [call](tel:+15550100). A backslash escapes a marker.',
    'Buttons: [label](target){button}, in a row or a text, outside styles and links. target: an https, http or tg:// address, tg://user?id=1 a profile the account knows, copy:words copies 1-256 characters on one line. {button primary}, danger or success colors it. A label is words and custom emoji. \\{button} writes the words.',
    'Blocks as JSON in request_json rich.blocks: {"kind":"rich_json"}. Rich HTML with "format":"html": {"kind":"rich_html"}.',
    'Telegram takes a rich message from an account with Premium, within the limits of the account: characters of all texts, blocks (each list item and table row counts), nesting, table columns and files. With chat they are given here.',
    'The preview shows the message in this Markdown, also one in HTML, a block it cannot state exactly as ::: json, and lists the files. They reach Telegram only after tg_confirm, as in kind=media. tg_confirm reads the message back and compares every block and file.',
    'reply_to, quote, topic, comment_on, direct, silent, clear_draft, schedule, verify, idempotency_key and send_as work as in kind=text. A rich message takes no entities, link_preview or request_json media. rich_unreadable_in_queue is no difference: the queue hid some; op=status compares its post (no series).',
    'Example: {"op":"prepare","chat":"@channel","content":"# Release 1.2\\n\\n- [x] Faster sync\\n- [ ] Dark theme\\n\\n| Platform | Size |\\n|---|--:|\\n| macOS | 41 MB |","request_json":"{\\"kind\\":\\"rich\\"}"}',
  ].join('\n'),
  media: [
    'kind=media: one message with one attachment. Stage the file first with tg-mcp upload (op=capabilities without a kind gives the command) and use the asset ID it prints; a staged file is kept 24 hours, or 1 hour once its message is delivered. content is the caption (optional). request_json keys:',
    'media: the asset ID, or an https URL of the file (required; it also selects this kind).',
    'as: photo, video, animation, document, audio, voice, video_note or sticker. Default from the file content: JPEG and PNG photo, MP4 and MOV with video video, GIF animation, MP3, M4A and OGG audio, anything else document. "document" delivers the original file; a photo is recompressed by Telegram.',
    'spoiler: true hides a photo, video or animation until tapped. caption_above: true puts the caption above one of those.',
    'filename: display name of a document, audio, video or animation. mime: type of a document or audio file when the detected one is wrong. title, performer: audio tags.',
    'width, height, duration (seconds): only for a file that does not state them; a video, animation or video note needs all three. A GIF takes none.',
    'ttl_seconds: 1 to 60, a self-destructing photo or video in a private chat with a person; it cannot be scheduled.',
    'cover: asset ID of a JPEG or PNG shown for a video before it plays. start_at: the second at which a video starts to play. motion: asset ID of an MP4 or MOV that makes a photo a Live Photo.',
    'price_stars: in a channel that allows paid posts, the Stars a reader pays to open a photo or video, blurred until then; sending is free.',
    'Caption: format and entities as in kind=text, up to the account caption limit. A video note and a sticker take no caption. There is no link_preview.',
    'reply_to, quote, topic, silent, clear_draft, schedule, verify, idempotency_key and send_as work as in kind=text.',
    'The file reaches Telegram only after tg_confirm, at about 24 MiB per minute; the preview states the time. When that outlasts the call, tg_confirm answers "Confirmed and still running": read the result with op=status and do not confirm again. tg_confirm action=reject stops an upload.',
    'Example: {"op":"prepare","chat":"@channel","content":"**Chart of the week**","request_json":"{\\"media\\":\\"as_1a2b3c4d5e6f\\",\\"spoiler\\":true}"}',
  ].join('\n'),
  album: [
    'kind=album: 2 to 10 staged files as one grouped post. Each item becomes a message with its own ID. Stage the files with tg-mcp upload as for kind=media. request_json keys:',
    'album: the items in the order shown (required; it also selects this kind). An item is an asset ID, or an object {"media":"as_...", ...} with its own as, caption, spoiler, filename, mime, title, performer, width, height, duration, cover, start_at, motion, meaning what they mean in kind=media.',
    'Groups Telegram accepts: photos and videos together, or only documents, or only audio files. "as" is photo, video, document or audio. A GIF animation, voice message, video note or sticker goes on its own.',
    'content is the caption of the first item (or give "caption" in that item, not both). One caption in an album of photos and videos shows under the whole album; with several, each shows when its item is opened. Documents and audio show each caption below its file.',
    'caption_above: true puts the caption above an album of photos and videos. format applies to every caption; with "plain" an item takes its own "entities", also for a first caption written in content.',
    'reply_to, quote, topic, silent, clear_draft, schedule, verify, idempotency_key and send_as work as in kind=text. There is no ttl_seconds and no link_preview.',
    'price_stars: as in kind=media; the album is then one paid message with one caption.',
    'The result lists message_ids and links in item order. State "partial": Telegram returned IDs for some items only (null for the rest). Check the chat; nothing is resent.',
    'Example: {"op":"prepare","chat":"@channel","content":"**Three charts**","request_json":"{\\"album\\":[\\"as_1a2b3c4d5e6f\\",\\"as_2b3c4d5e6f7a\\",{\\"media\\":\\"as_3c4d5e6f7a8b\\",\\"spoiler\\":true}]}"}',
  ].join('\n'),
  poll: [
    'kind=poll: one message with a poll or a quiz. content is the question, taken as written (1 to 255 characters) but for custom emoji ![👍](tg://emoji?id=...) from a Premium account. request_json key "poll" is an object:',
    'answers: 2 or more texts of 1 to 100 characters, one line each, written as the question (the account limit is given with chat). They are numbered from 1 in the order written.',
    'multiple: true lets a voter pick several answers. public_voters: true shows who voted; a poll in a channel is always anonymous.',
    'correct: numbers of the right answers, for example [2]. It makes the poll a quiz; several need "multiple":true. solution: an explanation of up to 200 characters shown after an answer, in Markdown.',
    'close_in: a delay such as "10m", "2h" or "3d" after which the poll closes, or close_at: a date-time. Without either it stays open.',
    'description: a text shown with the poll, in Markdown, up to the account caption limit (given with chat).',
    'media: a file shown with the poll (photo, video, animation, audio or document): an asset ID of tg-mcp upload (op=capabilities without a kind gives the command), or {"media":"as_...","as":"photo"} with its options, or a place {"location":{"lat":1.5,"lon":2.5}} (a venue with title and address). solution_media: the same for the explanation of a quiz. answer_media: one entry per answer: a file (photo, video, animation or sticker), a place, {"link":"https://..."}, or null. A poll with attachments cannot be closed by tg_edit_post or forwarded by this gateway.',
    'open_answers: voters can add answers (needs public_voters; not for a quiz). revoting_disabled: a vote cannot be changed. shuffle: answers in a random order for each voter. hide_results: results hidden until it closes.',
    'In a channel only: subscribers_only (voters subscribed for over 24 hours) and countries (voters from these two-letter codes, for example ["DE","AT"]).',
    'reply_to, quote, topic, silent, clear_draft, schedule, verify, idempotency_key and send_as work as in kind=text. A poll takes no format, entities or link_preview.',
    'Example: {"op":"prepare","chat":"@channel","content":"Which day suits the release?","request_json":"{\\"poll\\":{\\"answers\\":[\\"Monday\\",\\"Wednesday\\",\\"Friday\\"],\\"close_in\\":\\"2d\\"}}"}',
  ].join('\n'),
  checklist: [
    'kind=checklist: one message with a checklist. content is its title. The title and the items are Markdown with bold, italic, underline, strikethrough, spoiler, custom emoji and dates; Telegram keeps no links or code there. request_json key "checklist" is an object:',
    'items: 1 or more texts, one line each, numbered from 1 in the order written. The limits of the account (items, title and item length) are given with chat.',
    'others_can_mark: true lets others mark items done; others_can_add: true lets others add items. Both default to false: only this account marks and adds then.',
    'Telegram takes a checklist only from an account with Premium, in a group, the comments of a post or a private chat; not in a channel or its direct messages.',
    'reply_to, quote, topic, comment_on, silent, clear_draft, schedule, verify, idempotency_key and send_as work as in kind=text. A checklist takes no format, entities or link_preview.',
    'A checklist that exists: op=checklist with chat and request_json {"message":ID,"done":[1,3]} marks items done, "undone" marks them not done (both may stand in one request); {"message":ID,"add":["..."]} adds items at its end. Items are named by their numbers in tg_get_message; a checklist in the comments of a post is changed with the discussion group as chat. Marking and adding need Premium too, and others_can_mark or others_can_add on a checklist of someone else. It has a preview and an approval of its own; tg_confirm reads the checklist back.',
    'Its author also edits it, one edit per request: {"message":ID,"title":"...","edit":{"2":"new words"},"remove":[3],"others_can_mark":true,"others_can_add":false}, any of them. Kept items keep their numbers and marks; a removed item goes with its mark.',
    'Example: {"op":"prepare","chat":"@group","content":"Before the release","request_json":"{\\"checklist\\":{\\"items\\":[\\"Freeze the branch\\",\\"Run the tests\\"],\\"others_can_mark\\":true}}"}',
  ].join('\n'),
  story: [
    'kind=story: one message that shows a story a person or channel posted; recipients open the story itself. No content. request_json key "story" is {"from":"@poster","id":N}:',
    'from: the person or channel that posted it, an @username or a numeric ID; this profile must be allowed to read that chat. id: the story ID there, as a story link t.me/poster/s/N shows it.',
    'The preview shows what the story holds now, its caption as content of the story. A story that protects its content, has expired or was deleted is refused; it is read again at confirmation, and one edited since the preview stops the request.',
    'A scheduled story is refused when the story expires before that time. reply_to, quote, topic, silent, effect, schedule, verify, idempotency_key and send_as work as in kind=text.',
    'Example: {"op":"prepare","chat":"@friend","request_json":"{\\"story\\":{\\"from\\":\\"@channel\\",\\"id\\":5}}"}',
  ].join('\n'),
  forward: [
    'kind=forward: messages that exist in one chat, sent on to another. No content. request_json key "forward" is an object:',
    'from: the source chat, an @username or a numeric ID; this profile must be allowed to read it. ids: 1 to 100 message IDs of that chat. They arrive in the order they have there, each as a message of its own.',
    'as: "forward" (default) keeps the line that names the origin; "copy" sends the same content without it. drop_captions: true, with "copy" only, leaves the captions of attachments out.',
    'An album stays an album when all of its messages are listed; a part of one is refused with the IDs that complete it. The preview shows every message in full, on up to 8 pages; more is refused, so forward long messages a few at a time.',
    'A chat or a message with protected content can be neither forwarded nor copied. The source is read again at confirmation: a message that changed since the preview stops the request.',
    'topic, silent, schedule, verify, idempotency_key and send_as work as in kind=text. A forward takes no reply_to, format, entities or file.',
    'Example: {"op":"prepare","chat":"@channel","request_json":"{\\"forward\\":{\\"from\\":\\"@source\\",\\"ids\\":[120,121]}}"}',
  ].join('\n'),
  parts: [
    'kind=parts: RANGE messages or albums (gateway setting), sent one after another to one chat under one approval. No content. request_json keys:',
    'parts: the parts in the order they are sent (required; it also selects this kind). A part is what request_json is for a text, a media message or an album, with "text" in place of content: {"text":"..."}, {"media":"as_...","text":"its caption"}, {"album":[...],"text":"caption of the first item"}. A poll, checklist, contact, location, dice or forward is sent with a request of its own.',
    'In a part, reply_to is a message ID of this chat, or {"part":1} to answer the first message of an earlier part. format, entities, link_preview, quote and the keys of a file stand in the part they apply to.',
    'Next to parts, for all of them: topic, comment_on or direct, silent, clear_draft, verify, idempotency_key, send_as, max_stars. No schedule.',
    'After tg_confirm everything is checked and uploaded first, then the parts go out in order. A part that fails stops the ones after it, and so does one that is to be answered and does not read back as approved. tg_confirm action=reject stops the parts not sent yet.',
    'The result lists "parts" with their states and IDs; "namespace":"scheduled" marks a queue entry, not a post. For state "partial" its text says what is in the chat, why the rest is not ("stopped") and what to do (op=resume prepares the unsent rest as approved, for a new approval). Nothing is sent again or taken back.',
    'Example: {"op":"prepare","chat":"@channel","request_json":"{\\"parts\\":[{\\"text\\":\\"**Release 1.2** is out\\"},{\\"media\\":\\"as_1a2b3c4d5e6f\\",\\"text\\":\\"The chart\\",\\"reply_to\\":{\\"part\\":1}}]}"}',
  ].join('\n'),
  draft: [
    'kind=draft: content becomes the draft of the chat: it waits in the input field of this chat on every device of the account, for the owner to send, change or delete. Nothing reaches the chat. "draft":true selects this kind.',
    'Keys: format and entities as in kind=text, reply_to (a message ID of this chat), link_preview "off" (default) or "auto" (Telegram picks the card when the draft is sent), idempotency_key.',
    'The preview shows the draft there now, which this one replaces. Empty content removes it. A draft that changed between the preview and tg_confirm is left as it is.',
    'Example: {"op":"prepare","chat":"@group","content":"**Plan** for tomorrow","request_json":"{\\"draft\\":true}"}',
  ].join('\n'),
  contact: [
    'kind=contact: one message that shares a contact. No content. request_json key "contact" is an object:',
    'phone: the number in international form with its plus sign, such as "+15550100". first_name (required), last_name and vcard (a vCard text, shown in full in the preview) are sent as written.',
    'reply_to, quote, topic, silent, clear_draft, schedule, verify, idempotency_key and send_as work as in kind=text.',
    'Example: {"op":"prepare","chat":"@group","request_json":"{\\"contact\\":{\\"phone\\":\\"+15550100\\",\\"first_name\\":\\"Ann\\",\\"last_name\\":\\"Lee\\"}}"}',
  ].join('\n'),
  location: [
    'kind=location: one message with a point on the map. No content. request_json key "location" is an object:',
    'lat, lon: decimal degrees. accuracy: radius in meters, 1 to 1500.',
    'title and address together make it a venue.',
    'live_for: a delay such as "15m" or "8h" (1 minute to 1 day), or "forever", shows the point as a live location; tg_edit_post op=live_location moves or stops it. heading (1 to 360 degrees) and proximity_radius (meters) apply to it. It cannot be scheduled.',
    'reply_to, quote, topic, silent, clear_draft, schedule, verify, idempotency_key and send_as work as in kind=text.',
    'Example: {"op":"prepare","chat":"@group","request_json":"{\\"location\\":{\\"lat\\":52.52,\\"lon\\":13.405,\\"title\\":\\"Office\\",\\"address\\":\\"1 Main Street\\"}}"}',
  ].join('\n'),
  dice: [
    'kind=dice: one message with an animated emoji whose value Telegram rolls when it is sent. No content. request_json key "dice" is the emoji, for example "\u{1F3B2}"; the ones this account may roll are listed with chat.',
    'The value is not known before sending and is reported in the result as dice_value (a scheduled dice has none yet). reply_to, quote, topic, silent, clear_draft, schedule, verify, idempotency_key and send_as work as in kind=text.',
    'Example: {"op":"prepare","chat":"@group","request_json":"{\\"dice\\":\\"\u{1F3B2}\\"}"}',
  ].join('\n'),
};

/** The JSON blocks and the HTML of a rich message: served on their own, for a model that writes a rich message that way. */
const RICH_PARTS: Record<string, string> = {
  rich_json: [
    'kind=rich, blocks as JSON in request_json rich.blocks, in place of content:',
    'JSON blocks: {"type":...} with texts as inline Markdown strings. heading {level 1-6, text}, paragraph {text}, code {text, language}, math {source}, footer {text}, divider, anchor {name}, list {ordered: false, true, "1", "a", "A", "i" or "I"; start; reversed counts down; items: a text, or {text or blocks, checked, value, type}}, quote {blocks, credit, collapsed}, pullquote {text, credit}, details {title, open, blocks}, table {caption, bordered, striped, compact, rows: [[a text, null for an empty cell, or {text, header, align left|center|right, valign top|middle|bottom, colspan, rowspan}]]}, media {media: an asset ID, as: photo, video, animation, audio, voice or document, caption, credit, spoiler: true hides a photo, video or animation until tapped}, collage and slideshow {items: media blocks, caption, credit}, map {lat, lon: degrees; zoom 0-24, default 15; width and height in pixels, default 800 and 400, which Telegram keeps at least 800 wide and at most 800 high; caption, credit}, buttons {align, buttons: [{text, url or copy_text, style}]}.',
    'Example: {"op":"prepare","chat":"@channel","request_json":"{\\"rich\\":{\\"blocks\\":[{\\"type\\":\\"heading\\",\\"level\\":1,\\"text\\":\\"Release 1.2\\"},{\\"type\\":\\"paragraph\\",\\"text\\":\\"**Faster** sync\\"}]}}"}',
  ].join('\n'),
  rich_html: [
    'kind=rich with "format":"html": content in the rich HTML of Telegram.',
    'HTML ("format":"html"): blocks p, h1-h6, ul and ol (start, type 1 a A i I, reversed) of li (value, type), <input type="checkbox" checked> first in an li, blockquote (expandable) and aside with a <cite> credit, details (open) with summary first, pre or <pre><code class="language-x">, tg-math-block, footer, hr, <a name="x"></a> alone as an anchor, table (bordered striped compact) of caption, tr, th and td (colspan rowspan align valign). Files: src="as_..." or https://... on img (photo), video (video or GIF; as="animation" for an MP4 GIF), audio (music; OGG Opus a voice message), tg-document; alone or in <figure> with <figcaption>caption<cite>credit</cite></figcaption>; tg-spoiler on img or video. tg-collage, tg-slideshow around img, video, one figcaption. <tg-map lat long zoom width height/>. tg-button-row (align) of tg-button (type="url" url, or type="copy_text" text; style), also inline. Inline: b i u s code (plain text) mark sub sup tg-spoiler, a href (https, #name, mailto:, tel:, tg://user?id=), a name, tg-emoji emoji-id, tg-time unix format, tg-math, br. Whitespace collapses as in HTML (pre keeps it); spaces at the edges of a style move out. Write < & as &lt; &amp;.',
    'Example: {"op":"prepare","chat":"@channel","content":"<h1>Release 1.2</h1><p><b>Faster</b> sync</p>","request_json":"{\\"kind\\":\\"rich\\",\\"format\\":\\"html\\"}"}',
  ].join('\n'),
};

/** A post suggested in the direct messages of a channel, and the answers to one: served on its own. */
const SUGGEST = [
  'suggest, with "direct" and the channel in chat: the message is a post suggested to the channel, published only once the other side approves it. "direct":true suggests it as a reader, "direct":"@reader" as the channel to that reader.',
  'true, or {"price_stars":N,"at":"1d"}: the Stars offered and the time of publication (a delay such as "1d", a date-time or Unix seconds), both optional. A text or one file; no schedule, album, parts, draft, effect or price_stars.',
  'Stars a reader offers are spent as paid messages are: max_stars covers them, they count against the day limit now, and Telegram takes them if the channel approves. A counter-offer is a new suggestion with reply_to the old one.',
  'op=suggestion, chat the channel, request_json {"message":ID,"answer":"approve"} or {"message":ID,"answer":"decline","comment":"..."}: answers a suggestion of the other side. "at" sets a time where it names none; a reader who approves pays its Stars, within "max_stars". As the channel, the profile needs the right to write to the reader.',
  'Example: {"op":"prepare","chat":"@channel","content":"Our review","request_json":"{\\"direct\\":true,\\"suggest\\":{\\"price_stars\\":10,\\"at\\":\\"1d\\"},\\"max_stars\\":10}"}',
].join('\n');

/** What a message answers and where it goes besides its chat: served on its own, for a model that needs more than reply_to. */
const ROUTES = [
  'Reply targets and routes: request_json keys of kind=text, media, album, poll, checklist, contact, location and dice.',
  'reply_to: a message ID of this chat, or a t.me link: to a message of the chat (then "chat" may be left out), to a post of a channel (a comment under it, as comment_on), to a comment (?comment=N: an answer to it in the comments), or to a message of another chat when "chat" names this one. {"chat":"@other","id":120} answers a message of another chat this profile may read, unless its content is protected; Telegram shows its author, and its attachment or the quoted words, to the readers of this chat. {"story":7} answers a story of the person of a private chat.',
  'quote: exact words of the answered message, shown above the reply. quote_occurrence: which of several equal places, from 1.',
  'poll_option: N is about answer N of the poll that reply_to names; checklist_item: N about item N of the checklist there. Both count from 1, take no quote, and the preview shows the words.',
  'comment_on: a post ID of the channel in chat. The message goes to the comments of that post, in the discussion group of the channel; reply_to is then a comment there, and without it the message answers the post (poll_option and checklist_item then pick from the post). This profile needs to read the channel and to write to the group; comments count toward the daily limit of replies. With "parts" it stands next to them.',
  'direct, with the channel in chat: true writes to its direct messages as a reader; "@reader" or a user ID answers that reader\'s thread as the channel (an account that manages them; tg_read_history "direct":"all" lists threads), under the profile\'s right to write to that person. reply_to is a message there. No send_as or schedule; max_stars pays a price in Stars. Suggested posts: kind "suggest".',
  'topic: a forum topic ID from tg_list_topics. topic, comment_on and direct exclude each other. A story takes none of them, nor quote, poll_option or checklist_item.',
  'At confirmation, and after the upload of files, the gateway reads again a message of another chat, a quote, an answer, an item, a story, the comments of a post and direct messages: one that is gone or changed, or a lost right, stops the request.',
  'A forward takes topic or direct. A draft takes reply_to as a message ID of its chat. A part takes reply_to as a message ID (a comment, with comment_on) or {"part":N}.',
  'Example: {"op":"prepare","chat":"@channel","content":"Thanks!","request_json":"{\\"comment_on\\":120}"}',
].join('\n');

/** The index of tg_send. `urlFiles` is the owner setting that lets a request name a file by URL. */
export function capabilitiesIndex(urlFiles: boolean): string {
  return urlFiles ? INDEX : withoutUrlFiles(INDEX);
}

/** What a reference says of files by URL, and what it says instead where the owner left downloads by URL off. */
const URL_WORDING: Array<[string, string]> = [
  [URL_SENTENCE, 'Files by URL are off on this gateway (owner setting TG_MCP_URL_FILES).'],
  ['{"media":"https://a.example/chart.png"} or an asset ID', '{"media":"as_1a2b3c4d5e6f"}'],
  ['"https://a.example/2.jpg"', '"as_2b3c4d5e6f7a"'],
  ['media: the asset ID, or an https URL of the file (required; it also selects this kind).',
    'media: the asset ID (required; it also selects this kind). Files by URL are off on this gateway (owner setting TG_MCP_URL_FILES).'],
  ['then put ![caption](as_... or https://...)', 'then put ![caption](as_...)'],
  ['Files: src="as_..." or https://... on img', 'Files: src="as_..." on img'],
];

/** A reference for a gateway without downloads by URL: the examples and keys name staged files only. */
export function withoutUrlFiles(text: string): string {
  return URL_WORDING.reduce((out, [from, to]) => out.replace(from, to), text);
}

/**
 * The reference of one kind. `partsMax` is the owner setting that bounds a request of several parts; `urlFiles` the one that lets a
 * request name a file by URL.
 */
export function kindReference(kind: string, partsMax: number, urlFiles = true): string {
  const text = referenceOf(kind, partsMax);
  return urlFiles ? text : withoutUrlFiles(text);
}

function referenceOf(kind: string, partsMax: number): string {
  if (kind === 'routes') return ROUTES;
  if (kind === 'suggest' || kind === 'suggestion') return SUGGEST;
  // A paid post is photos or videos with a price: the reference of kind=media describes it.
  if (kind === 'paid' || kind === 'price_stars') return `${PAID_KIND}\n${referenceOf('media', partsMax)}`;
  if (Object.hasOwn(RICH_PARTS, kind)) return RICH_PARTS[kind]!;
  if (!Object.hasOwn(KINDS, kind)) {
    // A setting of every message, asked for as a kind: the reference of kind=text describes it.
    const setting = REQUEST_KEYS.includes(kind) ? ` "${kind}" is a key of request_json of every kind, not a kind: {"kind":"text"} describes it.`
      // The Markdown and HTML of an ordinary message, which a rich message (Premium only) is not.
      : /^(?:html|markdown|md|entities)$/i.test(kind) ? ' The Markdown, HTML and entities of a message are in {"kind":"text"}.' : '';
    throw new GatewayError('INVALID_ARGUMENT', `Kind "${kind}" is not available in this gateway build. Kinds: ${sendKinds.join(', ')}; reply targets and routes: "routes"; rich JSON blocks and HTML: "rich_json", "rich_html".${setting}`);
  }
  return KINDS[kind as SendKind].replace('RANGE', partsRange(partsMax));
}

export interface DestinationFacts {
  destination: string;
  account: string;
  /** null: this chat type has no posting right the gateway can read in advance. */
  canPost: boolean | null;
  /** A broadcast channel: an account that cannot post there may still comment under its posts. */
  broadcast?: boolean;
  canVerify: boolean;
  /** Text limit of a message, the caption and upload limits for media or a poll (which takes a description and files), or both for a request of several parts. */
  textLimit?: number;
  media?: { caption: number; uploadBytes: number; premium: boolean; stagingFileBytes: number; stagingQuotaBytes: number };
  /** A limit is null when Telegram's configuration does not hold a number for it. `allowed` is null where no right can be read in advance. */
  poll?: { answers: number | null; closeSeconds: number | null; countries: number | null; allowed: boolean | null; forbiddenFiles: string[] };
  /** Limits of a checklist, each null when Telegram's configuration does not hold a number for it, and whether the account may create one. */
  checklist?: { items: number | null; title: number | null; item: number | null; premium: boolean; channel: boolean };
  dice?: string[];
  /** Limits of a rich message, each null when Telegram's configuration does not hold a number for it, and whether the account has Premium. */
  rich?: { limits: RichLimits; premium: boolean };
  /** null: this kind takes no schedule. */
  minLeadSeconds: number | null;
  newDialogsLeft: number | null;
  /** Channels Telegram offers the account as senders in this group, named for the preview. */
  sendAs?: string[];
  /** The direct messages of a broadcast channel, or null when it has none. */
  direct?: { open: boolean; stars: number; manages: boolean } | null;
  /**
   * What sending here may spend: the price of a message where the record of the chat says it costs Stars (null where it was not read),
   * the Stars the owner lets the account spend per day (0 spends none) and what the account has spent or reserved today.
   */
  spending?: { price: number | null; dayMax: number; usedToday: number };
  /** Whether Telegram allows paid posts in this channel, and the highest price; each null when it was not read. */
  paid?: { allowed: boolean | null; max: number | null };
}

/** What a message here may cost and what the account may spend. */
function spendingLine(spending: DestinationFacts['spending']): string {
  if (!spending) return '';
  const price = spending.price === null ? '' : spending.price > 0 ? ` A message here costs ${spending.price} Stars (Telegram).` : ' Messages here are free (Telegram).';
  if (spending.dayMax === 0) return `Spending: none, this gateway spends no Stars (owner setting TG_MCP_STARS_DAY_MAX).${price}`;
  return `Spending: ${Math.max(0, spending.dayMax - spending.usedToday)} more Stars for this account today (owner setting TG_MCP_STARS_DAY_MAX), with "max_stars" in the request.${price}`;
}

/** What the account can do in the direct messages of a channel. */
function directLine(direct: NonNullable<DestinationFacts['direct']>): string {
  if (!direct.open) return `Direct messages: closed by the channel${direct.manages ? '; tg_read_history "direct":"all" still reads the threads of readers' : ''} (Telegram).`;
  const price = direct.stars > 0 ? `a reader pays ${direct.stars} Stars per message` : 'free';
  return `Direct messages: open, ${price} (Telegram). ${direct.manages
    ? 'This account manages them: it answers a reader as the channel with "direct":"@reader"; tg_read_history "direct":"all" lists the threads.'
    : direct.stars > 0 ? 'This account writes there as a reader with "direct":true and "max_stars" for the price.' : 'This account writes there as a reader with "direct":true.'}`;
}

/** Who may post a rich message, as Telegram's configuration says, and whether this account may. */
function richPosting(rich: NonNullable<DestinationFacts['rich']>): string {
  if (rich.limits.posting === 'premium') {
    return `Rich messages: ${rich.premium ? 'this account has Telegram Premium and posts them' : 'refused, only an account with Telegram Premium posts one'} (Telegram).`;
  }
  return rich.limits.posting === null ? 'Rich messages: Telegram decides when the message is sent; its configuration names no rule.'
    : `Rich messages: Telegram's configuration names the rule "${rich.limits.posting}", which this build does not know; Telegram decides when the message is sent.`;
}

/** Facts about one destination for the selected account, each with its source. */
export function destinationReference(facts: DestinationFacts): string {
  return [
    `Destination: ${facts.destination}. Sender: ${facts.account}.`,
    facts.canPost === null ? 'Posting: decided by Telegram when the message is sent; this chat type has no right to read in advance.'
      : `Posting: ${facts.canPost ? 'allowed for this account' : 'refused, the account lacks the right to post here'} (Telegram participant rights).`
        + (facts.canPost === false && facts.broadcast ? ' Comments under its posts go to its discussion group with "comment_on", checked when prepared.' : ''),
    `Read-back: ${facts.canVerify ? 'available' : 'unavailable, this profile cannot read the chat, so Telegram\'s receipt alone is checked'} (gateway scopes).`,
    ...(facts.textLimit !== undefined ? [`Text limit: ${facts.textLimit} characters per message (Telegram configuration of this account).`] : []),
    ...(facts.media ? [
      // The description of a poll is the text of a message with media: the caption limit bounds it.
      `${facts.poll ? 'Description limit, the caption limit' : 'Caption limit'}: ${facts.media.caption} characters (Telegram configuration of this ${facts.media.premium ? 'Premium ' : ''}account).`,
      `Upload limit: ${facts.media.uploadBytes} bytes per file (Telegram), ${facts.media.stagingFileBytes} bytes per staged file and ${facts.media.stagingQuotaBytes} bytes staged per profile (gateway owner settings).`,
    ] : []),
    ...(facts.poll ? [
      ...(facts.poll.allowed === null ? [] : [`Polls: ${facts.poll.allowed ? 'allowed for this account' : 'refused, this group does not let the account send polls'} (Telegram group rights).`
        // A file the group forbids would be refused only after it was staged: the kinds are named in advance.
        + (facts.poll.allowed && facts.poll.forbiddenFiles.length ? ` Files this group forbids in a poll: ${facts.poll.forbiddenFiles.join(', ')}.` : '')]),
      `Poll limits: up to ${facts.poll.answers ?? 'an unknown number of'} answers, a closing timer of up to ${facts.poll.closeSeconds === null ? 'an unknown length' : span(facts.poll.closeSeconds)}, `
        + `countries to limit voters to: up to ${facts.poll.countries ?? 'an unknown number'} (Telegram configuration of this account).`,
    ] : []),
    ...(facts.checklist ? [
      facts.checklist.channel ? 'Checklists: Telegram takes none in a channel; send one to a group, to the comments of a post with "comment_on" or to a private chat.'
        : `Checklists: ${facts.checklist.premium ? 'this account has Telegram Premium and creates them' : 'refused, only an account with Telegram Premium creates one'} (Telegram).`,
      `Checklist limits: up to ${facts.checklist.items ?? 'an unknown number of'} items, a title of up to ${facts.checklist.title ?? 'an unknown number of'} and items of up to ${
        facts.checklist.item ?? 'an unknown number of'} characters (Telegram configuration of this account).`,
    ] : []),
    ...(facts.rich ? [richPosting(facts.rich),
      `Rich message limits: up to ${facts.rich.limits.length ?? 'an unknown number of'} characters of text, ${facts.rich.limits.blocks ?? 'an unknown number of'} blocks (each list item and table row counts), `
        + `nesting ${facts.rich.limits.depth ?? 'of unknown'} deep, ${facts.rich.limits.columns ?? 'an unknown number of'} table columns, ${facts.rich.limits.media ?? 'an unknown number of'} files (Telegram configuration of this account).`] : []),
    ...(facts.dice ? [`Dice this account may roll: ${facts.dice.join(' ')} (Telegram configuration of this account).`] : []),
    ...(facts.minLeadSeconds !== null ? [`Scheduling: from ${facts.minLeadSeconds} seconds ahead (gateway setting) up to 367 days ahead (Telegram).`] : []),
    ...(facts.newDialogsLeft !== null ? [`New dialogs left today for this account: ${facts.newDialogsLeft} (gateway daily limit).`] : []),
    ...(facts.sendAs?.length ? [`Senders offered here besides the account: ${facts.sendAs.join(', ')} (Telegram). Name one with "send_as" in request_json.`] : []),
    ...(facts.direct === null ? ['Direct messages: this channel has none (Telegram).'] : facts.direct ? [directLine(facts.direct)] : []),
    ...(facts.spending ? [spendingLine(facts.spending)] : []),
    ...(facts.paid?.allowed === true ? [`Paid posts: allowed in this channel (Telegram); "price_stars" ${facts.paid.max === null ? 'is' : `from 1 to ${facts.paid.max} is`} what a reader pays to open the files.`]
      : facts.paid?.allowed === false ? ['Paid posts: Telegram does not allow them in this channel now.'] : []),
  ].join('\n');
}
