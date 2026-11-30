/**
 * P22 S1 — per-root-task budget: data and pure check (VISION-007).
 *
 * A budget belongs to a verification root (the original code task). Spent
 * counts every mission of that root and of its review / iteration children,
 * including requeues (several missions on the same task). Limit 0 is off.
 * Unknown token totals stay null: they never count as 0 and never block.
 *
 * Enforcement (dispatcher, spawn, reaper) is S2.
 */
import type Database from 'better-sqlite3';
import { daemonMessage, type DaemonMessage } from './daemon-message.js';

/** Limit fields a person (or unattended defaults) may set on a root task. */
export type BudgetLimits = {
  max_missions: number;
  max_wall_ms: number;
  max_turns: number;
  max_children_per_mission: number;
  /** null or 0 = off. */
  max_tokens: number | null;
  reason: string;
};

/** What `spentForRoot` (and S2 spawn checks) feed into `checkBudget`. */
export type BudgetSpent = {
  missions: number;
  wall_ms: number;
  turns: number;
  /** Children of the parent mission under check; 0 when not applicable. */
  children: number;
  /** null = unknown; never coerced to 0. */
  tokens: number | null;
};

export type BudgetOk = { ok: true };
export type BudgetExceeded = {
  ok: false;
  limit: 'max_missions' | 'max_wall_ms' | 'max_turns' | 'max_children_per_mission' | 'max_tokens';
  used: number;
  max: number;
  reason: string;
};
export type BudgetCheck = BudgetOk | BudgetExceeded;

export type TaskBudgetRow = {
  root_task_id: string;
  max_missions: number;
  max_wall_ms: number;
  max_turns: number;
  max_children_per_mission: number;
  max_tokens: number | null;
  reason: string;
  set_by: string;
  created_at: number;
};

/** Purely additive; older daemons ignore the table (not DESTRUCTIVE_MIGRATIONS). */
export const TASK_BUDGET_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS task_budgets (
  root_task_id TEXT PRIMARY KEY,
  max_missions INTEGER NOT NULL,
  max_wall_ms INTEGER NOT NULL,
  max_turns INTEGER NOT NULL,
  max_children_per_mission INTEGER NOT NULL,
  max_tokens INTEGER,
  reason TEXT NOT NULL,
  set_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

export function initTaskBudgetSchema(db: Database.Database): void {
  db.exec(TASK_BUDGET_TABLE_SQL);
}

/**
 * Compare limits to spent. A limit of 0 (or null tokens cap) is off. At-or-over
 * the ceiling fails so the next spawn / tick can refuse before crossing it.
 */
export function checkBudget(limits: BudgetLimits, spent: BudgetSpent): BudgetCheck {
  const reason = limits.reason;
  const checks: Array<{ limit: BudgetExceeded['limit']; used: number; max: number }> = [
    { limit: 'max_missions', used: spent.missions, max: limits.max_missions },
    { limit: 'max_wall_ms', used: spent.wall_ms, max: limits.max_wall_ms },
    { limit: 'max_turns', used: spent.turns, max: limits.max_turns },
    { limit: 'max_children_per_mission', used: spent.children, max: limits.max_children_per_mission },
  ];
  for (const c of checks) {
    if (c.max > 0 && c.used >= c.max) {
      return { ok: false, limit: c.limit, used: c.used, max: c.max, reason };
    }
  }
  const tokenMax = limits.max_tokens ?? 0;
  if (tokenMax > 0 && spent.tokens != null && spent.tokens >= tokenMax) {
    return { ok: false, limit: 'max_tokens', used: spent.tokens, max: tokenMax, reason };
  }
  return { ok: true };
}

/** Daemon message for a blocked task; params match `daemonMessages.task_budget_exceeded`. */
export function taskBudgetExceededMessage(failure: BudgetExceeded): DaemonMessage {
  return daemonMessage('task_budget_exceeded', {
    limit: failure.limit,
    used: failure.used,
    max: failure.max,
    reason: failure.reason,
  });
}

/**
 * Sum missions, wall time, turns and tokens over the root task and every task
 * that points at it through `verification_root_id` (review, iteration, …).
 * Several missions on one task (requeues) all count.
 */
export function spentForRoot(db: Database.Database, rootTaskId: string, at: number = Date.now()): BudgetSpent {
  const taskIds = (
    db.prepare(
      `SELECT id FROM tasks WHERE id = ? OR verification_root_id = ?`,
    ).all(rootTaskId, rootTaskId) as { id: string }[]
  ).map((r) => r.id);

  if (taskIds.length === 0) {
    return { missions: 0, wall_ms: 0, turns: 0, children: 0, tokens: null };
  }

  const placeholders = taskIds.map(() => '?').join(',');
  const missions = db.prepare(
    `SELECT id, started_at, ended_at, tokens_in, tokens_out
       FROM missions WHERE task_id IN (${placeholders})`,
  ).all(...taskIds) as Array<{
    id: string;
    started_at: number;
    ended_at: number | null;
    tokens_in: number | null;
    tokens_out: number | null;
  }>;

  let wall_ms = 0;
  let tokens: number | null = 0;
  for (const m of missions) {
    const end = m.ended_at ?? at;
    wall_ms += Math.max(0, end - m.started_at);
    if (m.tokens_in == null || m.tokens_out == null) tokens = null;
    else if (tokens != null) tokens += m.tokens_in + m.tokens_out;
  }
  if (missions.length === 0) tokens = null;

  const missionIds = missions.map((m) => m.id);
  let turns = 0;
  if (missionIds.length > 0) {
    const turnPlaceholders = missionIds.map(() => '?').join(',');
    turns = (
      db.prepare(
        `SELECT COUNT(*) AS n FROM turn_usage WHERE replayed = 0 AND mission_id IN (${turnPlaceholders})`,
      ).get(...missionIds) as { n: number }
    ).n;
  }

  return {
    missions: missions.length,
    wall_ms,
    turns,
    children: 0,
    tokens,
  };
}

/** Reject empty/whitespace reasons (E3). */
export function assertBudgetReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) throw new Error('task budget requires a non-empty reason');
  return trimmed;
}

export function setTaskBudget(db: Database.Database, row: TaskBudgetRow): void {
  const reason = assertBudgetReason(row.reason);
  db.prepare(
    `INSERT INTO task_budgets (
       root_task_id, max_missions, max_wall_ms, max_turns, max_children_per_mission,
       max_tokens, reason, set_by, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(root_task_id) DO UPDATE SET
       max_missions = excluded.max_missions,
       max_wall_ms = excluded.max_wall_ms,
       max_turns = excluded.max_turns,
       max_children_per_mission = excluded.max_children_per_mission,
       max_tokens = excluded.max_tokens,
       reason = excluded.reason,
       set_by = excluded.set_by,
       created_at = excluded.created_at`,
  ).run(
    row.root_task_id,
    row.max_missions,
    row.max_wall_ms,
    row.max_turns,
    row.max_children_per_mission,
    row.max_tokens,
    reason,
    row.set_by,
    row.created_at,
  );
}

export function getTaskBudget(db: Database.Database, rootTaskId: string): TaskBudgetRow | null {
  const row = db.prepare(`SELECT * FROM task_budgets WHERE root_task_id = ?`).get(rootTaskId) as TaskBudgetRow | undefined;
  return row ?? null;
}
