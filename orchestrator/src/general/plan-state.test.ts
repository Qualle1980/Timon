/**
 * §9 Nr. 1 — plan state machine: allowed transitions, blocked way-back, failed final, edits.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TRANSITIONS,
  canTransition,
  assertTransition,
  isEditable,
  revise,
  PlanTransitionError,
} from './plan-state.js';
import { PLAN_STATES, type Plan, type PlanState } from './types.js';

function basePlan(state: PlanState): Plan {
  return {
    id: 'p1',
    generalId: 'g1',
    goal: 'ship feature',
    state,
    version: 3,
    evidenceSetId: 'ev-abc',
    scope: { goal: 'ship feature', repos: [], dependencies: [] },
    scopeDigest: 'digest',
    steps: [],
    blockedReason: null,
    followsPlanId: null,
  };
}

test('every PLAN_STATES key has a TRANSITIONS entry (incomplete table)', () => {
  // Catches: TRANSITIONS missing a PlanState key.
  for (const s of PLAN_STATES) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(TRANSITIONS, s),
      `TRANSITIONS missing ${s}`,
    );
  }
});

test('every listed TRANSITIONS edge passes assertTransition (false negative on allow)', () => {
  // Catches: canTransition/assertTransition rejecting an edge that TRANSITIONS lists.
  for (const from of PLAN_STATES) {
    for (const to of TRANSITIONS[from]) {
      assert.equal(canTransition(from, to), true);
      assert.doesNotThrow(() => assertTransition(from, to));
    }
  }
});

test('every non-listed pair throws PlanTransitionError (false positive on allow)', () => {
  // Catches: canTransition returning true for an edge not in TRANSITIONS.
  for (const from of PLAN_STATES) {
    const allowed = new Set(TRANSITIONS[from]);
    for (const to of PLAN_STATES) {
      if (allowed.has(to)) continue;
      assert.equal(canTransition(from, to), false);
      assert.throws(
        () => assertTransition(from, to),
        (err: unknown) => err instanceof PlanTransitionError,
      );
    }
  }
});

test('happy path draft→researched→approved→running→verified→done', () => {
  // Catches: main forward chain broken or reordered.
  const chain: PlanState[] = [
    'draft',
    'researched',
    'approved',
    'running',
    'verified',
    'done',
  ];
  for (let i = 0; i < chain.length - 1; i++) {
    assertTransition(chain[i]!, chain[i + 1]!);
  }
});

test('researched → draft allowed for reject/change', () => {
  // Catches: reject path researched→draft missing.
  assertTransition('researched', 'draft');
});

test('blocked can return to each prior working state', () => {
  // Catches: blocked way-back incomplete (Kap. 3 Rückweg).
  for (const to of [
    'draft',
    'researched',
    'approved',
    'running',
    'verified',
  ] as const) {
    assertTransition('blocked', to);
  }
});

test('failed is terminal — no outgoing transitions', () => {
  // Catches: failed still allowing a way back.
  assert.deepEqual([...TRANSITIONS.failed], []);
  for (const to of PLAN_STATES) {
    assert.equal(canTransition('failed', to), false);
  }
});

test('done is terminal — no blocked/failed from done', () => {
  // Catches: done→blocked or done→failed wrongly allowed.
  assert.deepEqual([...TRANSITIONS.done], []);
  assert.equal(canTransition('done', 'blocked'), false);
  assert.equal(canTransition('done', 'failed'), false);
});

test('isEditable only draft and researched', () => {
  // Catches: edits allowed in approved/running/verified/done/blocked/failed.
  for (const s of PLAN_STATES) {
    const want = s === 'draft' || s === 'researched';
    assert.equal(isEditable(s), want, s);
  }
});

test('revise bumps version, sets draft, clears evidenceSetId', () => {
  // Catches: revise leaving state/version/evidenceSetId unchanged.
  const before = basePlan('researched');
  const after = revise(before, { goal: 'new goal' });
  assert.equal(after.version, before.version + 1);
  assert.equal(after.state, 'draft');
  assert.equal(after.evidenceSetId, null);
  assert.equal(after.goal, 'new goal');
});

test('built is not a plan state (progress-only)', () => {
  // Catches: treating built as a PlanState in TRANSITIONS/PLAN_STATES.
  assert.equal((PLAN_STATES as readonly string[]).includes('built'), false);
  assert.equal(
    Object.prototype.hasOwnProperty.call(TRANSITIONS, 'built'),
    false,
  );
});
