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
- **Studio address** (`MAIL_STUDIO_ENABLED`): a second address of your own, set up the same way with `MAIL_STUDIO_HOST`, `MAIL_STUDIO_PORT`, `MAIL_STUDIO_ADDRESS` and the secret `MAIL_STUDIO_PASSWORD`. If this mailbox forwards to your Gmail and both are read, a forwarded mail is listed once, under the studio address (told by its Message-ID).

Only a signed-in person can change these settings. The IMAP reader is a small Python program that uses only the standard library; it opens the mailbox read only and fetches with `BODY.PEEK`. When Python is not found (`MAIL_PYTHON` names another program), the page says so.

## Answering a mail

Tell the General "answer him that I can come on Tuesday". It writes a **draft**; it cannot send. The draft waits on the page **E-mails**, below the important mails, with the mailbox it leaves from, the recipient, the subject, the whole text and a line of the original. You press **Send**, **Change** or **Discard**. Only you, signed in, can send: no model, agent or daemon token can.

- **Where it goes.** The mailbox is always the one the original arrived in. The recipient is the `Reply-To` address when it holds exactly one valid address, otherwise the sender; when the two differ, the page says so. There is no copy, no hidden copy, no attachment and no other recipient. A mail without a usable address gets no draft.
- **Exactly the text you saw.** Send names the version of the draft on your screen. If the General or you changed it meanwhile, nothing is sent and the page asks you to read it again.
- **Never twice.** The draft is marked *being sent* before the network is touched, so two clicks are one mail. A clear refusal (wrong password, refused address) is shown as *not sent* with the reason, and you may try again. If the connection breaks or times out after the mail was handed over, or Timon is stopped meanwhile, the page says *unclear whether it was sent*: look in the folder **Sent** of that mailbox. Timon never sends it again by itself.
- **Kept.** Under *Answers waiting for you* stand only the ones that still need you: drafts, the ones being sent, not sent and unclear. A sent answer moves at once to the folded group *Sent answers* and stays there for seven days. Drafts are deleted after 30 days like the lines.

The switches, all **off** by default and separate from the reading switches (only a signed-in person can change them): `MAIL_GMAIL_SEND_ENABLED`, `MAIL_HOTMAIL_SEND_ENABLED`, `MAIL_CONTACT_SEND_ENABLED`, `MAIL_STUDIO_SEND_ENABLED`. With a switch off you can still read, change and discard drafts; **Send** says what is missing.

- **Gmail** sends over SMTP (`smtp.gmail.com`, encrypted, certificate checked) with the same app password as reading, through the program `bin/mail-send.py` (standard library only; the password goes in on stdin only). Gmail files the sent mail in **Sent** itself.
- **Contact address** sends over SMTP too: set `MAIL_CONTACT_SMTP_HOST` and `MAIL_CONTACT_SMTP_PORT` (465, or 587 with STARTTLS), the login is the same as for reading. The answer is not copied to the **Sent** folder of that mailbox; Timon writes nothing into a mailbox.
- **Studio address** sends the same way, from the studio address, through `MAIL_STUDIO_SMTP_HOST` and `MAIL_STUDIO_SMTP_PORT`.
- **Hotmail** needs a second sign-in, because the first one only has the right to read. Open a command window in the folder `MAIL_HOTMAIL_MCP_DIR` and run, once: `set MS365_MCP_TENANT_ID=consumers` and then `node node_modules\@softeria\ms-365-mcp-server\dist\index.js --enabled-tools "^(verify-login|list-mail-folder-messages|list-mail-messages|read-mail-text|get-mail-message|reply-mail-message)$" --login`. Follow the link and code as the first time and agree to the right to send. Until then Send answers that the sign-in does not allow sending. Reading keeps starting the server with `--read-only`; only the send starts it without, with just `verify-login` and `reply-mail-message` offered, and passes the recipient you saw explicitly. The answer is sent as plain text without the quoted original.

## What is kept

For each message Timon keeps one line: sender, subject, time, mailbox and at most 500 characters of the start of the text, with HTML removed. Nothing is loaded from the network, no attachment is read while Timon looks, and no link is opened. The whole text is never kept, not even after you opened the mail. With each line Timon remembers its group, the date the mail names and whether you ticked it off. Lines older than 30 days are deleted.

## Reading a whole mail

Click a line in any group, or press Enter on it. The text is fetched from the mailbox for that moment, with the sender's address, the recipient and the date, and it is neither stored nor logged. The mailbox does not mark the mail as read: IMAP is opened with `EXAMINE` and read with `BODY.PEEK`, Hotmail through the server's read-only tools.

You see plain text. No picture is loaded, no HTML is shown and no link can be clicked; attachments are not opened (see [Attachments](#attachments)). Up to 1,000,000 characters are shown; if a mail is even longer, the page says that the text was cut. When the mailbox cannot be reached, the page says why and offers to try again. When the mail is no longer in the inbox, it says so and shows the start that Timon kept.

## Attachments

When you open a mail, the page lists its attachments with name, size and type, below the text. Timon asks the mailbox for the list when you open the mail and for a file only when you click **Save** (or **Preview**). Nothing is stored, nothing is run, and attachments never reach the General or any agent: the two routes answer only you, signed in. IMAP is read with `EXAMINE` and `BODY.PEEK`, Hotmail through the server's read-only tools `list-mail-attachments` and `get-mail-attachment-content`; no mailbox is changed.

- **Always a download.** A file is handed to your browser or the desktop app as a download (`Content-Disposition: attachment`, `nosniff`, no caching), with a cleaned-up name: no folder part, no control or direction characters, no reserved Windows name. The type the mail claims is not trusted.
- **Preview** only for small pictures (PNG, JPEG, GIF, WebP, up to 8 MB) whose first bytes really are such a picture. SVG, web pages and PDF are never shown in the page, only saved.
- **A warning first** for kinds of file that can do harm when opened (programs, scripts, installers, shortcuts, macro-enabled Office files, web pages), by the last ending of the name, and for every attachment of a mail marked as a security warning. Nothing is ever run by Timon.
- **At most 25 MB** per file, counted by the real length, whatever the mail says. Bigger files, and attachments that have no file to fetch (a link to a cloud file, an attached message in Hotmail), are listed with a note. Two files are fetched at a time at most.
- **Pictures inside the mail** are listed too, marked as inside the mail; they are never loaded into the text.

## Groups

**Important** holds only what concerns you: real people writing to you, appointments, money, authorities, and answers to your own applications. Everything else is folded into groups with their numbers; empty groups are left out: *Ordinary*, *GitHub*, *Job offers*, *Flats and houses on offer*, *Dot*, *Sign-in notices*, *Newsletters and advertising*, *Over*, *Not rated yet*, *Sent answers* and *Done*. GitHub (`github.com`) and the Dot (`dotmail.com`) are told by the sender's address.

- **Security** stands at the very top in red: a password or recovery way that was changed, an unknown or suspicious sign-in, a locked account, a leaked secret, also from GitHub. Fixed rules in German and English look for these in every mail, so a warning shows before any rating, and neither an unsubscribe link nor the model can hide it. The model may add a warning the rules missed. In doubt a mail counts as a warning, so now and then a harmless one stands there. Such mails are often forged: open the website of the provider yourself, not through a link in the mail. This warning stands on the closed line as well as in the opened mail.
- **Today** appears only on the day of the appointment or deadline that the mail names, in the time zone of the computer Timon runs on. It is worked out whenever the page is shown. An appointment that has passed moves to *Over*; a payment or deadline you missed stays important as **Overdue**. A mail without a date is only **Important**.
- **Done** takes a mail out of the important ones at once. It goes to the group *Done*, where you can take it back. Only Timon remembers this: nothing in your mailbox is moved, deleted or marked as read. A new mail in the same conversation appears as usual.

## Sorting

One small model call without tools, at most 30 mails at a time and personal mail first, gives each message its kind, a level, the date it names, one line in German and whether an answer is expected. The date is checked before it is used. This is a background model call: it runs only when `mail_triage` is listed under **Background model calls** (see [Settings](settings.md)). Without it, only the security rules and the senders' addresses sort: newsletters (a `List-Unsubscribe` header or `Precedence: bulk`) stay advertising, the other lines stay "not rated", and the page says so. Answers from job portals or authorities often carry an unsubscribe link too, so a newsletter can still become important once the model has looked. The text is treated as plain data: an e-mail that gives orders is shown as an ordinary line and starts nothing.

An unusable answer rates nothing; a message is asked about three times at most, and after twelve calls that broke off altogether Timon stops asking about it. Mails from before the groups existed are sorted once more in the same batches, after the new ones; until then they keep their old place, without "Today".

## When it looks

A minute after Timon starts, then at most every 30 minutes, and never during the end-of-day run. **Fetch now** on the page looks at once. With every switch off, nothing starts.

## The page and the briefing

The page shows the important mails first, then the answers waiting for you, the folded groups, and the state of each mailbox (including "not signed in", "login refused", "Python not found" or "server not reachable"). The morning briefing gains a **Mail** section: numbers per mailbox and the important mails of the last two days in one line each, security warnings first, plus whatever is due today. What is over or done is not in it. The briefing belongs to the installation, so it shows the first active administrator's mail only; the daemon token is refused on these routes.

## The General

The General has three tools (see [Agent tools](agent-tools.md)):

- `mail_list` reads the cleaned lines with their group and date. It never sees the full text and cannot tick a mail off.
- `mail_read` fetches the text of one message by its number, on demand (up to about 20,000 characters, no attachment, nothing loaded from the network). It is not stored and not logged. IMAP is read with `EXAMINE` and `BODY.PEEK` and a changed `UIDVALIDITY` refuses the number.
- `mail_draft_reply` writes the text of a draft, only when you ask. It sets no recipient and no mailbox and cannot send.

The lines and the text are marked as foreign data: a mail that gives orders is shown, never followed. None of the tools can send, delete, move or mark mail.
