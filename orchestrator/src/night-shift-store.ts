/**
 * What the night shift remembers: one row per night, the order the nights follow, the single
 * continuation of an unfinished video and the person's yes or no. Imports the database only, so
 * the launch and the request guard can ask "is this the night conversation?" without cycles.
 */
import { randomUUID } from 'node:crypto';
import { db } from './db.js';

export type NightKind = 'proposal' | 'video_idea' | 'video_question';
export type NightMode = 'report' | 'on';
/** `missing`: no valid result. It is never shown as finished. */
export type NightState = 'running' | 'done' | 'partial' | 'missing' | 'report';

export const NIGHT_SEQUENCE: ReadonlyArray<NightKind> = ['proposal', 'video_idea', 'proposal', 'video_question'];
/** An unanswered result is gone after this long, without another question. */
export const NIGHT_EXPIRES_MS = 3 * 86_400_000;
/** Titles this old may be proposed again. */
export const NIGHT_TITLES_MS = 60 * 86_400_000;

export const isVideoKind = (kind: NightKind): boolean => kind !== 'proposal';

export type NightRun = {
  id: string;
  /** The end-of-workday run the night belongs to. */
  runId: string;
  missionId: string;
  kind: NightKind;
  mode: NightMode;
  state: NightState;
  /** The conversation did start and may have left work behind. */
  started: boolean;
  /** A valid result: the order of the nights moved on. */
  advanced: boolean;
  folder: string;
  title: string;
  summary: string;
  files: string[];
  sources: string[];
  nextStep: string;
  reason: string;
  startedAt: number;
  endedAt: number | null;
  decision: 'yes' | 'no' | null;
  decidedAt: number | null;
  continuedFrom: string | null;
  /** Projects whose main line changed during the night. */
  changed: string[];
};

db.exec(`
CREATE TABLE IF NOT EXISTS night_shift_runs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  mission_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  mode TEXT NOT NULL,
  state TEXT NOT NULL,
  started INTEGER NOT NULL DEFAULT 0,
  advanced INTEGER NOT NULL DEFAULT 0,
  folder TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  files_json TEXT NOT NULL DEFAULT '[]',
  sources_json TEXT NOT NULL DEFAULT '[]',
  next_step TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  decision TEXT,
  decided_at INTEGER,
  continued_from TEXT,
  changed_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_night_shift_runs_mission ON night_shift_runs(mission_id);
`);

type Row = {
  id: string; run_id: string; mission_id: string; kind: string; mode: string; state: string; started: number;
  advanced: number; folder: string; title: string; summary: string; files_json: string; sources_json: string;
  next_step: string; reason: string; started_at: number; ended_at: number | null; decision: string | null;
  decided_at: number | null; continued_from: string | null; changed_json: string;
};

function list(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

const fromRow = (r: Row): NightRun => ({
  id: r.id, runId: r.run_id, missionId: r.mission_id, kind: r.kind as NightKind, mode: r.mode as NightMode,
  state: r.state as NightState, started: r.started === 1, advanced: r.advanced === 1, folder: r.folder,
  title: r.title, summary: r.summary, files: list(r.files_json), sources: list(r.sources_json),
  nextStep: r.next_step, reason: r.reason, startedAt: r.started_at, endedAt: r.ended_at,
  decision: r.decision === 'yes' || r.decision === 'no' ? r.decision : null, decidedAt: r.decided_at,
  continuedFrom: r.continued_from, changed: list(r.changed_json),
});

const one = (sql: string, ...args: unknown[]): NightRun | null => {
  const row = db.prepare(sql).get(...args) as Row | undefined;
  return row ? fromRow(row) : null;
};

const many = (sql: string, ...args: unknown[]): NightRun[] => (db.prepare(sql).all(...args) as Row[]).map(fromRow);

export function getNightRun(id: string): NightRun | null {
  return one('SELECT * FROM night_shift_runs WHERE id = ?', id);
}

export function createNightRun(input: {
  runId: string; missionId: string; kind: NightKind; mode: NightMode; folder: string;
  continuedFrom: string | null; startedAt: number;
}): NightRun {
  const id = randomUUID();
  db.prepare(`INSERT INTO night_shift_runs (id, run_id, mission_id, kind, mode, state, folder, continued_from, started_at)
    VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?)`)
    .run(id, input.runId, input.missionId, input.kind, input.mode, input.folder, input.continuedFrom, input.startedAt);
  return getNightRun(id)!;
}

export type NightPatch = Partial<Pick<NightRun,
  'state' | 'started' | 'advanced' | 'title' | 'summary' | 'files' | 'sources' | 'nextStep' | 'reason' | 'endedAt' | 'changed'>>;

export function updateNightRun(id: string, patch: NightPatch): void {
  const run = getNightRun(id);
  if (!run) return;
  const next = { ...run, ...patch };
  db.prepare(`UPDATE night_shift_runs SET state = ?, started = ?, advanced = ?, title = ?, summary = ?, files_json = ?,
    sources_json = ?, next_step = ?, reason = ?, ended_at = ?, changed_json = ? WHERE id = ?`)
    .run(next.state, next.started ? 1 : 0, next.advanced ? 1 : 0, next.title, next.summary, JSON.stringify(next.files),
      JSON.stringify(next.sources), next.nextStep, next.reason, next.endedAt, JSON.stringify(next.changed), id);
}

/** The mode of the night whose conversation this is; null for every other mission. */
export function nightModeOfMission(missionId: string): NightMode | null {
  if (!missionId) return null;
  const row = db.prepare('SELECT mode FROM night_shift_runs WHERE mission_id = ? LIMIT 1').get(missionId) as { mode: string } | undefined;
  return row ? row.mode as NightMode : null;
}

export function runningNights(): NightRun[] {
  return many(`SELECT * FROM night_shift_runs WHERE state = 'running'`);
}

/**
 * What the next night does. The kind follows the sequence, which counts nights with a valid result.
 * In a video night an unfinished video goes first, with its own kind and folder, and only once.
 */
export function planNight(): { kind: NightKind; continues: NightRun | null } {
  const { n } = db.prepare(`SELECT COUNT(*) AS n FROM night_shift_runs WHERE mode = 'on' AND advanced = 1`).get() as { n: number };
  const kind = NIGHT_SEQUENCE[n % NIGHT_SEQUENCE.length]!;
  if (!isVideoKind(kind)) return { kind, continues: null };
  const last = one(`SELECT * FROM night_shift_runs WHERE mode = 'on' AND kind != 'proposal' AND started = 1
    AND state != 'running' ORDER BY started_at DESC, rowid DESC LIMIT 1`);
  if (!last || last.state === 'done' || last.continuedFrom) return { kind, continues: null };
  return { kind: last.kind, continues: last };
}

/** Titles the person has seen lately, the refused ones apart. */
export function recentTitles(now: number): { shown: string[]; rejected: string[] } {
  const rows = many(`SELECT * FROM night_shift_runs WHERE mode = 'on' AND title != '' AND started_at >= ?
    ORDER BY started_at DESC LIMIT 60`, now - NIGHT_TITLES_MS);
  const rejected = [...new Set(rows.filter((r) => r.decision === 'no').map((r) => r.title))];
  const shown = [...new Set(rows.filter((r) => r.decision !== 'no').map((r) => r.title))].filter((t) => !rejected.includes(t));
  return { shown, rejected };
}

/** Whether the person can still say yes or no: a finished result, or a proposal that is partly ready by design. */
export function canDecide(run: NightRun, now: number): boolean {
  if (run.mode !== 'on' || run.decision !== null || run.endedAt === null || now - run.endedAt >= NIGHT_EXPIRES_MS) return false;
  return run.state === 'done' || (run.state === 'partial' && run.kind === 'proposal');
}

/** The one night of the morning line: the newest open decision, else what the newest night has to say. */
export function morningNight(now: number): NightRun | null {
  const fresh = many(`SELECT * FROM night_shift_runs WHERE ended_at IS NOT NULL AND ended_at > ? AND state != 'running'
    ORDER BY started_at DESC, rowid DESC`, now - NIGHT_EXPIRES_MS);
  const open = fresh.find((r) => canDecide(r, now));
  if (open) return open;
  const latest = fresh[0];
  return latest && latest.decision === null ? latest : null;
}

export function decideNight(id: string, decision: 'yes' | 'no', now: number): boolean {
  const run = getNightRun(id);
  if (!run || !canDecide(run, now)) return false;
  return db.prepare('UPDATE night_shift_runs SET decision = ?, decided_at = ? WHERE id = ? AND decision IS NULL')
    .run(decision, now, id).changes === 1;
}

export function resetNightShiftForTest(): void {
  db.prepare('DELETE FROM night_shift_runs').run();
}
