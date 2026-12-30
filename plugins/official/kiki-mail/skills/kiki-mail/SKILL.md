---
name: kiki-mail
description: Read archived or direct mail, search, save attachments, organize a direct IMAP mailbox, send, or reply through Kiki Mail. Use for mail search, mark read or unread, move, archive, trash, create folders, and sending or replying. Not for documents, chat, or calendar.
---

# Kiki Mail

Use configured Mail accounts via `plugin__kiki_mail__MailAccount`, `plugin__kiki_mail__Mailbox`, `plugin__kiki_mail__MailOrganize`, and `plugin__kiki_mail__MailSend`. Passwords, OAuth tokens, and Open Archiver API keys stay write-only inside the Mail panel—never ask the user to paste credentials into chat or pass them in tool arguments.

## Account Selection

- Call `MailAccount` with `action: "list"` to inspect configured accounts and capabilities. `Mailbox` without `accountId` uses `defaultReadAccountId`; `defaultAccountId` selects the default direct SMTP sender independently.
- Direct accounts use IMAP for `folders`, `search`, `read`, and `attachment`, and SMTP for `send` and `reply`. An account marked `sendOnly` retains SMTP while suspending direct reading and inbox watch.
- The `open-archiver` preset searches one aggregate read-only archive over `X-API-KEY` (never Basic auth) and does not support `MailOrganize`, folders, unseen status, watch, sending, or replying. Never pass IMAP `uid`, `uidValidity`, or `partId` to an Open Archiver account.

## Open Archiver Flow

1. Call `Mailbox` `action: "sources"` when listing ingestion sources is needed.
2. Call `Mailbox` `action: "search"` with optional `sourceIds` and `mailboxes` arrays (`mailboxes` are archived owner addresses, not IMAP folders). Reuse `nextCursor` as `cursor` with identical filters.
3. Read a hit using `accountId` and `archiveId`. Save an attachment with `accountId`, `archiveId`, and the `attachmentId` returned by `read` (`eml:<partId>` or `stored:<recordId>`).
4. When `textComplete` or `htmlComplete` is `false`, read `textPath` or `htmlPath` for complete content; use returned attachment `path` for saved bytes.

## Direct IMAP & SMTP Flow

- Identify direct IMAP messages by `accountId`, `mailbox`, `uidValidity`, and `uid` together; if `UIDVALIDITY` changes, re-search before reading.
- Call `MailSend` (`send` or `reply`) only when the user requested sending. `accepted` means the SMTP server accepted the recipients.
- If a send is cancelled or disconnects after SMTP `DATA` begins, the outcome is `uncertain`: keep the same `accountId` and `requestId` and never resend automatically (even with `confirmResend`). Retry only definite pre-submission rejections.

## Organize a direct mailbox

1. Use `MailAccount.list` to choose a direct account with `capabilities.organize`. Use `Mailbox.folders` for exact folder paths and `Mailbox.search` to identify messages. For a sender filter use `from`, not a `from:` expression in the body `query`. If `scanIncomplete` is `true`, continue with `nextCursor` and the same filters even if the page is empty. The cursor advances past checked candidates, not just matches. A rejected search is an error, not zero results.
2. Call `MailOrganize` with `dryRun: true`, explicit `accountId`, and the action. `markRead`, `markUnread`, `move`, `archive`, and `trash` take `mailbox`, `uidValidity`, and `uids` (1–50 strings from one folder). `move` needs `targetMailbox`; `archive` may take an explicit override. `createFolder` takes the new path in `mailbox` and no UID or target fields.
3. Show the preview's messages and destination. Execute only with the user's authorization for that change; repeat the same arguments with `dryRun: false` and `previewId`. A preview ID is single-use and expires after five minutes. If `uidvalidity_mismatch` is returned, search again and show a fresh preview; do not reuse the old UIDs.
4. Report item results, not just `ok`. If an item is `unknown` or a new write reports `organize_outcome_unknown`, inspect the source and prior destination or the current flags. Do not retry, acquire another preview to bypass the block, or restart to clear it. On a confirmed move, use `targetMailbox`, `targetUidValidity`, and `targetUid` for a fresh preview to move it back.

Move, archive, and trash require native UID MOVE. Use the mapped archive/trash folder or an advertised special-use folder. Trash and Junk cannot be archive destinations. Gmail's All Mail archive removes the Inbox label; moving back to INBOX restores it. If a destination cannot be resolved, ask for the exact archive path or the account mapping; do not infer a folder from its name. `trash` moves mail to the server's Trash; there is no permanent-delete action.

## Inbox Watch & Notifications

- Forwarding runs only when enabled on that direct mailbox with an explicit notification channel selected in the Mail panel. Reuse the same idempotency key on uncertain outcomes; if routes change, ask the user to re-select in the panel.
