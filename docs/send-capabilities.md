# Publishing capability matrix

Matrix revision **1** for `tg_send` contract version **1**. Scope is creating new messages through structured `tg_send` (`op=prepare`, `preview`, `status`, `capabilities`). Editing existing posts is covered by the [channel editor matrix](channel-edit-capabilities.md). The build pins `teleproto@1.229.1`, MTProto layer **229**. Requests are built from a typed plan; MCP callers never pass Telegram constructors.

**Fixture** means an automated test passed against the in-memory Telegram double with requests serialized by the pinned SDK. **Live** means the operation passed on an owner-authorized Telegram test channel and the delivered message was read back. A row applies to user accounts. The live results below were recorded on [`74096ed`](https://github.com/NickShtefan/telegram-mcp-gateway/commit/74096edc3db5eb2a5e5c284099cb6095769187ae) with a non-bot user account that administers the test channel, through `scripts/checks/send-live.mjs`.

## Available in this build

| Capability | Input | Limits and rights | Verification | Evidence |
| --- | --- | --- | --- | --- |
| Plain text | `content`, `"format":"plain"` | Account text limit from `help.getConfig` (`message_length_max`), counted in Unicode code points; `content` itself up to 32,768 characters. Non-empty after edge whitespace is dropped. Carriage returns and unpaired surrogates are refused. Invisible characters are kept and listed in the preview. | Exact text equality on read-back. | Fixture: `src/writegate/__tests__/send.test.ts`. Live: explicit bold and italic ranges after an emoji sequence, `verified` in [post 123](https://t.me/devwip/123). |
| Styled text | `content` in Markdown (default) or HTML, or `plain` with `entities` | bold, italic, underline, strike, spoiler, code, pre with language, quote and expandable quote, hidden link, mention by user ID, custom emoji, formatted date. At most 100 manual non-emoji ranges; custom emoji count from `message_animated_emoji_max`. A custom emoji needs its fallback glyph and an eligible account. A mention needs a user this account already resolved. Ranges respect grapheme boundaries and valid nesting. Styles are limited to the text outside code; code and quotes keep their indentation; web addresses and file paths are never rewritten. | The author's ranges are compared; covered intervals for splittable styles, exact constructors otherwise. Ranges Telegram detects itself are ignored. | Fixture: `src/services/__tests__/sendMarkup.test.ts` (including randomized inputs), `src/writegate/__tests__/send.test.ts`. Live: Markdown with bold, italic, underline, strike, spoiler, code, a quote, a fenced block with a language and a hidden link, `verified` in [post 122](https://t.me/devwip/122). Expandable quotes, mentions by ID, custom emoji and dates have fixture coverage only. |
| Link card | `link_preview`: `off` (default), `auto`, or one http(s) URL; `preview_size`; `preview_position` | The card is resolved through `messages.getWebPagePreview` at preparation. A URL Telegram resolves to another page is refused with the resolved address. A forced size needs a resizable card. Pending and empty pages are refused. | Card address, forced size and position. An empty card is a difference; a card still being resolved is `link_preview_pending` until a later status read. | Fixture: `send.test.ts`. Live: an explicit URL placed above the text, `verified` in [post 124](https://t.me/devwip/124). Automatic selection and forced sizes have fixture coverage only. |
| Reply and forum topic | `reply_to`, `topic` | The reply target must exist in the destination chat when the profile can read it. `topic` needs a forum and an existing topic (`messages.getForumTopicsByID`). | Reply header, including its forum-topic mark. | Fixture: `send.test.ts`. No live run yet. |
| Delivery controls | `silent`, `clear_draft` | Both default to false. The draft is touched only when requested, and the preview says so. | Notification mode. Outside broadcast channels the sender must be the previewed account. | Fixture: `send.test.ts`. Live: every post above was sent silently and read back as silent. `clear_draft` and the sender check in groups have fixture coverage only. |
| One-time schedule | `schedule` with `at` or `in` | From 30 seconds ahead (owner setting, 30 or more) to 367 days ahead. Rechecked when the request is admitted to the account queue; a consumed window returns `SCHEDULE_WINDOW_EXPIRED` without sending. | Queue entry read through `messages.getScheduledMessages`: content and date. Reported as `scheduled_verified`, never as published. | Fixture: `send.test.ts`. Live: a queue entry a week ahead, `scheduled_verified`, shown by `tg_get_message(view="scheduled")` and then removed. |
| Receipt-only delivery | `"verify":"receipt_only"` | Required for a chat the profile may write but not read. The default `required` refuses such a plan before delivery. | None: the outcome is `acknowledged_unverified`. No read of the conversation. | Fixture: `send.test.ts`. No live run: the live profile has no private chat consent. |

Every row shares the same consent and delivery rules:

- The plan is immutable and identified by a SHA-256 digest of its canonical form: contract version, account, Telegram user ID, numeric chat, text, ranges, card, reply target, options, schedule time, verification mode and spending cap. The spending cap is 0 Stars for every plan of this build.
- Nothing reaches Telegram before `tg_confirm`. The approval is issued with the last preview page, and `tg_confirm` rejects `text` for a structured send.
- Confirmation rechecks the profile, account grant, chat scope, daily new-dialog limit, posting right, text limit and schedule window, and requires the previewed Telegram user for every request.
- One request ID per message is chosen at preparation and stored before the first network attempt. The request is submitted once, without SDK retries. A refusal, a rate limit and slow mode are `not_sent`; a server error, a lost connection, a deadline and a duplicate request ID without the message are `unknown` and are never resubmitted (`src/services/__tests__/sendDelivery.test.ts` runs this on the real account lane).
- In the live run a repeated identical preparation returned the first intent and created no second plan.
- Telegram's acknowledgement and message ID are stored before the read-back, so a restart between them is recovered by reading, not by sending. A storage failure after the acknowledgement never turns the reply into "nothing was sent".

## Not available in this build

Preparation refuses these with `INVALID_ARGUMENT` before any approval: media (photos, videos, documents, audio, voice and video notes, animations, stickers), albums, native rich messages, forwarding and copying, quotes, comment and monoforum routing, send-as, recurring and when-online schedules, cancelling a queued entry, polls and quizzes, checklists, contacts, locations and dice, inline buttons, paid media and paid delivery, message effects, story sharing, suggested posts, multipart plans and resuming a partially sent plan.

Bot-only features stay outside user-account publishing: server-side Markdown or HTML parsing, callback, login, web app and switch-inline keyboards, invoices and games.

## Idempotency and retention

| Item | Value | Source |
| --- | --- | --- |
| Gateway key | An identical request for the same chat within 24 hours returns the earlier intent, unless that plan was refused, rejected or expired. A relative schedule is compared by its delay. An `unknown` outcome matches for as long as its record exists | Gateway |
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
| core and write | 18 | 25,465 | 478 |
| all toolsets | 24 | 32,360 | 478 |

`tg_send` takes 1,761 bytes of the catalog: three optional arguments beyond the plain call. `tg_confirm` has no argument for structured sends. The field reference is served by `op=capabilities` (about 2,739 bytes for the index with the `text` kind) and is absent from the catalog and from read-only profiles. `src/mcp/__tests__/contextBudget.test.ts` holds the ceilings.

## Recording a live result

Include the exact commit, SDK and layer, Telegram account type, the tested rows and the verification outcome. Use synthetic content in an owner-authorized test channel. Keep credentials, session data and private account state out of the evidence. Procedures are in [scenarios](scenarios.md#publish-a-formatted-or-scheduled-post).
