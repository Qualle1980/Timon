/**
 * What the job search keeps, always per account: the search profile, the adverts with their status, the adverts
 * the filters left out (so that they are not read again every day), and the runs. Every function takes the owner;
 * there is no reading across accounts.
 *
 * Nothing is merged on disk: the same job on two boards stays two rows, `groupJobs` shows them as one entry that
 * names both.
 */
import { db } from '../../db.js';
import { duplicateKey } from './text.js';
import {
  defaultProfile, ProfileSchema,
  type JobSourceId, type JobStatus, type Listing, type Profile, type Remote, type RunResult, type RunRow, type RunState, type WorkTime,
} from './types.js';

db.exec(`
CREATE TABLE IF NOT EXISTS job_profiles (
  owner_user_id TEXT PRIMARY KEY,
  data_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS job_adverts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id TEXT NOT NULL,
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  title TEXT NOT NULL,
  company TEXT NOT NULL,
  location TEXT NOT NULL,
  remote TEXT NOT NULL,
  work_time TEXT NOT NULL,
  url TEXT NOT NULL,
  advert_text TEXT NOT NULL,
  posted_at INTEGER,
  expires_at INTEGER,
  found_at INTEGER NOT NULL,
  checked_at INTEGER NOT NULL,
  expired_at INTEGER,
  dup_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  status_at INTEGER,
  note TEXT NOT NULL DEFAULT '',
  applied_on TEXT,
  score INTEGER,
  fit TEXT,
  drawback TEXT,
  years INTEGER,
  scored_at INTEGER,
  score_tries INTEGER NOT NULL DEFAULT 0,
  briefed_day TEXT,
  UNIQUE (owner_user_id, source, source_id),
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_job_adverts_owner ON job_adverts(owner_user_id, status);
CREATE TABLE IF NOT EXISTS job_left_out (
  owner_user_id TEXT NOT NULL,
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (owner_user_id, source, source_id),
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS job_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  state TEXT NOT NULL,
  result_json TEXT,
  FOREIGN KEY (owner_user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_job_runs_owner ON job_runs(owner_user_id, started_at);
`);

export type JobRow = {
  id: number;
  source: JobSourceId;
  source_id: string;
  title: string;
  company: string;
  location: string;
  remote: Remote;
  work_time: WorkTime;
  url: string;
  advert_text: string;
  posted_at: number | null;
  expires_at: number | null;
  found_at: number;
  checked_at: number;
  expired_at: number | null;
  dup_key: string;
  status: JobStatus;
  status_at: number | null;
  note: string;
  applied_on: string | null;
  score: number | null;
  fit: string | null;
  drawback: string | null;
  years: number | null;
  scored_at: number | null;
  score_tries: number;
  briefed_day: string | null;
};

/** An advert left out is looked at again after this long; its text may have changed. */
const LEFT_OUT_KEPT_MS = 90 * 24 * 60 * 60 * 1000;
const RUNS_KEPT = 60;

// ── Profile ────────────────────────────────────────────────────────────────

export function getProfile(owner: string): Profile {
  const row = db.prepare('SELECT data_json FROM job_profiles WHERE owner_user_id = ?').get(owner) as { data_json: string } | undefined;
  if (!row) return defaultProfile();
  try {
    const parsed = ProfileSchema.safeParse({ ...defaultProfile(), ...(JSON.parse(row.data_json) as object) });
    return parsed.success ? parsed.data : defaultProfile();
  } catch { return defaultProfile(); }
}

/** What decides whether an advert is left out: when it changes, the adverts left out are read again. */
const filterKey = (p: Profile): string => JSON.stringify([p.searchTerms, p.excludeTerms, p.remoteOnly, p.workTime, p.languages, p.countries]);

export function saveProfile(owner: string, profile: Profile, now = Date.now()): void {
  const before = getProfile(owner);
  db.transaction(() => {
    db.prepare(`INSERT INTO job_profiles (owner_user_id, data_json, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(owner_user_id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at`)
      .run(owner, JSON.stringify(profile), now);
    if (filterKey(before) !== filterKey(profile)) db.prepare('DELETE FROM job_left_out WHERE owner_user_id = ?').run(owner);
    // Points belong to the facts they were given for.
    if (before.about.trim() !== profile.about.trim()) {
      db.prepare(`UPDATE job_adverts SET score = NULL, fit = NULL, drawback = NULL, years = NULL, scored_at = NULL, score_tries = 0
        WHERE owner_user_id = ? AND status = 'new'`).run(owner);
    }
  })();
}

export function ownersWithSearchOn(): string[] {
  const rows = db.prepare('SELECT owner_user_id FROM job_profiles ORDER BY updated_at').all() as Array<{ owner_user_id: string }>;
  return rows.map((r) => r.owner_user_id).filter((owner) => getProfile(owner).enabled);
}

// ── Adverts ────────────────────────────────────────────────────────────────

const idKey = (source: string, sourceId: string): string => `${source}\n${sourceId}`;

/** The adverts already stored or left out, as `source\nid`. */
export function knownIds(owner: string): Set<string> {
  const rows = db.prepare(`SELECT source, source_id FROM job_adverts WHERE owner_user_id = @owner
    UNION SELECT source, source_id FROM job_left_out WHERE owner_user_id = @owner`).all({ owner }) as Array<{ source: string; source_id: string }>;
  return new Set(rows.map((r) => idKey(r.source, r.source_id)));
}
export const listingKey = (l: Pick<Listing, 'source' | 'sourceId'>): string => idKey(l.source, l.sourceId);

export function addJob(owner: string, l: Listing, remote: Remote, now: number): void {
  db.prepare(`INSERT INTO job_adverts
    (owner_user_id, source, source_id, title, company, location, remote, work_time, url, advert_text, posted_at, expires_at, found_at, checked_at, dup_key)
    VALUES (@owner, @source, @sourceId, @title, @company, @location, @remote, @workTime, @url, @text, @postedAt, @expiresAt, @now, @now, @dup)
    ON CONFLICT(owner_user_id, source, source_id) DO NOTHING`).run({
    owner, source: l.source, sourceId: l.sourceId, title: l.title, company: l.company, location: l.location, remote,
    workTime: l.workTime, url: l.url, text: (l.text ?? '').slice(0, 12_000), postedAt: l.postedAt, expiresAt: l.expiresAt, now,
    dup: duplicateKey(l.company, l.title),
  });
}

export function leaveOut(owner: string, l: Pick<Listing, 'source' | 'sourceId'>, now: number): void {
  db.prepare('INSERT OR REPLACE INTO job_left_out (owner_user_id, source, source_id, at) VALUES (?, ?, ?, ?)').run(owner, l.source, l.sourceId, now);
}

export function listJobs(owner: string, status?: JobStatus): JobRow[] {
  return db.prepare(`SELECT * FROM job_adverts WHERE owner_user_id = @owner AND (@status IS NULL OR status = @status)
    ORDER BY COALESCE(posted_at, found_at) DESC, id DESC`).all({ owner, status: status ?? null }) as JobRow[];
}

export function getJob(owner: string, id: number): JobRow | null {
  return (db.prepare('SELECT * FROM job_adverts WHERE owner_user_id = ? AND id = ?').get(owner, id) as JobRow | undefined) ?? null;
}

export type JobGroup = { job: JobRow; also: JobRow[] };

/**
 * Entries as a person reads them: the same firm and title on ANOTHER board is named under the first one, never
 * dropped. Two adverts of one board stay apart (they are two jobs, often in two towns), and so do two statuses.
 */
export function groupJobs(rows: readonly JobRow[]): JobGroup[] {
  const groups: JobGroup[] = [];
  const byKey = new Map<string, JobGroup[]>();
  for (const job of rows) {
    const key = job.dup_key ? `${job.status}|${job.dup_key}` : '';
    const open = key ? byKey.get(key)?.find((g) => g.job.source !== job.source && g.also.every((a) => a.source !== job.source)) : undefined;
    if (open) { open.also.push(job); continue; }
    const group = { job, also: [] };
    groups.push(group);
    if (key) byKey.set(key, [...(byKey.get(key) ?? []), group]);
  }
  // The entry with points speaks for its group.
  return groups.map((g) => {
    const all = [g.job, ...g.also];
    const best = all.reduce((a, b) => ((b.score ?? -1) > (a.score ?? -1) ? b : a));
    return { job: best, also: all.filter((j) => j !== best) };
  });
}

/** Local calendar day, `YYYY-MM-DD`. */
export function dayOf(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export type JobChange = { status?: JobStatus; note?: string; appliedOn?: string | null };

/** Applies to the whole entry: a job hidden here does not come back from the other board. Null when not the owner's. */
export function changeJob(owner: string, id: number, change: JobChange, now = Date.now()): JobRow | null {
  const job = getJob(owner, id);
  if (!job) return null;
  const group = groupJobs(listJobs(owner, job.status)).find((g) => g.job.id === id || g.also.some((a) => a.id === id));
  const ids = group ? [group.job.id, ...group.also.map((a) => a.id)] : [id];
  const status = change.status ?? job.status;
  const appliedOn = change.appliedOn !== undefined ? change.appliedOn
    : status === 'applied' && !job.applied_on ? dayOf(now) : job.applied_on;
  const update = db.prepare(`UPDATE job_adverts SET status = @status, status_at = CASE WHEN status = @status THEN status_at ELSE @now END,
    note = @note, applied_on = @appliedOn WHERE owner_user_id = @owner AND id = @id`);
  db.transaction(() => {
    for (const one of ids) update.run({ owner, id: one, status, now, note: change.note ?? job.note, appliedOn });
  })();
  return getJob(owner, id);
}

export function markExpired(owner: string, id: number, now: number): void {
  db.prepare('UPDATE job_adverts SET expired_at = ?, checked_at = ? WHERE owner_user_id = ? AND id = ?').run(now, now, owner, id);
}
export function markChecked(owner: string, id: number, now: number): void {
  db.prepare('UPDATE job_adverts SET checked_at = ? WHERE owner_user_id = ? AND id = ?').run(now, owner, id);
}
/** Adverts whose own end date has passed; returns how many. */
export function expireByDate(owner: string, now: number): number {
  return db.prepare('UPDATE job_adverts SET expired_at = @now WHERE owner_user_id = @owner AND expired_at IS NULL AND expires_at < @now')
    .run({ owner, now }).changes;
}
/** Still open adverts a person may act on, the longest unchecked first. */
export function dueForCheck(owner: string, before: number, limit: number): JobRow[] {
  return db.prepare(`SELECT * FROM job_adverts WHERE owner_user_id = ? AND expired_at IS NULL AND status IN ('new', 'saved') AND checked_at < ?
    ORDER BY checked_at LIMIT ?`).all(owner, before, limit) as JobRow[];
}

export type Points = { score: number; fit: string; drawback: string; years: number | null };
export function setPoints(owner: string, id: number, p: Points, now: number): void {
  db.prepare('UPDATE job_adverts SET score = ?, fit = ?, drawback = ?, years = ?, scored_at = ? WHERE owner_user_id = ? AND id = ?')
    .run(p.score, p.fit, p.drawback, p.years, now, owner, id);
}
export function countTry(owner: string, ids: readonly number[]): void {
  const stmt = db.prepare('UPDATE job_adverts SET score_tries = score_tries + 1 WHERE owner_user_id = ? AND id = ?');
  db.transaction(() => { for (const id of ids) stmt.run(owner, id); })();
}
export function markBriefed(owner: string, ids: readonly number[], day: string): void {
  const stmt = db.prepare('UPDATE job_adverts SET briefed_day = ? WHERE owner_user_id = ? AND id = ?');
  db.transaction(() => { for (const id of ids) stmt.run(day, owner, id); })();
}

// ── Runs ───────────────────────────────────────────────────────────────────

type StoredRun = { id: number; kind: 'auto' | 'manual'; started_at: number; ended_at: number | null; state: RunState; result_json: string | null };
function runOf(row: StoredRun): RunRow {
  let result: RunResult | null = null;
  try { result = row.result_json ? JSON.parse(row.result_json) as RunResult : null; } catch { /* an unreadable result is no result */ }
  return { id: row.id, kind: row.kind, startedAt: row.started_at, endedAt: row.ended_at, state: row.state, result };
}

export function startRun(owner: string, kind: 'auto' | 'manual', now: number): number {
  return Number(db.prepare(`INSERT INTO job_runs (owner_user_id, kind, started_at, state) VALUES (?, ?, ?, 'running')`).run(owner, kind, now).lastInsertRowid);
}
export function endRun(owner: string, id: number, state: RunState, result: RunResult | null, now: number): void {
  db.transaction(() => {
    db.prepare('UPDATE job_runs SET state = ?, result_json = ?, ended_at = ? WHERE id = ?').run(state, result ? JSON.stringify(result) : null, now, id);
    db.prepare(`DELETE FROM job_runs WHERE owner_user_id = @owner AND id NOT IN
      (SELECT id FROM job_runs WHERE owner_user_id = @owner ORDER BY id DESC LIMIT ${RUNS_KEPT})`).run({ owner });
    db.prepare('DELETE FROM job_left_out WHERE owner_user_id = ? AND at < ?').run(owner, now - LEFT_OUT_KEPT_MS);
  })();
}
export function lastRun(owner: string): RunRow | null {
  const row = db.prepare('SELECT * FROM job_runs WHERE owner_user_id = ? ORDER BY id DESC LIMIT 1').get(owner) as StoredRun | undefined;
  return row ? runOf(row) : null;
}
/** Runs of a process that is gone (the PC went off meanwhile) ended without a result. */
export function closeInterruptedRuns(now: number): void {
  db.prepare(`UPDATE job_runs SET state = 'stopped', ended_at = ? WHERE state = 'running'`).run(now);
}
