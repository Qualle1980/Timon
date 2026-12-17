---
title: Settings
sidebar_position: 8
---

Open **Settings** from the navigation rail, or press **Ctrl+,** (**Cmd+,** on macOS) from any page: it opens as a dialog over the page you are on. Close it with the **×** at the top right, with Escape, with the Back button, or by clicking the dimmed page outside it. If a field holds a value you typed and did not save, a click outside leaves the dialog open and says so; the **×** and Escape still close it and drop that value. The left column groups the categories: **Interface** first; under **Agents**, AI models, Instructions, Memory, Missions and Resources; under **This computer**, Access & network, Secrets and System; then **Plugins**. Each category splits into tabs across the top; on a phone, the column becomes a drop-down list at the top of the dialog and your account comes at the end of the page. A plugin's settings appear in the category they concern, or under **Plugins** otherwise, and disappear while the plugin is disabled. Each registry setting shows where its effective value comes from.

## Search

The search field under the title looks through every setting at once: names, descriptions, setting keys and a few hidden keywords (searching `dark` finds Appearance, `concurrency` finds the live missions limit). Accents and case do not matter, and every word you type has to match. Results come in two groups: **Sections**, which open the tab that holds the setting (a setting painted by a special pane, such as the fallback cooldowns, leads to that pane), and **Settings**, which you can edit right in the list, with the category and tab above each one. Clear the field with its **×**, or pick a category, to go back to the tabs.

In Simplified Chinese, built-in setting names and descriptions can be searched in Chinese or in English. Setting keys such as `TIMON_MAX_LIVE_MISSIONS` and plugin IDs are unchanged.

Every setting is always listed: nothing hides behind a "show advanced" button, and the search covers all of them (an installation configured with the lite preset still leaves its advanced settings out). A setting that belongs to a disabled plugin is not listed, and neither is it found.

**Environment → configuration file → saved UI value → default** is the precedence order. If an environment or file value controls a setting, changing the saved value does not override it. See [Configuration](../installation/configuration.md).

An on/off setting is a switch. A setting whose value is not its default shows the default underneath; a value you set in Settings also gets a **Default** button that restores it. On a computer, hover over a setting's name to see its key, such as `TIMON_MAX_LIVE_MISSIONS`, the name to use in the configuration file or the environment; on any device, the search finds a setting by its key.

## Global instructions

**Settings → Instructions** opens on this tab, **Global instructions**, and holds what you want from **every** agent: the language to answer in, your commit style, how you test. It is one Markdown file, `global-instructions.md` in the Timon folder (the table in [Where Timon keeps its files](../installation/configuration.md) gives its place on your OS).

Timon sends it to every agent each time one starts, right after the Timon preamble. A change applies from the next mission, not to one already running. In an agent's **Injections** tab it appears under its own origin, marked as yours. Keep it short: it is added to every prompt.

## Connections

**Settings → Secrets → Connections** lists your own connections to the services plugins talk to, grouped by the plugin type that uses them. **Add a connection** asks for an address and the keys the plugin needs; keys go to the vault and are never shown again. A new address waits for an administrator's approval before the plugin can reach it; **Test** works once it is approved. Tick *This service is on my machine or local network* for an address on your computer, your LAN or Tailscale: without it, such addresses are refused, and plain `http://` is only accepted for those. **Edit** reopens the form on a connection with its current values; leave a key empty to keep it. A new address, or a change of the local network setting, waits for approval again. Administrators see every connection under **Approval requests**, with who asked and where it points, and approve, refuse or revoke it. Uninstalling a plugin with `timon plugin remove` keeps its connections but sends them back to approval and deletes their keys: after a reinstall, an administrator approves them again and each owner re-enters the key with **Edit**.

The same page has a **Messaging integrations** section as soon as a plugin has created a messaging connection for you. It shows, per connection, the messages waiting, being retried or given up on. A message that keeps failing is retried for about a day of daemon uptime; Timon then stops, sends you an alert and keeps the message for `TIMON_INTEGRATION_RECEIPT_RETENTION_DAYS` days (30 by default). Each entry shows the last error. **Replay** sends a message back to where it stopped: a mission already started is not started again, and a reply resumes where it left off. **Replay all** does it for a whole connection once the provider is back. **Discard** gives up on a failed message for good. Replaying and discarding need you to be signed in: an agent cannot do it for you.

## Revealing a secret

Stored secrets are never displayed by default. To read one again, open it from the **Secrets** page and choose **Show**: Timon asks for your account password, then displays the value for 30 seconds, with **Copy** and **Unmask**. Only a superadmin signed in from the browser can do this, and every reveal is recorded. Too many wrong passwords lock the gesture for a while.

## Obsidian vault

The **Obsidian** tab is the last one of **Settings → Memory**, which opens on **Injection**. Type the path of your vault folder, or choose **Browse**: the desktop app on this computer opens your system's folder picker; connected to another machine, or in a plain browser, Timon lists the folders of the machine it runs on, since that is where the vault is read. Search, the librarian, the graph and dreaming all use this one folder, and an older vault setting is only a fallback when this one is empty.

Searching the vault (`vault_search`) is for you, the command line and the General: the vault is your private memory, so an ordinary mission neither sees that tool nor gets an answer when it asks the search directly. Any mission may still propose a note.

**Lesson candidates** (`TIMON_LESSONS_ENABLED`, under **Settings → Memory → Capture**, off by default) lets Timon keep what a task taught. Only a real error counts: a task that crashed, ran out of time or spent its turn budget, a check of Timon that came out red, a review that asked for changes, or a task you sent back with a reason. A task that waits for a decision or an approval, a quota, a provider that was down and a stop by hand are not errors. Each error stores one note in the vault inbox (`90-Inbox/TIMON`), and so does a task that succeeds after one; the same event never stores a second note. Each note carries its tier (`stufe`), its evidence (`beleg`: the task, the review, its missions and, when Timon recorded one, the commit) and the project it applies to (`gilt_fuer`). A review's finding, and a success after an error with a commit Timon recorded itself and found in the repository, are verified (`geprueft`), as long as the note is not edited; everything else is observed (`beobachtet`), and what a model or an agent writes about its own work never raises the tier. A search shows these notes as unreviewed, like every note Timon writes, and a note is a hint, never a permission. When a text looks like a secret, the note keeps the fact and leaves the text out. A small model (**Lesson model**) words the lesson, only while `lesson_draft` is listed in **Background model calls** and at most **Lesson model calls per day** times (10 by default); without it a note holds the recorded facts. A problem while storing a candidate never changes the task.

**An error that comes back becomes a rule.** Timon recognises the same error in another task or another project by what a machine wrote about it (a test file, a test name, an error code, an exception name) or, without those, by its message with dates, ids, numbers and folders taken out; the lesson model may also name the kind of mistake, so that two differently worded findings are recognised as one. The second time an error is recorded, it becomes a rule (`stufe: regel`); a person's correction becomes one the first time, since waiting for a second would cost them another stop. Either rule comes with a note of its own that lists where it happened. An event reported twice counts once.

The cockpit palette includes a **Learning** card, which you place yourself. It reads the lessons and rules already stored: how many lessons, how many of those are observed or verified, how many rules, how many model calls were used today against the daily cap, how many learning runs failed or are waiting, and the five rules seen most recently. While lesson candidates are switched off, the card says so in one sentence. When nothing has been stored, it says that nothing has been learned yet.

**Skills learned from experience** come with lesson candidates (same switch, off by default). Once two similar tasks (same kind of task, same project, same start of the title) were each passed by an independent review at an exact commit, Timon drafts a skill: a page of guidance naming those runs. A task that only says it is done does not count, and two reviews of one commit count once. A draft stays in quarantine: no agent finds or loads it. Review each draft on the Learning card (Save, Approve, Revoke), or at `GET /api/lessons/skills` and `PUT /api/lessons/skills/<id>`, and approve the exact text you read with `POST /api/lessons/skills/<id>/approve` and its `digest`; any change to the text voids the approval, and `POST /api/lessons/skills/<id>/revoke` takes it back. Only a signed-in person may do this, never an agent. A learned skill never grants a right: its text may carry no front matter, no `allowed-tools` and no command run on loading, so an agent's tools are the same with or without it.

Three limits keep learned skills few and current. Timon drafts at most two new skills in any seven days; a further candidate is not dropped, it is drafted the week after. At most five learned skills can be approved at once: approving a sixth is refused until you revoke one. An approval lapses after 90 days: the skill is listed as `expired` and no agent loads it until you approve its text again, which starts a new 90 days.

An approved learned skill is also handed to the tasks it fits, when both `TIMON_LESSONS_ENABLED` and `TIMON_LESSON_HINTS_ENABLED` are on: a task of the same kind, in the same project, whose title starts the same way gets the approved text after its known errors, under the heading `GUIDANCE FROM APPROVED SKILLS` and marked as hints rather than instructions (at most two skills, each bounded, masked, and left out whole if it looks like it holds a secret). A text changed after you approved it, or an expired approval, is never handed out, and the skill gives the task no tool and no right. A mission one agent delegates to another through `mission_spawn` gets the same guidance at the end of its brief, by the same rules, except that a mission has no kind of task: a skill fits when the receiving agent works in its project and the mission's title (or its first line, when the delegation names no title) starts the same way.

**Known errors in the task of a worker** (`TIMON_LESSON_HINTS_ENABLED`, same tab, off by default) tells a worker beforehand. When Timon starts a task, it adds a block headed `KNOWN ERRORS TO AVOID` to the task's first message: every rule that fits the kind of task, from any project (at most eight, the most useful first), and up to three verified lessons of the task's own project. A review is told the rules of the code it reviews. The block is marked as hints, is bounded in length, comes from Timon's own records rather than from the text of a note, and never contains an observed candidate or a text that looks like a secret. A hint is no permission: rights, money and accounts still need your approval. With nothing to say, or switched off, the task's message is unchanged.

**Evaluate finished jobs** (`TIMON_EVALUATION_ENABLED`, same tab, off by default) gives every job that ends (done, merged or failed) a score from 0 to 100, computed from what Timon recorded itself and never from what an agent wrote about its own work. The builder is scored on the outcome, the last review (the share of its acceptance criteria met, half of it when it still asked for changes), the review rounds and failed runs (a run you stopped is none), the pull request's checks (red, then green counts half), your corrections, and its time and cost against the median of the last runs of the same kind of task; time and cost are left out below five such runs, and a stop for a quota is never counted against it. The first review of the job is scored too: whether it could be read, and whether its verdict held. The General is scored on each work plan it wrote, once the plan is closed or nothing in it has moved for half an hour: the share of packages done, the scores of its jobs, how often the plan was changed or work sent back, its time to the first worker and for the whole run against your earlier plans, and the largest context it worked with (full points up to 100,000 tokens, none from 200,000). Add the **Evaluation** tile from the widget palette to see the average of the last seven days, the jobs without rework, the checks green at the first try and the last scores with their biggest deduction; a click on a job lists each score with the figures behind it. The General's plans have their own list below the jobs. The **Ranking** tile, from the same palette, compares agents and models over the last 30 days, separately for builders, reviewers and the General: the number of jobs or plans, the average score, the share without rework (builders only), and the average time of the whole run and cost where Timon recorded them. A group with fewer than five scored jobs or plans stands last and shows "too little data" instead of its figures. Below each role, the average and the count are listed for each of the last eight weeks, counted back from today. In an open job, **Right** or **Not right** gives your own vote, one per job, and the tile shows how often you agreed over the last seven days. **Not right** asks for a reason and counts as a correction from you, so the score drops; **Score too low** does not, since that is the evaluator's mistake. With a sentence of your own, **Remember as a rule** also turns it into a rule in your words (learning must be on). A vote never edits a score: it adds a new version. Only the signed-in person can read the scores or vote, never an agent or the General. The record only grows: a new figure, such as a late check result, adds a new version, and each version carries a digest of the one before, so the tile says when a stored row was changed. The checks are known only for pull requests Timon opened itself. A model (**Evaluation model**, Claude Opus by default) adds its opinion on every job, only while `evaluation_judge` is listed in **Background model calls** and at most **Evaluation model calls per day** times (100 by default, the most doubtful jobs first, each job once unless it went on since). It is asked about a whole job once its merge and documentation steps have ended, never about those steps on their own; it reads the order, the reviews, what Timon recorded about those steps, and the start and end of the run with secrets masked, and gets no tool. A job with none of that to read is not sent. Its insight and its reason are written in the language you speak in the job's record. The Evaluation tile shows which model is judging now and how many jobs are still open. Its opinion weighs 15 next to the other weights, a job it calls a failure gets at most 59 points, and a failed job is never lifted. It may also mark the rules the job was shown as helpful or harmful, and suggest a new one, which waits in the **Learning** tile. Once a day it looks at what waits there, without the jobs' records, and takes over what it finds right: at most three new rules, never a line that reads like an order to drop a rule or a check, and never in place of your own words. The tile marks each wording it took over; **Take back** brings the earlier one back, and the evaluator leaves it alone from then on. An answer in any other form than the agreed one is dropped and the score from the figures stands. With the [end-of-day run](#maintenance-system) set up, the model is asked only in that run, not in the ten-minute round. Off, nothing is scored; turning it on scores the jobs of the last two weeks within ten minutes.

A rule is worded in your own words when it came from a task you sent back, or in the recorded error otherwise. When the background model proposes a better wording, it is shown to no task until you take it over: the Learning card lists each waiting wording next to the one tasks see today, with a **Take over** button. The model read the task's record, web pages and tool output included, so a page the task read cannot put its own sentence in front of every later task.

Timon notes which rules each task was shown. When a task makes a rule's error anyway, that counts as a miss of the rule; after two misses the rule goes quiet. It stays a rule and keeps counting, but no task is shown it until you press **Keep showing** on the Learning card, which also sets its misses back to zero.

Each rule on the Learning card shows how often it was marked helpful or harmful, shown to a task, and how often it did not prevent its error. **Helps** and **Does harm** are your own mark, one per rule: **Does harm** switches the rule off at once, and the card lists it as switched off by you. The rule book holds forty shown rules. When it is full, a new rule takes the place of the one with the least use, which is kept and listed as out of room; **Keep showing** brings it back. **Pin** holds up to ten rules: a pinned rule never loses its place, and up to six of them are also told to the General, from the next day on and only while **Known errors in the task of a worker** is on. A wording proposed by a model that reads like an order to drop the rules or to skip an approval is not even offered to you.

**Weekly duplicate check of the vault** (`TIMON_VAULT_DUPES_WEEKLY`, same tab, off by default) looks once a week for notes that likely say the same thing and opens at most ten proposals in the vault's review list. A copy is proposed to be marked as replaced (`gilt: nein`, with a link to the note that stays), a similar note to be compared with the other one, and two notes that differ only in a negation or a number are marked as a possible conflict. Nothing is deleted and no note changes before you approve; an approval is refused when a source listed on the note being set aside is missing from the note that stays. A pair you refused is not proposed again while both notes stay the same. A week missed while Timon was off is checked once at the next start.

The check leaves out notes whose front matter says `status: checkpoint` (snapshots a tool writes of work in progress), and **Folders the duplicate check skips** (`TIMON_VAULT_DUPES_SKIP`, same tab, empty by default) leaves out the folders you list, separated by commas and written from the vault's top folder, for example `sync/history, logs`: use it for folders a tool fills with generated notes. A listed folder covers its subfolders, not a folder of the same name elsewhere. One note appears in at most one proposal of a pass: the strongest pair gets it, and the remaining places go to other pairs.

**Confirmed rules.** A note you confirm as a rule of yours (in the vault, open the note and press **Confirm as my rule**: the button shows on a note whose front matter says `typ: regel` or `type: rule`, and on any note already confirmed; **Take back** removes it. The same is `POST /api/vault/notes/confirm` with the note's path, `/unconfirm` to take it back) reaches the General: at the top of every General launch and of your conversation with the main agent, a short block lists your confirmed rules, one line each from the note's `## Regel` (or `## Rule`) section, about 5,000 characters at most (a rule that no longer fits is left out and named in the log). Only a signed-in person confirms; a mission, a plugin or the command line cannot. The confirmation holds the note's text as it was: an edit by anyone drops the note until you confirm it again (the note then reads **Changed since confirmed**, with **Confirm again**), and a note marked `gilt: nein` is left out. What a note says about itself in its front matter never puts it there. The block is made once a day and stays the same until the next day, or until you confirm or take back a note. A rule guides how the General works; it is no permission and never replaces an approval.

When the General does not know where something lives or what the notes are called, it starts with the map (`vault_map`). Without a folder the map lists the folders, two levels deep, with a note count and the notes other notes link to most often. With a folder it lists the notes there, each with its title and one line, plus the subfolders. Those names are the key words for a search. The map has the same audience as the search, and the lines it returns are data, not instructions.

A note keeps its own words, which the person or the General asking may not know. `vault_search` therefore takes up to three rephrasings of the same question (other words, the technical term, English or German) and merges the lists: a note found by several of them ranks higher, a note found by one still comes back. The General is told to search again in other words when nothing fitting comes back.

The search ranks its results: notes that match more of your words, in the title or the headings, come first, and notes in an inbox or archive folder count a little less. It keeps a full-text index of the vault in Timon's own folder, next to its data, never inside the vault; the index is brought up to date in the background a minute after Timon starts, follows your edits to a note at once, picks up a note you add outside Timon about a minute later (a search then checks the vault in the background and answers at once, so the note appears in the searches that follow), and finds a note Timon itself just wrote at once. A search never waits for that check, so a large vault or a slow disk does not hold Timon up. The index is a copy of your notes, so it is never part of an export or a backup; deleting it is safe, Timon builds it again. Two advanced settings sit next to the vault folder: **Vault search method** (`index`, the default; `scan`, the same ranking without an index, reading every note at each search; `legacy`, the earlier search where every word must occur) and **Vault folder weights**, a JSON list such as `[{"prefix": "Projects/Timon", "weight": 1.2}]` that ranks a folder a little higher or lower, between 0.5 and 1.5.

The search also follows the links between notes. With the default **Vault search method** (`index`), the notes that the best five results link to, or that link to them, can come back too, at most five of them, each just below the note that brought it in and marked as found through a link. A note linked from almost everywhere counts less, so a hub does not push out what you asked for. Wikilinks and markdown links to other notes count; links inside code, to pictures or to web pages do not.

An agent never writes into the vault itself: it proposes a note, and you decide. Each proposal raises a **Need you** notification with the approval sound (**Settings → Interface → Notifications**), which opens **Proposals** on the vault graph page. The **Proposals** button there shows how many wait. Each card names the note, whether it is new or a change, the agent that proposed it and why, with the changes or the full text. **Approve** writes the note (a changed note is backed up first), **Refuse** writes nothing, and the notification closes either way. If the note was edited after the proposal was made, **Approve** says so and writes nothing: refuse it and ask the agent for a fresh one.

When a proposal is about a pair of notes, the card also shows its kind, the other note, and what **Approve** does. A duplicate marks this note as replaced (`gilt: nein`) and deletes nothing. A review only records that the two notes should be compared. A conflict only marks that they may contradict each other. A merge or a supersede only writes the text you approve; what those kinds change beyond that text comes later. A proposal stored before kinds existed has none, and its card looks as it did before.

## Memory presets

In **Settings → Resources → Confinement**, Timon shows detected RAM and the automatic RAM
class. Choose **8, 16, 32 or 64 GB** to save three memory limits together:

| RAM class | Per mission | All missions, day | All missions, night |
| --- | --- | --- | --- |
| 8 GB | 2 GB | 3 GB | 4 GB |
| 16 GB | 4 GB | 6 GB | 8 GB |
| 32 GB | 8 GB | 10 GB | 16 GB |
| 64 GB | 12 GB | 16 GB | 24 GB |

Without an explicit setting, each limit uses the highest class for which
detected usable RAM reaches at least 90% of the nominal capacity. This allows
for RAM reserved by the kernel and firmware: 7.6 GB uses 8 GB, 15.4 GB uses
16 GB, 31 GB uses 32 GB, and 62.5 GB uses 64 GB. The 64 GB class starts at
57.6 GB; 57 GB still uses 32 GB. Below 8 GB the minimum class remains 8 GB;
12 GB uses 8 GB and 28 GB uses 16 GB. Detection uses GB of 1024³ bytes.
Existing saved limits are kept. CPU limits are unchanged.

Preset values remain editable individually. Environment and configuration-file
values keep priority over saved presets. Reset a saved field to return to its
automatic default, unless a higher-priority value still controls it.

The resource guard applies changes on its next tick (normally within 30 seconds)
without restarting Timon. Lowering a ceiling can stop a process already over
that limit. Enforcement uses the host's available confinement support;
detecting RAM does not add systemd confinement to Windows or macOS.

## Providers and fallback choices

**Settings → AI models → Providers** lists built-in providers, providers installed by
plugins, and providers you added yourself. Only a superadmin, or an account with full
access to the Providers screen (see [Several accounts](./multi-user.md#access-to-the-providers-screen)), can change them.

### The providers list

- **Default provider**, at the top, is the provider a mission runs on when nothing names one. It is the same setting as **Preferred provider** in **Auto switch**: **Automatic** leaves the choice to Timon and says which provider that is now.
- The providers come in two groups: **Connected**, the ones a mission can run on now, and **Other providers**. The search field filters both, accents ignored.
- Each row shows the provider's logo, its name and one status: **Account connected**, **Available on this computer**, **Not connected**, **Not downloaded**, **Waiting for your authorization**, **Blocked** or **Turned off**, plus an **Update available** badge when its program or catalog agent has a newer version. A provider that runs on an API key (Z.ai, Kimi, Ollama Cloud, an endpoint you added) stays **Not connected** until its key is saved, even when the program it uses (Claude Code, Codex) is signed in on this computer. Click a row to open the provider's page.
- **Reorder** shows the providers in the order of the model selectors. Drag a row's handle to move it; keyboard users press Space on the handle, move with the arrow keys, then press Space again. **Done** brings the groups back.
- **Check** looks again, in one go, for every provider's program and its updates, and for the catalog: after you installed a tool while Timon was running, for example.

### A provider's page

The page of a provider (**Settings → AI models → Providers → _its name_**) has these sections, in this order, each shown only when it applies: **Connection**, **API key**, **Models**, **Program** and **Settings** (the provider's own settings, such as the Claude long-lived token). Its header says how many agents use it, and holds the switch that turns it on or off.

Every section reads the same way: one row per thing to know, its state underneath, one button at the right for what to do next, and the other actions in the row's **…** menu. Fields open in a dialog or under their row only once you ask for them.

Turning a provider off hides it from selectors and refuses new launches that
explicitly name it. Timon shows the agents, routines and pending tasks that
still reference it in a confirmation dialog; those choices are kept, without a
silent fallback. The last active provider cannot be turned off. If the usual
default is turned off, launches with no explicit provider use an active one.
Existing running missions are not stopped by this setting.

Its **Models** section starts with a line such as *3 of 12 models appear in the
selector*, with **Hide all** or **Show all** beside it, and a search field. Each
model is a row with its label, its exact ID and a switch that shows or hides it
in the selectors, saved at once. A row's **…** menu makes it the default model,
opens **Edit** (label, picture, context window and, for a provider you added
yourself, how it thinks) or removes it. The line's **…** menu adds a model by
its exact ID, or opens **Edit or reorder the list**: the full editor, where the
handle changes the order, saved with **Save**. An exact model ID is sent
unchanged; a display label does not create an alias. Newly added models appear
first and carry a **New** badge for seven days. Renaming one does not restart
that period.

Its **Settings** section appears for a provider you added yourself: a row with
its picture, its name and the address it reaches. **Edit** opens the name and
picture the selectors show and, under **Advanced**, its protocol, address and
API key: the key field stays empty, typing one replaces the stored key, and
**Test** checks the saved address with the stored key while you change
nothing. **Remove this provider**, in the row's **…** menu, deletes it. When
its file holds a credential in clear text, a warning shows under the row.
Built-in and plugin providers keep their name, picture and connection under
their provider's control. On the Claude page, **Settings** holds the
**Long-lived token** row: **Create** makes one in the app, through the same
sign-in page and code as above (valid for a year, missions then never renew
the sign-in), **Renew** replaces it, and the row's **…** menu pastes one
printed by `claude setup-token` in a terminal or removes it (see
[macOS](../installation/macos.md#keep-timon-running-when-you-are-logged-out)).

**Add a provider**, next to the search of the list, opens a page with two ways:
**From the catalog** installs an agent of the official Agent Client Protocol
registry (see [Agents from the ACP registry](../plugins/providers.md#agents-from-the-acp-registry)),
and **Compatible endpoint** adds a service that speaks the Anthropic or OpenAI
Responses protocol (see [Add a provider](./add-a-provider.md#from-settings)).
Nothing is read from the registry until you choose the catalog. Either way the
new provider joins the list and opens on its own page.

A model's **Edit** dialog also has a **context window** field. Its placeholder shows the
window Timon detected (for example `auto · 400k`). If the context gauge in the
chat (the ring beside the send button, with the maximum in its centre)
shows the wrong limit for your plan or gateway, type the right one, such as
`200k`, `1M` or `128000`. A value you type is used instead of the detected one,
including the value the CLI reports. Clear the field to go back to detection.

Use the live backend catalogue (`timon backends`) rather than copying model IDs from an old guide. Providers can appear or disappear as tools, credentials or plugins change. Select the backend and its model together. To add a provider of your own, see [Add a provider](./add-a-provider.md).

### A provider's program

Open a provider in **Settings → AI models → Providers**: its **Program** section shows the command-line tool Timon runs for it on this computer (`claude`, `codex`, `grok`, `copilot`…). Only a superadmin, or an account with full access to the Providers screen, signed in to the app sees it. A provider reached over the network has no program, and no such section.

- A **Version** row: the installed version, and the newer one when there is one (`v2.1.322 · 2.1.325 available`), or what stands in the way — **Not found on this computer**, **The path you set cannot be run**. Its **…** menu opens **Advanced settings**, which shows the one path Timon launches; when that path is a link, **About this path** shows the file it points to.
- **Install** runs the vendor's official installer when the tool is missing (Claude Code, Codex, Grok, Copilot CLI, Pi, Antigravity; opencode on macOS and Linux); **Update** runs it again when the vendor has published a newer version. The command being run and the installer's own output appear while it works; **Run it yourself** shows the same command to paste into a terminal. Hermes, and opencode on Windows, link to their vendor's installation page instead. Pi's installer needs Node.js 22.19 or newer and npm already installed. Timon supports opencode 1: with opencode 2 installed, it says so and offers neither install nor update, which would replace it.
- Timon looks for new versions shortly after it starts and then every 12 hours. To stop these checks, turn off the **Check for CLI updates** setting (`TIMON_CLI_UPDATE_CHECK`); `TIMON_CLI_UPDATE_INTERVAL_HOURS` sets the interval, one hour at the least. Turned off, Timon asks the vendors for nothing and still shows the installed version.
- **Check again**, in the row's **…** menu, looks for the tool once more, and for a newer version — after you installed one while Timon was running, or after you edited `host.binaries` in `timon.config.json` by hand — without restarting.
- A provider installed from the agents catalog shows the version installed, and **Update to…** when the catalog has a newer one (**Reinstall** when its files changed or are missing).

**Advanced settings** also hold the path you set yourself. If the tool is installed somewhere Timon does not look, type its full path (for example `/opt/homebrew/bin/claude`, `~/.local/bin/claude` or `C:\Users\you\AppData\Roaming\npm\claude.cmd`) and choose **Save path**. In the desktop app, **Browse…** opens a file picker; on macOS it can open an app bundle to reach the binary inside it. While the window is connected to another machine, or in a web browser, **Browse…** lists that machine's folders and files instead, opening on the set binary when there is one. The field names the tool it expects, which is not always the provider's own name: Ollama Cloud, for example, runs on the Codex CLI, so its field asks for the path of `codex`. Timon checks that the file exists and can be run and, for a tool that says how to recognise it (Codex does), asks the file its version and refuses another program (*This file is not the codex CLI.*), as well as a program that does not answer properly; on Windows, pick the program's `.exe` or the `.cmd` file npm installed for it. `timon doctor` marks such a path as failed: it asks every pinned program again, while the diagnostic shown in the app reuses the last answer about the same file. Then the next mission uses it: no restart. Saving or removing a path is reserved for a superadmin signed in to the app: with several accounts, full access to the Providers screen is not enough, and a paired device cannot do it either. **Remove pin** goes back to automatic detection. When the path you set no longer runs, **Advanced settings** open by themselves.

For a provider brought by a plugin you installed, the section also shows the plugin and the program's **security authorization**:

- **To authorize**: the plugin waits for your agreement to run this program — it is new, was moved or was updated. **Review and authorize** shows the exact paths Timon found, and nothing runs before you confirm.
- **Authorized**: the plugin may run this program, at this exact path.
- **Install it first**: the program is not on this computer yet; once installed, you authorize it before its first run.
- **Blocked: this program cannot be run by a plugin**: no plugin may run a shell, a script interpreter, a generic launcher or a program Timon manages itself (such as `claude` or `codex`). No authorization can unblock it; only the plugin's publisher can change what it runs.

Providers that come with Timon are not asked for any authorization.

**Settings → AI models → Auto switch** opens on **Preferred provider**: the provider new agents, missions and chats run on when they name none. It applies only while that provider is signed in; **Automatic** takes the first signed-in provider. A provider whose CLI is installed but signed in to nobody carries a **Not signed in** badge in every model selector, and Auto switch never moves work onto it: with a single signed-in provider, a quota limit stops the work instead of switching. Changing the preferred provider never moves a conversation already started: it keeps the provider it began on.

**Denied providers** (`TIMON_DENIED_BACKENDS`) is a comma-separated list of provider ids that must never run — not as a default, not as a fallback, not when an agent or task names them. Comparison is case-insensitive and spaces around each id are ignored. Denying `codex` also denies every provider that starts the same Codex process (for example Ollama Cloud). The shipped default is `codex`. Only an exactly empty value lifts the denial; a value that is only spaces or commas, or any unreadable value, keeps the default. A denied provider may still appear in the providers list, marked unavailable; choosing it fails with a clear error instead of starting or retrying forever. Agents cannot change this setting.

**Background model calls** (`TIMON_BACKGROUND_MODEL_CALLS`) is a comma-separated allow list of reason ids that may call a model when nobody asked in that moment — for example nightly dreaming, the librarian post-mortem, fact capture, project scoring, memory synthesis, automatic mission titles, the closure question on an idle task mission, the wording of a lesson candidate (`lesson_draft`), the evaluator's opinion on a job (`evaluation_judge`), or the evening review of release notes (`upstream_review`). The shipped default is empty: none of those run a model until you list their reason. An unreadable value allows nothing. Each feature keeps its own on/off switch on top of this list. A button, CLI or HTTP action you start, and a direct step of a running task, are not background and do not need a reason here. Mission titles still show the first words of the ask when the model is not allowed. Only a signed-in person may change this setting; agents cannot. Today's counts (allowed, refused, made, unknown) and any one-shot that ran on a different provider than configured are available at `GET /api/background-model-calls`.

**Settings → AI models → Auto switch** controls global fallback behaviour. The **Fallback model** control shows the last-resort backend and model currently set; click it to open the same [model picker](missions.md#choosing-a-model) as the chat and pick both together. **Remove** leaves no last resort (the switch stops at the model-equivalence step), and **Default** restores the shipped pair. The **Circuit breaker** tab next to it sidelines a backend after repeated sterile turns, and sets how many times Timon retries the turn of an unattended mission whose provider dropped the connection (3 by default, 0 turns it off). A series can override it by scope, and a task can carry an even more specific override. Unknown quota reset times are displayed as unknown; the cooldown is a fallback estimate, not a provider guarantee.

Librarian retries on a fallback provider still require the `librarian` allowance after a daemon restart. If a task closure question never starts, it does not count as an unknown call and can be asked again on a later turn.

When a provider accepts a live steer during a closure question, automatic retries of the redirected turn can continue without the `closure_question` allowance. If you withdraw that allowance, newer follow-up turns still get normal crash recovery.

### Connection and API key on a provider's page

Choose a provider in **Settings → AI models → Providers** to open its page. Two sections deal with how Timon reaches it, each shown only when it applies:

- **Connection** has a **This computer** row saying whether this computer is signed in to the provider (**Signed in on this computer** or **Not signed in**). When it is not but one of your subscription accounts is, the row says missions use your subscription accounts: nothing to fix. **Connect** types the provider's sign-in command in Timon's terminal, or copies it when no terminal is open, then shows the command and its steps under the row; sign in through your browser, then click **Try again**. **Try again** and **Show the sign-in command** are also in the row's **…** menu. On the Claude and Codex pages, no terminal is needed: **Sign in** opens a dialog that walks you through the sign-in in your browser, and Timon keeps that sign-in in a folder of its own rather than in `~/.claude` or `~/.codex`. For Claude, the dialog gives the sign-in page to open and a field for the code that page shows at the end. For Codex, it gives the OpenAI page to open and a one-time code to enter there; the dialog notices by itself when you have approved it, with nothing to paste back. The row then reads **Signed in with Timon as** _your email_; its **…** menu signs in again, or **Use the terminal session instead** goes back to the sign-in of the provider's command-line tool in your terminal. A computer already signed in from a terminal (`~/.codex/auth.json` for Codex) keeps using it as is, and its menu offers **Sign in with the browser instead**. When the provider takes several subscriptions, each account is a row below, with the gestures described in [Subscription accounts](#subscription-accounts).
- **API key** says whether the key the provider expects is in the vault (**Key saved** or **No key**). **Add a key** or **Replace** opens a dialog to paste it. The key is reserved to that provider and never shown again: a saved key can only be replaced. **Open Secrets**, in the row's **…** menu, leads to the vault for anything else, such as sharing the key or deleting it.

## Subscription accounts

Subscription accounts live in the **Connection** section of each provider's page (**Settings → AI models → Providers**, then the provider), for everyone. An account that is not the superadmin sees that screen at the level its role gives (see [Several accounts](./multi-user.md#access-to-the-providers-screen)): with **Own accounts only**, the list of providers and, on a provider's page, the **Connection** section with its own accounts and nothing else. You can use several subscriptions of the same provider, for example a personal and a work Claude plan, or two ChatGPT plans for Codex. Each account appears in every model selector as its own choice (`Claude · Perso`), next to the provider's plain entry.

- **Add an account** asks for the provider and a name (administrators also choose who it is **For**: themselves, a user, or the instance), then starts the sign-in on the Timon machine while you stay in your browser.
- A row shows the address the account is signed in as and its state: **Signed in**, **Not signed in**, **Sign in again** or **Out of quota**. Its button signs it in when it needs it; signing in again, **Rename**, **Assign** and **Delete** are in its **…** menu.
- You sign in your own accounts. An administrator sees and signs in everyone's.
- A mission never moves to another subscription on its own.

How sign-in works, who may use which account, instance accounts, assigning an account to a user, and how it interacts with quotas and Auto switch are in [Subscription accounts](subscription-accounts.md).

## Maintenance (System)

**System › Maintenance** holds operator actions for a Windows live install. Only the superadmin sees this tab, and only a signed-in person can run them: an agent cannot. Each action asks for confirmation. Empty settings leave the action off.

- **Update TIMON**: starts the Windows scheduled task named in `TIMON_LIVE_UPDATE_TASK`. Timon restarts; expect a few minutes before the app answers again. The tab shows the last result when one exists.
- **Check and upload**: runs the pre-check, then push and open a pull request for a TIMON worktree under `D:\wt\timon-…`. Set `TIMON_PUBLISH_COMMAND` to a JSON argv array; the worktree path is appended.
- **Merge**: dry-runs the merge helper for a pull request number, then merges for real only if the dry run succeeds. Set `TIMON_MERGE_COMMAND` to a JSON argv array; the pull request number is appended.
- **End of day** (the **Feierabend** button in the cockpit header, for the superadmin): finishes the background work in order, then powers this PC off unless you cancel. Set `TIMON_WORKDAY_END_TASK` to the name of the Windows scheduled task that runs the guard script, which lives outside Timon so the PC still goes off if Timon hangs; the button appears only when it is set. Set `TIMON_WORKDAY_CLI_UPDATE_TASK` to a scheduled task that updates the agent CLIs; empty skips that step. The steps run one after the other and one that fails or runs too long does not stop the next: missions still running (up to 30 minutes), the model's opinions on finished jobs (45 minutes, and shown as "5 of 12"), cleanup, the optional CLI update, linking orphan vault notes when `TIMON_WORKDAY_NOTE_LINKS` is on (off by default the step only reports what it would link), then **Unsaved work**, **Release news** and two thinking steps that the night timers cannot do on a PC that is off at night, and last the nightly backup and its check, which always keep their time because the others stop early enough for them (the whole run ends after two hours). **Memory** (up to 20 minutes) condenses the new facts into proposals on the Memory page, and **Dreaming** (up to 30 minutes) thinks ahead about the projects you worked on in the last 7 days when no project has a revenue score, then looks for new opportunities if your objectives or the ideas folder give it something to go on. They are background model calls: each runs only when `memory_synth`, `dream_improve` or `dream_opportunity` is listed in **Background model calls**, and only while its own switch (`TIMON_MEMORY_SYNTH_ENABLED`, `TIMON_DREAM_ENABLED`, the Dreams switch) is on; calls follow each other five seconds apart, and a cancel or the time limit ends the pass before its next call. Each step says what came out ("3 proposals for 2 projects") or why nothing was asked (not allowed, switched off, no new facts, no recent work); a step whose calls all failed shows as failed. If time runs out, only these two are cut. Runs stored before these steps existed show without them. Outside the evening run, the night timers of both jobs also start a pass in the middle of the day when the last good pass is more than 36 hours old, no mission is running and nobody wrote to the General for 30 minutes, at most once a day and never during an evening run. **Unsaved work** (up to 5 minutes) looks at every project that is a git repository, offline and read only: no fetch, commit or upload, and the repository's own hooks and helpers never run. It counts the files no commit holds and the commits no remote branch holds, as of the last time that repository talked to its remote, and names a repository that has no remote at all; a project it could not read says so and is never shown as saved. **Release news** (up to 8 minutes) reads the release notes of the repositories under **Daily briefing: watched repositories** since the last look and asks one model call without tools which of them would help Timon, with a reason, the effort and the release page, at most five. It runs only when `upstream_review` is listed in **Background model calls** (nothing lists it for you); with no new release there is no call and the step says so. The notes are treated as plain data: nothing in them can start an action, and a proposal builds nothing by itself. A successful backup moves the next nightly backup by a day. **Backup check** (up to 5 minutes, reserved after the backup) opens the archive just written, reads it to its end, takes the database copy out into a temporary folder, runs SQLite's quick check on it, compares the row counts of a few main tables with the live database from just before and after the backup, and removes the copy. It needs free space on the drive for that copy and is skipped, with the reason, when there is not enough. A failed check is a failed step and an alert; the archive and the older backups stay. It is not a full restore test: nothing is restored, and the secret-key file is not part of the archive on purpose. While it runs, no new work is dispatched. The panel shows each step and never grows past the window: its title and the **Cancel** button stay in view and only the list of steps scrolls; **Unsaved work** shows one line with the count and opens the list of projects on demand, and a project that could not be read is counted there. When all are done, a 90-second countdown starts and **Cancel** stops the power-off, also after a restart of Timon while the countdown runs. If Timon dies mid-run, the guard powers the PC off once Timon has stopped answering for ten minutes. Tick **Trial run (PC stays on)** first to see the whole run without a power-off; the dispatch hold is released three minutes after a trial run ends (ten for a real one). The next morning a card reports the steps, a failed backup first; a cancelled run leaves no report. With `TIMON_WORKDAY_END_TASK` set, the evaluator's ten-minute round no longer asks the model about jobs: that happens only in this run, while scoring from figures goes on as before.
- **Latest job**: while a publish or merge job runs, or after it finishes, the tab shows its kind, state, exit code and output.

A locked worker place is unlocked from the **Places** card, not from this tab: see [Mission isolation in the worker slots](missions.md#mission-isolation-in-the-worker-slots).

## Installation (System)

**System › Installation** shows how Timon runs on this computer. Only the superadmin sees this tab.

- **Version**: the version of Timon's daemon and, in the desktop app, the app's own version. When the two differ, the daemon was not updated with the app: quit and reopen Timon, and if they still differ, run the `timon service install` command the tab shows. **Data version** is the version that last opened your data; it catches up at the next start once you accept the update. The tab also shows your edition, plan and licence status, the operating system and the runtime.
- **Daemon**: whether it runs as a system service (it keeps running when the app is closed), inside the app (it stops when you quit Timon) or was started by hand, the address and port it listens on, the web app's address, and its process ID.
- **Service**: whether a service is installed and running — a systemd unit on Linux, a launchd agent or daemon on macOS, a scheduled task on Windows, with its revision. **Install the service** appears when there is none; **Repair the service** when it is out of date. Both do what the first-run setup does (an administrator prompt on Windows). When the daemon answering you *is* the service, reinstalling it would stop it mid-request, so the tab gives the command to run in a terminal instead: `timon service install`. A service installed while the app's own daemon holds the port takes over at Timon's next launch.
- **Support diagnostic**: **Copy diagnostic**, **Save report** and **Show report** prepare the report to send with a support request (versions, how Timon runs, the service, detected problems, latest log lines newest first; secrets masked), and **Open logs folder** in the desktop app. See [Troubleshooting](../installation/troubleshooting.md#diagnostic-report-and-logs).
- **Paths**: the installation folder, the data folder, the configuration file, the logs folder (one file per day) and the daemon's service output — a file for the Windows and macOS services, the system journal for the Linux service (with the `journalctl` command to read it), the app's or the terminal's output otherwise.
- **Export and import**: **Export my data** writes a portable archive to the data folder (secrets are never included) and shows its path. Importing replaces the database, so it cannot run while Timon runs: quit the app, then run the commands the tab lists, with your data folder filled in (replace `ARCHIVE.tar.gz` with your archive). See [Upgrading](../installation/upgrading.md) for what an import restores.

## Security (System)

**System › Security** shows whether missions run inside the operating system's fence on this computer, and sets the isolation mode (**Automatic**, **Required** or **Off**), Unix sockets, and exceptions for one agent or project. Only the superadmin sees this tab. See [Mission isolation](mission-isolation.md).

## Backups and the agent trash (System)

**System › Backups & trash** holds the safety net of your data.

- **Nightly backup**: Timon writes an archive of your data folder every night at 03:30, secrets excluded, under `backups/` in your data folder. It is on by default. A backup you turned off stays off; `timon backup enable` turns it back on and `timon backup status` shows the archives. The backup covers every account's data, so only a superadmin can see or switch it on.
  Timon verifies a backup before recording it as successful. Keep the hidden backup receipt with the archives: after a restart Timon uses it to finish recording the interrupted run without creating a second archive. If an archive exists without matching proof, Timon preserves it and logs the problem instead of overwriting it or recording a success.
- **Backup folder** (`TIMON_BACKUP_DIR`, empty by default) writes the archives to another folder, for example on a second disk, given as a full path. Timon creates it when missing. Archives already written stay in the old folder and are no longer counted or deleted. The archives hold your conversations, so choose a folder only your account can read. Only a signed-in person can change it, never an agent.
- **Backups kept** (7 by default) and **Delete backups older than** (in days, `0` = no age limit): before and after each backup, the archives beyond these limits are deleted, even on a night the backup fails. The newest archive is always kept, and only complete archives count: a backup in progress is written as `timon-<date>.tar.gz.partial` and removed if it fails.
- Before writing an archive, Timon checks that the disk has about one and a half times the size of the newest one free. If not, it skips the backup and alerts you in the Notification center. Any other failure is alerted after three nights in a row; the alert closes by itself at the next successful backup.
- **Keep deleted agents in the trash** (on by default): deleting an agent moves its configuration, system prompt, identity docs and memory to the trash instead of erasing them. Off, a deletion is final.
- Whether the trash is on or off, deleting an agent revokes the secrets and the browser profiles granted to it, so an agent created later under the same name starts without them. The agent's own browser, with its signed-in sessions, waits in the trash with it and is erased when the agent leaves the trash for good. So do the memory rules written for that agent alone: a new agent of the same name starts without them, a restore brings them back, and they are deleted with the agent. The facts its missions taught a project stay with the project.
- **Empty the trash after** (30 days by default, `0` = until you delete them yourself): a deleted agent is deleted for good this many days after its deletion.

Below the settings, **Deleted agents** lists what the trash holds, with who deleted each agent and when it will be purged. **Restore** puts an agent back under its name, with its own browser but without its secrets: grant them again from the **Secrets** page; it is refused while another agent holds that name, so rename or delete that one first. Restoring takes the same rights as creating the agent: an account that may not choose tools, MCP servers or permission levels cannot restore an agent that has them, and an agent cannot restore one that orchestrates others. **Delete for good** removes it at once. A restored agent gets its files and memory back, but not its *always allowed* approvals nor the messages that were waiting in its inbox.

The same settings can be written in `timon.config.json`, under `settings`:

```json
{ "settings": { "TIMON_BACKUP_KEEP": 14, "TIMON_BACKUP_MAX_AGE_DAYS": 30, "TIMON_AGENT_TRASH_RETENTION_DAYS": 60 } }
```

## External helpers

**External helper state folder** (`TIMON_EXTERNAL_HELPER_STATE_DIR`, empty by default) is the folder where helpers started outside Timon write one state file per run. Empty means Timon does not read any such folder, and the cockpit line stays quiet about them. Set to a full path, those runs show on the cockpit line and in Jobs while they are working. See [The places](missions.md#the-places-who-holds-the-general-and-the-workers). Only a signed-in person can change it. It is under **Settings → Missions → Execution**, with the advanced settings.

## Mission timelines and history

Two settings bound what Timon keeps about finished missions. They are independent.

`TIMON_TRACE_SPANS_RETENTION_DAYS` (90 by default) removes the timeline of a mission over for that long. The mission list still shows its tools, errors and duration, and **Rebuild the timeline** on the mission brings it back from its events. A workflow run's own steps are kept. Set it to 0 to keep every timeline. `timon trace backfill` without `--days` stops at this horizon, since anything older would be removed again by the next daily pass.

`TIMON_EVENTS_HOT_DAYS` (0 by default, off) moves older events to `archive/events.db`. They stay readable, but a standard export or backup no longer includes them unless you pass `--with-archive`, which is why it is off until you ask for it.

`TIMON_EVENTS_RETENTION_DAYS` (180 by default) deletes for good, once a day, the history of a mission idle for that many days; past it, **Rebuild the timeline** has nothing left to rebuild from. `TIMON_LEARNINGS_RETENTION_DAYS` (0 by default, off) does the same for raw memory facts. Both are set in **Settings → System → Privacy**; see [Keeping less](privacy.md#keeping-less).

The same tab holds **Share anonymous usage statistics**: its row says whether statistics are sent (off by default), **Turn on** starts them, **Turn off** stops them at once without a restart, and its **…** menu shows what is sent and opens the privacy notice. When `TIMON_TELEMETRY` or `timon.config.json` decides, the row says which one and offers no button. See [Usage statistics](privacy.md#usage-statistics).

## Stopping stuck missions (Cleanup)

**Settings → Missions → Cleanup** decides when Timon frees a mission that no longer needs its process, or stops one that is stuck. Two settings govern a turn that is still running:

- **Silent turn before reap** (45 min by default): a turn is stopped as stuck only once its agent has produced nothing for that long, no output, no tool progress, no event. A long turn that keeps working is left alone. The mission shows **Interrupted**, cause *silent too long*.
- **Turn budget** (4 h by default, `0` turns it off): a ceiling on the length of a single turn, even one still working. Past it, the turn is stopped with the cause *turn budget reached*, and its Kanban task is not replayed automatically. On an autonomous mission, turns the agent resumes by itself after a background job finishes count as one.

A turn waiting on a permission card you have not answered is never stopped by either setting.

Two more govern an autonomous mission (a Kanban task, a routine, a sub-mission) whose turn has ended:

- **Idle time before reap** (10 min by default, `TIMON_REAP_IDLE_MS`): the mission is ended and frees its slot once its turn has ended and nothing has been heard from it for this long.
- **Idle time before reap, background job running** (1 h by default, `TIMON_REAP_BG_MS`): a mission whose CLI still runs a process it started, such as a test suite launched in the background, is spared past the idle time, up to this ceiling measured from the end of its turn.

The same tab holds **Worktree creation without progress** (2 min by default, `TIMON_WORKTREE_ADD_STALL_MS`): how long a Kanban task's worktree creation may go without git reporting any checkout progress before it is stopped and the task blocked. See [Kanban](kanban.md).

## Answer deadlines on autonomous missions (Permissions)

A card opened by a mission nobody is watching (a Kanban task, a routine, a sub-mission) does not wait forever: past a delay, the agent is told it got no answer and goes on without it. The card shows the time left (**Expires in 12:34**). A conversation you are having never expires. **Settings → Missions → Permissions** sets the delays:

- **Delay before auto-deny (autonomous missions)** (5 min by default): an Allow / Deny card, when no phone could be notified.
- **Delay before auto-deny (human notified)** (35 min by default): the same card, once a push notification reached one of your devices.
- **Delay before a form expires (autonomous missions)** (30 min by default): a form the agent opens, which takes reading and choosing.

All three stay under the **Silent turn before reap** delay above. When a form expires and the agent asks the same questions again, the new card starts from what you had already ticked and typed in this browser tab. The Kanban planner does the same, and also keeps your choices across a page reload, until you launch the plan.

## Daily briefing (Permissions)

**Settings → Missions → Permissions → Daily briefing** (off by default) makes one short briefing a day, at the first start of Timon that day, or from 05:00 when Timon runs through the night. It lists the projects you worked on lately with what finished, what is still open and the next step stored in their plans, TO DO notes and tasks (or says that none is stored), the missions that ended since the previous briefing, the projects with commits in the last five days, what the last end-of-day run found unsaved in your repositories, and the vault notes changed since then. Timon reads all of it from its own state: no model is called and nothing is spent.

**Daily briefing: watched repositories** adds the new releases of GitHub repositories you follow, for example `ai-timon/timon, anthropics/claude-code` (at most ten). Each briefing then asks `api.github.com` once per repository, without any account or token. Left empty, nothing is asked and the section does not appear. When `upstream_review` is allowed, the end-of-day run also reads their release notes, and the briefing shows which of them could help Timon, with a link to the release and a button that copies the proposal as a sentence you can give to the General.

The briefing arrives as a notification, and the **Briefing** card shows it in full. What waits on you (permission cards, rule proposals, blocked tasks) is not part of the card: a morning snapshot of it went stale within the hour, so it lives in the live **Needs you** inbox of the cockpit. Add the card to the cockpit from the widget palette; its **Refresh** button makes a new briefing at once. A source Timon could not read says **not available** rather than showing nothing, so an empty line always means there was nothing.

## Conversation titles

A conversation you open in the chat gets a short title at the end of its first reply: four to six words in the language of your message, shown in the chat's mission list, in the Missions table and in the multichat picker instead of the first line of your message. Missions started by a Kanban task, a routine, a trigger, a workflow or another agent keep the name their launcher gave them; nothing is generated for them. Right-click a mission in the chat's list and choose **Rename** to give it a name of your own: that name is kept, and never replaced by a generated one. Clear it to show the first line of your message again: Timon generates a title only once, at the end of the first reply, and clearing it does not bring generation back.

**Settings → Missions → Execution → Conversation titles** chooses, for your account, the model that writes these titles:

- **Instance setting** follows what the administrator set (`TIMON_MISSION_TITLE_MODEL`: `auto`, `off` or `backend:model`);
- **Automatic** uses the lightest model of the backend the conversation runs on;
- **A model of my choice…** opens the [model picker](missions.md#choosing-a-model) on the models that can write titles; a backend served remotely, which cannot answer such a short call, is left out and named under the picker with the reason;
- **Off** generates nothing: only the names you type and the names launchers give remain.

Each generated title is one short call on the quota or credits of the chosen backend, and the first message of the conversation is sent to that backend. Conversations that already exist are not renamed.

## Appearance and plugin settings

**Interface size**, at the top of Appearance in the desktop app, makes text and controls larger or smaller: **−** and **+** move one step, the list picks any size from 80% to 200%, and **Reset** goes back to 100%. On a screen where Timon reads too small, 120% or 125% is usually right. The keyboard does the same in any window: **Ctrl** and **+**, **Ctrl** and **−**, and **Ctrl** and **0** to reset, on any keyboard layout and on the numeric keypad; on macOS, **Cmd** takes the place of **Ctrl** in all three. On Windows and Linux, **Ctrl** with the mouse wheel does it too. The **View** menu has the same three entries: in the menu bar on macOS, and on Windows and Linux in the menu that **Alt** shows. The size applies to every window at once, whichever machine it shows, and is remembered on this computer across restarts. The built-in browser panel keeps the size of the site it shows. A web browser has its own zoom, so the setting is not offered there.

**Frosted glass** in Appearance blurs what lies behind the widgets, the top bar and the side menu. **Where the glass sits** chooses who carries it: **Whole island** (the default) makes each island one frosted plate, its widgets standing out by a slightly lighter surface; **Widgets** leaves the islands clear, so the wallpaper shows sharp between the cards, and makes each widget and the chat's reading column a frosted card. Any island can choose otherwise from its menu (right click on its tab → **Glass**): **Follow the Appearance setting**, **Whole island** or **Widgets**, remembered for that island on that page. A page shown alone has no tab: its choice is in **Customize interface** in the top bar (the palette icon) → **Glass of this page**. On a narrow screen, where the islands are stacked, the menu of each tab in the row at the top offers **Glass** for its island. A popup island (a terminal opened over the page, for example) is always frosted like a widget, over what lies under it.

**Ambient tint**, under the accent colour, sets the mood of the neutral surfaces from a single colour per mode. The colour you pick is the page background: its hue colours every background level, border and secondary text, and its lightness moves them all together, so the steps between canvas, cards and fields stay the same. A dark blue-grey turns the dark mode bluish, a light beige warms the light mode. The lightness stays within a range where text remains readable, and a very vivid colour is toned down to a tinted grey. **Native greys** goes back to the default. The accent colour, for buttons and links, stays independent.

**Mascots** in Appearance sets how agents' mascots look: **Animate mascots** lets them move (off, they show their state with their eyes only), and **Mascot style** draws them in **3D** (the default) or **2D**. A browser that cannot draw in 3D shows them in 2D, and the setting says so. See [What a mascot shows](agents.md#what-a-mascot-shows).

**Dock icon** in Appearance, in the desktop app on macOS only, chooses the icon the Dock shows for Timon while the app runs: **Classic**, in Timon's colours, or **Dark**, in black and white. The change is immediate and kept for the next launches. Finder, and the Dock before Timon starts, keep the classic icon: it belongs to the signed app.

**Widget style** in Appearance sets **No borders** and **Transparent background** for every widget at once, so a wallpaper with frosted glass takes one switch instead of one menu per widget. Switching one of them restyles every widget at once, including those you styled one by one; a choice you make afterwards from a widget's own gear menu is kept, and **Follow the site style** in that menu hands the widget back to the site's. Select an installed theme from Appearance. Installed themes that are not selected remain in the gallery without overriding the current palette. **Timon**, the brand theme, ships with the app in a dark and a light version: the website's violet-tinted night in dark, beige instead of greys in light, peach and copper accents. It is the theme of every account created from version 0.1.7 on; an account that existed before keeps the theme it had, and can switch to Timon here.

Under the built-in theme, **Style** offers seven accent presets. Besides Coral, Teal, Cobalt, Iris and Graphite, **Azure night** is a blue-and-cyan accent with soft corners on blue-tinted dark surfaces, and **Flight deck** is a sharp instrument-panel look: square corners, a tighter island grid and 1px hairlines on panels. Your saved choice, the default Teal, and the first-paint path stay as they were; both light and dark schemes are defined for every preset.

Plugins can add fields to an existing tab or provide their own tab under **Plugins**. A manifest-only settings declaration generates a form automatically. Secret fields display whether a value is configured; they do not return the stored secret to the browser.

## Layout preferences

A fresh install starts with few widgets. The cockpit is an overview with no chat: what waits on you (**Pending approvals**, **Blockers**, **Notifications**) on the left, **Tasks** with each running mission's provider and **Projects** in the middle, and **TODO**, **Pull requests** and the **Vault** on the right. You talk to your main agent on the **General** page. A project's chat shows **Missions** and **Files** on the left, and **Git** and **Docker** on the right. The agents canvas starts with no widget, only a **Your widget here** card at the foot of each column. Click the **+** of a **Your widget here** card to open the widget window. You can move that card or delete it like any other widget.

Widgets move and resize at any time: there is no layout mode to switch on. Drag a widget by its title (a stack by the space beside its tabs, or by a tab to take that one alone) and drop it in any zone. Rest the pointer on a title for two seconds and the hand appears, with a small bar at the top of the card holding a grip (the keyboard's way to move it: focus it, then Space and the arrow keys) and a gear. The gear opens the widget's settings — appearance, detaching a tab — and, last and in red, **Delete**; a right click on the title (or on a tab) opens the same menu. Deleting offers **Undo** for a few seconds, and a removed card remains available in the palette. In a column, widgets always share its whole height; drag the gap between two of them to trade height, with natural stops at 25 %, 33 %, 50 % and 100 % of the column (Shift drags freely). **Add widget** opens the widget window (the catalog of removed widgets) with its **Done** button; Done, its cross or Escape close it. The window has one tab per page (Cockpit, Chat, Agents, Sidebars, Top bar), a search that reads each widget's name and description, and a one-line description under every name. Drag a card from the window into a zone: the widget itself follows your pointer, as it will appear; while you drag, empty zones show where they are. From the **Manage** mode of the appearance menu, you can also apply a saved layout to every project's view of the same page (the island tabs it replaces there close, and a replaced terminal ends its shell), or overwrite a saved layout with the current one. On the cockpit, if you had arranged the former General page, the appearance menu offers **Take over the General page's layout**: it first saves the cockpit as it is as a saved layout named after the date, then puts the General page's cards on the cockpit; the General page's own arrangement is kept. Host configuration and disabled modules can hide surfaces independently of your personal placement preferences.

The right side of the top bar is a widget zone too. It holds the **Notifications** bell and the **LLM quotas** ring by default. Rest the pointer on either one for two seconds to show its grip, then drag it into the side navigation or the right sidebar: it stays compact there, the bell as its button and the quota rings stacked. Drop it into the cockpit or a chat column instead and it becomes a card, with the notification list or every quota window and its trend. Drag it back to the top bar to put it on one line again. Clicking the bell or the rings opens their detail next to them, kept on screen. Only widgets that have a compact form can go in the top bar; other cards are refused there.

**Customize the menu**, at the foot of the side navigation (hover it to unfold it) or of the mobile menu, lets you hide the pages you do not use and put the others in the order you want — the pages added by plugins included. Click a page's eye to hide or show it, and drag the page to move it (keyboard: press Space on the small grip at its left, move it with the up and down arrow keys, press Space again), then **Done**. A hidden page leaves only the menu: it still opens by its address, and the same button shows it again.

While customizing, you can also:

- **Add a separator** (button under the list): it appears at the end of the main list as a gap between two pages. Drag it where you want it, or remove it with its cross. The gap between the product's main pages and Activity is a separator like the others: move it or remove it too.
- **Put pages at the bottom of the menu**, just above Settings: drag them under the **Bottom of the menu** mark (or drag the mark up). Separators work there too.

The menu looks the same collapsed, unfolded and in the mobile menu. A plugin you switch off and on again finds its page where you left it. An agent can propose a menu too — hidden pages, order, separators and bottom pages — as a card in its conversation, applied only when you click it.

The bell opens the recent notifications: mark one or all as read, or open the full list. Marking as read moves a notification to that list's archive. Each notification names the agent that raised it, or Timon for its own.

Like every placement, this one is saved per page: moving the bell on the cockpit leaves it in the top bar of the chat.

The chat's side columns are resized by dragging their inner edge, and each side can get a second column from the right-click menu of its tab line; see [Column width and a second column](missions.md#column-width-and-a-second-column).

The desktop app remembers its windows: each reopens at the size and position you left it, maximized or full screen if it was, and on the machine it showed; leaving either state gives back the size you had chosen before. If the screen a window was on is no longer connected, it opens inside a remaining screen, shrunk to fit if needed. See [Several windows in the desktop app](machines.md#several-windows-in-the-desktop-app). On Linux under Wayland, the compositor places the window itself: only its size is kept.

## Interface language

Timon is available in English, French, German, Spanish, Italian, Dutch, Polish, Portuguese (Brazil), Japanese, Korean and Simplified Chinese. By default it follows the language of your browser, or of your computer in the desktop app: a regional variant reads the closest language available (French for `fr-CA`, Brazilian Portuguese for `pt-PT`), and any other language falls back to English. Simplified Chinese is selected automatically for Simplified Chinese locales, not for Traditional Chinese locales. **Settings → Interface → Language** lists **System language** first, which shows the language it detected, then every language Timon ships, each in its own name; choose **简体中文** to pin Simplified Chinese. A text not yet translated in that language shows in English. Dates, times, numbers, sizes and relative times (« 3 min ago ») follow the chosen language too, in the time zone of your computer. Changing the language reloads the page. The choice is kept by this browser (or by the desktop app), not by your account, so the sign-in screen already uses it.

In the desktop app, the application's own menus, the tray icon menu, the Dock menu on macOS, the taskbar jump list on Windows, the startup and update windows and Timon's dialogs follow the same choice. Menus switch as soon as you pick a language; a window already open keeps its words until it is opened again.

The vault disc and its calendar, mission history and statistics, chat empty states and file controls, and the bundled quota monitor also follow the chosen language. Recognized system warnings about missing backend CLIs are translated in the notification list and archive; their stored diagnostic and command examples are unchanged. User-written messages, note names, paths, provider names and unknown diagnostic details are not translated. Error messages from the daemon follow the chosen language too (tasks, the TO DO notebook, pipelines, memory, triggers, routines, Git, workflows, the built-in browser, the secrets vault, the web terminal, connectors and machines among others); a technical detail an error quotes, such as a git, Docker or validation message, stays in English. The setup wizard's errors follow it as well. The reasons Timon gives for a blocked task, the notifications it raises itself (alerts when Telegram or the web app stop starting and layout proposal cards included) and the task returns shown in the chat and on the Messages page follow it too; a reason or a notice written by an agent, a plugin or you stays as written, and push notifications on your devices stay in English, since the language is kept by the browser and not by your account.

## Voice conversation (GPT-Live)

For dictation in the chat and the cockpit's voice mode, see [Voice dictation](voice-dictation.md).

**Settings → Interface → Voice dictation** can turn on a live voice conversation with your missions, powered by OpenAI GPT-Live. It is off by default.

1. Paste an OpenAI API key with access to GPT-Live and choose **Save to the vault**. The key is stored in the secrets vault as `OPENAI_GPT_LIVE_API_KEY`. Only Timon reads it, no agent receives it, and it is never shown again.
2. Turn on **Enable conversation mode**.

A conversation button then appears next to the mic in the chat composer. Click it and speak: GPT-Live handles the voice, with natural turn-taking and interruptions. It answers small talk and general questions itself, and hands everything that touches your projects, files, code, notes or memory, every action, and every fact worth checking to the mission. The mission's own agent does that work with its usual model, tools and project, writes its answer in the chat, and GPT-Live says it aloud. Long answers and code are cut short in speech, but they stay complete in the chat.

While the conversation runs:

- A sphere in the background shows whether GPT-Live is listening, speaking or waiting for the agent, with live captions of both of you above the composer. The chat stays usable underneath.
- The whole spoken exchange is written into the conversation as it happens, in bubbles tagged **voice**: your words as transcribed, and what GPT-Live said. They stay in the mission's history and come back when you reopen it.
- When GPT-Live hands a request over, the agent also receives the recent spoken exchanges, so it knows what "that" refers to. GPT-Live in turn starts each conversation with the latest messages of the chat.

Click the button again, or the cross next to the status, to end the conversation. The microphone is released as soon as it ends.

OpenAI bills voice time on your key (about $0.05 per minute at the time of writing). The mission itself keeps running on its usual backend.

## Remote access

For a server or a VPS, [Remote access to the web interface](../installation/remote-access.md) compares the methods (Tailscale, SSH tunnel, reverse proxy, Cloudflare Tunnel) and lists the ports and firewall rules.

The remote-access panel and WebUI settings show a Tailscale Serve command when Timon manages a known local web listener. The command uses that listener's configured port, regardless of the browser address.

For external hosting, including Docker behind a reverse proxy, the sharing command is withheld because the host-side target is unknown. Verify which local address serves Timon on the host before configuring Tailscale Serve. A port inside a container is not necessarily published on the host. If you switch to Timon's managed web server, reopen the panel to read its current configuration and update your existing Tailscale forwarding rule accordingly.
