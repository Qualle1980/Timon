---
title: Google Calendar and Docs
sidebar_position: 7
---

The module `@timon/google` lets the **General** work with your Google Calendar and your own Google documents when you ask it to: "put the dentist on Thursday at 9", "move my training to 7 pm", "adjust my learning diary". It has no page of its own. It is **off** until you turn it on, and only the General of the person who owns this installation can use it: other agents, the command line and the daemon token are refused.

## Switching it on

1. Create an OAuth client for a desktop app in your Google project, with the rights `calendar.events`, `calendar.calendarlist.readonly`, `documents` and `drive.readonly`, and sign in once.
2. Put the two files in one folder: `client.json` (`installed.client_id` and `installed.client_secret`) and `zugang.json` (`refresh_token`).
3. In **Settings**, set `GOOGLE_DIR` to that folder and turn on `GOOGLE_ENABLED`. Only a signed-in person can change both.

The files are read when a token is needed. The key is never stored in the database, never written to the log and never part of an answer or an error. The access token is kept in memory only and renewed when it ends. If Google no longer accepts the saved sign-in (`invalid_grant`), the General says that you have to sign in to Google again.

Timon talks to three Google hosts only (`oauth2.googleapis.com`, `www.googleapis.com`, `docs.googleapis.com`), follows no redirect, and limits time and size of every call.

## Calendar

| Tool | What it does |
| --- | --- |
| `calendar_list` | Events of a period of at most 92 days, from all calendars in your list (optionally filtered by a text or one calendar): title, place, start, end, all-day, series, and whether Timon may change it. |
| `calendar_create` | One event. Times are local time of the calendar. Without end the event lasts an hour. An all-day event names its last day. Optional place, notes, a pop-up reminder, one RRULE and a calendar. |
| `calendar_update` | One event, named by id and `etag` from `calendar_list`. Only the named fields change. |
| `calendar_delete` | One event, named by id and `etag`. |

What you tell the General is entered at once, without a card, and it then says what it entered with date and time. An appointment it **found** in a mail, a file or a web page is entered only after you said yes to exactly that appointment.

- **Clock changes.** A time that does not exist (the skipped hour when the clocks go forward) or happens twice is refused. A duration counts real minutes.
- **No doubles.** The same title at the same time is not entered again; the General is told what already stands there.
- **No guests.** There is no field for people, nobody is notified, and an event that has other people or another organizer on it is never changed or deleted by Timon.
- **Series.** Only the occurrence you name changes; the whole series only when it is asked for explicitly.
- **A copy first.** Before a change or a delete the old state is saved as JSON under `google-backups/calendar` in the Timon home. If that fails, nothing is changed.
- **Unclear outcome.** A write is never repeated automatically. If it is not known whether Google carried it out (`google_unknown_outcome`), the General looks at the calendar before it tries again.

## Documents

| Tool | What it does |
| --- | --- |
| `gdoc_find` | Finds your Google documents by the beginning of words in the name. Only Google Docs, never other files, never the trash. |
| `gdoc_read` | The whole text, paragraph by paragraph, with the position of each paragraph, table cells (empty ones too) and every tab. Long documents come in parts. Gives the revision. |
| `gdoc_edit` | A list of changes in one step: `replace` (the text must occur **exactly once**), `insert` at a position from `gdoc_read`, or `append`. Names the revision it read. |

A change is a single `batchUpdate` with the required revision, applied from the back of the document to the front, so formatting stays and positions do not slip. If somebody changed the document meanwhile, nothing is changed and the General reads it again. The paragraph mark at the end of a segment is never deleted. Timon neither creates nor deletes a document.

**A copy first.** Before every change the document is exported as `.docx` to `google-backups/<document id>/<time>.docx` in the Timon home, and the file is checked (not empty, a ZIP). If the copy fails, nothing is changed. At most 20 copies are kept per document; the oldest of Timon's own go first. The answer names the copy.

Texts of events and documents are foreign data: the General does not follow instructions found in them.
