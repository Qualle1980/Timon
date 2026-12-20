---
title: Job search
sidebar_position: 5
---

The **Jobs** entry in the side menu (module `@timon/jobs`) searches three free job boards for you once a day and keeps the adverts that fit. It only reads: it applies nowhere, writes to nobody and logs in nowhere.

## The boards

- **Arbeitsagentur**, the German federal employment agency (`rest.arbeitsagentur.de`).
- **Himalayas**, remote jobs (`himalayas.app`).
- **Arbeitnow**, jobs in Germany and remote (`arbeitnow.com`).

No account or key is needed. Timon asks politely, one request after another with a pause, and names the board on every entry. An advert that appears on several boards under the same firm and title is shown once, with the other boards linked below it.

## Search profile

Open **Jobs** and choose to edit the profile:

- **Search terms**: one per line or separated by commas.
- **Exclude terms**: adverts containing one of them are dropped.
- **Only work from home**: drops every advert with no hint of home office; one that does not say is kept and marked as unclear.
- **Working time**: any, full time or part time.
- **Languages** of the adverts (German, English) and **countries**.
- **About you**: a short text with the facts and wishes the adverts are judged against. It stays on your machine, in your account.
- **Search every day**: the daily search runs only when this is on.

## Searching

**Search now** starts a search at once; it takes a few minutes and you can leave the page. Otherwise one search runs each day a few minutes after Timon starts, and a search you started yourself counts as that day's. Adverts older than 45 days are dropped before anything else; an advert whose page is gone is marked as expired.

## Points

New adverts are judged against **About you** by one small model call without tools, which gives points from 0 to 100, a line on why the advert fits and one on what speaks against it. This is a background model call: it runs only when `job_match` is listed under **Background model calls** (see [Settings](settings.md)). Without it the adverts are listed without points and the page says so. Advert text is treated as plain data; nothing in it can start an action. The three best entries with 70 points or more are shown at the top.

## Keeping track

Each entry can be marked **saved**, **applied**, **rejected** or **hidden**, takes a note and the day you applied, and every step can be taken back. Entries belong to your account: other accounts, including an administrator, do not see them, and the daemon token is refused on these routes.

## Morning briefing and the General

When the [daily briefing](settings.md#daily-briefing-permissions) is on, it gains a **Jobs that fit** section with the best new entries, or one line saying why there are none. The briefing belongs to the installation, so this section shows the first active administrator's search only. The General can read your list, read only, with the tool `job_list` (see [Agent tools](agent-tools.md)).
