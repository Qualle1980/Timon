/**
 * §9 Nr. 2 + 5c — PlanGate presence, binding, age, upstream search, license, acceptance, cycles.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planGate, DEFAULT_EVIDENCE_MAX_AGE_MS, INVENTORY_FORMAT } from './plan-gate.js';
import { deriveScope, scopeDigest, evidenceSetId } from './scope.js';
import type { Evidence, EvidenceKind, Plan, PlanStep } from './types.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const HEAD = 'sha-head-1';

function step(partial: Partial<PlanStep> & Pick<PlanStep, 'id'>): PlanStep {
  return {
    title: partial.title ?? 'Step',
    kind: partial.kind ?? 'code',
    repo: partial.repo === undefined ? 'app' : partial.repo,
    repoPath: partial.repoPath ?? '/repos/app',
    targetBranch: partial.targetBranch === undefined ? 'main' : partial.targetBranch,
    baseSha: partial.baseSha ?? HEAD,
    paths: partial.paths ?? ['src/'],
    agentName: partial.agentName ?? 'coder',
    acceptance: partial.acceptance ?? 'tests pass and diff is reviewed',
    dependsOn: partial.dependsOn ?? [],
    userOverride: partial.userOverride ?? null,
    taskId: partial.taskId ?? null,
    id: partial.id,
  };
}

function planOf(steps: PlanStep[], deps: readonly string[] = []): Plan {
  const scope = deriveScope({ goal: 'build it', steps, dependencies: deps });
  return {
    id: 'p1',
    generalId: 'g1',
    goal: 'build it',
    state: 'draft',
    version: 2,
    evidenceSetId: null,
    scope,
    scopeDigest: scopeDigest(scope),
    steps,
    blockedReason: null,
    followsPlanId: null,
  };
}

function ev(
  plan: Plan,
  id: string,
  kind: EvidenceKind,
  payload: unknown,
  over: Partial<Evidence> = {},
): Evidence {
  return {
    id,
    planId: plan.id,
    planVersion: plan.version,
    kind,
    subject: '',
    scopeDigest: plan.scopeDigest,
    headSha: null,
    payload,
    digest: `d-${id}`,
    recordedBy: 'daemon',
    createdAt: NOW - DAY,
    ...over,
  };
}

function memory(plan: Plan, over: Partial<Evidence> = {}): Evidence {
  return ev(plan, 'mem1', 'memory', { queries: ['already solved'], hitCount: 2, hits: [] }, over);
}
function inventory(plan: Plan, over: Partial<Evidence> = {}, payload?: unknown): Evidence {
  return ev(
    plan,
    'inv1',
    'inventory',
    payload ?? { format: INVENTORY_FORMAT, targetBranch: 'main', paths: ['src/'], queries: ['foo'], hits: [] },
    { subject: 'app', headSha: HEAD, ...over },
  );
}
function upstreamSearch(plan: Plan, over: Partial<Evidence> = {}): Evidence {
  return ev(plan, 'up1', 'upstream', { mode: 'search', query: 'foo lib', source: 'github', hitCount: 3 }, over);
}
function noForeignCode(plan: Plan, over: Partial<Evidence> = {}): Evidence {
  return ev(plan, 'lic0', 'license', { noForeignCode: true }, over);
}
function licenseFor(plan: Plan, dep: string, compatible: boolean, id = `lic-${dep}`): Evidence {
  return ev(plan, id, 'license', { spdx: 'MIT', compatible, provenanceRequired: false }, { subject: dep });
}

const head = (_repo: string, _branch: string) => HEAD;

function fullSet(plan: Plan): Evidence[] {
  return [memory(plan), inventory(plan), upstreamSearch(plan), noForeignCode(plan)];
}

function refusal(r: ReturnType<typeof planGate>) {
  assert.equal(r.ok, false, 'expected refusal');
  if (r.ok) throw new Error('unreachable');
  return r;
}

test('complete evidence passes and returns evidenceIds + evidenceSetId', () => {
  // Catches: gate refusing a fully evidenced plan, or evidenceSetId not derived from the used ids.
  const plan = planOf([step({ id: 's1' })]);
  const r = planGate(plan, fullSet(plan), NOW, head);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual([...r.evidenceIds].sort(), ['inv1', 'lic0', 'mem1', 'up1']);
  assert.equal(r.evidenceSetId, evidenceSetId(r.evidenceIds));
});

for (const kind of ['memory', 'inventory', 'upstream', 'license'] as const) {
  test(`missing ${kind} evidence -> refusal naming exactly ${kind}`, () => {
    // Catches: a missing evidence kind passing or being reported under the wrong name.
    const plan = planOf([step({ id: 's1' })]);
    const set = fullSet(plan).filter((e) => e.kind !== kind);
    const r = refusal(planGate(plan, set, NOW, head));
    assert.deepEqual(r.missing, [kind]);
  });
}

test('memory with zero hits is a valid empty finding', () => {
  // Catches: treating an evidenced empty memory search as missing.
  const plan = planOf([step({ id: 's1' })]);
  const set = [memory(plan, { payload: { queries: ['nothing here'], hitCount: 0, hits: [] } }), ...fullSet(plan).slice(1)];
  assert.equal(planGate(plan, set, NOW, head).ok, true);
});

test('memory bound to another scope digest does not count', () => {
  // Catches: memory evidence reused after the scope changed (H4).
  const plan = planOf([step({ id: 's1' })]);
  const set = [memory(plan, { scopeDigest: 'other' }), ...fullSet(plan).slice(1)];
  assert.deepEqual(refusal(planGate(plan, set, NOW, head)).missing, ['memory']);
});

test('license marked incompatible -> refusal', () => {
  // Catches: gate accepting a dependency whose license is incompatible.
  const plan = planOf([step({ id: 's1' })], ['leftpad']);
  const set = [memory(plan), inventory(plan), upstreamSearch(plan), licenseFor(plan, 'leftpad', false)];
  const r = refusal(planGate(plan, set, NOW, head));
  assert.ok(r.missing.includes('license'));
  assert.match(r.detail, /incompatible/);
});

test('license covering every dependency passes', () => {
  // Catches: per-dependency license entries not being matched by subject.
  const plan = planOf([step({ id: 's1' })], ['a-lib', 'b-lib']);
  const set = [memory(plan), inventory(plan), upstreamSearch(plan), licenseFor(plan, 'a-lib', true), licenseFor(plan, 'b-lib', true)];
  assert.equal(planGate(plan, set, NOW, head).ok, true);
});

test('license missing for one dependency -> that dependency is uncovered', () => {
  // Catches: one license entry being taken as covering all dependencies.
  const plan = planOf([step({ id: 's1' })], ['a-lib', 'b-lib']);
  const set = [memory(plan), inventory(plan), upstreamSearch(plan), licenseFor(plan, 'a-lib', true)];
  const r = refusal(planGate(plan, set, NOW, head));
  assert.deepEqual(r.uncovered, ['b-lib']);
});

test('noForeignCode does not cover a non-empty dependency list', () => {
  // Catches: noForeignCode accepted while the scope adopts dependencies.
  const plan = planOf([step({ id: 's1' })], ['a-lib']);
  const set = [memory(plan), inventory(plan), upstreamSearch(plan), noForeignCode(plan)];
  const r = refusal(planGate(plan, set, NOW, head));
  assert.deepEqual(r.uncovered, ['a-lib']);
});

test('HEAD changed since inventory -> stale', () => {
  // Catches: inventory evidence still counting after the repo HEAD moved.
  const plan = planOf([step({ id: 's1' })]);
  const r = refusal(planGate(plan, fullSet(plan), NOW, () => 'sha-head-2'));
  assert.deepEqual(r.stale, ['inv1']);
});

test('HEAD not determinable -> stale', () => {
  // Catches: headSha() returning null being treated as a match.
  const plan = planOf([step({ id: 's1' })]);
  const r = refusal(planGate(plan, fullSet(plan), NOW, () => null));
  assert.deepEqual(r.stale, ['inv1']);
});

test('evidence older than 7 days -> stale; exactly 7 days still valid', () => {
  // Catches: missing age check, or an off-by-one at the 7-day boundary.
  const plan = planOf([step({ id: 's1' })]);
  const old = [memory(plan, { createdAt: NOW - 7 * DAY - 1 }), ...fullSet(plan).slice(1)];
  assert.deepEqual(refusal(planGate(plan, old, NOW, head)).stale, ['mem1']);
  const edge = [memory(plan, { createdAt: NOW - 7 * DAY }), ...fullSet(plan).slice(1)];
  assert.equal(planGate(plan, edge, NOW, head).ok, true);
  assert.equal(DEFAULT_EVIDENCE_MAX_AGE_MS, 7 * DAY);
});

test('opts.maxAgeMs overrides the default age limit', () => {
  // Catches: maxAgeMs option ignored.
  const plan = planOf([step({ id: 's1' })]);
  const r = refusal(planGate(plan, fullSet(plan), NOW, head, { maxAgeMs: DAY / 2 }));
  assert.deepEqual([...r.stale].sort(), ['inv1', 'lic0', 'mem1', 'up1']);
});

test('step without acceptance -> refusal with missing acceptance', () => {
  // Catches: gate passing a step that has no testable acceptance.
  const plan = planOf([step({ id: 's1', acceptance: '' })]);
  const r = refusal(planGate(plan, fullSet(plan), NOW, head));
  assert.deepEqual(r.missing, ['acceptance']);
});

test('cycle A<->B -> refusal', () => {
  // Catches: gate not reusing plan-graph cycle detection.
  const plan = planOf([step({ id: 'A', dependsOn: ['B'] }), step({ id: 'B', dependsOn: ['A'] })]);
  const r = refusal(planGate(plan, fullSet(plan), NOW, head));
  assert.match(r.detail, /cycle/);
});

test('upstream with only an attestation -> missing upstream', () => {
  // Catches: a model verdict counting as a daemon search (5c).
  const plan = planOf([step({ id: 's1' })]);
  const set = [memory(plan), inventory(plan), noForeignCode(plan), ev(plan, 'att', 'upstream', { mode: 'attestation', sources: [] })];
  assert.deepEqual(refusal(planGate(plan, set, NOW, head)).missing, ['upstream']);
});

test('upstream with only a check (no search) -> missing upstream', () => {
  // Catches: a merely reachable link counting as a search (5c).
  const plan = planOf([step({ id: 's1' })]);
  const set = [memory(plan), inventory(plan), noForeignCode(plan), ev(plan, 'chk', 'upstream', { mode: 'check', url: 'https://github.com/x/y' })];
  assert.deepEqual(refusal(planGate(plan, set, NOW, head)).missing, ['upstream']);
});

test('upstream {none, reason} -> ok; {none} without reason -> missing', () => {
  // Catches: "none" accepted without a justification (decision 2), or rejected with one.
  const plan = planOf([step({ id: 's1' })]);
  const base = [memory(plan), inventory(plan), noForeignCode(plan)];
  const withReason = [...base, ev(plan, 'none1', 'upstream', { none: true, reason: 'internal glue code only' })];
  assert.equal(planGate(plan, withReason, NOW, head).ok, true);
  const noReason = [...base, ev(plan, 'none2', 'upstream', { none: true, reason: '  ' })];
  assert.deepEqual(refusal(planGate(plan, noReason, NOW, head)).missing, ['upstream']);
});

test('upstream search plus attestation -> ok', () => {
  // Catches: an extra attestation invalidating an existing daemon search.
  const plan = planOf([step({ id: 's1' })]);
  const set = [...fullSet(plan), ev(plan, 'att', 'upstream', { mode: 'attestation', sources: [] })];
  assert.equal(planGate(plan, set, NOW, head).ok, true);
});

test('inventory for another target branch -> uncovered', () => {
  // Catches: inventory bound only to repo, not to targetBranch (5c).
  const plan = planOf([step({ id: 's1' })]);
  const set = [memory(plan), inventory(plan, {}, { format: INVENTORY_FORMAT, targetBranch: 'develop', paths: ['src/'] }), upstreamSearch(plan), noForeignCode(plan)];
  assert.deepEqual(refusal(planGate(plan, set, NOW, head)).uncovered, ['app@main']);
});

test('inventory for other paths -> uncovered', () => {
  // Catches: inventory bound only to repo/branch, not to paths (5c).
  const plan = planOf([step({ id: 's1' })]);
  const set = [memory(plan), inventory(plan, {}, { format: INVENTORY_FORMAT, targetBranch: 'main', paths: ['docs/'] }), upstreamSearch(plan), noForeignCode(plan)];
  assert.deepEqual(refusal(planGate(plan, set, NOW, head)).uncovered, ['app@main']);
});

test('inventory required for every repo in scope', () => {
  // Catches: one repo's inventory covering a second repo.
  const plan = planOf([step({ id: 's1' }), step({ id: 's2', repo: 'lib', paths: [] })]);
  const r = refusal(planGate(plan, fullSet(plan), NOW, head));
  assert.deepEqual(r.uncovered, ['lib@main']);
});

test('evidence of another plan or a later version is ignored', () => {
  // Catches: evidence leaking across plans or from a future version.
  const plan = planOf([step({ id: 's1' })]);
  const set = [memory(plan, { planId: 'p2' }), inventory(plan), upstreamSearch(plan, { planVersion: plan.version + 1 }), noForeignCode(plan)];
  assert.deepEqual([...refusal(planGate(plan, set, NOW, head)).missing].sort(), ['memory', 'upstream']);
});

test('evidence of an earlier version with the same scope is carried over', () => {
  // Catches: binding by version number instead of by scope digest (Kap. 4).
  const plan = planOf([step({ id: 's1' })]);
  const set = fullSet(plan).map((e) => ({ ...e, planVersion: plan.version - 1 }));
  assert.equal(planGate(plan, set, NOW, head).ok, true);
});

test('whole-repo step added to a src/ plan -> a src/ inventory does not cover it', () => {
  // Catches: whole-repo scope merged into src/, so the src/ inventory passes for work anywhere in the repo.
  const plan = planOf([step({ id: 's1', paths: ['src/'] }), step({ id: 's2', paths: [] })]);
  const r = refusal(planGate(plan, fullSet(plan), NOW, head));
  assert.deepEqual(r.uncovered, ['app@main']);
});

test('superseded inventory (old HEAD) next to a fresh HEAD inventory -> ok', () => {
  // Catches: the retained old-HEAD record of a subject listed as stale although a valid one exists.
  const plan = planOf([step({ id: 's1' })]);
  const set = [...fullSet(plan), inventory(plan, { id: 'invA', headSha: 'sha-old' })];
  const r = planGate(plan, set, NOW, head);
  assert.equal(r.ok, true, JSON.stringify(r));
  if (r.ok) assert.ok(!r.evidenceIds.includes('invA'));
});

test('aged-out records next to fresh ones (inventory, memory, upstream, license) -> ok', () => {
  // Catches: an expired record blocking although a fresh valid record of the same subject exists.
  const plan = planOf([step({ id: 's1' })], ['a-lib']);
  const old = { createdAt: NOW - 8 * DAY };
  const set = [
    memory(plan), memory(plan, { id: 'mem0', ...old }),
    inventory(plan), inventory(plan, { id: 'inv0', ...old }),
    upstreamSearch(plan), upstreamSearch(plan, { id: 'up0', ...old }),
    licenseFor(plan, 'a-lib', true), { ...licenseFor(plan, 'a-lib', true, 'lic-old'), ...old },
  ];
  const r = planGate(plan, set, NOW, head);
  assert.equal(r.ok, true, JSON.stringify(r));
  if (r.ok) for (const id of ['mem0', 'inv0', 'up0', 'lic-old']) assert.ok(!r.evidenceIds.includes(id), id);
});

test('noForeignCode: aged-out record next to a fresh one -> ok', () => {
  // Catches: an expired noForeignCode record blocking a fresh one.
  const plan = planOf([step({ id: 's1' })]);
  const set = [...fullSet(plan), noForeignCode(plan, { id: 'lic00', createdAt: NOW - 8 * DAY })];
  assert.equal(planGate(plan, set, NOW, head).ok, true);
});

test('headSha gets the branch: main and release/1 with different tips both valid', () => {
  // Catches: a repo-only HEAD lookup that rejects one branch's valid inventory as stale.
  const plan = planOf([step({ id: 's1', targetBranch: 'main' }), step({ id: 's2', targetBranch: 'release/1' })]);
  const set = [
    memory(plan), upstreamSearch(plan), noForeignCode(plan),
    inventory(plan, { id: 'inv-main', headSha: 'sha-main' }),
    inventory(plan, { id: 'inv-rel', headSha: 'sha-rel' }, { format: INVENTORY_FORMAT, targetBranch: 'release/1', paths: ['src/'] }),
  ];
  const tips = (repo: string, branch: string) => (repo === 'app' ? (branch === 'main' ? 'sha-main' : branch === 'release/1' ? 'sha-rel' : null) : null);
  const r = planGate(plan, set, NOW, tips);
  assert.equal(r.ok, true, JSON.stringify(r));
});

// ── Codex p13s4codex1 ──────────────────────────────────────────────────────

test('p13s4codex1 M2: an inventory stored with a failed code search (grepError) never passes', () => {
  // Catches: a record written before the failed-search refusal counting as a completed search.
  const plan = planOf([step({ id: 's1' })]);
  const broken = inventory(plan, {}, { format: INVENTORY_FORMAT, targetBranch: 'main', paths: ['src/'], searches: [{ query: 'foo', codeHits: 0, grepError: true, tasks: [] }] });
  const r = refusal(planGate(plan, [memory(plan), broken, upstreamSearch(plan), noForeignCode(plan)], NOW, head));
  assert.ok(r.stale.includes('inv1') || r.uncovered.includes('app@main'), JSON.stringify(r));
});

test('p13s4codex1 M7: a stored step naming a repo without its branch fails the gate (no inventory possible)', () => {
  // Catches: a plan saved before the pairing check skipping the inventory for that repo.
  const plan = planOf([step({ id: 's1' }), step({ id: 'd1', kind: 'doc', repo: 'docs-repo', repoPath: '/repos/docs', targetBranch: null })]);
  assert.equal(plan.scope.repos.some((r) => r.repo === 'docs-repo'), false, 'the legacy scope omits the repo');
  const r = refusal(planGate(plan, fullSet(plan), NOW, head));
  assert.ok(r.missing.includes('inventory'), JSON.stringify(r));
  assert.ok(r.uncovered.includes('docs-repo@(no branch)'), JSON.stringify(r));
});

// ── Codex p13s4codex2 ──────────────────────────────────────────────────────

test('p13s4codex2 M2: an inventory stored before the format marker (zero hits, no grepError) never passes', () => {
  // Catches: a record written while an ambiguous exit 1 still counted as "no match" passing as a search.
  const plan = planOf([step({ id: 's1' })]);
  const legacy = inventory(plan, {}, { targetBranch: 'main', paths: ['src/'], headSha: HEAD, searches: [{ query: 'foo', codeHits: 0, code: [], tasks: [] }], at: NOW - DAY });
  const r = refusal(planGate(plan, [memory(plan), legacy, upstreamSearch(plan), noForeignCode(plan)], NOW, head));
  assert.ok(r.missing.includes('inventory') || r.uncovered.includes('app@main'), JSON.stringify(r));
  // The same record with the current format passes.
  const current = inventory(plan, {}, { format: INVENTORY_FORMAT, targetBranch: 'main', paths: ['src/'], headSha: HEAD, searches: [{ query: 'foo', codeHits: 0, code: [], tasks: [] }], at: NOW - DAY });
  assert.equal(planGate(plan, [memory(plan), current, upstreamSearch(plan), noForeignCode(plan)], NOW, head).ok, true);
});
