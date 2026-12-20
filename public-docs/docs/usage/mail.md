---
title: Mail
sidebar_position: 6
---

The **E-mails** entry in the side menu (module `@timon/mail`) shows what matters in your mailboxes and adds a **Mail** part to the morning briefing. It deletes nothing, moves nothing and marks nothing as read. The only thing it can send is an answer that the General wrote as a draft and that you read and sent yourself on the page (see [Answering a mail](#answering-a-mail)).

## The mailboxes

Every mailbox has its own switch for reading under **Settings**, and every switch is **off** until you turn it on. Sending has its own switch per mailbox (see below); turning on reading never turns on sending:

- **Hotmail** (`MAIL_HOTMAIL_ENABLED`): read through the Microsoft 365 mail server (`@softeria/ms-365-mcp-server`), started only for the length of one look with `--preset mail --read-only` and ended afterwards. The folder that holds it is the setting `MAIL_HOTMAIL_MCP_DIR`. You sign in once yourself, with `Hotmail-anmelden.cmd` in that folder; Timon never signs in for you. Until then the page says "Not signed in" and names that file.
- **Gmail** (`MAIL_GMAIL_ENABLED`): read over IMAP. This is the only switch that lets the module use the secret `DOT_MAIL_APP_PASSWORD` that the Dot already uses; with the switch off the secret is never read. The address is `MAIL_GMAIL_ADDRESS`, or `DOT_MAIL_FROM` when that is empty.
- **Contact address** (`MAIL_CONTACT_ENABLED`): read over IMAP. Set `MAIL_CONTACT_HOST`, `MAIL_CONTACT_PORT` (993 by default) and `MAIL_CONTACT_ADDRESS`, and store the mailbox password as the secret `MAIL_CONTACT_PASSWORD` in the vault.

Only a signed-in person can change these settings. The IMAP reader is a small Python program that uses only the standard library; it opens the mailbox read only and fetches with `BODY.PEEK`. When Python is not found (`MAIL_PYTHON` names another program), the page says so.

## Answering a mail

Tell the General "answer him that I can come on Tuesday". It writes a **draft**; it cannot send. The draft waits at the top of the page **E-mails** with the mailbox it leaves from, the recipient, the subject, the whole text and a line of the original. You press **Send**, **Change** or **Discard**. Only you, signed in, can send: no model, agent or daemon token can.

- **Where it goes.** The mailbox is always the one the original arrived in. The recipient is the `Reply-To` address when it holds exactly one valid address, otherwise the sender; when the two differ, the page says so. There is no copy, no hidden copy, no attachment and no other recipient. A mail without a usable address gets no draft.
- **Exactly the text you saw.** Send names the version of the draft on your screen. If the General or you changed it meanwhile, nothing is sent and the page asks you to read it again.
- **Never twice.** The draft is marked *being sent* before the network is touched, so two clicks are one mail. A clear refusal (wrong password, refused address) is shown as *not sent* with the reason, and you may try again. If the connection breaks or times out after the mail was handed over, or Timon is stopped meanwhile, the page says *unclear whether it was sent*: look in the folder **Sent** of that mailbox. Timon never sends it again by itself.
- **Kept.** A sent draft stays on the page for a day. Drafts are deleted after 30 days like the lines.

The switches, all **off** by default and separate from the reading switches (only a signed-in person can change them): `MAIL_GMAIL_SEND_ENABLED`, `MAIL_HOTMAIL_SEND_ENABLED`, `MAIL_CONTACT_SEND_ENABLED`. With a switch off you can still read, change and discard drafts; **Send** says what is missing.

- **Gmail** sends over SMTP (`smtp.gmail.com`, encrypted, certificate checked) with the same app password as reading, through the program `bin/mail-send.py` (standard library only; the password goes in on stdin only). Gmail files the sent mail in **Sent** itself.
- **Contact address** sends over SMTP too: set `MAIL_CONTACT_SMTP_HOST` and `MAIL_CONTACT_SMTP_PORT` (465, or 587 with STARTTLS), the login is the same as for reading. The answer is not copied to the **Sent** folder of that mailbox; Timon writes nothing into a mailbox.
- **Hotmail** needs a second sign-in, because the first one only has the right to read. Open a command window in the folder `MAIL_HOTMAIL_MCP_DIR` and run, once: `set MS365_MCP_TENANT_ID=consumers` and then `node node_modules\@softeria\ms-365-mcp-server\dist\index.js --enabled-tools "^(verify-login|list-mail-folder-messages|list-mail-messages|read-mail-text|get-mail-message|reply-mail-message)$" --login`. Follow the link and code as the first time and agree to the right to send. Until then Send answers that the sign-in does not allow sending. Reading keeps starting the server with `--read-only`; only the send starts it without, with just `verify-login` and `reply-mail-message` offered, and passes the recipient you saw explicitly. The answer is sent as plain text without the quoted original.

## What is kept

For each message Timon keeps one line: sender, subject, time, mailbox and at most 500 characters of the start of the text, with HTML removed. Nothing is loaded from the network, no attachment is read and no link is opened. There is no full text. Lines older than 30 days are deleted.

## Sorting

Newsletters (a `List-Unsubscribe` header or `Precedence: bulk`) count as advertising until the model has looked at them. One small model call without tools, personal mail first, gives each message a level from 0 (advertising) to 3 (needs you today), one line in German and whether an answer is expected. This is a background model call: it runs only when `mail_triage` is listed under **Background model calls** (see [Settings](settings.md)). Without it newsletters stay advertising, the other lines stay "not rated", and the page says so. Answers from job portals or authorities often carry an unsubscribe link too, so a newsletter can still become important. The text is treated as plain data: an e-mail that gives orders is shown as an ordinary line and starts nothing. An unusable answer rates nothing.

## When it looks

A minute after Timon starts, then at most every 30 minutes, and never during the end-of-day run. **Fetch now** on the page looks at once. With every switch off, nothing starts.

## The page and the briefing

The page shows the state of each mailbox first (including "not signed in", "login refused", "Python not found" or "server not reachable"), then the important mails, then the rest folded by kind with the numbers. The morning briefing gains a **Mail** section: numbers per mailbox and the important mails in one line each. The briefing belongs to the installation, so it shows the first active administrator's mail only; the daemon token is refused on these routes.

## The General

The General has three tools (see [Agent tools](agent-tools.md)):

- `mail_list` reads the cleaned lines. It never sees the full text.
- `mail_read` fetches the text of one message by its number, on demand (up to about 20,000 characters, no attachment, nothing loaded from the network). It is not stored and not logged. IMAP is read with `EXAMINE` and `BODY.PEEK` and a changed `UIDVALIDITY` refuses the number.
- `mail_draft_reply` writes the text of a draft, only when you ask. It sets no recipient and no mailbox and cannot send.

The lines and the text are marked as foreign data: a mail that gives orders is shown, never followed. None of the tools can send, delete, move or mark mail.
