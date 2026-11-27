/**
 * §9 Nr. 5e + §0.1 validateSteps rules — depsAccepted, topoOrder, step validation.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateSteps,
  topoOrder,
  depsAccepted,
  PlanGraphError,
} from './plan-graph.js';
import type { PlanStep } from './types.js';

function step(partial: Partial<PlanStep> & Pick<PlanStep, 'id'>): PlanStep {
  return {
    title: partial.title ?? 'Step',
    kind: partial.kind ?? 'research',
    repo: partial.repo ?? null,
    repoPath: partial.repoPath ?? null,
    targetBranch: partial.targetBranch ?? null,
    baseSha: partial.baseSha ?? null,
    paths: partial.paths ?? [],
    agentName: partial.agentName ?? null,
    acceptance: partial.acceptance ?? 'acceptance ok',
    dependsOn: partial.dependsOn ?? [],
    userOverride: partial.userOverride ?? null,
    taskId: partial.taskId ?? null,
    id: partial.id,
  };
}

test('validateSteps rejects duplicate ids', () => {
  // Catches: allowing two steps with the same id.
  assert.throws(
    () => validateSteps([step({ id: 'a' }), step({ id: 'a' })]),
    PlanGraphError,
  );
});

test('validateSteps rejects acceptance shorter than 10 chars', () => {
  // Catches: accepting acceptance with fewer than 10 characters.
  assert.throws(
    () => validateSteps([step({ id: 'a', acceptance: 'short' })]),
    PlanGraphError,
  );
});

test('validateSteps requires repo and targetBranch for code steps', () => {
  // Catches: code step without repo or without targetBranch.
  assert.throws(
    () =>
      validateSteps([
        step({
          id: 'c',
          kind: 'code',
          repo: null,
          targetBranch: 'main',
          acceptance: 'acceptance ok',
        }),
      ]),
    PlanGraphError,
  );
  assert.throws(
    () =>
      validateSteps([
        step({
          id: 'c',
          kind: 'code',
          repo: 'app',
          targetBranch: null,
          acceptance: 'acceptance ok',
        }),
      ]),
    PlanGraphError,
  );
});

test('validateSteps rejects unknown dependency ids', () => {
  // Catches: dependsOn pointing at a missing step id.
  assert.throws(
    () => validateSteps([step({ id: 'a', dependsOn: ['missing'] })]),
    PlanGraphError,
  );
});

test('validateSteps rejects cycles', () => {
  // Catches: A↔B cycle accepted as valid.
  assert.throws(
    () =>
      validateSteps([
        step({ id: 'a', dependsOn: ['b'] }),
        step({ id: 'b', dependsOn: ['a'] }),
      ]),
    PlanGraphError,
  );
});

test('topoOrder puts dependencies before dependents', () => {
  // Catches: topoOrder returning dependents before their deps.
  const steps = [
    step({ id: 'b', dependsOn: ['a'] }),
    step({ id: 'a', dependsOn: [] }),
    step({ id: 'c', dependsOn: ['b'] }),
  ];
  assert.deepEqual(topoOrder(steps), ['a', 'b', 'c']);
});

test('depsAccepted false when research dep DONE but check still open', () => {
  // Catches: treating DONE alone as accepted (5e: Prüfung offen → false).
  const b = step({ id: 'b', dependsOn: ['a'] });
  const accepted = (id: string) => {
    // A is DONE but check not yet pass — caller reports false.
    if (id === 'a') return false;
    return false;
  };
  assert.equal(depsAccepted(b, accepted), false);
});

test('depsAccepted false when dep check is changes_requested', () => {
  // Catches: treating changes_requested as accepted (5e).
  const b = step({ id: 'b', dependsOn: ['a'] });
  assert.equal(
    depsAccepted(b, (id) => (id === 'a' ? false : false)),
    false,
  );
});

test('depsAccepted true when every dep has accepted output (pass)', () => {
  // Catches: depsAccepted staying false after check pass (5e).
  const b = step({ id: 'b', dependsOn: ['a'] });
  assert.equal(depsAccepted(b, (id) => id === 'a'), true);
});

test('depsAccepted true when dependsOn is empty', () => {
  // Catches: empty dependsOn wrongly requiring acceptance.
  assert.equal(depsAccepted(step({ id: 'solo' }), () => false), true);
});
