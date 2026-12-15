/**
 * Reads the measurable facts of one work plan of the General (plan §4.4).
 *
 * The plans are the clockwork's (table `plans`, packages in `project_todo`,
 * see `plan-service.ts`), not the dormant P13 system (`general_plans`), whose
 * tables stay empty while `TIMON_GENERAL` is off. Every figure comes from
 * columns the daemon itself filled. `chainScoreOf` is injected so this module
 * never reads the `evaluations` table.
 *
 * The General's conversation is usually older than the plan it writes and
 * outlives it, so its context and cost are cut to the time of the plan.
 */
// First: it loads `agent.ts`, and `general-permission-ceiling.ts` loaded before
// that one meets `fenced-landing.ts` in a cycle before its constants exist.
import { ensureLessonSchema, VOTE_CORRECTION_LIKE } from './lessons.js';
import { db, dbApi, type MissionRow, type PlanRow, type ProjectTodoRow, type TaskRow } from './db.js';
import type { PlanFacts } from './evaluation-plan-rubric.js';
import { contextTokensOfAssistant } from './general-context-window.js';
import { mainConversationRow } from './general-permission-ceiling.js';
import { planItemStage, planSummary, type PlanStage, type StageContext } from './plan-stage.js';
import { landingHolds, landingOf } from './task-landings.js';
import { initTurnUsage } from './turn-usage.js';

// Fresh home / early load: the tables this reader needs must exist.
ensureLessonSchema();
initTurnUsage(db);

/** The last N plans of the same owner that ended before this one form the baseline. */
const BASELINE_LIMIT = 30;
/** Additions and strikes closer together than this are one change of the plan. */
const CHANGE_GAP_MS = 10 * 60 * 1000;
/** An open plan where nothing can move on its own any more counts as ended after this long. */
const SETTLED_QUIET_MS = 30 * 60 * 1000;
const TITLE_MAX = 120;

export type ReadPlanFactsOpts = {
  /** Score of one chain root; null when not yet scored. */
  chainScoreOf: (rootTaskId: string) => number | null;
  now?: number;
};

type Package = { item: ProjectTodoRow; root: TaskRow | null; chain: TaskRow[]; stage: PlanStage };

/** The landing of a task, as `plan-service.ts` hands it to the stage. */
const stageContext: StageContext = {
  landing: (taskId) => {
    const row = landingOf(taskId);
    return row ? { state: row.state, reason: row.reason, holds: landingHolds(taskId) } : null;
  },
};

function titleOf(title: string): string {
  const first = title.split(/\r?\n/, 1)[0] ?? '';
  return first.length <= TITLE_MAX ? first : first.slice(0, TITLE_MAX);
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function packagesOf(planId: string): Package[] {
  return dbApi.listPlanItems(planId).map((item) => {
    const root = item.promoted_task_id ? dbApi.getTask(item.promoted_task_id) ?? null : null;
    const listed = root ? dbApi.listVerificationChain(root.id) : [];
    const chain = root && !listed.some((t) => t.id === root.id) ? [root, ...listed] : listed;
    return { item, root, chain, stage: planItemStage(item, root, chain, stageContext).stage };
  });
}

/**
 * When the plan ended: its closing, or, when no closing report came, the last
 * movement of a plan whose packages are all done, struck or stuck, once it has
 * been quiet for half an hour. Null while it still runs.
 */
function endOf(plan: PlanRow, packages: readonly Package[], now: number): number | null {
  if (plan.state === 'closed') return plan.closed_at ?? plan.updated_at;
  if (!planSummary(packages).settled) return null;
  const moves = packages.flatMap((p) => [p.item.done_at ?? p.item.created_at, ...p.chain.map((t) => t.updated_at)]);
  const last = Math.max(plan.created_at, ...moves);
  return now - last >= SETTLED_QUIET_MS ? last : null;
}

/** How often the plan was changed after it was written: packages added later, packages struck. */
function planChangesOf(plan: PlanRow, packages: readonly Package[]): number {
  const moments = packages.flatMap(({ item }) => [
    ...(item.created_at > plan.created_at ? [item.created_at] : []),
    ...(item.drop_reason ? [item.done_at ?? item.updated_at] : []),
  ]).sort((a, b) => a - b);
  return moments.filter((at, i) => i === 0 || at - moments[i - 1]! > CHANGE_GAP_MS).length;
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

/**
 * The General's conversations that worked on the plan: the one that wrote it,
 * and the ones that took over from it (started during the plan, same agent,
 * same owner).
 */
function generalMissionsOf(plan: PlanRow, author: MissionRow, endAt: number): string[] {
  const later = db.prepare(
    `SELECT * FROM missions
      WHERE id <> ? AND lower(agent_name) = lower(?) AND owner_user_id IS ?
        AND started_at > ? AND started_at <= ?
      ORDER BY started_at ASC`,
  ).all(author.id, author.agent_name, author.owner_user_id, plan.created_at, endAt) as MissionRow[];
  return [author.id, ...later.filter((m) => mainConversationRow(m, () => author.agent_name)).map((m) => m.id)];
}

/**
 * The largest context the General worked with during the plan, and how often it
 * was compacted. `turn_usage` sums a whole turn and would overstate the window,
 * so the size is read from the requests themselves.
 */
function contextOf(missionIds: readonly string[], from: number, to: number): { peak: number | null; compactions: number } {
  let peak = 0;
  let compactions = 0;
  for (const missionId of missionIds) {
    const rows = dbApi.scanMissionEvents(missionId, {
      where: `type IN ('assistant', 'context_compacted') AND timestamp BETWEEN ? AND ?`,
      params: [from, to],
      order: 'ASC',
      columns: 'id, type, payload',
    }) as { type: string; payload: string }[];
    for (const row of rows) {
      let payload: unknown;
      try { payload = JSON.parse(row.payload); } catch { continue; }
      if (row.type === 'assistant') {
        peak = Math.max(peak, contextTokensOfAssistant(payload) ?? 0);
      } else {
        compactions += 1;
        const before = (payload as { before_tokens?: unknown } | null)?.before_tokens;
        if (typeof before === 'number' && Number.isFinite(before)) peak = Math.max(peak, before);
      }
    }
  }
  return { peak: peak > 0 ? peak : null, compactions };
}

/** Cost of the General's turns during the plan; null when one of them reported none. */
function costOf(missionIds: readonly string[], from: number, to: number): number | null {
  const placeholders = missionIds.map(() => '?').join(',');
  const row = db.prepare(
    `SELECT COUNT(*) AS n, COUNT(cost_usd) AS known, SUM(cost_usd) AS cost
       FROM turn_usage WHERE ts BETWEEN ? AND ? AND mission_id IN (${placeholders})`,
  ).get(from, to, ...missionIds) as { n: number; known: number; cost: number | null };
  return row.n > 0 && row.known === row.n ? row.cost : null;
}

function msToFirstWorkerOf(plan: PlanRow): number | null {
  const row = db.prepare(
    `SELECT MIN(t.started_at) AS at FROM project_todo i
       INNER JOIN tasks t ON t.id = i.promoted_task_id
      WHERE i.plan_id = ?`,
  ).get(plan.id) as { at: number | null };
  return row.at === null ? null : Math.max(0, row.at - plan.created_at);
}

/**
 * The usual times, from closed plans that ended before this one: a plan that
 * ends later never changes an evaluation already written.
 */
function baselineOf(plan: PlanRow, endAt: number): PlanFacts['baseline'] {
  const others = db.prepare(
    `SELECT * FROM plans
      WHERE id <> ? AND owner_user_id IS ? AND created_by_mission IS NOT NULL
        AND state = 'closed' AND closed_at < ?
      ORDER BY closed_at DESC LIMIT ?`,
  ).all(plan.id, plan.owner_user_id, endAt, BASELINE_LIMIT) as (PlanRow & { closed_at: number })[];
  const firstWorkers = others.map(msToFirstWorkerOf).filter((ms): ms is number => ms !== null);
  const totals = others.map((p) => Math.max(0, p.closed_at - p.created_at));
  return {
    medianMsToFirstWorker: median(firstWorkers),
    samplesToFirstWorker: firstWorkers.length,
    medianMsTotal: median(totals),
    samplesTotal: totals.length,
  };
}

/**
 * Facts of the plan `planId`. Null when it does not exist, or when a person
 * wrote it on the board: then it is not the General's plan to be scored.
 */
export function readPlanFacts(planId: string, opts: ReadPlanFactsOpts): PlanFacts | null {
  const plan = dbApi.getPlan(planId);
  const author = plan?.created_by_mission ? dbApi.getMission(plan.created_by_mission) : undefined;
  if (!plan || !author) return null;

  const now = opts.now ?? Date.now();
  const packages = packagesOf(plan.id);
  const endedAt = endOf(plan, packages, now);
  const until = endedAt ?? now;
  const missionIds = generalMissionsOf(plan, author, until);
  const context = contextOf(missionIds, plan.created_at, until);
  const count = (stage: PlanStage): number => packages.filter((p) => p.stage === stage).length;

  return {
    planId: plan.id,
    title: titleOf(plan.title),
    project: plan.project,
    ownerUserId: plan.owner_user_id,
    agent: author.agent_name,
    // A struck package is a change of the plan, not work left undone.
    stepsTotal: packages.length - count('dropped'),
    stepsDone: count('done'),
    stepsStuck: count('stuck'),
    stepsDropped: count('dropped'),
    planChanges: planChangesOf(plan, packages),
    sentBack: sentBackOf(packages.flatMap((p) => p.chain.map((t) => t.id))),
    handoffs: context.compactions + missionIds.length - 1,
    msToFirstWorker: msToFirstWorkerOf(plan),
    msTotal: endedAt === null ? null : Math.max(0, endedAt - plan.created_at),
    generalPeakContext: context.peak,
    generalCostUsd: costOf(missionIds, plan.created_at, until),
    endedAt,
    chainScores: packages
      .map((p) => (p.root && p.stage !== 'dropped' ? opts.chainScoreOf(p.root.id) : null))
      .filter((score): score is number => score !== null),
    baseline: baselineOf(plan, until),
  };
}

/** The plan a job was started for, null when it belongs to none. */
export function planOfChain(rootTaskId: string): string | null {
  const row = db.prepare(
    `SELECT plan_id FROM project_todo WHERE promoted_task_id = ? AND plan_id IS NOT NULL LIMIT 1`,
  ).get(rootTaskId) as { plan_id: string } | undefined;
  return row?.plan_id ?? null;
}

/** The General's plans that ended at or after `sinceMs`, oldest first. */
export function listFinishedPlans(sinceMs: number, now: number = Date.now()): string[] {
  const rows = db.prepare(
    `SELECT * FROM plans
      WHERE created_by_mission IS NOT NULL AND (state = 'open' OR closed_at >= ?)`,
  ).all(sinceMs) as PlanRow[];
  return rows
    .map((plan) => ({ id: plan.id, at: plan.state === 'closed' ? plan.closed_at : endOf(plan, packagesOf(plan.id), now) }))
    .filter((p): p is { id: string; at: number } => p.at !== null && p.at >= sinceMs)
    .sort((a, b) => a.at - b.at)
    .map((p) => p.id);
}
