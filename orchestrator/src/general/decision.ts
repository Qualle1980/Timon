/**
 * Plan decision as a pure function (Kap. 3.3 steps 1-4, §0.1 decision.ts).
 * The caller runs it inside the decide() transaction; step 4 (gate re-check) and
 * step 5 (task creation) happen in the caller after an `approve` outcome.
 */

import type { DecisionOutcome, DecisionRequest, GeneralMode, Plan } from './types.js';

/** The stored executable decision (general_decisions row) for this plan, if any. */
export interface ExistingDecision {
  readonly planVersion: number;
  readonly evidenceSetId: string;
  readonly decision: 'approve' | 'reject';
  readonly idemKey: string;
}

export interface DecidePlanInput {
  readonly mode: GeneralMode;
  /** True only once S6 switches executable approval on (Kap. 3.3 last paragraph). */
  readonly executable: boolean;
  readonly plan: Plan;
  readonly existing: ExistingDecision | null;
  readonly request: DecisionRequest;
}

function sameRequest(a: ExistingDecision, r: DecisionRequest): boolean {
  return (
    a.idemKey === r.idemKey &&
    a.planVersion === r.version &&
    a.evidenceSetId === r.evidenceSetId &&
    a.decision === r.decision
  );
}

export function decidePlan(input: DecidePlanInput): DecisionOutcome {
  const { mode, executable, plan, existing, request } = input;

  // Step 1a: exactly the same request again (lost answer) -> stored answer, no second tasks.
  if (existing && sameRequest(existing, request)) return { kind: 'replay' };

  // Step 1b: card shows another version or evidence set -> plan_changed.
  if (request.version !== plan.version || request.evidenceSetId !== plan.evidenceSetId) {
    return { kind: 'plan_changed' };
  }

  // Step 1c: a different request on an already decided version -> the existing decision.
  if (existing && existing.planVersion === plan.version) {
    return { kind: 'already_decided', decision: existing.decision };
  }

  // Only a researched plan awaits a decision; anything else is not the card's plan any more.
  if (plan.state !== 'researched') return { kind: 'plan_changed' };

  // Step 2: shadow records only; the general_decisions slot stays free.
  if (mode === 'shadow') return { kind: 'shadow_record' };

  if (mode !== 'on' || !executable) return { kind: 'not_executable' };

  // Step 3: reject. Step 4 (gate re-check) follows in the caller for approve.
  return request.decision === 'reject' ? { kind: 'reject' } : { kind: 'approve' };
}
