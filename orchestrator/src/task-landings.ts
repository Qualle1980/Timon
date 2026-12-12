/**
 * Per-task landing rows for fenced Windows code/merge missions (P16 §2.5, P16d-5).
 *
 * A fifth TaskStatus would touch the dispatcher, pipeline rules and the UI in
 * dozens of places. This table lives beside the task: open at mission start,
 * submit on `task done --merged-sha`, resume through import → land. Created
 * here on first use (same pattern as operator-scripts), never in db.ts.
 * The kanban routes submit, `landing-pump.ts` imports and lands, the
 * dispatcher opens a row when a fenced mission takes its slot.
 */
import { db } from './db.js';
import type { WorkerSlotId } from './host/windows-fence-manifest.js';

export type LandingState = 'result_submitted' | 'imported' | 'landed' | 'landing_failed';

export type TaskLanding = {
  task_id: string;
  mission_id: string;
  slot: WorkerSlotId;
  base_branch: string;
  base_sha: string;
  result_sha: string | null;
  state: LandingState;
  reason: string | null;
  landed_sha: string | null;
  attempts: number;
  updated_at: number;
};

const TABLE_SQL = `
CREATE TABLE IF NOT EXISTS task_landings (
  task_id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL,
  slot TEXT NOT NULL CHECK (slot IN ('w1', 'w2', 'w3')),
  base_branch TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  result_sha TEXT,
  state TEXT NOT NULL CHECK (state IN ('result_submitted', 'imported', 'landed', 'landing_failed')),
  reason TEXT,
  landed_sha TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
`;

/**
 * A table created before slot w3 checks `slot IN ('w1', 'w2')`, and SQLite cannot change a CHECK in
 * place: the table is rebuilt with the current one, rows and all, in one transaction.
 */
function widenSlotCheck(): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'task_landings'").get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'w3'")) return;
  db.transaction(() => {
    db.exec('ALTER TABLE task_landings RENAME TO task_landings_before_w3');
    db.exec(TABLE_SQL);
    db.exec('INSERT INTO task_landings SELECT task_id, mission_id, slot, base_branch, base_sha, result_sha, state, reason, landed_sha, attempts, updated_at FROM task_landings_before_w3');
    db.exec('DROP TABLE task_landings_before_w3');
  })();
}

let ready = false;
function ensure(): void {
  if (ready) return;
  db.exec(TABLE_SQL);
  widenSlotCheck();
  ready = true;
}

type Row = TaskLanding;

function fromRow(row: Row): TaskLanding {
  return { ...row };
}

/**
 * Opens a landing row when a fenced code/merge mission starts (Teil B). False, and the row
 * untouched, while it holds a submitted result that has not landed: reopening it erased that
 * result (App-Test 8, 05/12/2026). `dropHeldResult` is a person's explicit way to let it go.
 */
export function openLanding(row: Pick<TaskLanding, 'task_id' | 'mission_id' | 'slot' | 'base_branch' | 'base_sha'>): boolean {
  ensure();
  const now = Date.now();
  return db.prepare(`
    INSERT INTO task_landings (task_id, mission_id, slot, base_branch, base_sha, result_sha, state, reason, landed_sha, attempts, updated_at)
    VALUES (?, ?, ?, ?, ?, NULL, 'result_submitted', NULL, NULL, 0, ?)
    ON CONFLICT(task_id) DO UPDATE SET
      mission_id = excluded.mission_id,
      slot = excluded.slot,
      base_branch = excluded.base_branch,
      base_sha = excluded.base_sha,
      result_sha = NULL,
      state = 'result_submitted',
      reason = NULL,
      landed_sha = NULL,
      -- Kept: a start after a base move is its retry, and the second move blocks the task.
      attempts = task_landings.attempts,
      updated_at = excluded.updated_at
    WHERE task_landings.result_sha IS NULL OR task_landings.state = 'landed'
  `).run(row.task_id, row.mission_id, row.slot, row.base_branch, row.base_sha, now).changes > 0;
}

/**
 * Lets go of a submitted result that has not landed, with the reason: a person sent the task
 * back for a new run. True when there was one. The next mission start reopens the row.
 */
export function dropHeldResult(taskId: string, reason: string): boolean {
  ensure();
  return db.prepare(`
    UPDATE task_landings SET result_sha = NULL, state = 'result_submitted', reason = ?, updated_at = ?
     WHERE task_id = ? AND result_sha IS NOT NULL AND state <> 'landed'
  `).run(reason, Date.now(), taskId).changes > 0;
}

export function landingOf(taskId: string): TaskLanding | null {
  ensure();
  const row = db.prepare('SELECT * FROM task_landings WHERE task_id = ?').get(taskId) as Row | undefined;
  return row ? fromRow(row) : null;
}

/**
 * Records a submitted result SHA. Null when the task was never opened (not fenced).
 * With `fromMission`, nothing is written unless the row is that mission's: a
 * new mission may reopen the row between the route's check and this write.
 */
export function submitResult(taskId: string, sha: string, fromMission?: string): TaskLanding | null {
  ensure();
  const existing = landingOf(taskId);
  if (!existing) return null;
  const now = Date.now();
  db.prepare(`
    UPDATE task_landings
    SET result_sha = ?, state = 'result_submitted', reason = NULL, updated_at = ?
    WHERE task_id = ? AND state <> 'landed' AND (? IS NULL OR mission_id = ?)
  `).run(sha, now, taskId, fromMission ?? null, fromMission ?? null);
  return landingOf(taskId);
}

/**
 * Conditional state move: UPDATE … WHERE state = from. False when the row is
 * missing or already past `from` (two pumps must not land the same task).
 */
export function moveLanding(
  taskId: string,
  from: LandingState,
  to: LandingState,
  patch?: Partial<TaskLanding>,
): boolean {
  ensure();
  const now = Date.now();
  const sets: string[] = ['state = ?', 'updated_at = ?'];
  const values: unknown[] = [to, now];
  if (patch) {
    if (patch.result_sha !== undefined) { sets.push('result_sha = ?'); values.push(patch.result_sha); }
    if (patch.reason !== undefined) { sets.push('reason = ?'); values.push(patch.reason); }
    if (patch.landed_sha !== undefined) { sets.push('landed_sha = ?'); values.push(patch.landed_sha); }
    if (patch.attempts !== undefined) { sets.push('attempts = ?'); values.push(patch.attempts); }
    if (patch.base_sha !== undefined) { sets.push('base_sha = ?'); values.push(patch.base_sha); }
    if (patch.base_branch !== undefined) { sets.push('base_branch = ?'); values.push(patch.base_branch); }
    if (patch.mission_id !== undefined) { sets.push('mission_id = ?'); values.push(patch.mission_id); }
    if (patch.slot !== undefined) { sets.push('slot = ?'); values.push(patch.slot); }
  }
  values.push(taskId, from);
  const result = db.prepare(
    `UPDATE task_landings SET ${sets.join(', ')} WHERE task_id = ? AND state = ?`,
  ).run(...values);
  return result.changes > 0;
}

/** Rows the landing pump may resume: submitted, imported, or a failed attempt. */
export function landingsToResume(): TaskLanding[] {
  ensure();
  return (db.prepare(`
    SELECT * FROM task_landings
    WHERE state IN ('imported', 'landing_failed')
       OR (state = 'result_submitted' AND result_sha IS NOT NULL)
    ORDER BY updated_at ASC
  `).all() as Row[]).map(fromRow);
}

/**
 * A submitted result the landing pump still owns: the task stays IN_PROGRESS
 * while its mission is gone, and nothing else may close or requeue it.
 */
export function landingHolds(taskId: string): boolean {
  const row = landingOf(taskId);
  return !!row && row.result_sha !== null && row.state !== 'landed';
}

/**
 * Whether any landing row for `missionId` still needs its slot folder (a result
 * submitted or imported, not yet landed). Used before deleting
 * `<slot>\missions\<missionId>`.
 */
export function landingHoldsMission(missionId: string): boolean {
  ensure();
  if (!/^[0-9a-f-]{1,64}$/i.test(missionId)) return false;
  const row = db.prepare(
    `SELECT 1 AS ok FROM task_landings
      WHERE mission_id = ? AND result_sha IS NOT NULL AND state <> 'landed' LIMIT 1`,
  ).get(missionId) as { ok: number } | undefined;
  return !!row;
}

/** Rows whose mission id starts with `prefix` (a launch unit names 8 characters of it). */
export function landingsOfMissionPrefix(prefix: string): TaskLanding[] {
  ensure();
  if (!/^[0-9a-f-]{1,64}$/i.test(prefix)) return [];
  return (db.prepare('SELECT * FROM task_landings WHERE mission_id LIKE ?').all(`${prefix.toLowerCase()}%`) as Row[]).map(fromRow);
}

/**
 * Slots holding the clone of a mission still running: its row is open (no
 * result yet) and its mission has not ended. A requeued task's dead row binds nothing.
 */
export function boundSlotsOfLiveMissions(): Array<TaskLanding['slot']> {
  ensure();
  return (db.prepare(`
    SELECT DISTINCT l.slot AS slot FROM task_landings l
      JOIN missions m ON m.id = l.mission_id
     WHERE l.result_sha IS NULL AND l.state = 'result_submitted' AND m.status = 'running'
  `).all() as Array<{ slot: TaskLanding['slot'] }>).map((r) => r.slot);
}
