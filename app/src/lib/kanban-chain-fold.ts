/**
 * Fold verification follow-ups into the root card when the daemon sends
 * `chain_stage`. Without that field the board keeps every card visible.
 */

import type { Task } from '@/plugins-client/kanban/kanban-task';

export type ChainStepKind = 'code' | 'review' | 'rework' | 'integrate';
export type ChainStepState = 'done' | 'failed' | 'running' | 'waiting' | 'pending';

export type ChainStep = {
  kind: ChainStepKind;
  state: ChainStepState;
  /** Extra label, e.g. round "2/2". */
  detail?: string;
};

function isFollowUpShape(task: Task, rootId: string): boolean {
  if (task.id === rootId) return false;
  if (task.type === 'review' || task.type === 'merge') return true;
  if ((task.iteration ?? 1) > 1) return true;
  if (task.type === 'code' && /^\[iter:\d+\]/i.test(task.title)) return true;
  return false;
}

/** Ids of follow-up cards that fold into a root when `chain_stage` is present. */
export function foldedTaskIds(tasks: readonly Task[]): Set<string> {
  const byId = new Map(tasks.map((t) => [t.id, t] as const));
  const folded = new Set<string>();
  const roots = tasks.filter((t) => !!t.chain_stage);
  if (roots.length === 0) return folded;

  for (const root of roots) {
    if (root.series_id) {
      for (const task of tasks) {
        if (task.series_id === root.series_id && isFollowUpShape(task, root.id)) {
          folded.add(task.id);
        }
      }
    }
    const queue = (root.dependents ?? [])
      .filter((d) => d.kind === 'chain')
      .map((d) => d.id);
    const seen = new Set<string>();
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (seen.has(id) || id === root.id) continue;
      seen.add(id);
      folded.add(id);
      const next = byId.get(id);
      for (const d of next?.dependents ?? []) {
        if (d.kind === 'chain') queue.push(d.id);
      }
    }
  }
  return folded;
}

/** Whether a rework correction is still waiting on the General (blocked). */
function reworkWaiting(root: Task, board: ReadonlyMap<string, Task>): boolean {
  if (root.series_id) {
    for (const task of board.values()) {
      if (task.series_id !== root.series_id) continue;
      if (task.status === 'BLOCKED' && (task.type === 'code' || (task.iteration ?? 1) > 1)) {
        return true;
      }
    }
  }
  for (const d of root.dependents ?? []) {
    if (d.kind !== 'chain') continue;
    const task = board.get(d.id);
    if (task?.status === 'BLOCKED') return true;
  }
  return false;
}

/** Step bar for a root that carries `chain_stage`. Empty when absent. */
export function chainSteps(root: Task, board: ReadonlyMap<string, Task> = new Map()): ChainStep[] {
  const stage = root.chain_stage;
  if (!stage) return [];
  const round = root.round ?? 1;
  const maxRounds = root.max_rounds ?? 2;
  const roundLabel = `${round}/${maxRounds}`;

  switch (stage) {
    case 'todo':
      return [
        { kind: 'code', state: 'pending' },
        { kind: 'review', state: 'pending' },
        { kind: 'integrate', state: 'pending' },
      ];
    case 'in_progress':
      return [
        { kind: 'code', state: 'running' },
        { kind: 'review', state: 'pending' },
        { kind: 'integrate', state: 'pending' },
      ];
    case 'review':
      return [
        { kind: 'code', state: 'done' },
        { kind: 'review', state: 'running' },
        { kind: 'integrate', state: 'pending' },
      ];
    case 'rework':
      return [
        { kind: 'code', state: 'done' },
        { kind: 'review', state: 'failed' },
        {
          kind: 'rework',
          state: reworkWaiting(root, board) ? 'waiting' : 'running',
          detail: roundLabel,
        },
        { kind: 'integrate', state: 'pending' },
      ];
    case 'integrate':
      return [
        { kind: 'code', state: 'done' },
        { kind: 'review', state: 'done' },
        { kind: 'integrate', state: 'waiting' },
      ];
    case 'done':
      return [
        { kind: 'code', state: 'done' },
        { kind: 'review', state: 'done' },
        { kind: 'integrate', state: 'done' },
      ];
    case 'stuck':
      return [
        { kind: 'code', state: 'done' },
        { kind: 'review', state: 'failed' },
        { kind: 'rework', state: 'failed', detail: roundLabel },
        { kind: 'integrate', state: 'pending' },
      ];
    case 'dropped':
      return [];
  }
}

/** True when the root should show the "round N/M – review not passed" badge. */
export function showsReworkBadge(task: Task): boolean {
  return task.chain_stage === 'rework' || task.chain_stage === 'stuck';
}

/** True when the root should show "passed – waiting to land". */
export function showsIntegrateHint(task: Task): boolean {
  return task.chain_stage === 'integrate';
}
