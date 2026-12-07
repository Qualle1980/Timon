/**
 * The clockwork's work plan, read side: a package with its stage, its pull
 * request, who works on it; a plan with its packages and summary.
 *
 * Shared by the plan routes, the board's task list and the end-of-plan report.
 * The routes hold the access decision (they read the plan and its packages
 * through `scopedDb`); everything here works on rows already granted.
 *
 * This is the clockwork's own small work plan (table `plans`, 06/12/2026). The
 * dormant P13 General plan system (`general_plans`, `TIMON_GENERAL` off) is a
 * separate thing and stays untouched.
 */
import { dbApi, planItemAcceptance, planItemAssignment, type PlanAssignment, type PlanRow, type ProjectTodoRow, type TaskRow } from './db.js';
import { planItemStage, planSummary, chainStage, type StageContext, type StageResult, type PlanSummary } from './plan-stage.js';
import { landingHolds, landingOf } from './task-landings.js';
import { integrationOfTask } from './chain-landing.js';
import { publishPluginRealtime } from './plugins/realtime.js';
import { bus, type BusEvent } from './bus.js';
import { planDelivery, type DeliveryStep } from './plan-delivery.js';

/** What the screen and the General read of one package. */
export type PlanItemView = Omit<ProjectTodoRow, 'acceptance' | 'assignment'> & {
  acceptance: string[];
  /** Who the plan says builds the package (`planItemAssignment`), null when it does not say. */
  assignment: PlanAssignment | null;
  stage: StageResult['stage'];
  round: number | null;
  max_rounds: number | null;
  waiting_on: StageResult['waitingOn'];
  reason: string | null;
  task_id: string | null;
  pr_url: string | null;
  pr_number: number | null;
  worker: string | null;
};

export type PlanView = PlanRow & { items: PlanItemView[]; summary: PlanSummary };

/** The fenced landing of a task as the stage reads it. */
export const stageContext: StageContext = {
  landing: (taskId) => {
    const row = landingOf(taskId);
    return row ? { state: row.state, reason: row.reason, holds: landingHolds(taskId) } : null;
  },
};

/** The root of the chain a task belongs to: the task that carries the package's idea. */
export function chainRootOf(task: TaskRow): TaskRow {
  if (task.verification_root_id) return dbApi.getTask(task.verification_root_id) ?? task;
  let current = task;
  // A merge or a doc hangs below a review or a merge: walk the parents, bounded.
  for (let i = 0; i < 10 && current.parent_task_id; i++) {
    const parent = dbApi.getTask(current.parent_task_id);
    if (!parent) break;
    if (parent.verification_root_id) return dbApi.getTask(parent.verification_root_id) ?? parent;
    current = parent;
  }
  return current;
}

/** The agent of the chain's task someone works on right now. */
function workerOf(chain: readonly TaskRow[]): string | null {
  const live = chain.filter((t) => t.status === 'IN_PROGRESS').sort((a, b) => b.updated_at - a.updated_at)[0];
  return live?.agent_name ?? null;
}

/** The stage of a package with its chain, read now. */
export function planItemView(item: ProjectTodoRow): PlanItemView {
  const root = item.promoted_task_id ? dbApi.getTask(item.promoted_task_id) ?? null : null;
  const chain = root ? dbApi.listVerificationChain(root.id) : [];
  const stage = planItemStage(item, root, chain, stageContext);
  const integration = root ? integrationOfTask(root) : undefined;
  return {
    ...item,
    acceptance: planItemAcceptance(item),
    assignment: planItemAssignment(item),
    stage: stage.stage,
    round: stage.round,
    max_rounds: stage.maxRounds,
    waiting_on: stage.waitingOn,
    reason: stage.reason,
    task_id: root?.id ?? null,
    pr_url: integration?.pr_url ?? null,
    pr_number: integration?.pr_number ?? null,
    worker: workerOf(chain),
  };
}

export function planView(plan: PlanRow, items: readonly ProjectTodoRow[]): PlanView {
  const views = items.map(planItemView);
  return { ...plan, items: views, summary: planSummary(views) };
}

/** The plan package a task works for, if its chain's root carries a plan item. */
export function planItemOfTask(task: TaskRow): { root: TaskRow; item: ProjectTodoRow; plan: PlanRow } | null {
  const root = chainRootOf(task);
  if (!root.todo_id) return null;
  const item = dbApi.getProjectTodo(root.todo_id);
  if (!item?.plan_id) return null;
  const plan = dbApi.getPlan(item.plan_id);
  return plan ? { root, item, plan } : null;
}

/** The stage of a root task for the board: its package's when it has one, its chain's otherwise. */
export function rootStage(root: TaskRow, chain: readonly TaskRow[]): {
  stage: StageResult; plan: { id: string; pos: number } | null; delivery: DeliveryStep[] | null;
} {
  const item = root.todo_id ? dbApi.getProjectTodo(root.todo_id) : undefined;
  if (item?.plan_id && item.promoted_task_id === root.id) {
    const planBranch = !!dbApi.getPlan(item.plan_id)?.branch;
    return {
      stage: planItemStage(item, root, chain, stageContext),
      plan: { id: item.plan_id, pos: item.plan_pos ?? 0 },
      delivery: planDelivery(item, chain, planBranch),
    };
  }
  return { stage: chainStage(root, chain, stageContext), plan: null, delivery: null };
}

/** `plans.changed` for the plan's owner: the board and the General's widget reload on it. */
export function publishPlanChanged(plan: Pick<PlanRow, 'id' | 'project' | 'owner_user_id'>): void {
  // A system plan has no account to address; the widgets poll as a fallback.
  if (!plan.owner_user_id) return;
  publishPluginRealtime('@timon/kanban', 'plans.changed', { id: plan.id, project: plan.project }, { ownerUserId: plan.owner_user_id });
}

/** Re-announces the plan of a task whose state moved; anything else is ignored. */
export function publishPlanOfTask(taskId: string): void {
  const task = dbApi.getTask(taskId);
  if (!task) return;
  const found = planItemOfTask(task);
  if (found) publishPlanChanged(found.plan);
}

const TASK_MOVES = new Set<BusEvent['kind']>(['task_created', 'task_started', 'task_done', 'task_blocked', 'task_unblocked', 'task_updated']);

/** Every move of a task of a plan re-announces its plan (`plans.changed`). Returns the stop. */
export function watchPlanChanges(): () => void {
  const onEvent = (ev: BusEvent) => {
    if (!TASK_MOVES.has(ev.kind) || !('taskId' in ev)) return;
    const { taskId } = ev;
    // Off the write that published the event, like the task chain.
    setImmediate(() => {
      try { publishPlanOfTask(taskId); } catch (err) {
        console.warn(`[plans] plans.changed for task ${taskId} failed: ${(err as Error).message}`);
      }
    });
  };
  bus.on('event', onEvent);
  return () => void bus.off('event', onEvent);
}
