/**
 * What the evening closed, put aside or secured, each with its reason and what was there before, so
 * that every step can be taken back. The morning report reads "done overnight" from here.
 */
import { db } from './db.js';

db.exec(`
CREATE TABLE IF NOT EXISTS workday_finish_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  label TEXT NOT NULL,
  project TEXT,
  reason TEXT NOT NULL,
  before_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_workday_finish_log_at ON workday_finish_log(at);
`);

export type FinishKind = 'task' | 'plan' | 'incident' | 'todo' | 'parked' | 'secured' | 'not_secured' | 'would_close';

/** Why a project has no safe copy; the interface has a sentence for each. */
export type NotSecuredWhy = 'no_git' | 'unreadable' | 'paused' | 'same_drive' | 'failed' | 'too_large' | 'no_space';

export type FinishEntry = {
  at: number;
  kind: FinishKind;
  subject: string;
  label: string;
  project: string | null;
  reason: string;
  before: unknown;
};

const insert = db.prepare(
  `INSERT INTO workday_finish_log (at, kind, subject, label, project, reason, before_json) VALUES (?, ?, ?, ?, ?, ?, ?)`,
);
const select = db.prepare(
  `SELECT at, kind, subject, label, project, reason, before_json FROM workday_finish_log WHERE at >= ? ORDER BY id`,
);

export function logFinish(e: Omit<FinishEntry, 'before'> & { before?: unknown }): void {
  insert.run(e.at, e.kind, e.subject, e.label.slice(0, 200), e.project, e.reason.slice(0, 400),
    e.before === undefined ? null : JSON.stringify(e.before));
}

/** The projects whose latest answer since `since` is a safe copy: no list calls them unsaved any more. */
export function securedSince(since: number): Set<string> {
  const out = new Set<string>();
  for (const e of finishSince(since)) {
    if (e.kind === 'secured') out.add(e.label);
    else if (e.kind === 'not_secured') out.delete(e.label);
  }
  return out;
}

/** Whether the entry just before `since` about this project already said the same `why`. */
export function saidBefore(label: string, why: NotSecuredWhy, since: number): boolean {
  const last = finishSince(0).filter((e) => e.at < since && e.label === label && (e.kind === 'secured' || e.kind === 'not_secured')).at(-1);
  return last?.kind === 'not_secured' && (last.before as { why?: NotSecuredWhy } | null)?.why === why;
}

export function finishSince(since: number): FinishEntry[] {
  return (select.all(since) as (Omit<FinishEntry, 'before'> & { before_json: string | null })[])
    .map(({ before_json, ...e }) => ({ ...e, before: before_json ? JSON.parse(before_json) as unknown : null }));
}
