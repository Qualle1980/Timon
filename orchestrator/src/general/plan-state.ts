/**
 * Plan state machine (Kap. 3 / §0.1).
 * No clock, no I/O — transitions are pure.
 */

import type { Plan, PlanEdit, PlanState } from './types.js';

/**
 * Allowed edges from Kap. 3 diagram + blocked way-back + failed terminal.
 * `built` is a progress event only, not a plan state.
 */
export const TRANSITIONS: Readonly<Record<PlanState, readonly PlanState[]>> = {
  draft: ['researched', 'blocked', 'failed'],
  researched: ['approved', 'draft', 'blocked', 'failed'],
  approved: ['running', 'blocked', 'failed'],
  running: ['verified', 'blocked', 'failed'],
  verified: ['done', 'blocked', 'failed'],
  done: [],
  // Way back to any prior working state, or fail permanently (Kap. 3 / §9 Nr. 1).
  blocked: ['draft', 'researched', 'approved', 'running', 'verified', 'failed'],
  failed: [],
};

export class PlanTransitionError extends Error {
  readonly from: PlanState;
  readonly to: PlanState;

  constructor(from: PlanState, to: PlanState) {
    super(`Invalid plan transition: ${from} → ${to}`);
    this.name = 'PlanTransitionError';
    this.from = from;
    this.to = to;
  }
}

export function canTransition(from: PlanState, to: PlanState): boolean {
  const allowed = TRANSITIONS[from];
  return allowed !== undefined && allowed.includes(to);
}

export function assertTransition(from: PlanState, to: PlanState): void {
  if (!canTransition(from, to)) {
    throw new PlanTransitionError(from, to);
  }
}

/** Edits are allowed only in draft or researched (Kap. 3). */
export function isEditable(state: PlanState): boolean {
  return state === 'draft' || state === 'researched';
}

/**
 * Apply an edit: version+1, state draft, evidenceSetId null (§0.1).
 * Caller must ensure `isEditable(plan.state)` before revising.
 */
export function revise(plan: Plan, edit: PlanEdit): Plan {
  const nextGoal = edit.goal ?? plan.goal;
  const nextSteps = edit.steps ?? plan.steps;
  const nextScope = edit.scope ?? plan.scope;
  return {
    ...plan,
    goal: nextGoal,
    steps: nextSteps,
    scope: nextScope,
    blockedReason:
      edit.blockedReason !== undefined ? edit.blockedReason : plan.blockedReason,
    followsPlanId:
      edit.followsPlanId !== undefined ? edit.followsPlanId : plan.followsPlanId,
    version: plan.version + 1,
    state: 'draft',
    evidenceSetId: null,
  };
}

