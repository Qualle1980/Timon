/**
 * Reads the measurable facts of one plan of the General (plan §4.4).
 *
 * Every figure comes from columns the daemon itself filled. `chainScoreOf` is
 * injected so this module never reads the `evaluations` table. Ideas adapted
 * from the chain facts reader (`evaluation-facts.ts`).
 */
import { db, dbApi } from './db.js';
import { contextTokensOfAssistant } from './general-context-window.js';
import { initGeneralSchema } from './general/schema.js';
import type { PlanState } from './general/types.js';
import { ensureLessonSchema, VOTE_CORRECTION_LIKE } from './lessons.js';
import { initTurnUsage } from './turn-usage.js';
import type { PlanFacts } from './evaluation-plan-rubric.js';

// Fresh home / early load: the tables this reader needs must exist.
initGeneralSchema(db);
ensureLessonSchema();
initTurnUsage(db);

/** Last N other finished plans of the same general form the baseline. */
const BASELINE_LIMIT = 30;

const TERMINAL_STATES = new Set<PlanState>(['done', 'failed', 'blocked']);

export type ReadPlanFactsOpts = {
  /** Score of one chain root; null when not yet scored. Never invents a figure. */
  chainScoreOf: (rootTaskId: string) => number | null;
  /** Clock for an open plan's person-turn window; default Date.now(). */
  now?: number;
};

type PlanRow = {
  id: string;
  general_id: string;
  goal: string;
  state: PlanState;
  version: number;
  created_at: number;
  updated_at: number;
};

type StepRow = {
  id: string;
  task_id: string | null;
};

type LinkRow = {
  task_id: string;
  step_id: string;
  role: string;
};

type Approval = {
  at: number;
  planVersion: number;
};

function titleOf(goal: string): string {
  const first = goal.split(/\r?\n/, 1)[0] ?? '';
  return first.length <= 120 ? first : first.slice(0, 120);
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const left = sorted[mid - 1];
  const right = sorted[mid];
  if (left === undefined || right === undefined) return null;
  return (left + right) / 2;
}

/**
 * First executable approval of the plan: earliest `approve` in
 * `general_decisions`, else the earliest transition into `approved`.
 */
function firstApproval(planId: string): Approval | null {
  const decision = db.prepare(
    `SELECT plan_version AS planVersion, at
       FROM general_decisions
      WHERE plan_id = ? AND decision = 'approve'
      ORDER BY at ASC, plan_version ASC
      LIMIT 1`,
  ).get(planId) as { planVersion: number; at: number } | undefined;
  if (decision) return { at: decision.at, planVersion: decision.planVersion };

  const transition = db.prepare(
    `SELECT plan_version AS planVersion, at
       FROM general_plan_transitions
      WHERE plan_id = ? AND to_state = 'approved'
      ORDER BY at ASC, seq ASC
      LIMIT 1`,
  ).get(planId) as { planVersion: number; at: number } | undefined;
  return transition ?? null;
}

/**
 * When the plan reached a terminal state (last transition into done/failed/blocked).
 * Null while the plan is still open.
 */
function endedAtOf(plan: PlanRow): number | null {
  if (!TERMINAL_STATES.has(plan.state)) return null;
  const row = db.prepare(
    `SELECT at FROM general_plan_transitions
      WHERE plan_id = ? AND to_state = ?
      ORDER BY seq DESC
      LIMIT 1`,
  ).get(plan.id, plan.state) as { at: number } | undefined;
  return row?.at ?? plan.updated_at;
}

/**
 * Step done / blocked from the linked task status the daemon stores.
 * A step with no linked task (and no `general_plan_steps.task_id`) is open.
 * Done = the step-role task's `tasks.status` is `DONE`.
 * Blocked = that task's status is `BLOCKED`.
 * (There is no separate "step done" column; `accepted_at` is never written.)
 */
function stepCounts(planId: string): {
  stepsTotal: number;
  stepsDone: number;
  stepsBlocked: number;
} {
  const steps = db.prepare(
    `SELECT id, task_id FROM general_plan_steps WHERE plan_id = ? ORDER BY ord ASC`,
  ).all(planId) as StepRow[];

  const links = db.prepare(
    `SELECT task_id, step_id, role FROM general_task_links WHERE plan_id = ?`,
  ).all(planId) as LinkRow[];

  const stepTaskByStep = new Map<string, string>();
  for (const link of links) {
    if (link.role !== 'step') continue;
    if (!stepTaskByStep.has(link.step_id)) stepTaskByStep.set(link.step_id, link.task_id);
  }

  let stepsDone = 0;
  let stepsBlocked = 0;
  for (const step of steps) {
    const taskId = stepTaskByStep.get(step.id) ?? step.task_id;
    if (taskId == null || taskId === '') continue;
    const task = dbApi.getTask(taskId);
    if (!task) continue;
    if (task.status === 'DONE') stepsDone += 1;
    else if (task.status === 'BLOCKED') stepsBlocked += 1;
  }

  return { stepsTotal: steps.length, stepsDone, stepsBlocked };
}

/** All task ids linked to the plan (any role). */
function linkedTaskIds(planId: string): string[] {
  const rows = db.prepare(
    `SELECT task_id AS taskId FROM general_task_links WHERE plan_id = ?`,
  ).all(planId) as { taskId: string }[];
  const fromSteps = db.prepare(
    `SELECT task_id AS taskId FROM general_plan_steps
      WHERE plan_id = ? AND task_id IS NOT NULL AND task_id <> ''`,
  ).all(planId) as { taskId: string }[];
  const ids = new Set<string>();
  for (const row of rows) ids.add(row.taskId);
  for (const row of fromSteps) ids.add(row.taskId);
  return [...ids];
}

/** Root task ids of the plan's step chains (role = step). */
function stepRootTaskIds(planId: string): string[] {
  const rows = db.prepare(
    `SELECT task_id AS taskId FROM general_task_links
      WHERE plan_id = ? AND role = 'step'
      ORDER BY created_at ASC, task_id ASC`,
  ).all(planId) as { taskId: string }[];
  return rows.map((r) => r.taskId);
}

function sentBackOf(taskIds: readonly string[]): number {
  if (taskIds.length === 0) return 0;
  const placeholders = taskIds.map(() => '?').join(',');
  const row = db.prepare(
    `SELECT COUNT(*) AS n FROM lesson_candidates
      WHERE event = 'correction' AND key NOT LIKE ? AND task_id IN (${placeholders})`,
  ).get(VOTE_CORRECTION_LIKE, ...taskIds) as { n: number };
  return row.n;
}

function personTurnsOf(
  generalId: string,
  approvalAt: number | null,
  endAt: number,
): number {
  if (approvalAt == null) return 0;
  const row = db.prepare(
    `SELECT COUNT(*) AS n FROM general_turns
      WHERE general_id = ? AND kind = 'person'
        AND created_at >= ? AND created_at <= ?`,
  ).get(generalId, approvalAt, endAt) as { n: number };
  return row.n;
}

function msToFirstWorkerOf(planCreatedAt: number, planId: string): number | null {
  const taskIds = linkedTaskIds(planId);
  if (taskIds.length === 0) return null;
  let firstStart: number | null = null;
  for (const id of taskIds) {
    const task = dbApi.getTask(id);
    if (!task) continue;
    if (typeof task.started_at === 'number' && Number.isFinite(task.started_at)) {
      if (firstStart == null || task.started_at < firstStart) firstStart = task.started_at;
    }
  }
  if (firstStart == null) return null;
  return Math.max(0, firstStart - planCreatedAt);
}

/**
 * General missions of this general whose creation falls inside the plan's
 * lifetime (created_at .. endAt).
 */
function generalMissionsInWindow(
  generalId: string,
  planCreatedAt: number,
  endAt: number,
): { mission_id: string; created_at: number }[] {
  return db.prepare(
    `SELECT mission_id, created_at FROM general_missions
      WHERE general_id = ? AND created_at >= ? AND created_at <= ?
      ORDER BY created_at ASC, mission_id ASC`,
  ).all(generalId, planCreatedAt, endAt) as { mission_id: string; created_at: number }[];
}

/**
 * Peak context of one turn across the given General missions.
 *
 * There is no dedicated SQL column for context size on `turn_usage` (its
 * `input_tokens` / cache columns are per-turn sums and would overstate the
 * window). The daemon's own reading (`contextTokensOfAssistant`) is stored in
 * `events.payload` on main-chain `assistant` rows; some backends also stamp
 * `context_tokens` or `context_compacted.before_tokens`. We take the max of
 * those snapshots. When none exist, null.
 */
function peakContextOf(missionIds: readonly string[]): number | null {
  if (missionIds.length === 0) return null;
  let peak: number | null = null;
  const note = (n: number | null) => {
    if (n == null || !Number.isFinite(n) || n <= 0) return;
    if (peak == null || n > peak) peak = n;
  };

  for (const missionId of missionIds) {
    const events = dbApi.listEvents(missionId);
    for (const ev of events) {
      let payload: unknown;
      try {
        payload = JSON.parse(ev.payload);
      } catch {
        continue;
      }
      if (ev.type === 'assistant') {
        note(contextTokensOfAssistant(payload));
        continue;
      }
      if (!payload || typeof payload !== 'object') continue;
      const p = payload as Record<string, unknown>;
      if (typeof p.context_tokens === 'number') note(p.context_tokens);
      if (ev.type === 'context_compacted' && typeof p.before_tokens === 'number') {
        note(p.before_tokens);
      }
    }
  }
  return peak;
}

function costOfMissions(missionIds: readonly string[]): number | null {
  if (missionIds.length === 0) return null;
  const placeholders = missionIds.map(() => '?').join(',');
  // Prefer turn_usage sums (daemon-filled per turn); fall back to mission totals.
  const fromTurns = db.prepare(
    `SELECT SUM(cost_usd) AS cost,
            SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) AS unknown
       FROM turn_usage WHERE mission_id IN (${placeholders})`,
  ).get(...missionIds) as { cost: number | null; unknown: number };
  const turnRows = db.prepare(
    `SELECT COUNT(*) AS n FROM turn_usage WHERE mission_id IN (${placeholders})`,
  ).get(...missionIds) as { n: number };
  if (turnRows.n > 0 && fromTurns.unknown === 0 && typeof fromTurns.cost === 'number') {
    return fromTurns.cost;
  }

  const fromMissions = db.prepare(
    `SELECT total_cost_usd AS cost FROM missions WHERE id IN (${placeholders})`,
  ).all(...missionIds) as { cost: number | null }[];
  if (fromMissions.length === 0) return null;
  let sum = 0;
  let known = false;
  for (const row of fromMissions) {
    if (typeof row.cost === 'number' && Number.isFinite(row.cost)) {
      sum += row.cost;
      known = true;
    }
  }
  return known ? sum : null;
}

function timingOfPlan(planId: string, createdAt: number): {
  msToFirstWorker: number | null;
  msTotal: number | null;
  endedAt: number | null;
} {
  const plan = db.prepare(
    `SELECT id, general_id, goal, state, version, created_at, updated_at
       FROM general_plans WHERE id = ?`,
  ).get(planId) as PlanRow | undefined;
  const end = plan ? endedAtOf(plan) : null;
  return {
    msToFirstWorker: msToFirstWorkerOf(createdAt, planId),
    msTotal: end != null ? Math.max(0, end - createdAt) : null,
    endedAt: end,
  };
}

function baselineOf(generalId: string, excludePlanId: string): PlanFacts['baseline'] {
  const candidates = db.prepare(
    `SELECT id, created_at AS createdAt
       FROM general_plans
      WHERE general_id = ?
        AND id <> ?
        AND state IN ('done', 'failed', 'blocked')
      ORDER BY updated_at DESC, id DESC
      LIMIT ?`,
  ).all(generalId, excludePlanId, BASELINE_LIMIT) as {
    id: string;
    createdAt: number;
  }[];

  const firstWorkers: number[] = [];
  const totals: number[] = [];
  for (const row of candidates) {
    const timing = timingOfPlan(row.id, row.createdAt);
    if (timing.msToFirstWorker != null) firstWorkers.push(timing.msToFirstWorker);
    if (timing.msTotal != null) totals.push(timing.msTotal);
  }

  return {
    medianMsToFirstWorker: median(firstWorkers),
    medianMsTotal: median(totals),
    samples: candidates.length,
  };
}

/**
 * Facts for the plan `planId`, or null when that plan does not exist.
 * Never invents a figure: missing columns become null or 0.
 */
export function readPlanFacts(planId: string, opts: ReadPlanFactsOpts): PlanFacts | null {
  const plan = db.prepare(
    `SELECT id, general_id, goal, state, version, created_at, updated_at
       FROM general_plans WHERE id = ?`,
  ).get(planId) as PlanRow | undefined;
  if (!plan) return null;

  const now = opts.now ?? Date.now();
  const instance = db.prepare(
    `SELECT owner_user_id AS ownerUserId, agent_name AS agentName
       FROM general_instances WHERE id = ?`,
  ).get(plan.general_id) as { ownerUserId: string; agentName: string | null } | undefined;

  const approval = firstApproval(plan.id);
  const steps = stepCounts(plan.id);
  const taskIds = linkedTaskIds(plan.id);
  const timing = timingOfPlan(plan.id, plan.created_at);
  const endForWindow = timing.endedAt ?? now;

  const missions = generalMissionsInWindow(plan.general_id, plan.created_at, endForWindow);
  const missionIds = missions.map((m) => m.mission_id);

  const chainScores: number[] = [];
  for (const rootId of stepRootTaskIds(plan.id)) {
    const score = opts.chainScoreOf(rootId);
    if (score != null && Number.isFinite(score)) chainScores.push(score);
  }

  const planRevisions =
    approval == null ? 0 : Math.max(0, plan.version - approval.planVersion);

  return {
    planId: plan.id,
    title: titleOf(plan.goal),
    ownerUserId: instance?.ownerUserId ?? null,
    agent: instance?.agentName ?? null,
    state: plan.state,
    stepsTotal: steps.stepsTotal,
    stepsDone: steps.stepsDone,
    stepsBlocked: steps.stepsBlocked,
    planRevisions,
    sentBack: sentBackOf(taskIds),
    personTurns: personTurnsOf(plan.general_id, approval?.at ?? null, endForWindow),
    handoffs: Math.max(0, missions.length - 1),
    msToFirstWorker: timing.msToFirstWorker,
    msTotal: timing.msTotal,
    generalPeakContext: peakContextOf(missionIds),
    generalCostUsd: costOfMissions(missionIds),
    endedAt: timing.endedAt,
    chainScores,
    baseline: baselineOf(plan.general_id, plan.id),
  };
}

/**
 * Plans in `done`, `failed` or `blocked` whose last transition is at or after
 * `sinceMs`, oldest first.
 */
export function listFinishedPlans(sinceMs: number): string[] {
  const rows = db.prepare(
    `SELECT p.id AS id, MAX(t.at) AS lastAt
       FROM general_plans p
       INNER JOIN general_plan_transitions t ON t.plan_id = p.id
      WHERE p.state IN ('done', 'failed', 'blocked')
      GROUP BY p.id
     HAVING lastAt >= ?
      ORDER BY lastAt ASC, p.id ASC`,
  ).all(sinceMs) as { id: string; lastAt: number }[];
  return rows.map((r) => r.id);
}
