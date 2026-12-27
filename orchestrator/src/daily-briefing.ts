/**
 * The daily briefing: once a day, at the first start of the daemon that day
 * (or the first tick past the morning hour when it runs through the night),
 * a short picture of what happened since the last one and what waits on the
 * person. Gathered from Timon's own state, never by a model: it costs
 * nothing, it is the same every time for the same state, and no agent is
 * started that nobody asked for (P09).
 *
 * Each source is read on its own. A source that fails says "not available"
 * instead of "nothing new": an empty section must mean there was nothing,
 * never that the reading broke.
 *
 * Off by default (`TIMON_BRIEFING`): a person switches it on.
 */
import { topSections, type TopStructuredItem } from './briefing-top.js';
import { updateBriefingArchive, upsertBriefingArchive } from './briefings-store.js';
import { collectWorkdayBriefing, type WorkdayStructuredItem } from './briefing-workday.js';
import { daemonMessage, type DaemonMessage } from './daemon-message.js';
import { db, dbApi } from './db.js';
import { filmsBriefing } from './films-briefing.js';
import { gitLog } from './git.js';
import { unreadableRepos, upstreamReleases, validRepo, type UpstreamSearchError } from './general-upstream.js';
import { healthBriefing, healthSummary } from './health-briefing.js';
import type { HealthCheckId, HealthReport, HealthStatus } from './health/types.js';
import { jobsBriefing, seatOwner } from './jobs-briefing.js';
import { mailBriefing } from './mail-briefing.js';
import { createNotification } from './notifications.js';
import { mainAgentName } from './main-agent.js';
import { listPending } from './permissions.js';
import { readContinue } from './project-continue.js';
import { listProjects } from './projects.js';
import { latestWorkdayRun } from './workday-end-store.js';
import { securedSince } from './workday-finish-log.js';
import type { WorkdayStep, WorkdayStepId } from './workday-end-types.js';
import { settingBool, settingStr } from './settings.js';
import { whenBootWorkAllowed } from './deferred-boot.js';
import { configuredVaultRoot, listVaultProposals } from './vault.js';
import { recentVaultNotes } from './vault-map.js';

/** The day's briefing and when it was made, as JSON in the settings table. */
export const BRIEFING_LATEST_KEY = 'briefing.latest';
/** Before this local hour a running daemon waits; a start at any hour makes the day's briefing. */
export const BRIEFING_MORNING_HOUR = 5;
/** How far back a first briefing, or one after a long pause, looks. */
export const BRIEFING_MAX_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const FIRST_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** Projects count as active with a commit in this window. */
export const BRIEFING_COMMIT_WINDOW_MS = 5 * 24 * 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 10 * 60 * 1000;
const MAX_ITEMS = 8;

type CoreSectionKey = 'approvals' | 'blocked' | 'missions' | 'projects' | 'vault' | 'upstream';
/** Added later: a briefing stored before them has none, and a test's own sources need not name them. */
type LaterSectionKey = 'only_you' | 'night_done' | 'night_waiting' | 'health' | 'continue' | 'unsaved' | 'news' | 'jobs' | 'mail' | 'films' | 'workday' | 'to_delete';
export type BriefingSectionKey = CoreSectionKey | LaterSectionKey;

/** At most this many watched repositories are read per briefing. */
export const BRIEFING_WATCH_MAX = 10;

/**
 * Structured fields for one briefing line. The UI translates these; `items`
 * keeps the English prose for one release so older clients still render.
 */
export type BriefingStructuredItem =
  /** The health list (`@timon/health`): one line for the whole, then only what is yellow or red. */
  | { type: 'health_summary'; worst: HealthReport['worst']; measured: number; wrong: number; unknown: number; important?: boolean }
  | { type: 'health_check'; id: HealthCheckId; status: HealthStatus; text: string; message: DaemonMessage; action?: { text: string; message: DaemonMessage }; important?: boolean }
  | { type: 'mission_status'; count: number; status: string }
  | { type: 'mission_ended'; status: string; name: string }
  | { type: 'project_activity'; slug: string; commits: string; subject: string }
  | { type: 'approval'; name: string }
  | { type: 'blocked_task'; title: string; reason?: string }
  | { type: 'upstream_release'; repo: string; tag: string; date: string }
  | { type: 'vault_note'; title: string; path: string }
  /** `next` absent: no next step is stored for the project. */
  | { type: 'continue_project'; slug: string; finished: number; open: number; next?: string }
  /** `unpushed` absent: the repository has no remote. `unreadable`: it could not be read. */
  /** What the evening's review of release notes found worth looking at; `url` is the release page. */
  | { type: 'news_proposal'; repo: string; tag: string; title: string; why: string; effort: 'small' | 'medium' | 'large'; url: string; important?: boolean }
  | { type: 'unsaved_project'; slug: string; uncommitted: number; unpushed?: number; noRemote: boolean; unreadable?: boolean; important?: boolean }
  /** A new job advert that fits the person's facts (`@timon/jobs`), and the one line when there is none. */
  | { type: 'job_match'; title: string; company: string; remote: 'full' | 'partial' | 'unknown'; score: number; fit: string; important?: boolean }
  | { type: 'job_none'; reason: 'none' | 'pending' | 'unscored'; important?: boolean }
  /** The mail module (`@timon/mail`): one line per mailbox with its numbers, one per important message, and the unrated count. */
  | { type: 'mail_account'; account: 'hotmail' | 'gmail' | 'contact' | 'studio'; state: string; recent: number; importantCount: number }
  | { type: 'mail_important'; account: 'hotmail' | 'gmail' | 'contact' | 'studio'; from: string; subject: string; summary: string; level: number; needsReply: boolean; badge?: 'security' | 'today' | 'overdue' | 'important'; due?: string | null; important?: boolean }
  | { type: 'mail_unrated'; count: number; important?: boolean }
  | WorkdayStructuredItem
  | TopStructuredItem;

export type BriefingSection = {
  key: BriefingSectionKey;
  /** False: the source could not be read; `items` is then empty and `error` says why. */
  ok: boolean;
  /** How many there are in all; `items` shows at most a few of them. */
  count: number;
  /** English prose lines (kept for older clients for one release). */
  items: string[];
  /** Structured fields the UI translates when present. */
  structuredItems?: BriefingStructuredItem[];
  error?: string;
  /** A section of one account's own data: the routes show it to nobody else (`sectionsFor`). */
  ownerUserId?: string;
};

/** The sections `userId` may read: everything but another account's own. */
export function sectionsFor<T extends { ownerUserId?: string }>(sections: readonly T[], userId: string): T[] {
  return sections.filter((s) => s.ownerUserId === undefined || s.ownerUserId === userId);
}

export type Briefing = {
  /** Local calendar day, `YYYY-MM-DD`: one briefing per day. */
  day: string;
  createdAt: number;
  /** Start of the period the briefing covers (the previous briefing, at most a week back). */
  since: number;
  sections: BriefingSection[];
};

type SectionReading = {
  count: number;
  items: string[];
  structuredItems?: BriefingStructuredItem[];
  ownerUserId?: string;
};

function cappedStructured(
  pairs: { text: string; structured: BriefingStructuredItem }[],
): SectionReading {
  const slice = pairs.slice(0, MAX_ITEMS);
  return {
    count: pairs.length,
    items: slice.map((p) => p.text),
    structuredItems: slice.map((p) => p.structured),
  };
}

/**
 * What one section reads; injectable so tests never touch git, a vault or the network.
 * Null leaves the section out: it is not switched on, which is not the same as empty.
 */
type SectionSource = (since: number, now: number) => Promise<SectionReading | null>;
export type BriefingSources = Record<CoreSectionKey, SectionSource> & Partial<Record<LaterSectionKey, SectionSource>>;

export function localDay(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function capped(all: string[]): SectionReading {
  return { count: all.length, items: all.slice(0, MAX_ITEMS) };
}

/** A mission that ended without doing its work. */
function endedBadly(status: string): boolean {
  return status === 'failed' || status === 'killed' || status === 'error';
}

/**
 * The General's chat is one long mission whose process ends when Timon is switched off, which stores it as
 * `failed`. When its last turn had finished well, nothing failed: it is an end, not a failure. A real
 * failure (a turn that ended in error, a process that died in the middle of a turn) stays one.
 */
function endedWhileIdle(m: { id: string; agent_name: string; status: string }): boolean {
  if (m.status !== 'failed') return false;
  const main = mainAgentName();
  return !!main && main.toLowerCase() === m.agent_name.toLowerCase() && dbApi.lastTurnEndedWell(m.id);
}

export const defaultBriefingSources: BriefingSources = {
  async health() {
    const report = await healthBriefing();
    const owner = seatOwner();
    // About the install: only for its operator, as on `/api/admin/health`.
    if (!report || !owner) return null;
    const { text, ...counts } = healthSummary(report);
    const wrong = report.checks.filter((c) => c.status === 'red' || c.status === 'yellow')
      .sort((a, b) => Number(b.status === 'red') - Number(a.status === 'red'));
    // Not capped: there are eight checks at most, and hiding the worst news is the one thing this must not do.
    return {
      count: wrong.length,
      items: [text, ...wrong.map((c) => (c.action ? `${c.text} ${c.action.text}` : c.text))],
      structuredItems: [
        { type: 'health_summary', worst: report.worst, ...counts },
        ...wrong.map(({ id, status, text: line, message, action }) => ({
          type: 'health_check' as const, id, status, text: line, message, ...(action ? { action } : {}), important: status === 'red',
        })),
      ],
      ownerUserId: owner,
    };
  },
  async approvals() {
    const cards = listPending().map((p) => ({
      text: p.tool_name,
      structured: { type: 'approval' as const, name: p.tool_name },
    }));
    const proposals = listVaultProposals('pending').map((p) => ({
      text: `vault: ${p.path}`,
      structured: { type: 'approval' as const, name: `vault: ${p.path}` },
    }));
    return cappedStructured([...cards, ...proposals]);
  },
  async blocked() {
    return cappedStructured(dbApi.listTasks('BLOCKED').map((t) => ({
      text: t.blocked_reason ? `${t.title} (${t.blocked_reason})` : t.title,
      structured: {
        type: 'blocked_task' as const,
        title: t.title,
        ...(t.blocked_reason ? { reason: t.blocked_reason } : {}),
      },
    })));
  },
  async missions(since) {
    const ended = dbApi.listMissions(500).filter((m) => m.ended_at !== null && m.ended_at >= since);
    const byStatus = new Map<string, number>();
    const statusOf = (m: { id: string; agent_name: string; status: string }): string =>
      endedWhileIdle(m) ? 'terminated' : m.status;
    for (const m of ended) byStatus.set(statusOf(m), (byStatus.get(statusOf(m)) ?? 0) + 1);
    const statusPairs = [...byStatus.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([status, count]) => ({
        text: `${count} ${status}`,
        structured: { type: 'mission_status' as const, count, status },
      }));
    // One summary line joins the status counts for the old prose field.
    const summaryText = statusPairs.map((p) => p.text).join(', ');
    const summaryStructured = statusPairs.map((p) => p.structured);
    const bad = ended.filter((m) => endedBadly(statusOf(m))).map((m) => {
      const name = m.title ?? m.agent_name;
      return {
        text: `${m.status}: ${name}`,
        structured: { type: 'mission_ended' as const, status: m.status, name },
      };
    });
    const structuredItems = [
      ...summaryStructured,
      ...bad.map((b) => b.structured),
    ].slice(0, MAX_ITEMS);
    const items = [
      ...(summaryText ? [summaryText] : []),
      ...bad.map((b) => b.text),
    ].slice(0, MAX_ITEMS);
    return { count: ended.length, items, structuredItems };
  },
  async projects(_since, now) {
    const from = now - BRIEFING_COMMIT_WINDOW_MS;
    const active: { slug: string; commits: string; last: number; subject: string }[] = [];
    for (const slug of listProjects()) {
      const cwd = dbApi.getProjectRow(slug)?.cwd;
      if (!cwd) continue;
      const log = await gitLog(cwd, { limit: 200, skip: 0 });
      if (!log.ok) continue;
      const recent = log.commits.filter((c) => c.ts >= from);
      const newest = recent[0];
      // Every commit read is recent and the log stopped at its limit: there are more than counted.
      const more = log.truncated && recent.length === log.commits.length;
      if (newest) active.push({ slug, commits: `${recent.length}${more ? '+' : ''}`, last: newest.ts, subject: newest.subject });
    }
    active.sort((a, b) => b.last - a.last);
    return cappedStructured(active.map((p) => ({
      text: `${p.slug}: ${p.commits} commit(s), last "${p.subject}"`,
      structured: {
        type: 'project_activity' as const,
        slug: p.slug,
        commits: p.commits,
        subject: p.subject,
      },
    })));
  },
  async upstream(since) {
    const repos = briefingWatchList();
    if (repos.length === 0) return null;
    const pairs: { text: string; structured: BriefingStructuredItem }[] = [];
    const failures: Array<{ repo: string; error: UpstreamSearchError }> = [];
    for (const repo of repos) {
      const read = await upstreamReleases(repo);
      if ('error' in read) { failures.push({ repo, error: read.error }); continue; }
      for (const r of read.releases) {
        if (Date.parse(r.publishedAt) >= since) {
          const date = r.publishedAt.slice(0, 10);
          pairs.push({
            text: `${repo} ${r.tag} (${date})`,
            structured: { type: 'upstream_release', repo, tag: r.tag, date },
          });
        }
      }
    }
    // Every repository failed: the section cannot say "no new release".
    if (failures.length === repos.length) throw new Error(`GitHub could not be read (${unreadableRepos(failures)})`);
    return cappedStructured(pairs);
  },
  async vault(since) {
    const root = configuredVaultRoot();
    if (!root) throw new Error('no vault configured');
    return cappedStructured((await recentVaultNotes(root, since)).map((n) => ({
      text: `${n.title} (${n.path})`,
      structured: { type: 'vault_note' as const, title: n.title, path: n.path },
    })));
  },
  async continue(since, now) {
    return cappedStructured(readContinue(since, now).map((p) => ({
      text: `${p.slug}: ${p.finished} finished, ${p.open} open; ${p.next ? `next: ${p.next}` : 'no next step stored'}`,
      structured: {
        type: 'continue_project' as const,
        slug: p.slug,
        finished: p.finished,
        open: p.open,
        ...(p.next ? { next: p.next } : {}),
      },
    })));
  },
  async unsaved(since) {
    // What the last end-of-day run found: the briefing itself reads no repository.
    const step = lastRunStep('unsaved', since);
    if (!step) return null;
    if (step.state === 'failed') throw new Error(step.detail || 'the repositories could not be read');
    const result = step.result?.unsaved;
    if (!result) return null;
    // The same run secures after it looked: what it has copied since is not unsaved any more.
    const secured = securedSince(step.startedAt ? Date.parse(step.startedAt) : since);
    return cappedStructured(result.projects.filter((p) => !secured.has(p.slug)).map((p) => ({
      text: p.state === 'unreadable'
        ? `${p.slug}: could not be read`
        : `${p.slug}: ${p.uncommitted} uncommitted file(s), ${p.noRemote ? 'no remote' : `${p.unpushed ?? 0} commit(s) not on the remote`}`,
      structured: {
        type: 'unsaved_project' as const,
        slug: p.slug,
        uncommitted: p.uncommitted,
        ...(p.unpushed !== null ? { unpushed: p.unpushed } : {}),
        noRemote: p.noRemote,
        ...(p.state === 'unreadable' ? { unreadable: true } : {}),
      },
    })));
  },
  async news(since) {
    // What the last end-of-day run reviewed: the briefing itself calls no model and reads no release notes.
    const step = lastRunStep('news', since);
    if (!step) return null;
    if (step.state === 'failed') throw new Error(step.detail || 'the release notes could not be reviewed');
    const result = step.result?.news;
    // Skipped (not allowed, nothing watched) or cut: nothing was reviewed, so there is nothing to report.
    if (!result) return null;
    // Only what concerns something open: the rest stays stored with the run.
    const relevant = result.proposals.filter((p) => p.related);
    if (result.proposals.length > 0 && relevant.length === 0) return null;
    return cappedStructured(relevant.map((p) => ({
      text: `${p.title} (${p.repo} ${p.tag}, effort ${p.effort}): ${p.why} ${p.url}`,
      structured: { type: 'news_proposal' as const, ...p },
    })));
  },
  async mail(_since, now) {
    // What the module kept: the briefing itself reads no mailbox and calls no model.
    const part = mailBriefing(now);
    if (!part) return null;
    const lines: { text: string; structured: BriefingStructuredItem }[] = [
      ...part.accounts.map((a) => ({
        text: `${a.account}: ${a.recent} new in the last day, ${a.importantCount} important${MAIL_STATE_TEXT(a.state)}`,
        structured: { type: 'mail_account' as const, ...a },
      })),
      ...part.mails.map((m) => ({
        text: `${m.account}: ${m.subject || '(no subject)'} from ${m.from || 'unknown'}${m.summary ? `: ${m.summary}` : ''}`,
        structured: { type: 'mail_important' as const, ...m },
      })),
      ...(part.unrated > 0 ? [{ text: `${part.unrated} message(s) not rated`, structured: { type: 'mail_unrated' as const, count: part.unrated } }] : []),
    ];
    return { ownerUserId: part.ownerUserId, ...cappedStructured(lines) };
  },
  async films(_since, now) {
    const lines = filmsBriefing(now);
    const ownerUserId = seatOwner();
    return lines ? { ...(ownerUserId ? { ownerUserId } : {}), ...capped(lines) } : null;
  },
  async jobs(_since, now) {
    // What the search stored: the briefing itself reads no job board and calls no model.
    const part = jobsBriefing(now);
    if (!part) return null;
    const { ownerUserId, jobs } = part;
    if (jobs.length === 0) {
      const reason = part.reason ?? 'none';
      return { ownerUserId, count: 0, items: [NO_JOB_TEXT[reason]], structuredItems: [{ type: 'job_none', reason }] };
    }
    return {
      ownerUserId,
      ...cappedStructured(jobs.map((j) => ({
        text: `${j.title} (${j.company || 'firm unknown'}), ${j.score} points: ${j.fit}`,
        structured: { type: 'job_match' as const, ...j },
      }))),
    };
  },
};

const MAIL_STATE_TEXT = (state: string): string => (state === 'ok' ? '' : state === 'pending' ? ' (not looked at yet)' : ` (cannot be read: ${state.replace(/_/g, ' ')})`);

const NO_JOB_TEXT = {
  none: 'nothing that fits',
  pending: "today's job search has not run yet",
  unscored: 'new adverts without points, see the job search',
} as const;

/** A step of the latest end-of-day run that ended after `since`; null when there is none to report. */
export function lastRunStep(id: WorkdayStepId, since: number): WorkdayStep | null {
  const run = latestWorkdayRun();
  if (!run?.endedAt || run.state === 'cancelled' || Date.parse(run.endedAt) < since) return null;
  const step = run.steps.find((s) => s.id === id);
  return step && step.state !== 'waiting' && step.state !== 'running' ? step : null;
}

const ORDER: BriefingSectionKey[] = [
  'health', 'continue', 'approvals', 'blocked', 'missions', 'projects', 'unsaved', 'upstream', 'news', 'jobs', 'mail', 'films', 'vault',
  // `workday` and `to_delete` are filled after the other sources from the last end-of-day run.
];

/** `TIMON_BRIEFING_WATCH`: the repositories whose new releases the briefing lists. */
export function briefingWatchList(): string[] {
  const raw = settingStr('TIMON_BRIEFING_WATCH') || '';
  const repos = raw.split(/[\s,]+/).map((r) => r.trim()).filter((r) => r && validRepo(r));
  return [...new Set(repos)].slice(0, BRIEFING_WATCH_MAX);
}

/** A section that takes longer is named in the log: it can hold the daemon while it reads. */
export const SLOW_SECTION_MS = 1_000;

/** One after the other, with a pause for other work in between: together they held the daemon for a minute. */
async function readSections(since: number, now: number, sources: BriefingSources): Promise<BriefingSection[]> {
  const out: BriefingSection[] = [];
  for (const key of ORDER) {
    const started = performance.now();
    const section = await readSection(key, since, now, sources);
    const ms = Math.round(performance.now() - started);
    if (ms >= SLOW_SECTION_MS) console.log(`[briefing] slow section: ${key} ms=${ms}`);
    if (section) out.push(section);
    await new Promise<void>((done) => { setImmediate(done); });
  }
  return out;
}

async function readSection(key: BriefingSectionKey, since: number, now: number, sources: BriefingSources): Promise<BriefingSection | null> {
  try {
    const reading = await sources[key]?.(since, now);
    return reading ? { key, ok: true, ...reading } : null;
  } catch (err) {
    return { key, ok: false, count: 0, items: [], error: (err as Error).message || 'unreadable' };
  }
}

export async function collectBriefing(since: number, now: number, sources: BriefingSources = defaultBriefingSources): Promise<Briefing> {
  const sections = await readSections(since, now, sources);
  try {
    const evening = collectWorkdayBriefing(since);
    if (evening.workday) sections.push({ key: 'workday', ok: true, ...evening.workday });
    if (evening.toDelete) sections.push({ key: 'to_delete', ok: true, ...evening.toDelete });
  } catch (err) {
    sections.push({
      key: 'workday',
      ok: false,
      count: 0,
      items: [],
      error: (err as Error).message || 'unreadable',
    });
  }
  try {
    sections.unshift(...topSections(sections, since));
  } catch (err) {
    // The briefing stands without its opening parts.
    console.warn(`[briefing] the opening parts could not be built (${(err as Error).message})`);
  }
  return { day: localDay(now), createdAt: now, since, sections };
}

export function latestBriefing(): Briefing | null {
  const raw = dbApi.getAllSettings()[BRIEFING_LATEST_KEY];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Briefing;
    return typeof parsed?.day === 'string' && Array.isArray(parsed.sections) ? parsed : null;
  } catch {
    return null;
  }
}

const SUMMARY_LABEL: Record<BriefingSectionKey, string> = {
  approvals: 'waiting for you', blocked: 'blocked tasks', missions: 'missions ended',
  projects: 'active projects', upstream: 'new releases', vault: 'new vault notes',
  only_you: 'only you', night_done: 'finished overnight', night_waiting: 'waiting',
  health: 'state of Timon', continue: 'projects to continue', unsaved: 'projects with unsaved work', news: 'proposals from release notes', jobs: 'new jobs that fit', mail: 'mail', films: 'films',
  workday: 'end of day', to_delete: 'should be deleted',
};

/**
 * The sections the notification counts: the ones the card shows. Approvals and
 * blocked tasks are a morning snapshot the live "Needs you" inbox contradicts
 * hours later (the notification still said "waiting for you: 10" while nothing
 * waited), so the notification leaves them to the inbox, as the card does.
 */
const SUMMARY_KEYS: readonly BriefingSectionKey[] = ['missions', 'projects', 'upstream', 'vault'];

function summarySections(b: Briefing): BriefingSection[] {
  return b.sections.filter((s) => SUMMARY_KEYS.includes(s.key));
}

/** One line per section, for the notification. The app shows the card in the person's language. */
export function briefingSummary(b: Briefing): string {
  return summarySections(b).map((s) => `${SUMMARY_LABEL[s.key]}: ${s.ok ? s.count : 'not available'}`).join(' · ');
}

/** A section's count for the translated notification: a dash when unread or not watched. */
function summaryCount(b: Briefing, key: BriefingSectionKey): string | number {
  const section = summarySections(b).find((s) => s.key === key);
  return section?.ok ? section.count : '—';
}

/**
 * Brings one section of today's briefing up to date, for a source that ends after the briefing was made. The rest
 * of the briefing, whether it was seen and the notification stay as they are. False when today has none.
 */
export async function refreshBriefingSection(key: LaterSectionKey, now = Date.now()): Promise<boolean> {
  const since = latestBriefing()?.since ?? now;
  const section = await readSection(key, since, now, defaultBriefingSources);
  return db.transaction(() => {
    // Read again inside the write: a briefing made meanwhile must not be lost.
    const briefing = latestBriefing();
    if (!briefing || briefing.day !== localDay(now)) return false;
    const read = [...briefing.sections.filter((s) => s.key !== key), ...(section ? [section] : [])];
    // The opening parts are built from the sections, so a late deadline still reaches them.
    const rest = read.filter((s) => !['only_you', 'night_done', 'night_waiting'].includes(s.key));
    let top: BriefingSection[];
    try {
      top = topSections(rest, briefing.since);
    } catch (err) {
      // The late section must still arrive; the opening parts stay as they were.
      console.error('[briefing] the opening parts could not be rebuilt', (err as Error).message);
      top = briefing.sections.filter((s) => !rest.includes(s) && s.key !== key);
    }
    const sections = [...top, ...rest];
    const next = { ...briefing, sections };
    dbApi.setSetting(BRIEFING_LATEST_KEY, JSON.stringify(next));
    updateBriefingArchive(next);
    return true;
  }).immediate();
}

let running = false;

/**
 * Makes the day's briefing unless it exists. `force` makes a new one even
 * when today's is there (the person asked for it). Returns the briefing made,
 * or null when there was nothing to do.
 */
export async function runDailyBriefing(
  now = Date.now(),
  opts: { force?: boolean; sources?: BriefingSources } = {},
): Promise<Briefing | null> {
  if (running) return null;
  const day = localDay(now);
  const previous = latestBriefing();
  if (!opts.force && previous?.day === day) return null;
  running = true;
  try {
    const since = Math.max(previous?.createdAt ?? now - FIRST_LOOKBACK_MS, now - BRIEFING_MAX_LOOKBACK_MS);
    const briefing = await collectBriefing(since, now, opts.sources);
    // Checked again inside the write: a run that finished first must not
    // leave two briefings for one day.
    const written = db.transaction(() => {
      if (!opts.force && latestBriefing()?.day === day) return false;
      dbApi.setSetting(BRIEFING_LATEST_KEY, JSON.stringify(briefing));
      // Same-day refresh updates the archive row; the widget still reads `briefing.latest`.
      upsertBriefingArchive(briefing);
      return true;
    }).immediate();
    if (!written) return null;
    createNotification({
      type: 'report',
      title: `Daily briefing ${day}`,
      body: briefingSummary(briefing),
      // The English above stays for the CLI and the agents; the app reads this.
      message: daemonMessage('daily_briefing', {
        day,
        missions: summaryCount(briefing, 'missions'),
        projects: summaryCount(briefing, 'projects'),
        upstream: summaryCount(briefing, 'upstream'),
        vault: summaryCount(briefing, 'vault'),
      }),
      anchor: `briefing:${day}`,
      source: 'briefing',
    });
    return briefing;
  } finally {
    running = false;
  }
}

/** Due when switched on, no briefing yet today, and the start or the morning hour has come. */
export function briefingDue(now: number, atBoot: boolean): boolean {
  if (!settingBool('TIMON_BRIEFING')) return false;
  if (latestBriefing()?.day === localDay(now)) return false;
  return atBoot || new Date(now).getHours() >= BRIEFING_MORNING_HOUR;
}

/** The start's own look waits until the first view is ready: the port opens first, then the briefing is made. */
export function startDailyBriefing(run: (now: number) => Promise<unknown> = runDailyBriefing): () => void {
  const check = (atBoot: boolean) => {
    const now = Date.now();
    if (!briefingDue(now, atBoot)) return;
    run(now).catch((err) => console.error(`[briefing] not made: ${(err as Error).message}`));
  };
  const stopWait = whenBootWorkAllowed(() => check(true));
  const timer = setInterval(() => check(false), CHECK_INTERVAL_MS);
  timer.unref?.();
  return () => { stopWait(); clearInterval(timer); };
}
