/**
 * How the board's TO DO column groups plan packages under their plan title.
 * Pure helpers so the column stays a wiring layer.
 */

import type { Plan } from '@/plugins-client/kanban/plan-types';
import { planProgress } from '@/plugins-client/kanban/plan-types';
import type { ProjectTodo } from '@/plugins-client/kanban/project-todo-types';

/** Open notebook rows that still belong in the TO DO column. */
export function todoColumnItems(items: readonly ProjectTodo[]): ProjectTodo[] {
  return items.filter((item) => {
    // Started plan packages leave once the daemon marks a stage past todo.
    if (item.plan_id && item.stage && item.stage !== 'todo') return false;
    return true;
  });
}

export type PlanTodoGroup = {
  planId: string;
  title: string;
  done: number;
  total: number;
  items: ProjectTodo[];
};

export type TodoColumnSections = {
  plans: PlanTodoGroup[];
  /** Ideas with no plan_id — the notebook as it worked before Uhrwerk. */
  loose: ProjectTodo[];
};

/** Group open ideas under their plan, ordered by plan_pos inside each plan. */
export function groupTodosByPlan(
  items: readonly ProjectTodo[],
  plans: readonly Plan[],
): TodoColumnSections {
  const visible = todoColumnItems(items);
  const byPlan = new Map<string, ProjectTodo[]>();
  const loose: ProjectTodo[] = [];

  for (const item of visible) {
    if (!item.plan_id) {
      loose.push(item);
      continue;
    }
    const list = byPlan.get(item.plan_id) ?? [];
    list.push(item);
    byPlan.set(item.plan_id, list);
  }

  const planById = new Map(plans.map((p) => [p.id, p] as const));
  const plansOut: PlanTodoGroup[] = [];

  for (const [planId, groupItems] of byPlan) {
    const plan = planById.get(planId);
    const sorted = groupItems.slice().sort((a, b) => (a.plan_pos ?? 0) - (b.plan_pos ?? 0));
    // Prefer the daemon's full item list for x/y; fall back to open rows only.
    const progress = plan?.items
      ? planProgress(plan.items)
      : { done: 0, total: sorted.length };
    plansOut.push({
      planId,
      title: plan?.title ?? planId,
      done: progress.done,
      total: progress.total,
      items: sorted,
    });
  }

  // Stable order: plans as the daemon listed them, then unknown plan ids.
  plansOut.sort((a, b) => {
    const ia = plans.findIndex((p) => p.id === a.planId);
    const ib = plans.findIndex((p) => p.id === b.planId);
    if (ia === -1 && ib === -1) return a.title.localeCompare(b.title);
    if (ia === -1) return 1;
    if (ib === -1) return -1;
    return ia - ib;
  });

  return { plans: plansOut, loose };
}
