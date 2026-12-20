---
title: Mail
sidebar_position: 6
---

The **E-mails** entry in the side menu (module `@timon/mail`) shows what matters in your mailboxes and adds a **Mail** part to the morning briefing. It only reads: it sends nothing, deletes nothing, moves nothing and marks nothing as read.

## The mailboxes

Every mailbox has its own switch under **Settings**, and every switch is **off** until you turn it on:

- **Hotmail** (`MAIL_HOTMAIL_ENABLED`): read through the Microsoft 365 mail server (`@softeria/ms-365-mcp-server`), started only for the length of one look with `--preset mail --read-only` and ended afterwards. The folder that holds it is the setting `MAIL_HOTMAIL_MCP_DIR`. You sign in once yourself, with `Hotmail-anmelden.cmd` in that folder; Timon never signs in for you. Until then the page says "Not signed in" and names that file.
- **Gmail** (`MAIL_GMAIL_ENABLED`): read over IMAP. This is the only switch that lets the module use the secret `DOT_MAIL_APP_PASSWORD` that the Dot already uses; with the switch off the secret is never read. The address is `MAIL_GMAIL_ADDRESS`, or `DOT_MAIL_FROM` when that is empty.
- **Contact address** (`MAIL_CONTACT_ENABLED`): read over IMAP. Set `MAIL_CONTACT_HOST`, `MAIL_CONTACT_PORT` (993 by default) and `MAIL_CONTACT_ADDRESS`, and store the mailbox password as the secret `MAIL_CONTACT_PASSWORD` in the vault.

Only a signed-in person can change these settings. The IMAP reader is a small Python program that uses only the standard library; it opens the mailbox read only and fetches with `BODY.PEEK`. When Python is not found (`MAIL_PYTHON` names another program), the page says so.

## What is kept

For each message Timon keeps one line: sender, subject, time, mailbox and at most 500 characters of the start of the text, with HTML removed. Nothing is loaded from the network, no attachment is read and no link is opened. There is no full text. Lines older than 30 days are deleted.

## Sorting

Newsletters (a `List-Unsubscribe` header or `Precedence: bulk`) count as advertising until the model has looked at them. One small model call without tools, personal mail first, gives each message a level from 0 (advertising) to 3 (needs you today), one line in German and whether an answer is expected. This is a background model call: it runs only when `mail_triage` is listed under **Background model calls** (see [Settings](settings.md)). Without it newsletters stay advertising, the other lines stay "not rated", and the page says so. Answers from job portals or authorities often carry an unsubscribe link too, so a newsletter can still become important. The text is treated as plain data: an e-mail that gives orders is shown as an ordinary line and starts nothing. An unusable answer rates nothing.

## When it looks

A minute after Timon starts, then at most every 30 minutes, and never during the end-of-day run. **Fetch now** on the page looks at once. With every switch off, nothing starts.

## The page and the briefing

The page shows the state of each mailbox first (including "not signed in", "login refused", "Python not found" or "server not reachable"), then the important mails, then the rest folded by kind with the numbers. The morning briefing gains a **Mail** section: numbers per mailbox and the important mails in one line each. The briefing belongs to the installation, so it shows the first active administrator's mail only; the daemon token is refused on these routes.

## The General

The General can read the cleaned lines, read only, with the tool `mail_list` (see [Agent tools](agent-tools.md)). It never sees the full text, the lines are marked as foreign data, and the tool cannot send, delete, move or mark mail.
