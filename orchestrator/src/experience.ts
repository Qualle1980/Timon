/**
 * Append-only ledger of how a task run ended, so a later reader can see which
 * worker, backend and model do which kind of task well.
 *
 * One row per run. The run key is `(task_id, mission_id)`, with an empty
 * mission standing in for a close that never had one (see the unique index in
 * db.ts). A second call for the same run returns the row already stored.
 *
 * Task statuses are only PENDING, IN_PROGRESS, DONE and BLOCKED. The
 * interruption path treats DONE and BLOCKED as the terminal ones. There is no
 * task status for failure or cancellation; those are interruption reasons on a
 * BLOCKED task:
 *
 *   DONE                                      → done
 *   BLOCKED + user_stop or stopped           → cancelled
 *   BLOCKED + any other interrupted_reason   → failed
 *   BLOCKED + no interrupted_reason          → blocked
 *   PENDING, IN_PROGRESS                     → not recorded
 *
 * `user_stop` is a mission stopped by hand, `stopped` a turn cut by hand. Both
 * leave the task BLOCKED and are not replayed. DONE always wins: the agent
 * closed the task, and a system death does not override that close.
 *
 * retries is the larger of `tasks.requeue_count` (system deaths since the last
 * human restart) and the number of earlier missions of the task. A re-dispatch
 * does not bump `requeue_count`, but it does leave another mission, and that
 * attempt is what the new row counts.
 *
 * cost_usd sums `missions.total_cost_usd` over the missions of this run. That
 * is the column the daemon fills, rolled up from `turn_usage.cost_usd`;
 * missions have no `cost_usd` column. NULL means unknown: one unknown mission
 * makes the run unknown, and a known 0 stays 0. Missions already covered by
 * an earlier row of this task (they started at or before that row's end) are
 * not added again.
 *
 * duration_ms is `now - tasks.started_at`. `started_at` is the first dispatch
 * and is never cleared. NULL when the task never started.
 *
 * The task chain calls `recordTaskExperience` when a run ends DONE; a block
 * is recorded as it happens (`watchTaskExperience`).
 */
import { randomUUID } from 'node:crypto';
import { db, dbApi, ownerSql, type DbViewer, type MissionRow, type TaskRow } from './db.js';
import { bus, type BusEvent } from './bus.js';

export const EXPERIENCE_OUTCOMES = ['done', 'failed', 'cancelled', 'blocked'] as const;
export type ExperienceOutcome = (typeof EXPERIENCE_OUTCOMES)[number];

export type ExperienceRow = {
  id: string;
  task_id: string;
  mission_id: string | null;
  task_type: string | null;
  project: string | null;
  agent_name: string | null;
  backend: string | null;
  model: string | null;
  outcome: ExperienceOutcome;
  retries: number;
  duration_ms: number | null;
  cost_usd: number | null;
  ended_at: number;
  owner_user_id: string | null;
};

export type ExperienceFilter = {
  taskType?: string;
  agentName?: string;
  project?: string;
  /** Keep rows whose `ended_at` is at or after this epoch millisecond. */
  sinceMs?: number;
  /** `listExperience` only. Default 50, never above 200. */
  limit?: number;
};

export type ExperienceSummary = {
  task_type: string | null;
  agent_name: string | null;
  backend: string | null;
  model: string | null;
  runs: number;
  done: number;
  failed: number;
  cancelled: number;
  blocked: number;
  /** `done / runs`. A cancelled, failed or blocked run is not a success. */
  success_rate: number;
  /** Median of the known durations. NULL when the group has none. */
  median_duration_ms: number | null;
  /** Sum of the known costs. NULL when the group has no cost at all. */
  total_cost_usd: number | null;
  /** Mean of the known costs. NULL when the group has no cost at all. */
  average_cost_usd: number | null;
  average_retries: number;
};

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

/** Human stops. Anything else on `interrupted_reason` is a system death. */
const HUMAN_STOP = new Set(['user_stop', 'stopped']);

const selectRun = db.prepare(
  `SELECT * FROM task_experience WHERE task_id = ? AND IFNULL(mission_id, '') = ?`,
);
const selectPriorEnd = db.prepare(
  `SELECT ended_at FROM task_experience
    WHERE task_id = ? AND IFNULL(mission_id, '') <> ?
    ORDER BY ended_at DESC, id DESC LIMIT 1`,
);
const insertRun = db.prepare(
  `INSERT OR IGNORE INTO task_experience (
      id, task_id, mission_id, task_type, project, agent_name, backend, model,
      outcome, retries, duration_ms, cost_usd, ended_at, owner_user_id
    ) VALUES (
      @id, @task_id, @mission_id, @task_type, @project, @agent_name, @backend, @model,
      @outcome, @retries, @duration_ms, @cost_usd, @ended_at, @owner_user_id
    )`,
);
const latestTurn = db.prepare(
  `SELECT backend, used_model, requested_model FROM turn_usage
    WHERE mission_id = ? ORDER BY event_id DESC LIMIT 1`,
);

type TurnHint = {
  backend: string | null;
  used_model: string | null;
  requested_model: string | null;
};

function textOrNull(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || value === '') return null;
  return value;
}

function outcomeOf(task: TaskRow): ExperienceOutcome | null {
  if (task.status === 'DONE') return 'done';
  if (task.status !== 'BLOCKED') return null;
  if (task.interrupted_reason != null && HUMAN_STOP.has(task.interrupted_reason)) return 'cancelled';
  if (task.interrupted_reason != null) return 'failed';
  return 'blocked';
}

function missionsFor(task: TaskRow): MissionRow[] {
  const rows = dbApi.listMissionsByTask(task.id);
  if (task.mission_id && !rows.some((m) => m.id === task.mission_id)) {
    const current = dbApi.getMission(task.mission_id);
    if (current) rows.push(current);
  }
  return rows;
}

/**
 * Missions this run may charge. An earlier row already summed every mission
 * that had started by its `ended_at`, so those stay on that row. The current
 * mission is always in, even when the clock ties the previous end.
 */
function costOfRun(taskId: string, missionId: string | null, missions: MissionRow[], now: number): number | null {
  const prior = selectPriorEnd.get(taskId, missionId ?? '') as { ended_at: number } | undefined;
  const included = missions.filter((m) => {
    if (m.id === missionId) return true;
    if (m.started_at > now) return false;
    if (prior && m.started_at <= prior.ended_at) return false;
    return true;
  });
  if (included.length === 0) return null;
  let sum = 0;
  for (const mission of included) {
    if (typeof mission.total_cost_usd !== 'number' || !Number.isFinite(mission.total_cost_usd)) return null;
    sum += mission.total_cost_usd;
  }
  return sum;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

type Bound = { sql: string; params: unknown[] };

function whereOf(filter: ExperienceFilter, viewer?: DbViewer | null): Bound {
  const parts: string[] = [];
  const params: unknown[] = [];
  if (filter.taskType !== undefined) {
    parts.push('task_type = ?');
    params.push(filter.taskType);
  }
  if (filter.agentName !== undefined) {
    parts.push('agent_name = ?');
    params.push(filter.agentName);
  }
  if (filter.project !== undefined) {
    parts.push('project = ?');
    params.push(filter.project);
  }
  if (filter.sinceMs !== undefined) {
    parts.push('ended_at >= ?');
    params.push(filter.sinceMs);
  }
  // Same rule as getTask: no viewer reads every row, a superadmin or
  // `tasks:read:all` too, anyone else only their own. A NULL owner is a system
  // row and stays hidden from a scoped reader.
  const owner = ownerSql(viewer, 'tasks');
  parts.push(owner.sql);
  params.push(...owner.params);
  return { sql: parts.join(' AND '), params };
}

const writeRun = db.transaction((row: ExperienceRow): ExperienceRow | null => {
  const key = row.mission_id ?? '';
  const already = selectRun.get(row.task_id, key) as ExperienceRow | undefined;
  if (already) return already;
  insertRun.run(row);
  return (selectRun.get(row.task_id, key) as ExperienceRow | undefined) ?? null;
});

/**
 * Record the end of `taskId` at `now`. NULL when the task does not exist or
 * is not terminal. A second call for the same run returns the stored row and
 * does not insert another. Missing backend, model or cost is stored as NULL.
 */
export function recordTaskExperience(taskId: string, now = Date.now()): ExperienceRow | null {
  const task = dbApi.getTask(taskId);
  if (!task) return null;
  const outcome = outcomeOf(task);
  if (!outcome) return null;

  const missions = missionsFor(task);
  const mission = task.mission_id
    ? missions.find((m) => m.id === task.mission_id) ?? dbApi.getMission(task.mission_id)
    : undefined;
  const turn = mission
    ? latestTurn.get(mission.id) as TurnHint | undefined
    : undefined;

  const row: ExperienceRow = {
    id: randomUUID(),
    task_id: task.id,
    mission_id: task.mission_id,
    task_type: task.type,
    project: task.project,
    agent_name: textOrNull(mission?.agent_name) ?? textOrNull(task.agent_name),
    backend: textOrNull(turn?.backend)
      ?? textOrNull(mission?.backend_override)
      ?? textOrNull(task.backend_override),
    model: textOrNull(turn?.used_model)
      ?? textOrNull(mission?.model_override)
      ?? textOrNull(task.model_override)
      ?? textOrNull(turn?.requested_model),
    outcome,
    retries: Math.max(task.requeue_count, Math.max(0, missions.length - 1)),
    duration_ms: typeof task.started_at === 'number' ? now - task.started_at : null,
    cost_usd: costOfRun(task.id, task.mission_id, missions, now),
    ended_at: now,
    owner_user_id: task.owner_user_id,
  };
  return writeRun(row);
}

const selectTaskRuns = db.prepare(
  `SELECT * FROM task_experience WHERE task_id = ? ORDER BY ended_at ASC, id ASC`,
);

/** Every recorded run of one task, oldest first. For the daemon's own use: no viewer is applied. */
export function listTaskRuns(taskId: string): ExperienceRow[] {
  return selectTaskRuns.all(taskId) as ExperienceRow[];
}

/** Newest first. `limit` defaults to 50 and is capped at 200. */
export function listExperience(filter: ExperienceFilter = {}, viewer?: DbViewer | null): ExperienceRow[] {
  const where = whereOf(filter, viewer);
  return db.prepare(
    `SELECT * FROM task_experience WHERE ${where.sql} ORDER BY ended_at DESC, id DESC LIMIT ?`,
  ).all(...where.params, clampLimit(filter.limit)) as ExperienceRow[];
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const left = sorted[mid - 1];
  const right = sorted[mid];
  if (left === undefined || right === undefined) return null;
  // Even count: the mean of the two central values, the ordinary median.
  return (left + right) / 2;
}

function groupKey(row: ExperienceRow): string {
  return JSON.stringify([row.task_type, row.agent_name, row.backend, row.model]);
}

/**
 * One line per worker / backend / model / task type. Costs and durations that
 * were never recorded stay out of the averages; a group with no cost reports
 * null rather than 0. `limit` is ignored: the summary is the whole match.
 */
export function summarizeExperience(filter: ExperienceFilter = {}, viewer?: DbViewer | null): ExperienceSummary[] {
  const where = whereOf(filter, viewer);
  const rows = db.prepare(
    `SELECT * FROM task_experience WHERE ${where.sql}`,
  ).all(...where.params) as ExperienceRow[];

  type Bucket = ExperienceSummary & { durations: number[]; costs: number[]; retrySum: number };
  const buckets = new Map<string, Bucket>();
  for (const row of rows) {
    const key = groupKey(row);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        task_type: row.task_type,
        agent_name: row.agent_name,
        backend: row.backend,
        model: row.model,
        runs: 0,
        done: 0,
        failed: 0,
        cancelled: 0,
        blocked: 0,
        success_rate: 0,
        median_duration_ms: null,
        total_cost_usd: null,
        average_cost_usd: null,
        average_retries: 0,
        durations: [],
        costs: [],
        retrySum: 0,
      };
      buckets.set(key, bucket);
    }
    bucket.runs += 1;
    if (row.outcome === 'done') bucket.done += 1;
    else if (row.outcome === 'failed') bucket.failed += 1;
    else if (row.outcome === 'cancelled') bucket.cancelled += 1;
    else bucket.blocked += 1;
    if (typeof row.duration_ms === 'number' && Number.isFinite(row.duration_ms)) bucket.durations.push(row.duration_ms);
    if (typeof row.cost_usd === 'number' && Number.isFinite(row.cost_usd)) bucket.costs.push(row.cost_usd);
    bucket.retrySum += row.retries;
  }

  const summaries: ExperienceSummary[] = [];
  for (const bucket of buckets.values()) {
    const total = bucket.costs.length === 0 ? null : bucket.costs.reduce((sum, cost) => sum + cost, 0);
    summaries.push({
      task_type: bucket.task_type,
      agent_name: bucket.agent_name,
      backend: bucket.backend,
      model: bucket.model,
      runs: bucket.runs,
      done: bucket.done,
      failed: bucket.failed,
      cancelled: bucket.cancelled,
      blocked: bucket.blocked,
      success_rate: bucket.done / bucket.runs,
      median_duration_ms: median(bucket.durations),
      total_cost_usd: total,
      average_cost_usd: total === null ? null : total / bucket.costs.length,
      average_retries: bucket.retrySum / bucket.runs,
    });
  }
  summaries.sort((a, b) =>
    b.runs - a.runs
    || (a.task_type ?? '').localeCompare(b.task_type ?? '')
    || (a.agent_name ?? '').localeCompare(b.agent_name ?? '')
    || (a.backend ?? '').localeCompare(b.backend ?? '')
    || (a.model ?? '').localeCompare(b.model ?? ''),
  );
  return summaries;
}

/** Records an end without ever failing the caller: the ledger is a side record, never part of the task's flow. */
export function recordTaskExperienceSafely(taskId: string): void {
  try {
    recordTaskExperience(taskId);
  } catch (err) {
    console.error(`[experience] could not record the end of task ${taskId}: ${(err as Error).message}`);
  }
}

/**
 * Records every block as it happens. A DONE task is recorded by the task chain once its
 * verification has run, because that verification can still take the close back to BLOCKED:
 * recording DONE at `task_done` would keep a `done` row for a run that ended blocked.
 */
export function watchTaskExperience(): () => void {
  const onEvent = (ev: BusEvent): void => {
    if (ev.kind === 'task_blocked') recordTaskExperienceSafely(ev.taskId);
  };
  bus.on('event', onEvent);
  return () => { bus.off('event', onEvent); };
}
