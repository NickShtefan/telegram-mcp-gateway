# Publishing capability matrix

Matrix revision **3** for `tg_send` contract version **1**. Scope is creating new messages through structured `tg_send` (`op=prepare`, `preview`, `status`, `capabilities`). Editing existing posts is covered by the [channel editor matrix](channel-edit-capabilities.md). The build pins `teleproto@1.229.1`, MTProto layer **229**. Requests are built from a typed plan; MCP callers never pass Telegram constructors.

**Fixture** means an automated test passed against the in-memory Telegram double with requests serialized by the pinned SDK. **Live** means the operation passed on an owner-authorized Telegram test channel and the delivered message was read back. A row applies to user accounts. The live results below were recorded on [`5f4d07c`](https://github.com/NickShtefan/telegram-mcp-gateway/commit/5f4d07c3a9a4c1f5e1a245c46f3d2a1b94652ebe) with a non-bot user account that administers the test channel, through `scripts/checks/send-live.mjs`. The text rows repeat the results first recorded on `74096ed`. The rows for a video without sound and an MP4 animation were recorded on [`b7d0b41`](https://github.com/NickShtefan/telegram-mcp-gateway/commit/b7d0b41a0cbc3f6fe25fd50a7bc765679dbd01ed).

## Available in this build

| Capability | Input | Limits and rights | Verification | Evidence |
| --- | --- | --- | --- | --- |
| Plain text | `content`, `"format":"plain"` | Account text limit from `help.getConfig` (`message_length_max`), counted in Unicode code points; `content` itself up to 32,768 characters. Non-empty after edge whitespace is dropped. Carriage returns and unpaired surrogates are refused. Invisible characters are kept and listed in the preview. | Exact text equality on read-back. | Fixture: `src/writegate/__tests__/send.test.ts`. Live: explicit bold and italic ranges after an emoji sequence, `verified` in [post 131](https://t.me/devwip/131). |
| Styled text | `content` in Markdown (default) or HTML, or `plain` with `entities` | bold, italic, underline, strike, spoiler, code, pre with language, quote and expandable quote, hidden link, mention by user ID, custom emoji, formatted date. At most 100 manual non-emoji ranges; custom emoji count from `message_animated_emoji_max`. A custom emoji needs its fallback glyph and an eligible account. A mention needs a user this account already resolved. Ranges respect grapheme boundaries and valid nesting. Styles are limited to the text outside code; code and quotes keep their indentation; web addresses and file paths are never rewritten. | The author's ranges are compared; covered intervals for splittable styles, exact constructors otherwise. Ranges Telegram detects itself are ignored. | Fixture: `src/services/__tests__/sendMarkup.test.ts` (including randomized inputs), `src/writegate/__tests__/send.test.ts`. Live: Markdown with bold, italic, underline, strike, spoiler, code, a quote, a fenced block with a language and a hidden link, `verified` in [post 130](https://t.me/devwip/130). Expandable quotes, mentions by ID, custom emoji and dates have fixture coverage only. |
| Link card | `link_preview`: `off` (default), `auto`, or one http(s) URL; `preview_size`; `preview_position` | The card is resolved through `messages.getWebPagePreview` at preparation. A URL Telegram resolves to another page is refused with the resolved address. A forced size needs a resizable card. Pending and empty pages are refused. | Card address, forced size and position. An empty card is a difference; a card still being resolved is `link_preview_pending` until a later status read. | Fixture: `send.test.ts`. Live: an explicit URL placed above the text, `verified` in [post 132](https://t.me/devwip/132). Automatic selection and forced sizes have fixture coverage only. |
| Reply and forum topic | `reply_to`, `topic` | The reply target must exist in the destination chat when the profile can read it. `topic` needs a forum and an existing topic (`messages.getForumTopicsByID`). | Reply header, including its forum-topic mark. | Fixture: `send.test.ts`. No live run yet. |
| Delivery controls | `silent`, `clear_draft` | Both default to false. The draft is touched only when requested, and the preview says so. | Notification mode. Outside broadcast channels the sender must be the previewed account. | Fixture: `send.test.ts`. Live: every post above was sent silently and read back as silent. `clear_draft` and the sender check in groups have fixture coverage only. |
| One-time schedule | `schedule` with `at` or `in` | From 30 seconds ahead (owner setting, 30 or more) to 367 days ahead. Rechecked when the request is admitted to the account queue; a consumed window returns `SCHEDULE_WINDOW_EXPIRED` without sending. | Queue entry read through `messages.getScheduledMessages`: content and date. Reported as `scheduled_verified`, never as published. | Fixture: `send.test.ts`. Live: a queue entry a week ahead, `scheduled_verified`, shown by `tg_get_message(view="scheduled")` and then removed. |
| Photo | `"media":"as_..."`, optional `"as":"photo"`, `spoiler`, `caption_above`, `ttl_seconds` | JPEG or PNG up to 10 MiB with a stated size, sides summing to at most 10000 with a ratio of at most 20. A photo a phone stored turned is described as it is shown. Caption up to the account limit (`caption_length_limit_default` or `_premium`). `caption_above` needs a caption. `ttl_seconds` in a private chat with another person only, never scheduled. Never converted to a document. | A photo is present with the approved proportions, spoiler and timer; Telegram recompresses the bytes. Caption and its ranges as for text. | Fixture: `src/writegate/__tests__/sendMedia.test.ts`. Live: a generated PNG with a bold caption and a hidden link, `verified` in [post 133](https://t.me/devwip/133). Spoiler, caption position and the timer have fixture coverage only. |
| Video and animation | `"as":"video"` or `"animation"`, `width`, `height`, `duration`, `spoiler`, `filename` | MP4 or MOV with a video track; an animation is a GIF or an MP4 without an audio track. Size and duration come from the container; the request states them only for a file that does not, and a contradiction is refused. An upright phone video is described as it is shown. A video without an audio track is marked as a video in the request: unmarked, Telegram shows such a file as a GIF animation, which is what an MP4 animation asks for. | Presentation, exact size in bytes, type, name, video attributes, spoiler. A GIF animation is stored by Telegram as a silent MP4, so only its presence and proportions are compared. A video Telegram is still processing comes back as a queue entry and is reported `acknowledged_unverified` with that reason. | Fixture: `sendMedia.test.ts`, `src/services/__tests__/mediaSniff.test.ts`. Live: a generated three-frame GIF, `verified` in [post 135](https://t.me/devwip/135); an H.264 clip with sound, `verified` in [post 137](https://t.me/devwip/137); the same kind of clip without a sound track, `verified` as a video in [post 144](https://t.me/devwip/144) and, sent as an animation, `verified` as an animation in [post 145](https://t.me/devwip/145). MOV and the processing queue have fixture coverage only. |
| Document and music | `"as":"document"` or `"audio"`, `filename`, `mime`, `title`, `performer`, `duration` | Any file as a document, delivered with its original bytes; its type follows the content, then the extension, or `mime`. Audio is MP3, M4A or OGG audio; the length is read from the file, and a file without one gets a note in the preview. | Presentation, exact size, type, name, audio attributes. | Fixture: `sendMedia.test.ts`. Live: the PNG as an original document, `verified` in [post 134](https://t.me/devwip/134); an MP3 with title and performer, `verified` in [post 136](https://t.me/devwip/136). M4A, Vorbis and `mime` have fixture coverage only. |
| Voice, video note, sticker | `"as":"voice"`, `"video_note"` or `"sticker"` | Voice is OGG with Opus. A video note is a square MP4 of at most 60 seconds. A sticker is a static WebP up to 512 pixels, a `.tgs` file of at most 64 KiB or a WebM file. A video note and a sticker take no caption. | Presentation and attributes. | Fixture: `sendMedia.test.ts`. Live: an Opus recording as a voice message, `verified` in [post 138](https://t.me/devwip/138). Video notes and stickers have fixture coverage only. |
| Album | `"album":["as_...", {"media":"as_...","caption":"..."}]`, `caption_above` | 2 to 10 items, each an asset once. Photos with videos, or only documents, or only audio; other presentations and mixed groups are refused. A caption per item, each within the account limit; the preview says where Telegram will show them and whether each is formatted. No timer and no link card. A file Telegram stored as another kind than approved stops the album before it is sent. | Every returned ID is read: each message against its item, one shared group, the approved order. IDs for some items only give `partial` with `missing_items`; nothing is resent, and `status` reads the delivered items again. | Fixture: `src/writegate/__tests__/sendAlbum.test.ts`. ALBUM_LIVE_EVIDENCE |
| Receipt-only delivery | `"verify":"receipt_only"` | Required for a chat the profile may write but not read. The default `required` refuses such a plan before delivery. | None: the outcome is `acknowledged_unverified`. No read of the conversation. | Fixture: `send.test.ts`. No live run: the live profile has no private chat consent. |

Every row shares the same consent and delivery rules:

- The plan is immutable and identified by a SHA-256 digest of its canonical form: contract version, account, Telegram user ID, numeric chat, text, ranges, card, reply target, options, schedule time, verification mode and spending cap. The spending cap is 0 Stars for every plan of this build.
- Nothing reaches Telegram before `tg_confirm`. The approval is issued with the last preview page, and `tg_confirm` rejects `text` for a structured send.
- Confirmation rechecks the profile, account grant, chat scope, daily new-dialog limit, posting right, text limit and schedule window, and requires the previewed Telegram user for every request.
- An album is one plan and one request with one journaled request ID per item. Its files are uploaded and stored by Telegram one by one before the album request; none of that is a message. Every item counts as one write of the day.
- One request ID per message is chosen at preparation and stored before the first network attempt. The request is submitted once, without SDK retries. A refusal, a rate limit and slow mode are `not_sent`; a server error, a lost connection, a deadline and a duplicate request ID without the message are `unknown` and are never resubmitted (`src/services/__tests__/sendDelivery.test.ts` runs this on the real account lane).
- A media plan identifies its file by SHA-256 and size and holds the staged copy. The staging handle is not part of the digest, so the same bytes staged again are the same content. The bytes are uploaded to Telegram only after confirmation, in 512 KiB parts through the account lane, and their digest is recomputed before the message is sent. A changed file, a refused part, a revoked grant or an upload the owner stopped leaves nothing sent.
- File names and audio tags take no control characters, line breaks or directional marks and are shown in the preview exactly as sent.
- In the live run a repeated identical preparation returned the first intent and created no second plan, and staging a file that was already staged transferred nothing.
- Telegram's acknowledgement and message ID are stored before the read-back, so a restart between them is recovered by reading, not by sending. A storage failure after the acknowledgement never turns the reply into "nothing was sent".

## Not available in this build

Preparation refuses these with `INVALID_ARGUMENT` before any approval: Live Photos, video covers and start timestamps, following a video through Telegram's processing queue to its final message ID, media from a URL or from an existing Telegram message, native rich messages, forwarding and copying, quotes, comment and monoforum routing, send-as, recurring and when-online schedules, cancelling a queued entry, polls and quizzes, checklists, contacts, locations and dice, inline buttons, paid media and paid delivery, message effects, story sharing, suggested posts, multipart plans and resuming a partially sent plan.

Bot-only features stay outside user-account publishing: server-side Markdown or HTML parsing, callback, login, web app and switch-inline keyboards, invoices and games.

## Staging of files

| Item | Value | Source |
| --- | --- | --- |
| Route | `tg-mcp upload`, which sends to the daemon's `/upload` routes with the token of the named client's registration or of the environment; never file bytes through MCP | Gateway |
| Chunk | Up to 4 MiB per request, appended only at the current offset | Gateway |
| Largest staged file | 2000 MiB, owner setting `TG_MCP_UPLOAD_MAX_FILE_MB` | Gateway owner |
| Staged bytes per profile | 4096 MiB, owner setting `TG_MCP_UPLOAD_QUOTA_MB` | Gateway owner |
| Uploads in progress per profile | 8 | Gateway |
| Idle upload | Discarded after 60 minutes without a chunk, and 24 hours after it began at the latest | Gateway |
| Finalized file | Discarded 24 hours after finalization, or one hour after its message was delivered, unless a plan that can still run holds it | Gateway |
| The same file again | Bytes already staged under the same name for the account are not transferred or stored a second time | Gateway |
| Largest file Telegram accepts | 4000 parts of 512 KiB, 8000 with Premium (`upload_max_fileparts_default`, `_premium`) | Telegram configuration of the account |
| Upload speed at execution | About 24 MiB per minute: one 512 KiB part per call, at most 48 of the account's 60 calls per minute | Gateway account limiter |

Lifecycle of an asset: `uploading`, `finalized`, `referenced` (a prepared plan names it), `in_use` (that plan is executing), then removal by `upload_abort` or housekeeping. A referenced or in-use asset cannot be removed (`ASSET_IN_USE`); the refusal names the approval to decline. `op=upload_status` without an asset lists the staged files of the profile. Limits are checked and the slot is taken in one step, so declarations made at the same moment cannot pass them together.

## Idempotency and retention

| Item | Value | Source |
| --- | --- | --- |
| Gateway key | An identical request for the same chat within 24 hours returns the earlier intent, unless that plan was refused, rejected or expired. A relative schedule is compared by its delay, a file by its SHA-256, size and name. An `unknown` outcome matches for as long as its record exists | Gateway |
| Client key | `idempotency_key`, bound to the request; another request under the same key returns `IDEMPOTENCY_CONFLICT`. A keyed plan that never reached Telegram is previewed afresh by the same call | Gateway |
| Key namespaces | 30 days each; the current and the previous one are kept. A key qualified with a retired namespace returns `IDEMPOTENCY_KEY_EXPIRED` | Gateway |
| Private plan and preview text | Removed 7 days after the plan settles | Gateway |
| Compact record (digests, key, state, message ID) | Kept through both active namespaces: 30 to 60 days after preparation. A schedule queue entry's record stays until its date | Gateway |
| Records per profile | 5000; further preparations return `LIMIT_REACHED` | Gateway |
| Content of one text request | 32,768 characters before compilation | Gateway |
| Preview page | 12 KiB of text per page | Gateway |
| Approval lifetime | 30 minutes from the last preview page | Gateway |

## Context cost

Sizes are UTF-8 bytes of the serialized `tools/list` result, measured on the in-memory gateway. They are wire sizes, not model tokens.

| Profile | Tools | Catalog bytes | Instruction bytes |
| --- | ---: | ---: | ---: |
| core | 11 | 14,441 | 239 |
| core and write | 18 | 25,476 | 478 |
| all toolsets | 24 | 32,371 | 478 |

`tg_send` takes 1,772 bytes of the catalog: three optional arguments beyond the plain call. `tg_confirm` has no argument for structured sends. The field reference is served by `op=capabilities` and is absent from the catalog and from read-only profiles: 3,078 bytes for the index with the `text` kind, 1,866 bytes for the `media` kind and 1,610 bytes for the `album` kind, each fetched only by a session that sends one. The album kind added nothing to the catalog. Staging a file costs the model one shell command and one line of output per file: the upload helper prints the asset ID and never passes file bytes through the conversation. `src/mcp/__tests__/contextBudget.test.ts` holds the ceilings.

## Recording a live result

Include the exact commit, SDK and layer, Telegram account type, the tested rows and the verification outcome. Use synthetic content in an owner-authorized test channel. Keep credentials, session data and private account state out of the evidence. Procedures are in [scenarios](scenarios.md#publish-a-formatted-or-scheduled-post).
