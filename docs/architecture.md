# Architecture

The gateway's current implementation. Agent-facing interface: [tools.md](tools.md).

## Purpose

One process (`tg-mcp serve`) owns the MTProto sessions of connected Telegram accounts and handles MCP tool calls. It is a tool for an agent, not an agent: no model, schedules, or chat monitoring inside. Every Telegram operation responds to a tool call.

## Request flow

1. The agent (Claude Code, Hermes, Codex, OpenCode) sends JSON-RPC to `http://127.0.0.1:7777/mcp` with a bearer token. Stdio-only clients launch `tg-mcp stdio`, which proxies the same messages to the daemon.
2. The daemon resolves the gateway user from the token and creates a request-scoped MCP server with that user's tools (stateless: one request, one server).
3. The tool selects an account (`account` or the default), resolves the chat, and asks scope policy whether reading or writing is allowed.
4. The service constructs an MTProto request and submits it to `Tg`, the only Telegram entry point.
5. `Tg` queues the call in the account's limiter lane; the pooled client executes it. Response chats and users enter that account's entity cache.
6. The response becomes compact text; untrusted text is labeled; the call is audited.

Writes follow the same path twice: preparation stores the request and returns a preview; `tg_confirm` executes it.

## Layers and code

| Layer | Directory | Responsibility |
|---|---|---|
| Transport | `src/transport` | Daemon HTTP server and stdio proxy |
| MCP | `src/mcp` | Tool registry, schemas, response formatter, cursors, agent errors |
| Policy | `src/policy` | Users/account access, chat scopes, untrusted-text labeling, audit |
| Write gate | `src/writegate` | Write requests, confirmation, execution journal |
| Services | `src/services` | Reads, search, comments, topics, dialogs, discovery, statistics, index, export, media, actions, jobs |
| Core | `src/core` | Client pool, limiter, watchdog, login, session encryption, entity cache, configuration, daemon lock |
| Storage | `src/storage` | Storage port and SQLite implementation with migrations |
| CLI | `src/cli` | `serve`, `stdio`, `login`, `doctor`, users, accounts, scopes |
| Installation artifacts | `src/install`, `scripts/install` | Pinned manifest/runtime verification and bounded application archive; no service activation |
| Setup | `src/setup` | Read-only preflight, owner setup worker and launcher, client adapters and handoff |

`core` and `services` do not import `mcp` or `transport`. Dependencies are explicitly injected (`src/runtime.ts`, `src/services/index.ts`), allowing a Telegram double and in-memory database in tests.

[Setup preflight](setup.md) is independent of MCP and does not execute a model, watch Telegram, start services or perform login. `setup preflight` bypasses configuration/storage initialization. Mutating setup stages run only through the owner terminal entry ([owner-setup.md](owner-setup.md)); the daemon exposes no administrative MCP/HTTP API. The owner can choose a temporary authenticated loopback guide (`setup/ownerGuide.ts`, `setup/ownerGuidePage.ts`) for credentials and QR/phone/2FA input, or use the console without starting that listener. The service worker remains the only session owner.

## Transport

- **HTTP** (`transport/http.ts`): stateless Streamable HTTP on `127.0.0.1`. Checks `Host` against DNS rebinding and rejects browser `Origin`; body limit 1 MB: an oversized body is read to its end (up to 8 MB extra within 10 s) and answered with 413, otherwise the connection is dropped; only `POST /mcp`. `/healthz` needs no token and reveals no account information. Non-localhost binding requires `TG_MCP_ALLOW_REMOTE=1`. Each request is served on its own, so a cancellation a client sends as a request of its own reaches nothing; a request whose connection closes before its answer is treated as cancelled, and `tg_send` preparation stops its downloads of files by URL.
- **stdio** (`transport/stdio.ts`): reads stdin JSON-RPC, forwards it to the daemon with `TG_MCP_TOKEN`, writes responses to stdout. Opens no sessions itself. A cancellation (`notifications/cancelled`) of a request still in progress closes that request's connection to the daemon, and the request gets no answer; the requests of a batch go to the daemon together and are not cancelled one by one.
- **Upload ingress** (`transport/upload.ts`): `POST /upload`, `PUT /upload/<id>?offset=N`, `POST /upload/<id>/finalize`, `GET` and `DELETE /upload/<id>`. The HTTP server applies the `/mcp` checks for `Host`, `Origin` and the bearer token first, and the routes need a profile with writes enabled. Metadata bodies are capped at 16 KiB and a chunk at 4 MiB, refused from the `Content-Length` header. Declarations, finalizations and removals are recorded in the audit journal under the tool name `upload`; chunks are not recorded one by one. `tg-mcp upload` (`cli/upload.ts`) is the client: it runs as the agent user, never opens the gateway home, takes the address and token from the named client's registration or from the environment and streams one named file at a time. The installed POSIX agent command admits it as a subcommand; the macOS updater recognizes the agent command of releases without it as the previous form.
- **Lock** (`core/lock.ts`): POSIX session ownership uses a permanent-inode kernel lease (`core/fileLease.ts`). Stale `daemon.sock` cleanup occurs only while that lease is held; the socket remains a liveness endpoint and excludes still-running older daemons. A killed owner releases the kernel lease without unlinking its file. `flock` has no query operation, so a read-only probe (`isLockHeld`, used by `doctor` and `login`) briefly takes a free lease; acquisition therefore retries a busy lease for about half a second before reporting another owner. Windows uses canonical-directory first-instance named pipes; native execution/ACL qualification remains open. Duplicate session use causes `AUTH_KEY_DUPLICATED`.

## MCP layer

- **Tools** (`mcp/tools/`): 21 listed tools, and `tg_reply`, `tg_react`, `tg_join` and `tg_press_button`, answered but not listed, in `core`, `discover`, `analytics`, `index`, `write`. Select toolsets with `TG_MCP_TOOLSETS`; `tg_status` is always available. Managed services use `--owner-toolsets` to choose core or core plus write from the authenticated user record for each request. A test verifies flat schemas (strings, numbers, booleans, enums, arrays).
- **Framework** (`mcp/tool.ts`): shared audit/error wrapper returning `isError`, code, explanation, and `retry_after`. It names an argument a tool does not take (a write refuses it), and checks the arguments a tool takes without advertising them (`hiddenInput`: older call forms and `response_format` for programs) by their own schemas, with their types, bounds and defaults; a wrong one is refused by the tool with `INVALID_ARGUMENT`, where the SDK answers a wrong advertised one before the tool runs, with `isError` and `MCP error -32602: Input validation error`. An argument is never both advertised and hidden: `defineTool` refuses such a tool. `account` is advertised only to a profile with more than one account; the catalog is built for each request, so a grant shows on the next `tools/list`.
- **Formatter** (`mcp/format.ts`): compact text rather than JSON, with one message header and body. `brief` and `full` modes.
- **Cursors** (`mcp/cursor.ts`): Telegram position encoded as opaque `next_cursor`; a position of a search across chats or of the list of chats stays in the process, held for the profile and account it was given to (two thousand each, the oldest going first), and the cursor is a short random handle of it.
- **Server instructions** (`mcp/server.ts`): short client-provided agent context: untrusted text is data, and writes require owner consent.

## Policies

- **Users/access** (`policy/access.ts`): bearer token identifies the user; only its hash is stored. Users see personal/shared accounts.
- **Scopes** (`policy/scopes.ts`): channels/groups are open; private chats require owner permission individually (`scope allow`) or per user/account (`scope private`: `send` for send-only, `open` for read/write). `deny` overrides other rules. Telegram service chats (login codes, BotFather, SpamBot) are always closed.
- **Untrusted text** (`policy/envelope.ts`): Telegram text is enclosed by a random marker, new for each response. Invisible characters and newlines are removed from titles/names.
- **Audit** (`policy/audit.ts`): time, user, account, tool, arguments without secrets, chat, result count, duration, error code. Retained for 90 days.

Compact history and ID batches bound each snippet and retain the existing pagination and chat checks. A structured-response preference selects how a post view or preview is displayed after its plan is built. It does not enter the approval payload or change any revision, selector, permission or confirmation rule.

## Two-step writes

Code: `src/writegate/` and `services/write.ts`.

1. `tg_send`, `tg_edit_post`, `tg_manage` or an unlisted older tool (`tg_reply`, `tg_react`, `tg_join`, `tg_press_button`) checks scopes/limits, stores the request, and returns a preview with `approval_id`.
2. The agent shows the preview to the owner.
3. `tg_confirm` rechecks scopes/limits, sends the action to Telegram, and journals its outcome.

Requests expire after 30 minutes. Repeated confirmation never executes twice; another user's request cannot be confirmed; a write interrupted by restart is not replayed (outcome unknown). The journal supplies daily limits for replies, new dialogs, joins, and reactions (owner-configurable).

Structured sends (`tg_send` with `op`, code in `services/sendPayload.ts`, `sendMarkup.ts`, `sendPlan.ts`, `send.ts` and `writegate/sendStore.ts`) keep the approved content outside the approval. Preparation parses the request strictly, compiles Markdown or HTML locally into literal text and entity ranges, resolves the destination to its numeric key and the account to its Telegram user ID, and stores one immutable plan with its SHA-256 digest, its preview pages and one request ID per message. The approval is created when the last preview page is issued and carries identifiers only, so confirmation cannot replace text. Execution claims the intent atomically, repeats every authority check, uploads the staged file of a media plan part by part through the account lane and recomputes its digest (for an album every file in order, each then stored by Telegram without a message so that one request can name them all), records the submission boundary for every message of the plan, submits once without SDK retries, records Telegram's acknowledgement and message ID, and then reads the message back in its own ID space (published history or schedule queue) to compare it with the plan. A request of several parts is one plan whose parts are plans of their own kind and one journal step per part: every part is checked and every file uploaded before the first submission, each part is then submitted as a request of its own after Telegram accepted the part before it and returned all of its IDs, and, when it answers an earlier part, after that part was read back as approved. A part that is refused, uncertain or still processed by Telegram stops the parts after it, and the owner can stop them until the last one has left. A restart settles an interrupted intent from this journal: not submitted, uncertain, or delivered and awaiting read-back, for a plan of several parts part by part. The unsent rest of such a plan becomes a plan of its own (`resume` in `sendPlan.ts`) that names the request it continues and the parts of it that the rest answers. It reuses the request IDs of the unsent steps, and the request records it in the transaction that creates it. Only that plan may execute, and only a plan that certainly sent nothing lets the rest go. Its executor reads the answered parts again before anything is sent. Status reads only. A draft (`kind=draft`) is a plan of the same journal with one step: it holds the draft it replaces, as read from the dialog, and its executor reads that draft again, saves the new one once with `messages.saveDraft` and reads it back from the dialog, without a message ID. A cancellation (`services/sendCancel.ts`, `queueEntry.ts`) has an approval of its own that holds the queue entries shown, each with a digest of everything the entry holds. Its executor takes the lock that edits of the queue take, reads the queue again, records the attempt as an unknown outcome, removes exactly these entries once, and then records what Telegram's reply says became of each. A series that Telegram repeats is moved to a new queue ID at each publication: the cancellation of its request looks for the entry that continues it, and the record of the request names that entry from the first attempt on. The gateway runs no part of a series itself; Telegram publishes it, and the gateway only queues it once and can remove it. These outcomes are kept per entry in the result of the intent and change only in one synchronous step that reads the stored row first, so a status read at the same time cannot overwrite them. An attempt counter keeps a queue reading that began before a removal from clearing its unknown outcome. A definite outcome that could not be recorded is taken from memory, or from the result of the executed approval, at the next status or cancellation. A request is also fingerprinted as written, before times and link cards are resolved: a repeated request or a reused client idempotency key resolves to the existing intent before any Telegram call, and the final lookup and insert share one database transaction. A reply to the confirming caller is built from the outcome of that execution and the step journal, so a storage failure after Telegram's acknowledgement is never reported as an unsent message.

A hidden-link approval stores the versioned target, active Telegram user ID, revision, occurrence and expected semantic field fingerprints, including the presence and hash of a fact check. The account lane compares the approved Telegram identity with the connected client before sending each bound RPC, including verification reads. The raw Telegram message stays server-side. The service shares the existing per-post lock with legacy edits. Conditional edits disable SDK RPC retries, cancel the pending SDK request on transport loss and surface rate limits for a fresh decision. Explicit status calls reconcile unknown outcomes by reading the post.

Actions on a message or a chat (`tg_manage`, code in `services/messageActions.ts`) store the message ID with a digest of what the preview showed of the message (its text, last edit, attachment kind, album and rich content) or, for a vote, a digest of the poll's question, answers, option bytes and rules with the account's vote as shown, and the Telegram user the account was signed in as. The executor repeats the grant, read and write scope and profile checks, binds every call to that Telegram user, reads the message, poll or chat again and stops on a changed digest, a closed poll, a changed vote, or for a leave a role the preview did not name or a public username lost, sends the action once without SDK retries (marking read keeps them: reading again changes nothing), journals it, also when its outcome is unknown or a restart cut it off, and reads the result back. Marking read takes off a mark "unread" the preview named, after the read. The status of an action with an unknown outcome reads the target again and says whether it happened.

Content edits use the same post lock, active-account checks, one-shot conditional write and observed-state comparison. Their versioned approval stores the proposed literal string and validated entity spans separately from legacy drafts. The service converts the spans to TL objects and compares the coverage of splittable styles and the complete TL payloads of all other entities on read-back; a link, mention or similar token Telegram detects on its own in the new text, and the plan does not hold, is no difference. The older whole-text call of `tg_edit_post` on a formatted post finds where each span goes by comparing the old and the new text word by word (`contentEdit.ts`) and prepares the edit of one place, or of the whole content, that leaves the new text with those spans. Caption verification includes a fingerprint of the attachment with renewable download credentials excluded. Normalized message DTOs are only for reading.

Link-card edits use the same approval executor, cross-account post lock, active Telegram identity and read-back checks. Resolved web media contributes its URL, manual selection and size flags to the revision. Placement is covered by the existing invert-media field. The gateway probes card targets through the account lane. Content and hidden-link previews stay local. Confirmation checks uncertain automatic selection with the approved text and entities and rereads the revision before writing. The approval store checkpoints the Telegram reply before read-back so recovery can distinguish acknowledged, unchanged and uncertain writes. Existing manual selection is resubmitted with InputMediaWebPage; ordinary automatic selection leaves the media field omitted.



## Services

| File | Responsibility |
|---|---|
| `links.ts` | Chat/message references: `@username`, ID, `t.me`, `t.me/c/`, invites, `tg://` |
| `resolve.ts` | Entity-cache/`contacts.ResolveUsername` resolution; chat details |
| `history.ts` | Cursor/date-window history, message IDs, surrounding context, complete albums |
| `messages.ts` | Canonical message: author, counters, media (polls with their votes, places, contacts, dice, checklists), forwarding with a link to the original post, the quote of a reply, forum topic, hidden links, inline buttons. Private-chat messages lack a sender: `out` identifies the account; otherwise the peer authored it |
| `search.ts` | Account channels/groups/private chats, public-post hashtags, one-chat search |
| `comments.ts` | Discussion-group post comments: pages, top reactions, search |
| `topics.ts` | Forum topics |
| `dialogs.ts` | Account dialogs including archived chats |
| `discover.ts` | Channel name search, similar channels, forwarding sources |
| `stats.ts` | Public channel counters and daily participant-count snapshots |
| `localIndex.ts` | SQLite trigram FTS5 search; short terms filter before counts and pagination |
| `export.ts` | JSONL/CSV export: authors hashed, phone numbers masked (`phones.ts`) |
| `media.ts` | Photos, albums, video thumbnails, documents, music and voice messages, and the files of a rich message (by their place in its reading order) in the shared directory; by default previews of pictures and whole files up to 5 MiB a file and 20 MiB a call; metadata and actual full-file size checks, cache checks and directory quotas |
| `write.ts` | Replies, sends, channel post edits, reactions, joins and limits; inline-button press with message revalidation |
| `sendPayload.ts`, `sendMarkup.ts` | Structured send contract: strict JSON and request schema, canonical plan and digest, idempotency keys; local Markdown/HTML compilation to text and entity ranges |
| `sendPlan.ts`, `send.ts`, `sendCapabilities.ts` | Immutable intents, paged previews, status and restart recovery; request building, single submission, read-back comparison; on-demand reference |
| `sendForward.ts` | Forwards and copies of existing messages: the digest of each source message, what cannot be forwarded, preview lines, comparison of a delivered message with its source and the meaning of Telegram's refusals |
| `richMessage.ts`, `richMarkdown.ts`, `richHtml.ts` | Rich messages: one document tree for sending, preview and reading; its rich Markdown with directives, its JSON blocks and the rich HTML of Telegram (tags of the Bot API, whitespace as in HTML with the spaces at the edges of a style moved out of it, what the rich Markdown of the preview cannot say refused at its tag with what to write instead, the tag of each file, which bounds what the file is shown as), rendered back with a per-block check that falls back to JSON; the request form as TDLib sends it, the reading of what Telegram returns, the comparison that ignores what Telegram detected itself, its files in reading order with the photo or document Telegram returned for each, the size at which Telegram draws a map, and the limits from the account configuration |
| `richQuote.ts` | A quote of a rich message: its texts in the order TDLib quotes them, joined by line breaks for the place, the words found there with any whitespace between texts, and one piece of each covered text with the formatting a quote keeps, as TDLib cuts it |
| `geo.ts` | Distance between two points and the tolerance within which a point Telegram moved onto its grid is the approved one (locations, maps) |
| `sendSpecial.ts` | Polls and quizzes, checklists, contacts, locations and dice: limits from the account configuration, the request media, preview lines, read-back comparison and the meaning of Telegram's refusals; for a poll also its description and the files attached to it, to its answers and to its explanation: where each may stand, what Telegram stored for each place, and the closing date against the time of their upload |
| `checklist.ts` | Changes of a checklist that exists (`tg_send` `op=checklist`): marking items done or not done, adding items and, for its author, editing its title, items and rights, each bound to the items by ID and title, read again at confirmation and read back after |
| `assets.ts`, `mediaSniff.ts`, `sendMedia.ts` | Staging of client files: bounded chunks, digest verification, lifecycle and housekeeping; media type, dimensions and duration from bounded header parsing; presentation rules, part upload at execution, the stored media of album items and of the files of a poll, and attachment read-back |
| `fileUrl.ts`, `urlFile.ts` | Files a request names by an https URL: which URLs are taken (public hosts only, without credentials, no link to Telegram), and their download at preparation with a lookup that checks every address, checked redirects, bounds on size and time and a bound on the downloads of the whole gateway and of one profile at once, then staging through `assets.ts`, one file after another |
| `buttons.ts` | Keyboard button type/label/URL, row/position lookup, verification fingerprint |
| `messageActions.ts` | Deleting a message this account sent, pinning, voting, marking a chat or topic read and leaving a chat: the digest each preview binds, the check of it at confirmation, one submission and the read-back |
| `jobs.ts` | Long-running export/index jobs, database state, restart continuation |

## Core

- **Client pool** (`clientPool.ts`): one teleproto client per account, lazy connection, coalesced concurrent attempts, 30-second connect limit. Local connection state distinguishes lazy, connecting, connected, reconnecting and terminal disconnection. A filtered connection-state event forwards a terminal sender failure to the process watchdog, including background retry exhaustion with no pending tool call. Normal reconnects, authorization-key recovery and orderly shutdown do not request restart. A terminal client is never replaced within the same process. teleproto retries the reconnects of an established session five times, after which the sender is terminal. The library also makes requests of its own outside the limiter. Among them: `help.getConfig` at connection and when the configuration expires; the account itself after a reconnect; the requests that keep its update sequence (`updates.getState` at connection and after about five minutes without updates, `updates.getDifference` and `updates.getChannelDifference` after a gap or a reconnect); the authorization transfer and configuration that a file on another data center or a CDN needs; and service messages such as pings, salts and acknowledgements. An idle connected account sent `help.getConfig` and `updates.getState` at connection and one more `updates.getState` about five and a half minutes later. The gateway handles two updates and drops the others: the connection-state event, and `updateDeleteScheduledMessages`, whose `sent_messages` names the post an entry of a schedule queue became, and whose absence says that Telegram removed the entry without publishing it. The second is matched only against the gateway's own messages that Telegram answered with a queue entry although no schedule was asked for (`send_steps` marked `processing`, for the same account, Telegram user and chat, within a day of the send, and only when no other step of the chat holds the same queue ID): such a step moves to the post and keeps the entry it came from, or is noted as removed. Pairs that are not one to one, or IDs that are not positive, are dropped. Nothing is asked of Telegram for it, and a published entry that arrives while a send of that chat is being journaled is kept in memory for two minutes for it and applied only to a send that left before it. The MTProto message cipher (AES-IGE) runs in the WebAssembly code of cifrante, never in its native binary (`CIFRANTE_NATIVE=0`, set by the pool before the first client exists); hashing, key derivation and randomness use `node:crypto`. Library logging goes to stderr.
- **Limiter** (`limiter.ts`): one sequential lane per account, 500 ms spacing, 60 calls/minute. Per-call deadlines: 20 seconds, 60 for downloads. FLOOD_WAIT up to five minutes pauses the account and is waited within the wait budget (15 seconds for agent calls); above five minutes, only the affected method is closed and the agent immediately receives `retry_after`. Chat slow mode is not an account pause. Agent calls take priority over background jobs and file uploads, which also stop at four fifths of the minute's calls, so a long transfer never closes the account to the agent.
- **Watchdog** (`recovery.ts`): a timed-out MTProto call cannot be safely canceled. A permanently disconnected sender also requires a new process. Waiting calls fail, the process exits with code 1, and a configured supervisor restarts it. Retry reads only after restart; do not replay writes with an unknown outcome. An in-flight write whose transport dies is reported with an unknown outcome. Writes sent once (conditional edits, structured sends, button presses) are never sent again by the library: when the connection drops or Telegram starts a new session while such a write waits for its answer, the write ends with an unknown outcome (`singleAttempt.ts`). Connection inspection and tg_status make no Telegram requests.
- **Login** (`auth.ts`): phone, code, and 2FA password in `tg-mcp login`. The agent cannot see the code. Unregistered numbers are not signed up. Whitespace is dropped from the code; passwords are used verbatim. The caller persists the authorized session before the login client closes, because a failed or hung close terminates the process (a possibly live client shares the new auth key).
- **Sessions** (`crypto.ts`): session strings are AES-256-GCM encrypted with `session.key` (or `TG_MCP_SESSION_KEY`) and stored in SQLite.
- **Entities** (`entities.ts`, `entities` table): accessHash is session-bound, so each account has its own cache. Reduces tightly limited `contacts.ResolveUsername` calls.
- **Errors** (`errors.ts`): Telegram errors become `GatewayError` codes and actionable explanations.
- **Shared files** (`safeFs.ts`, `windowsAcl.ts`): agent files are written and read without following symlinks, only in directories writable exclusively by the daemon. POSIX checks the owner and mode bits of every directory from the files root down. Windows has no such bits: every directory in the chain is lstat-checked for symbolic links and junctions on each use, and its ACL is attested once per process and file identity by one fixed PowerShell process per batch of new directories (owner and every write-capable allow entry limited to Administrators, SYSTEM and the daemon's own identity; no reparse point). New Windows files must be the empty single-link file the path names after an exclusive create, and reads require a single-link regular file whose open handle matches the path, because Windows has no `O_NOFOLLOW`. A refused directory is not remembered across calls, so a corrected ACL takes effect on the next call; within one media call the chat directory is checked once before the first Telegram download, a refusal skips every later fetch of that call without contacting Telegram, and an export stops downloading photo previews after the first refusal and reports it.

## Storage

One SQLite file (`gateway.sqlite`), built-in `node:sqlite`, schema versioned in `storage/migrations.ts`.

| Tables | Data |
|---|---|
| `users`, `accounts`, `account_access` | Gateway users/token hashes, Telegram accounts, account grants |
| `sessions` | Encrypted account sessions |
| `entities` | Per-account chats/users cache |
| `scope_rules` | Chat access rules/private-chat mode |
| `approvals` | Write requests/outcomes; resolved requests retained 7 days |
| `send_intents`, `send_steps` | Structured send plans with digest, idempotency key, preview pages and state; per-message request ID, message ID, ID space and evidence. Private plan text is dropped 7 days after settlement, the compact record stays for duplicate protection |
| `send_assets`, `send_asset_refs` | Staged files (declared name, size, digest, received bytes, state, sniffed media facts) and the plans that hold them |
| `writes` | Executed-write journal for limits |
| `jobs` | Export/index jobs |
| `chat_snapshots` | Daily participant counts |
| `indexed_chats`, `indexed_messages`, `indexed_fts` | Chat indexing state, messages, full-text search |
| `audit` | Tool-call journal |
| `kv` | Small state (export author-hash salt) |

Agent files live separately in the shared directory: `exports/<user>/` and `media/<account>/<chat>/`. Files staged for publishing live in `<gateway home>/staging/`, a directory of the daemon closed to other users, under gateway-chosen names. The daemon never opens a path a client supplies.

## Autonomous daemon housekeeping

Without a tool call, the daemon only maintains existing account connections; it does not query Telegram. Once a minute it expires write requests and unconfirmed send plans, prunes settled plan text and retired records, and deletes idle uploads, lapsed staged files no runnable plan holds and staging files without a record; every six hours it removes old audit records. A confirmed plan whose file upload outlasts its `tg_confirm` call keeps running in the daemon until it settles; nothing starts without a confirmation. Agents start export/index jobs; interrupted jobs resume after restart.

## Managed macOS updates

The signed bootstrap passes an explicit update request to `install/provisionCli.ts`. The updater holds the provisioning and owner-setup leases. A protected journal binds the previous receipt and approved target. The service restore marker captures launchd state. File replacement accepts only the expected old and new definitions and launchers. A new receipt commits the switch. Recovery after this point runs forward using the same signed package. The daemon remains the only owner of the Telegram session.

## Deployment boundary

Keep daemon credentials, database and session key inaccessible to agent shells. Managed installation implements a separate service identity with protected code/runtime and owner setup. Fresh OS/service/client qualification and broader owner management remain pending. Running everything under the same user cannot enforce this boundary. HTTP tokens enforce logical account access, not OS separation. Shared exports/media must be readable by authorized clients without exposing account state.

The current session lock combines a POSIX kernel lease with a compatibility socket. The [platform provisioning components](install-platforms.md) require actual OS/ACL/service qualification on the full target-platform matrix.

Channel attachment approvals store the target, Telegram identity, source bindings and album revisions. The source and optional cover are refreshed in the same account. A local upload refers to a private inbox entry and the SHA-256 of the approved bytes. After consent, individual upload parts and media registration go through the account lane. The gateway saves the expected server attachment identity before issuing the edit. Recovery reconciles that identity and the original group without repeating the mutation. The post lock also covers approved siblings. Caption and entity fields are omitted from the media edit RPC.


Scheduled edits bind a separate queue namespace. The executor reads Telegram time and the specific queue entry anew just before the one-shot write. At account-lane admission it checks the original and proposed schedule dates against the local clock and the observed server clock. Published edits use their original address space. Keyboard edits bind the exact markup bytes. Poll closure sends the original poll ID and a closed flag and independently verifies its definition. A durable evidence record distinguishes an interrupted preflight from a write awaiting reconciliation.
