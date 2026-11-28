/**
 * §9 Nr. 5b — scopeDigest / evidenceSetId stability and sensitivity.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveScope, scopeDigest, evidenceSetId } from './scope.js';
import type { Plan, PlanStep } from './types.js';

function step(partial: Partial<PlanStep> & Pick<PlanStep, 'id'>): PlanStep {
  return {
    title: partial.title ?? 'Step',
    kind: partial.kind ?? 'code',
    repo: partial.repo ?? 'app',
    repoPath: partial.repoPath ?? '/repos/app',
    targetBranch: partial.targetBranch ?? 'main',
    baseSha: partial.baseSha ?? 'abc',
    paths: partial.paths ?? ['src/'],
    agentName: partial.agentName ?? 'coder',
    acceptance: partial.acceptance ?? 'acceptance ok',
    dependsOn: partial.dependsOn ?? [],
    userOverride: partial.userOverride ?? null,
    taskId: partial.taskId ?? null,
    id: partial.id,
  };
}

function planFrom(steps: PlanStep[], deps: readonly string[] = []): Plan {
  const scope = deriveScope({ goal: 'build it', steps, dependencies: deps });
  return {
    id: 'p1',
    generalId: 'g1',
    goal: 'build it',
    state: 'draft',
    version: 1,
    evidenceSetId: null,
    scope,
    scopeDigest: scopeDigest(scope),
    steps,
    blockedReason: null,
    followsPlanId: null,
  };
}

test('targetBranch change yields a different scopeDigest', () => {
  // Catches: digest ignoring targetBranch (Kap. 4 / 5b).
  const a = planFrom([step({ id: 's1', targetBranch: 'main' })]);
  const b = planFrom([step({ id: 's1', targetBranch: 'develop' })]);
  assert.notEqual(a.scopeDigest, b.scopeDigest);
});

test('paths change yields a different scopeDigest', () => {
  // Catches: digest ignoring paths.
  const a = planFrom([step({ id: 's1', paths: ['src/a'] })]);
  const b = planFrom([step({ id: 's1', paths: ['src/b'] })]);
  assert.notEqual(a.scopeDigest, b.scopeDigest);
});

test('title/acceptance-only change keeps the same scopeDigest', () => {
  // Catches: digest including step title or acceptance.
  const a = planFrom([
    step({ id: 's1', title: 'One', acceptance: 'acceptance aa' }),
  ]);
  const bSteps = [
    step({ id: 's1', title: 'Two', acceptance: 'acceptance bb' }),
  ];
  const scopeB = deriveScope({
    goal: a.goal,
    steps: bSteps,
    dependencies: a.scope.dependencies,
  });
  assert.equal(scopeDigest(scopeB), a.scopeDigest);
});

test('repo entry order does not change scopeDigest', () => {
  // Catches: digest depending on insertion order of repos.
  const s1 = step({ id: 'a', repo: 'alpha', targetBranch: 'main', paths: [] });
  const s2 = step({ id: 'b', repo: 'beta', targetBranch: 'main', paths: [] });
  const d1 = scopeDigest(deriveScope({ goal: 'g', steps: [s1, s2], dependencies: [] }));
  const d2 = scopeDigest(deriveScope({ goal: 'g', steps: [s2, s1], dependencies: [] }));
  assert.equal(d1, d2);
});

test('dependency list order does not change scopeDigest', () => {
  // Catches: digest depending on dependency array order.
  const steps = [step({ id: 's1' })];
  const d1 = scopeDigest(
    deriveScope({ goal: 'g', steps, dependencies: ['lodash', 'zod'] }),
  );
  const d2 = scopeDigest(
    deriveScope({ goal: 'g', steps, dependencies: ['zod', 'lodash'] }),
  );
  assert.equal(d1, d2);
});

test('evidenceSetId is stable for the same id set regardless of order', () => {
  // Catches: evidenceSetId changing with permutation of the same ids.
  const a = evidenceSetId(['e2', 'e1', 'e3']);
  const b = evidenceSetId(['e1', 'e3', 'e2']);
  assert.equal(a, b);
  assert.match(a, /^[a-f0-9]{64}$/);
});

test('evidenceSetId differs when the set differs', () => {
  // Catches: hashing a constant or ignoring membership.
  assert.notEqual(evidenceSetId(['e1']), evidenceSetId(['e1', 'e2']));
});

test('whole-repo step (paths []) merged with a src/ step -> whole-repo scope with a new digest', () => {
  // Catches: a whole-repo step folded into a src/-only scope, so the digest stays and old research is reused.
  const srcOnly = planFrom([step({ id: 's1', paths: ['src/'] })]);
  const withWhole = planFrom([step({ id: 's1', paths: ['src/'] }), step({ id: 's2', paths: [] })]);
  assert.notEqual(withWhole.scopeDigest, srcOnly.scopeDigest);
  assert.deepEqual(withWhole.scope.repos, [{ repo: 'app', targetBranch: 'main', paths: [] }]);
  // Order of the steps does not matter: whole-repo still wins.
  const reversed = planFrom([step({ id: 's2', paths: [] }), step({ id: 's1', paths: ['src/'] })]);
  assert.equal(reversed.scopeDigest, withWhole.scopeDigest);
});
