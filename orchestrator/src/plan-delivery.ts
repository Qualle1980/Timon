/**
 * How far a plan package got on its way to the target, step by step (live test
 * 2026-12-06, G3/C5: "failed" and "result_submitted" said nothing a person
 * could follow). Each step is read from what Timon recorded, never guessed:
 *
 *   delivered      a code run of the package handed its work in (code task DONE)
 *   reviewed       its review passed (the General's merge task exists only then)
 *   in_plan_branch the General integrated it into the plan's branch (merge DONE)
 *   in_pr          the forge showed it on the plan's pull request (`published_at`,
 *                  stamped only after the remote was read back)
 *   on_target      the pull request was merged and the package closed
 *
 * A plan that merges locally has no plan branch nor pull request: its package
 * goes delivered, reviewed, then on_target.
 */
import type { ProjectTodoRow, TaskRow } from './db.js';

export const DELIVERY_STEPS = ['delivered', 'reviewed', 'in_plan_branch', 'in_pr', 'on_target'] as const;
export type DeliveryStepName = (typeof DELIVERY_STEPS)[number];
export type DeliveryStep = { step: DeliveryStepName; done: boolean };

type ChainTask = Pick<TaskRow, 'type' | 'status'>;

/**
 * The delivery of one package. `planBranch`: the plan lands through its own
 * branch and pull request. Steps are cumulative: a later step done means the
 * earlier ones are too, whatever a re-run of the chain shows now.
 */
export function planDelivery(
  item: Pick<ProjectTodoRow, 'status' | 'published_at' | 'drop_reason'>,
  chain: readonly ChainTask[],
  planBranch: boolean,
): DeliveryStep[] {
  if (item.drop_reason) return [];
  const done = {
    delivered: chain.some((t) => t.type === 'code' && t.status === 'DONE'),
    reviewed: chain.some((t) => t.type === 'merge'),
    in_plan_branch: chain.some((t) => t.type === 'merge' && t.status === 'DONE'),
    in_pr: !!item.published_at,
    on_target: item.status === 'done',
  };
  const steps = DELIVERY_STEPS.filter((s) => planBranch || (s !== 'in_plan_branch' && s !== 'in_pr'));
  // Cumulative: the furthest step reached carries the ones before it.
  let reached = -1;
  steps.forEach((s, i) => { if (done[s]) reached = i; });
  return steps.map((step, i) => ({ step, done: i <= reached }));
}
