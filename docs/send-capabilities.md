# Publishing capability matrix

Matrix revision **1** for `tg_send` contract version **1**. Scope is creating new messages through structured `tg_send` (`op=prepare`, `preview`, `status`, `capabilities`). Editing existing posts is covered by the [channel editor matrix](channel-edit-capabilities.md). The build pins `teleproto@1.229.1`, MTProto layer **229**. Requests are built from a typed plan; MCP callers never pass Telegram constructors.

**Fixture** means an automated test passed against the in-memory Telegram double with requests serialized by the pinned SDK. **Live** means the operation passed on an owner-authorized Telegram test channel and the delivered message was read back. A row applies to user accounts.

## Available in this build

| Capability | Input | Limits and rights | Verification | Evidence |
| --- | --- | --- | --- | --- |
| Plain text | `content`, `"format":"plain"` | Account text limit from `help.getConfig` (`message_length_max`), counted in Unicode code points. Non-empty after edge whitespace is dropped. Carriage returns and unpaired surrogates are refused. Invisible characters are kept and listed in the preview. | Exact text equality on read-back. | Fixture: `src/writegate/__tests__/send.test.ts` |
| Styled text | `content` in Markdown (default) or HTML, or `plain` with `entities` | bold, italic, underline, strike, spoiler, code, pre with language, quote and expandable quote, hidden link, mention by user ID, custom emoji, formatted date. At most 100 manual non-emoji ranges; custom emoji count from `message_animated_emoji_max`. A custom emoji needs its fallback glyph and an eligible account. A mention needs a user this account already resolved. Ranges respect grapheme boundaries and valid nesting. | The author's ranges are compared; covered intervals for splittable styles, exact constructors otherwise. Ranges Telegram detects itself are ignored. | Fixture: `src/services/__tests__/sendMarkup.test.ts`, `src/writegate/__tests__/send.test.ts` |
| Link card | `link_preview`: `off` (default), `auto`, or one http(s) URL; `preview_size`; `preview_position` | The card is resolved through `messages.getWebPagePreview` at preparation. A URL Telegram resolves to another page is refused with the resolved address. A forced size needs a resizable card. Pending and empty pages are refused. | Card address, forced size and position. | Fixture: `send.test.ts` |
| Reply and forum topic | `reply_to`, `topic` | The reply target must exist in the destination chat. `topic` needs a forum. | Reply header. | Fixture: `send.test.ts` |
| Delivery controls | `silent`, `clear_draft` | Both default to false. The draft is touched only when requested, and the preview says so. | Notification mode. | Fixture: `send.test.ts` |
| One-time schedule | `schedule` with `at` or `in` | From 30 seconds ahead (owner setting, minimum 11) to 367 days ahead. Rechecked when the request is admitted to the account queue; a consumed window returns `SCHEDULE_WINDOW_EXPIRED` without sending. | Queue entry read through `messages.getScheduledMessages`: content and date. Reported as `scheduled_verified`, never as published. | Fixture: `send.test.ts` |
| Receipt-only delivery | `"verify":"receipt_only"` | Required for a chat the profile may write but not read. The default `required` refuses such a plan before delivery. | None: the outcome is `acknowledged_unverified`. No read of the conversation. | Fixture: `send.test.ts` |

Every row shares the same consent and delivery rules:

- The plan is immutable and identified by a SHA-256 digest of its canonical form: contract version, account, Telegram user ID, numeric chat, text, ranges, card, reply target, options, schedule time, verification mode and spending cap. The spending cap is 0 Stars for every plan of this build.
- Nothing reaches Telegram before `tg_confirm`. The approval is issued with the last preview page, and `tg_confirm` rejects `text` for a structured send.
- Confirmation rechecks the profile, account grant, chat scope, daily new-dialog limit, posting right, text limit and schedule window, and requires the previewed Telegram user for every request.
- One request ID per message is chosen at preparation and stored before the first network attempt. The request is submitted once, without SDK retries. A lost reply is recorded as `unknown` and is never resubmitted.
- Telegram's acknowledgement and message ID are stored before the read-back, so a restart between them is recovered by reading, not by sending.

## Not available in this build

Preparation refuses these with `INVALID_ARGUMENT` before any approval: media (photos, videos, documents, audio, voice and video notes, animations, stickers), albums, native rich messages, forwarding and copying, quotes, comment and monoforum routing, send-as, recurring and when-online schedules, cancelling a queued entry, polls and quizzes, checklists, contacts, locations and dice, inline buttons, paid media and paid delivery, message effects, story sharing, suggested posts, multipart plans and resuming a partially sent plan.

Bot-only features stay outside user-account publishing: server-side Markdown or HTML parsing, callback, login, web app and switch-inline keyboards, invoices and games.

## Idempotency and retention

| Item | Value | Source |
| --- | --- | --- |
| Gateway key | Identical plan for the same chat within 24 hours returns the earlier intent, unless that plan was refused, rejected or expired | Gateway |
| Client key | `idempotency_key`, bound to the plan digest; a different plan under the same key returns `IDEMPOTENCY_CONFLICT` | Gateway |
| Key namespaces | 30 days each; the current and the previous one are kept. A key qualified with a retired namespace returns `IDEMPOTENCY_KEY_EXPIRED` | Gateway |
| Private plan and preview text | Removed 7 days after the plan settles | Gateway |
| Compact record (digest, key, state, message ID) | Kept through both active namespaces. `unknown`, `acknowledged_unverified` and `scheduled_verified` records are kept until resolved | Gateway |
| Records per profile | 5000; further preparations return `LIMIT_REACHED` | Gateway |
| Preview page | 8 KiB of text per page | Gateway |
| Approval lifetime | 30 minutes from the last preview page | Gateway |

## Context cost

Sizes are UTF-8 bytes of the serialized `tools/list` result, measured on the in-memory gateway. They are wire sizes, not model tokens.

| Profile | Tools | Before this contract (`138ea22`) | With it |
| --- | ---: | ---: | ---: |
| core | 11 | 14,441 | 14,441 |
| core and write | 18 | 25,040 | 25,445 |
| all toolsets | 24 | 31,935 | 32,340 |

`tg_send` grew by 405 bytes: three optional arguments and a longer description. `tg_confirm` is unchanged. The field reference of a kind is served by `op=capabilities` (about 0.6 KiB for the index and 2.3 KiB for `kind=text`) and is absent from the catalog. `src/mcp/__tests__/contextBudget.test.ts` holds the ceilings.

## Recording a live result

Include the exact commit, SDK and layer, Telegram account type, the tested rows and the verification outcome. Use synthetic content in an owner-authorized test channel. Keep credentials, session data and private account state out of the evidence. Procedures are in [scenarios](scenarios.md#publish-a-formatted-or-scheduled-post).
