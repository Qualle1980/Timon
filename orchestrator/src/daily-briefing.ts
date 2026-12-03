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
import { db, dbApi } from './db.js';
import { gitLog } from './git.js';
import { upstreamReleases, validRepo } from './general-upstream.js';
import { createNotification } from './notifications.js';
import { listPending } from './permissions.js';
import { listProjects } from './projects.js';
import { settingBool, settingStr } from './settings.js';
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

export type BriefingSectionKey = 'approvals' | 'blocked' | 'missions' | 'projects' | 'vault' | 'upstream';

/** At most this many watched repositories are read per briefing. */
export const BRIEFING_WATCH_MAX = 10;

export type BriefingSection = {
  key: BriefingSectionKey;
  /** False: the source could not be read; `items` is then empty and `error` says why. */
  ok: boolean;
  /** How many there are in all; `items` shows at most a few of them. */
  count: number;
  items: string[];
  error?: string;
};

export type Briefing = {
  /** Local calendar day, `YYYY-MM-DD`: one briefing per day. */
  day: string;
  createdAt: number;
  /** Start of the period the briefing covers (the previous briefing, at most a week back). */
  since: number;
  sections: BriefingSection[];
};

type SectionReading = { count: number; items: string[] };

/**
 * What one section reads; injectable so tests never touch git, a vault or the network.
 * Null leaves the section out: it is not switched on, which is not the same as empty.
 */
export type BriefingSources = Record<BriefingSectionKey, (since: number, now: number) => Promise<SectionReading | null>>;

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

export const defaultBriefingSources: BriefingSources = {
  async approvals() {
    const cards = listPending().map((p) => p.tool_name);
    const proposals = listVaultProposals('pending').map((p) => `vault: ${p.path}`);
    return capped([...cards, ...proposals]);
  },
  async blocked() {
    return capped(dbApi.listTasks('BLOCKED').map((t) => t.blocked_reason ? `${t.title} (${t.blocked_reason})` : t.title));
  },
  async missions(since) {
    const ended = dbApi.listMissions(500).filter((m) => m.ended_at !== null && m.ended_at >= since);
    const byStatus = new Map<string, number>();
    for (const m of ended) byStatus.set(m.status, (byStatus.get(m.status) ?? 0) + 1);
    const summary = [...byStatus.entries()].sort((a, b) => b[1] - a[1]).map(([s, n]) => `${n} ${s}`).join(', ');
    const bad = ended.filter((m) => endedBadly(m.status)).map((m) => `${m.status}: ${m.title ?? m.agent_name}`);
    return { count: ended.length, items: [...(summary ? [summary] : []), ...bad].slice(0, MAX_ITEMS) };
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
    return capped(active.map((p) => `${p.slug}: ${p.commits} commit(s), last "${p.subject}"`));
  },
  async upstream(since) {
    const repos = briefingWatchList();
    if (repos.length === 0) return null;
    const lines: string[] = [];
    let failed = 0;
    for (const repo of repos) {
      const read = await upstreamReleases(repo);
      if ('error' in read) { failed += 1; continue; }
      for (const r of read.releases) {
        if (Date.parse(r.publishedAt) >= since) lines.push(`${repo} ${r.tag} (${r.publishedAt.slice(0, 10)})`);
      }
    }
    // Every repository failed: the section cannot say "no new release".
    if (failed === repos.length) throw new Error('GitHub could not be read');
    return capped(lines);
  },
  async vault(since) {
    const root = configuredVaultRoot();
    if (!root) throw new Error('no vault configured');
    return capped(recentVaultNotes(root, since).map((n) => `${n.title} (${n.path})`));
  },
};

const ORDER: BriefingSectionKey[] = ['approvals', 'blocked', 'missions', 'projects', 'upstream', 'vault'];

/** `TIMON_BRIEFING_WATCH`: the repositories whose new releases the briefing lists. */
export function briefingWatchList(): string[] {
  const raw = settingStr('TIMON_BRIEFING_WATCH') || '';
  const repos = raw.split(/[\s,]+/).map((r) => r.trim()).filter((r) => r && validRepo(r));
  return [...new Set(repos)].slice(0, BRIEFING_WATCH_MAX);
}

export async function collectBriefing(since: number, now: number, sources: BriefingSources = defaultBriefingSources): Promise<Briefing> {
  const read = await Promise.all(ORDER.map(async (key): Promise<BriefingSection | null> => {
    try {
      const reading = await sources[key](since, now);
      return reading ? { key, ok: true, ...reading } : null;
    } catch (err) {
      return { key, ok: false, count: 0, items: [], error: (err as Error).message || 'unreadable' };
    }
  }));
  return { day: localDay(now), createdAt: now, since, sections: read.filter((s): s is BriefingSection => s !== null) };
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
};

/** One line per section, for the notification. The app shows the card in the person's language. */
export function briefingSummary(b: Briefing): string {
  return b.sections.map((s) => `${SUMMARY_LABEL[s.key]}: ${s.ok ? s.count : 'not available'}`).join(' · ');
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
      return true;
    }).immediate();
    if (!written) return null;
    createNotification({
      type: 'report',
      title: `Daily briefing ${day}`,
      body: briefingSummary(briefing),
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

export function startDailyBriefing(): () => void {
  const check = (atBoot: boolean) => {
    const now = Date.now();
    if (!briefingDue(now, atBoot)) return;
    runDailyBriefing(now).catch((err) => console.error(`[briefing] not made: ${(err as Error).message}`));
  };
  check(true);
  const timer = setInterval(() => check(false), CHECK_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}
