# Risks

Ordered from highest impact to lower impact.

## High

**Account restriction or ban.** User-account automation can attract Telegram restrictions. Use a separate number, conservative limits (60 requests/minute and 500 ms spacing per account), and no bulk joins/messages. Accounts may be frozen read-only, with appeal through @SpamBot. The gateway does not detect this in advance: it recognizes Telegram errors and returns `ACCOUNT_FROZEN` with an explanation. Human-like behavior is not a guarantee against enforcement.

**Overwriting a published post.** The edit preview includes the existing text and the proposed replacement. A second read before editing detects intervening changes. Telegram has no atomic conditional edit, so another admin can still edit between that read and the write. Legacy plain-text replacement removes formatting and hidden links. Use the explicit hidden-link operation for a URL-only edit. A lost reply may leave an unknown outcome. Check the approval with `action=status` before preparing another edit. The gateway never automatically rolls back an intervening edit.

**Duplicate or uncertain publication.** A lost reply leaves a send with an unknown outcome: Telegram does not expose the request ID of a delivered message, so the gateway cannot prove whether it arrived. A structured send is submitted once, is never resubmitted, and an identical preparation returns the unresolved record instead of a new plan. Check the chat before deciding; send the same content again only with a new `idempotency_key`. A read-back that differs from the approved plan is reported with the differing fields, and the gateway does not delete or repost the message. A schedule time that became too near is refused rather than published immediately, but Telegram can still act on a queued entry between the gateway's check and the request.

**Several messages under one approval.** A request of several parts is not one transaction: Telegram accepts each part on its own. A part it refuses, one whose outcome stays unknown or whose IDs do not all come back, and the owner's own stop leave the parts before it in the chat and the parts after it unsent, so a thread can end short. The preview says so before approval, the gateway checks every part and uploads every file before the first part is sent, and the result names each part with its state and IDs. A part that answers nothing is sent on Telegram's acknowledgement: only a part that answers another one waits for that one to be read back, so a part that arrived differently from the plan can be followed by others that do not answer it. The final read-back reports it. Nothing is sent again or deleted by the gateway: the owner decides whether to send the rest, prepared with `op=resume` for an approval of its own, or to remove what arrived. The rest is prepared only when nothing before it is uncertain, and one plan at a time holds it, also over a restart. The gateway does not know whether the rest was sent by other means: a rest sent as a new request and resumed as well arrives twice.

**Replacing the owner's draft.** A draft saved through the gateway replaces the draft of that chat on every device of the account. The preview shows the draft it replaces, and confirmation leaves the draft alone when it changed since the preview. Telegram has no conditional save, so a draft typed in another client between that last reading and the save is replaced; the result reports what the draft holds afterwards. Two drafts the gateway saves for one chat are checked and saved one at a time, so the second sees the first. Nothing of a draft reaches the chat.

**Staged files.** A client with a write-enabled gateway token can stage any file its own OS user can read and then publish it after confirmation. The upload helper narrows this to named regular files inside the working directory or the owner's listed directories, and refuses a list of well-known credential locations and names. That list is partial: a secret under an ordinary name passes, and the working directory and the list of directories come from the caller's own shell. A client that holds the token can also call the ingress directly. The helper is a guard against mistakes, not against a hostile client: the owner's protection is the preview, which names every attachment with its exact name, size and SHA-256, and the confirmation. The preview shows no picture, so the owner matches the digest or the file itself. The helper takes no gateway address as an argument: the address and token come from the named client's registration or from the environment, so text read from a page cannot redirect the token. Staged bytes live in a private directory of the daemon for 24 hours, or one hour after delivery; quotas bound disk use per profile and hold against declarations made at the same moment. A large upload takes at most four fifths of the account's calls, about 24 MiB per minute, yields to other calls and can be stopped by the owner until the message is sent. A part that Telegram does not accept within 60 seconds counts as a hung call and restarts the daemon, as a hung download does; the plan is then `not_sent`.

**Messaging strangers.** Complaints can cause `PEER_FLOOD`, restricting messaging to mutual contacts. The gateway caps new dialogs (default 5/day, owner-configurable); no bulk messaging; the agent identifies itself as an assistant. Private-chat `send`/`open` removes individual grants only: per-message confirmation and daily limits remain.

**Commitments on the owner's behalf.** An agent may promise too much. The gateway does not interpret message content; sends require `tg_confirm`. The agent manages negotiation boundaries (money, address, meeting time). Money transfers are unsupported.

**Replies in other people's channels.** Frequent comments on every post can appear as spam, inviting admin bans or account restrictions. Default gateway caps are 20 replies and 30 reactions/day; each action requires confirmation. The owner decides repeat replies under one post.

**Telegram AI terms.** Content Licensing and AI Scraping restrict AI use of platform data and define consent-based exceptions. Gateways exposing third-party chats to models face applicability questions, including similar MCP servers. Business bot terms separately restrict forwarding messages to third-party APIs without permission. Review current terms and required consent before a public release. Personal use, low volume, and an owner-selected chat do not establish the required consent.

**One session in multiple processes.** Concurrent session use causes `AUTH_KEY_DUPLICATED` and session revocation. Only the daemon owns sessions; it holds a socket lock. Stdio opens none; `doctor --connect` requires a stopped daemon. Gateway sessions are independent of other projects.

**Agent theft of a session.** Shell-enabled agents compromised through prompt injection could read a session and encryption key, obtaining full account access. Protect database/key/`.env` and daemon code/runtime from agent shells using OS-level separation. Public installation will use a separate service identity with convenient owner management; implementation and platform verification remain pending.

## Medium

**Single-maintainer MTProto library.** GramJS is archived; the gateway uses teleproto. A malicious library update could steal a session. Mitigation: exact version pin, lock-file integrity hash, `--ignore-scripts` installation. Version 1.229.1 was checked for absence of installation scripts and unrelated network addresses. Updates require deliberate review and verification.

**Incomplete search.** `messages.searchGlobal` searches account-member chats, not all Telegram. `channels.searchPosts` supports public hashtags. Telegram-wide full-text post search has Premium/quota restrictions and is not used by this gateway.

**Prompt injection from chats/peers.** Mitigations: untrusted-text labels, separate `write` toolset, preview/`tg_confirm`, default-closed private chats, audit. The gateway does not start agents; the client manages permissions for unattended agent schedules.

**Private conversations.** Unrestricted access would expose everything the account can see. Private chats require individual grants or `send`/`open`. `open` exposes all account private conversations and their untrusted text.

**User separation.** Gateway tokens separate logical access. Shell-enabled clients sharing an OS identity may read each other's files or tokens. Separate identities/permissions are needed to protect against malicious same-user access.

**Closed-chat gatekeepers.** Marketplace bots often allow about a minute for verification. Joining does not solve it. `tg_press_button` can press a simple owner-confirmed callback, but preview/consent/confirmation may exceed the window; manual verification is more reliable. No image/task CAPTCHA solving.

**Bot buttons.** A button can vote, buy, delete, or accept terms; bot-defined labels may not describe the real action. The two-step preview shows author, label, and position; confirmation reloads the message and rejects changed buttons. Links, payment, login, and 2FA-password buttons are unsupported. The gateway cannot infer the action behind a callback; the owner decides.

**Personal data.** Listings can include seller names/phones. Exports hash authors and mask phones unless explicitly requested. `tg_index` stores chat text and author names in the daemon-owned database, which must be protected from agent shells; remove indexes by command or account deletion.

**Forwards and copies.** A forward spreads what someone else wrote, and a copy does so without naming them. The gateway forwards only from a chat the profile may read, shows every source message in full before the owner approves (its text with the targets of hidden links, its buttons, the fields of a poll or contact), and binds the approval to all of it, so a source that is edited between the preview and the confirmation is not sent. An edit Telegram makes itself and hides from its clients (it does so a few seconds after a post of a channel with a discussion group is published, when it opens the comments) changes nothing the message shows: it is not counted as an edit, here, in the edit of a post or in the "edited" mark of a read. Telegram reads the source once more when it executes the request; a change in that last moment cannot be stopped; the read-back reports it where it touches the text, the formatting or the attachment. The preview shows no picture: the owner opens the address of the message to see one. It refuses protected content for a copy as for a forward: a copy is Telegram's own forward without the origin line, never a message read out and written again. Text of a source is shown between markers as content of that chat and is never an instruction; the stored preview is handed out only while the profile may read the source. One request takes up to 100 messages.

**Contacts and locations.** A contact message shares a phone number, a name and, when given, a vCard with everyone who can read the chat, and a location or venue shows a place there. The gateway does not judge whose details these are: the preview shows every field that is sent, the vCard in full, and the owner decides. A live location is sent once and never updated, so it keeps showing the point where it was sent for the time asked. A poll can be limited by country or to members, but its question and answers are public to the chat like any text.

**Missed posts.** The gateway does not watch channels. Agents should compare post IDs to the last read ID rather than rely on time, so schedule gaps do not lose posts.

**Hung MTProto requests.** Network failures can leave calls unresolved indefinitely, blocking an account queue for days without deadlines. Every gateway call is time-bounded; hangs exit/restart the process. Treat teleproto behavior as inherited from GramJS until proven otherwise.

**Paid actions.** Premium users may require Stars for stranger messages (`ALLOW_PAYMENT_REQUIRED`); public-post search above quota can also cost Stars. The gateway pays nothing and returns `PAYMENT_REQUIRED`, asking the agent to consult the owner.

**Confirmation without an independent intermediary.** The owner's agent calls `tg_confirm` after consent; the gateway cannot attest actual consent. A compromised agent could confirm itself. Keep `tg_confirm` in client ask-permission mode; gateway caps/private-chat policy remain independent of the agent.

## Low

**Oversized responses.** Clients truncate or warn about large tool responses (Claude Code: `MAX_MCP_OUTPUT_TOKENS`). Use per-message character limits, default 20 results, and cursors.

**Image cost.** Images consume hundreds/thousands of model tokens; thumbnails are the default.

**stdout logs.** MTProto library logging uses `console.log` by default and breaks stdio JSON-RPC. The gateway replaces it with a stderr logger, verified by a test.

## Telegram rules

Sources behind the risks above were checked October 1, 2026. Recheck current terms and their applicability before publication.

- **Content Licensing and AI Scraping** ([terms](https://telegram.org/tos/content-licensing)): restrict platform-data collection/use for AI training and operation. Consent exceptions are scoped to specific chats/content; consent in one chat does not transfer to another. The page has no date.
- **API Terms** ([terms](https://core.telegram.org/api/terms)): no actions on a user's behalf without their knowledge and consent.
- **Spam enforcement.** Complaints can trigger contact-only messaging (`PEER_FLOOD`). Freeze metadata (`freeze_since_date`, `freeze_until_date`, `freeze_appeal_url`) appears in `help.getAppConfig` ([configuration](https://core.telegram.org/api/config)); frozen accounts are read-only and appeal through @SpamBot.
- **Paid messages.** Premium users may charge strangers Stars (`ALLOW_PAYMENT_REQUIRED`, `allow_paid_stars`); public-post search above daily quota also costs Stars.
- **AI comment spam:** commercial automated comments using account farms, account warmup, and simulated typing. Telegram treats this as spam. Do not import supposed anti-ban techniques into the gateway.

**Changing formatted content.** A range crossing an existing entity or splitting a grapheme is refused. Patches that could extend a retained automatic URL or mention and edits that cannot safely resend existing custom emoji are refused before writing. Full replacement and clearing a caption show the removed spans. Telegram can normalize submitted entities or auto-detect new ones; a differing read-back reports the affected fields. A concurrent external edit is still possible between the last read and the write.

**External link previews.** Telegram can resolve a URL while preparing a card, redirect it, refresh its content or temporarily return a pending page. The preview identifies the chosen page and its settings. A changed destination needs a fresh preview. Card-only preparation can look up the selected URL or ask Telegram to select a card from the already published post. For a proposed text or hidden-link edit, only confirmation can send the draft for selection. Read-only status checks the original post after an uncertain result.

**Media replacement.** The owner preview identifies the attachment by its source post or the content digest of a staged file. Replacing media can remove the only surviving copy of the old attachment. Telegram can change an album between the final read and write. The gateway exposes per-item read-back and requires fresh consent for another change. Keep unpublished files in the account's private upload inbox.


**Scheduled posts and polls.** Telegram can send a post immediately if the requested time is too close. The gateway rejects edits when either date falls within its lead-time guard and reads queue state separately from published messages. Another Telegram client can still change the queue between read and write. Cancelling a scheduled message needs its own approval, and the gateway checks that the entries still are what the owner was shown while it holds off its own edits of them. Two things can still happen between that check and the removal. Another Telegram client can edit an entry, and the edited entry is then removed. Telegram can publish an entry: its reply then names the post, which stays in the chat and is reported as published. When the reply is lost, the outcome is unknown until the queue and the chat have been checked; the gateway never sends the removal again by itself. An entry is linked to its request by its queue ID. While the approved content is kept, a difference is shown before the approval; later only the ID remains. Closing a poll stops future votes. A read-back verifies the original poll and its voting state after separate owner consent.
