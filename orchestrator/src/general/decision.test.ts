/**
 * §9 Nr. 5d — decidePlan as a pure decision (Kap. 3.3 steps 1-4).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decidePlan, type ExistingDecision } from './decision.js';
import type { DecisionRequest, Plan } from './types.js';

const plan: Plan = {
  id: 'p1',
  generalId: 'g1',
  goal: 'build it',
  state: 'researched',
  version: 3,
  evidenceSetId: 'es-3',
  scope: { goal: 'build it', repos: [], dependencies: [] },
  scopeDigest: 'sd',
  steps: [],
  blockedReason: null,
  followsPlanId: null,
};

function req(over: Partial<DecisionRequest> = {}): DecisionRequest {
  return { decision: 'approve', version: 3, evidenceSetId: 'es-3', idemKey: 'k1', ...over };
}

function stored(over: Partial<ExistingDecision> = {}): ExistingDecision {
  return { planVersion: 3, evidenceSetId: 'es-3', decision: 'approve', idemKey: 'k1', ...over };
}

test('shadow -> shadow_record, slot stays free, then on + same version -> approve', () => {
  // Catches: shadow occupying the executable decision slot (H4 p13plan2).
  const shadow = decidePlan({ mode: 'shadow', executable: true, plan, existing: null, request: req() });
  assert.deepEqual(shadow, { kind: 'shadow_record' });
  // Shadow writes nothing to general_decisions, so existing stays null.
  const on = decidePlan({ mode: 'on', executable: true, plan, existing: null, request: req({ idemKey: 'k2' }) });
  assert.deepEqual(on, { kind: 'approve' });
});

test('shadow reject -> shadow_record too', () => {
  // Catches: a shadow reject executing a real transition.
  const r = decidePlan({ mode: 'shadow', executable: true, plan, existing: null, request: req({ decision: 'reject' }) });
  assert.deepEqual(r, { kind: 'shadow_record' });
});

test('on without executable -> not_executable (approve and reject)', () => {
  // Catches: S4 build allowing executable decisions before S6 switches on.
  for (const decision of ['approve', 'reject'] as const) {
    const r = decidePlan({ mode: 'on', executable: false, plan, existing: null, request: req({ decision }) });
    assert.deepEqual(r, { kind: 'not_executable' });
  }
});

test('off -> not_executable', () => {
  // Catches: decisions being executed while the General is switched off.
  const r = decidePlan({ mode: 'off', executable: true, plan, existing: null, request: req() });
  assert.deepEqual(r, { kind: 'not_executable' });
});

test('on reject -> reject', () => {
  // Catches: reject falling through to approve.
  const r = decidePlan({ mode: 'on', executable: true, plan, existing: null, request: req({ decision: 'reject' }) });
  assert.deepEqual(r, { kind: 'reject' });
});

test('approve then reject -> already_decided with the first decision', () => {
  // Catches: second device overriding an existing approve.
  const r = decidePlan({
    mode: 'on', executable: true, plan, existing: stored({ decision: 'approve', idemKey: 'k1' }),
    request: req({ decision: 'reject', idemKey: 'k2' }),
  });
  assert.deepEqual(r, { kind: 'already_decided', decision: 'approve' });
});

test('reject then approve -> already_decided with the first decision', () => {
  // Catches: approve after reject on the same version creating tasks.
  const r = decidePlan({
    mode: 'on', executable: true, plan: { ...plan, state: 'draft' },
    existing: stored({ decision: 'reject', idemKey: 'k1' }),
    request: req({ decision: 'approve', idemKey: 'k2' }),
  });
  assert.deepEqual(r, { kind: 'already_decided', decision: 'reject' });
});

test('same idemKey -> replay', () => {
  // Catches: a retried request (lost answer) creating a second decision/tasks.
  const r = decidePlan({ mode: 'on', executable: true, plan: { ...plan, state: 'approved' }, existing: stored(), request: req() });
  assert.deepEqual(r, { kind: 'replay' });
});

test('same idemKey but a different request body -> already_decided, not replay', () => {
  // Catches: replay keyed on idemKey alone returning a stored answer for a different request.
  const r = decidePlan({
    mode: 'on', executable: true, plan, existing: stored({ decision: 'approve' }),
    request: req({ decision: 'reject' }),
  });
  assert.deepEqual(r, { kind: 'already_decided', decision: 'approve' });
});

test('old version -> plan_changed', () => {
  // Catches: approving a card that shows an outdated plan version.
  const r = decidePlan({ mode: 'on', executable: true, plan, existing: null, request: req({ version: 2 }) });
  assert.deepEqual(r, { kind: 'plan_changed' });
});

test('old evidenceSetId -> plan_changed', () => {
  // Catches: approving with an evidence set the gate no longer stands behind.
  const r = decidePlan({ mode: 'on', executable: true, plan, existing: null, request: req({ evidenceSetId: 'es-2' }) });
  assert.deepEqual(r, { kind: 'plan_changed' });
});

test('old version in shadow -> plan_changed (step 1 before step 2)', () => {
  // Catches: shadow recording a decision for an outdated card.
  const r = decidePlan({ mode: 'shadow', executable: true, plan, existing: null, request: req({ version: 2 }) });
  assert.deepEqual(r, { kind: 'plan_changed' });
});

test('plan not in researched and undecided -> plan_changed', () => {
  // Catches: approving a plan the gate sent back to draft (evidence_stale) without a new version.
  const r = decidePlan({ mode: 'on', executable: true, plan: { ...plan, state: 'draft' }, existing: null, request: req() });
  assert.deepEqual(r, { kind: 'plan_changed' });
});
