/**
 * Delivery steps on a plan-package root card. The daemon sends an ordered,
 * cumulative `delivery` array; this module only validates and exposes what
 * the card should show.
 */

import type { Task } from '@/plugins-client/kanban/kanban-task';

export const DELIVERY_STEP_NAMES = [
  'delivered',
  'reviewed',
  'in_plan_branch',
  'in_pr',
  'on_target',
] as const;

export type DeliveryStepName = (typeof DELIVERY_STEP_NAMES)[number];

export type DeliveryStep = {
  step: DeliveryStepName;
  done: boolean;
};

const KNOWN = new Set<string>(DELIVERY_STEP_NAMES);

function isDeliveryStepName(value: string): value is DeliveryStepName {
  return KNOWN.has(value);
}

/**
 * Steps to show on the card. Absent or empty `delivery` → none (older daemon,
 * non-package, or dropped package). Unknown step names are ignored.
 */
export function deliverySteps(task: Pick<Task, 'delivery'>): DeliveryStep[] {
  const raw = task.delivery;
  if (!raw || raw.length === 0) return [];
  const steps: DeliveryStep[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry.step !== 'string' || !isDeliveryStepName(entry.step)) continue;
    steps.push({ step: entry.step, done: !!entry.done });
  }
  return steps;
}

/**
 * Index of the furthest done step, or `-1` when none is done / nothing to show.
 */
export function currentDeliveryStepIndex(task: Pick<Task, 'delivery'>): number {
  const steps = deliverySteps(task);
  let last = -1;
  for (let i = 0; i < steps.length; i++) {
    if (steps[i]!.done) last = i;
  }
  return last;
}
