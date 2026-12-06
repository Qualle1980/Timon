/**
 * The plan duty (phase 3, 06/12/2026): no worker starts without a package of
 * the General's work plan. Fail-closed, at two places:
 *
 *   1. creation: a task the General's mission asks for through `POST /api/tasks`
 *      (`kanban_add`, a promotion) needs the `todo_id` of an open package of the
 *      same project, of the matching kind, with no live chain yet; a code
 *      package always runs the full pipeline, or it would never be reviewed;
 *   2. start: a root task created by the General after the duty began that
 *      reaches the dispatcher without a package is blocked once, which wakes
 *      the General, instead of starting.
 *
 * Never concerned: the daemon's own follow-ups (review, merge, documentation,
 * correction rounds: they carry a parent or a chain root), routines and
 * triggers, and the tasks a person creates. Only while the General integrates
 * (worker fence on, main agent seated) and `TIMON_PLAN_REQUIRED` is on.
 */
import { dbApi, type ProjectTodoRow, type TaskRow } from './db.js';
import { generalIntegrates } from './general-integrate.js';
import { mainAgentName } from './main-agent.js';
import { settingBool } from './settings.js';
import { daemonMessage } from './daemon-message.js';

/** Kinds of work a package covers: the task types the duty applies to. */
const PLANNED_TYPES = new Set(['code', 'research', 'doc', 'chore']);

export function planDutyOn(): boolean {
  return generalIntegrates() && settingBool('TIMON_PLAN_REQUIRED');
}

/** Whether `agentName` is the General (the main agent), case-insensitive. */
export function isGeneralAgent(agentName: string | null | undefined): boolean {
  const general = mainAgentName();
  return !!general && !!agentName && general.toLowerCase() === agentName.toLowerCase();
}

/** Why `item` cannot carry a new task of `type` for `project`, or null when it can. */
function packageRefusal(item: ProjectTodoRow, type: string, project: string | null, pipeline: string | null | undefined): string | null {
  if (!item.plan_id) return `TO DO idea #${item.id} is not a package of a work plan`;
  const plan = dbApi.getPlan(item.plan_id);
  if (!plan || plan.state !== 'open') return `the plan of package #${item.id} is closed`;
  if (project && plan.project !== project) return `package #${item.id} belongs to project "${plan.project}", not "${project}"`;
  if (item.drop_reason) return `package #${item.id} was struck`;
  if (item.status === 'done') return `package #${item.id} is closed`;
  if ((item.kind ?? 'code') !== type) return `package #${item.id} is a ${item.kind ?? 'code'} package, not ${type}`;
  const live = item.promoted_task_id
    ?? dbApi.listTasksByTodo(item.id).find((t) => t.status !== 'DONE')?.id
    ?? null;
  if (live) return `package #${item.id} already runs as task ${live.slice(0, 8)}`;
  if (type === 'code' && pipeline && pipeline !== 'full') {
    return `a code package runs the full pipeline (its review), not "${pipeline}"`;
  }
  return null;
}

/**
 * At creation. `callerAgent`: the agent of the calling mission, null for a
 * person or the operator. Returns the refusal sentence, or null.
 */
export function planItemRefusal(input: {
  callerAgent: string | null;
  type: string | undefined;
  todoId: number | null | undefined;
  project: string | null | undefined;
  pipeline: string | null | undefined;
}): string | null {
  if (!planDutyOn() || !isGeneralAgent(input.callerAgent)) return null;
  // A task created without a type is a chore (db.ts createTask).
  const type = input.type ?? 'chore';
  if (!PLANNED_TYPES.has(type)) return null;
  const hint = 'Write the plan first (plan_submit), then start its package with plan_item_start.';
  if (!input.todoId) return `No worker starts without a package of the work plan. ${hint}`;
  const item = dbApi.getProjectTodo(input.todoId);
  if (!item) return `No worker starts without a package of the work plan. ${hint}`;
  const refusal = packageRefusal(item, type, input.project ?? null, input.pipeline);
  return refusal ? `${refusal}. ${hint}` : null;
}

/** At start: whether this PENDING task slipped past the duty (created by the General, no package). */
export function slippedPastPlanDuty(task: TaskRow): boolean {
  if (!planDutyOn() || !PLANNED_TYPES.has(task.type)) return false;
  if (task.parent_task_id || task.verification_root_id || task.routine_id || task.trigger_id) return false;
  if (task.created_at < dbApi.planGateSince()) return false;
  const creator = task.creator_mission_id ? dbApi.getMission(task.creator_mission_id) : undefined;
  if (!creator || !isGeneralAgent(creator.agent_name)) return false;
  const item = task.todo_id ? dbApi.getProjectTodo(task.todo_id) : undefined;
  return !item?.plan_id;
}

/** Blocks a task that slipped past the duty, once: the block wakes the General. */
export function blockWithoutPlanItem(task: TaskRow): void {
  dbApi.updateTaskStatus(task.id, 'BLOCKED', {
    blockedReason: 'No worker starts without a package of the work plan: this task carries none. '
      + 'Write the plan (plan_submit) and start its package with plan_item_start; then delete this task.',
    blockedReasonCode: daemonMessage('plan_item_required', {}),
  });
  console.warn(`[plans] task ${task.id} blocked before its start: created by the General without a plan package`);
}
