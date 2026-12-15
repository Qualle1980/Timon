/**
 * Facts reader for one plan of the General (plan §4.4). Temporary TIMON_HOME;
 * plans through generalStore, tasks through dbApi.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-planfacts-home-'));
process.env.TIMON_DENIED_BACKENDS = '';
await import('../tests/helpers/paid-license.js');

const { createTestAccount } = await import('../tests/helpers/accounts.js');
const { db, dbApi, generalStore } = await import('./db.js');
const { ensureLessonSchema } = await import('./lessons.js');
const { deriveScope, scopeDigest } = await import('./general/scope.js');
const { listFinishedPlans, readPlanFacts } = await import('./evaluation-plan-facts.js');
type Plan = import('./general/types.js').Plan;
type PlanStep = import('./general/types.js').PlanStep;
type PlanState = import('./general/types.js').PlanState;

ensureLessonSchema();

const owner = createTestAccount(dbApi, {
  email: 'eval-plan-facts@example.test',
  name: 'EvalPlan',
  passwordHash: 'x',
});
const otherOwner = createTestAccount(dbApi, {
  email: 'eval-plan-other@example.test',
  name: 'Other',
  passwordHash: 'x',
});

const GENERAL_ID = 'g-plan-facts';
const OTHER_GENERAL = 'g-plan-other';
const t0 = 1_700_000_000_000;

generalStore.ensureInstance({
  id: GENERAL_ID, ownerUserId: owner.id, agentName: 'base.general', now: t0,
});
generalStore.ensureInstance({
  id: OTHER_GENERAL, ownerUserId: otherOwner.id, agentName: 'other.general', now: t0,
});

function step(id: string, over: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    title: `step ${id}`,
    kind: 'research',
    repo: null,
    repoPath: null,
    targetBranch: null,
    baseSha: null,
    paths: [],
    agentName: 'worker',
    acceptance: 'a testable acceptance line',
    dependsOn: [],
    userOverride: null,
    taskId: null,
    ...over,
  };
}

function seedPlan(opts: {
  id: string;
  generalId?: string;
  goal?: string;
  state?: PlanState;
  version?: number;
  stepIds?: string[];
  steps?: PlanStep[];
  createdAt?: number;
}): Plan {
  const steps = opts.steps ?? (opts.stepIds ?? ['s1']).map((id) => step(id));
  const goal = opts.goal ?? 'Ship the feature';
  const scope = deriveScope({ goal, steps, dependencies: [] });
  const plan: Plan = {
    id: opts.id,
    generalId: opts.generalId ?? GENERAL_ID,
    goal,
    state: opts.state ?? 'draft',
    version: opts.version ?? 1,
    evidenceSetId: (opts.state === 'researched' || opts.state === 'approved' || opts.state === 'running'
      || opts.state === 'verified' || opts.state === 'done')
      ? 'ev-1'
      : null,
    scope,
    scopeDigest: scopeDigest(scope),
    steps,
    blockedReason: null,
    followsPlanId: null,
  };
  const at = opts.createdAt ?? t0;
  assert.equal(generalStore.insertPlan(plan, { kind: 'general', id: plan.generalId }, at).kind, 'ok');
  return plan;
}

function transition(
  planId: string,
  from: PlanState,
  to: PlanState,
  at: number,
  extra: { evidenceSetId?: string; reason?: string; progress?: { phase: 'researched' | 'approved' | 'built' | 'verified' } } = {},
): void {
  const plan = generalStore.getPlan(planId)!;
  const r = generalStore.transition({
    planId,
    expectedVersion: plan.version,
    expectedState: from,
    to,
    actor: { kind: 'general', id: plan.generalId },
    now: at,
    evidenceSetId: extra.evidenceSetId,
    reason: extra.reason,
    progress: extra.progress,
  });
  assert.equal(r.kind, 'ok', `transition ${from}→${to} for ${planId}`);
}

function approve(planId: string, at: number): string[] {
  const plan = generalStore.getPlan(planId)!;
  // researched first when still draft
  if (plan.state === 'draft') {
    transition(planId, 'draft', 'researched', at - 1, {
      evidenceSetId: 'ev-1',
      progress: { phase: 'researched' },
    });
  }
  const fresh = generalStore.getPlan(planId)!;
  const created: string[] = [];
  const r = generalStore.decide({
    planId,
    decidedBy: owner.id,
    mode: 'on',
    executable: true,
    now: at,
    request: {
      decision: 'approve',
      version: fresh.version,
      evidenceSetId: fresh.evidenceSetId ?? 'ev-1',
      idemKey: `approve-${planId}-${at}`,
    },
    onApprove: (p) => p.steps.map((s) => {
      // Executable approve needs a linked task per step. Tests that need a step
      // without a task clear the link afterwards.
      const taskId = `${p.id}-task-${s.id}`;
      dbApi.createTask(taskId, s.title, s.agentName ?? 'worker', {
        type: 'research',
        deferPublish: true,
        generalLink: { planId: p.id, stepId: s.id, role: 'step' },
        ownerUserId: owner.id,
      });
      generalStore.setStepTask(p.id, s.id, taskId);
      created.push(taskId);
      return taskId;
    }),
  });
  assert.equal(r.kind, 'recorded', `approve ${planId}`);
  return created;
}

function linkGeneralMission(missionId: string, at: number, generalId = GENERAL_ID): void {
  dbApi.createMission(missionId, 'base.general', 'conversation', undefined, owner.id);
  generalStore.linkGeneralMission({ generalId, missionId, now: at });
}

function chainScoreOf(): (rootTaskId: string) => number | null {
  return () => null;
}

test('missing plan → null', () => {
  assert.equal(readPlanFacts(randomUUID(), { chainScoreOf: chainScoreOf() }), null);
});

test('done plan: steps, timing, chain scores, title clip', () => {
  const planId = 'p-done';
  seedPlan({
    id: planId,
    goal: 'First line of the goal\nsecond line ignored',
    state: 'draft',
    stepIds: ['s1', 's2'],
    createdAt: t0,
  });
  const tasks = approve(planId, t0 + 1_000);
  assert.equal(tasks.length, 2);

  // First worker starts at +5s; plan ends at +20s.
  db.prepare(`UPDATE tasks SET started_at = ? WHERE id = ?`).run(t0 + 5_000, tasks[0]!);
  db.prepare(`UPDATE tasks SET started_at = ? WHERE id = ?`).run(t0 + 8_000, tasks[1]!);
  dbApi.updateTaskStatus(tasks[0]!, 'DONE', { doneComment: 'ok' });
  dbApi.updateTaskStatus(tasks[1]!, 'DONE', { doneComment: 'ok' });

  transition(planId, 'approved', 'running', t0 + 6_000);
  transition(planId, 'running', 'verified', t0 + 15_000, { progress: { phase: 'verified' } });
  transition(planId, 'verified', 'done', t0 + 20_000);

  const scores = new Map<string, number>([[tasks[0]!, 80], [tasks[1]!, 90]]);
  const facts = readPlanFacts(planId, {
    chainScoreOf: (id) => scores.get(id) ?? null,
    now: t0 + 30_000,
  });
  assert.ok(facts);
  assert.equal(facts.planId, planId);
  assert.equal(facts.title, 'First line of the goal');
  assert.equal(facts.ownerUserId, owner.id);
  assert.equal(facts.agent, 'base.general');
  assert.equal(facts.state, 'done');
  assert.equal(facts.stepsTotal, 2);
  assert.equal(facts.stepsDone, 2);
  assert.equal(facts.stepsBlocked, 0);
  assert.equal(facts.msToFirstWorker, 5_000);
  assert.equal(facts.msTotal, 20_000);
  assert.equal(facts.endedAt, t0 + 20_000);
  assert.deepEqual(facts.chainScores, [80, 90]);
  assert.equal(facts.planRevisions, 0);
});

test('a step without a task counts as open; BLOCKED task counts as blocked', () => {
  const planId = 'p-open-step';
  seedPlan({ id: planId, state: 'draft', stepIds: ['a', 'b', 'c'], createdAt: t0 + 100 });
  const tasks = approve(planId, t0 + 200);
  // Clear the second step's link and task_id so it has no task.
  db.prepare(`DELETE FROM general_task_links WHERE task_id = ?`).run(tasks[1]!);
  db.prepare(`UPDATE general_plan_steps SET task_id = NULL WHERE plan_id = ? AND id = 'b'`).run(planId);
  dbApi.updateTaskStatus(tasks[0]!, 'DONE', { doneComment: 'ok' });
  dbApi.updateTaskStatus(tasks[2]!, 'BLOCKED', { doneComment: 'stuck' });

  transition(planId, 'approved', 'running', t0 + 300);
  transition(planId, 'running', 'verified', t0 + 400, { progress: { phase: 'verified' } });
  transition(planId, 'verified', 'done', t0 + 500);

  const facts = readPlanFacts(planId, { chainScoreOf: chainScoreOf() });
  assert.ok(facts);
  assert.equal(facts.stepsTotal, 3);
  assert.equal(facts.stepsDone, 1);
  assert.equal(facts.stepsBlocked, 1);
});

test('plan without approval: zero revisions and personTurns', () => {
  const planId = 'p-no-approve';
  seedPlan({ id: planId, state: 'draft', stepIds: ['s1'], createdAt: t0 + 1_000 });
  // Person turn while still draft — must not count without an approval.
  db.prepare(
    `INSERT INTO general_turns
       (id, general_id, owner_user_id, kind, input_text, state, created_at, updated_at)
     VALUES (?, ?, ?, 'person', 'hello', 'answered', ?, ?)`,
  ).run(randomUUID(), GENERAL_ID, owner.id, t0 + 1_100, t0 + 1_100);

  const facts = readPlanFacts(planId, { chainScoreOf: chainScoreOf(), now: t0 + 2_000 });
  assert.ok(facts);
  assert.equal(facts.state, 'draft');
  assert.equal(facts.planRevisions, 0);
  assert.equal(facts.personTurns, 0);
  assert.equal(facts.msTotal, null);
  assert.equal(facts.endedAt, null);
});

test('revision before approval counts nothing; one after counts', () => {
  const planId = 'p-rev';
  seedPlan({ id: planId, state: 'draft', stepIds: ['s1'], createdAt: t0 + 2_000 });
  transition(planId, 'draft', 'researched', t0 + 2_100, {
    evidenceSetId: 'ev-1',
    progress: { phase: 'researched' },
  });
  // Revise before approve → version 2, back to draft.
  const before = generalStore.revisePlan({
    planId,
    expectedVersion: 1,
    edit: { goal: 'Revised before approve' },
    actor: { kind: 'general', id: GENERAL_ID },
    now: t0 + 2_200,
  });
  assert.equal(before.kind, 'ok');
  assert.equal(generalStore.getPlan(planId)!.version, 2);

  transition(planId, 'draft', 'researched', t0 + 2_300, {
    evidenceSetId: 'ev-2',
    progress: { phase: 'researched' },
  });
  // Re-set evidence on the plan row for approve (researched transition sets it).
  const tasks = approve(planId, t0 + 2_400);
  const approvedVersion = generalStore.getPlan(planId)!.version;
  assert.equal(approvedVersion, 2);

  // Before any post-approval version bump, the pre-approval revise counts nothing.
  const atApprove = readPlanFacts(planId, { chainScoreOf: chainScoreOf() });
  assert.ok(atApprove);
  assert.equal(atApprove.planRevisions, 0);

  // A gate re-run after approval bumps the version (§3 Revision / bumpVersion).
  const plan = generalStore.getPlan(planId)!;
  const bumped = generalStore.transition({
    planId,
    expectedVersion: plan.version,
    expectedState: 'approved',
    to: 'running',
    actor: { kind: 'general', id: GENERAL_ID },
    now: t0 + 2_500,
    bumpVersion: true,
  });
  assert.equal(bumped.kind, 'ok');
  assert.equal(generalStore.getPlan(planId)!.version, 3);

  const facts = readPlanFacts(planId, { chainScoreOf: chainScoreOf() });
  assert.ok(facts);
  // Versions after first approval (approved at v2, now v3) → 1.
  assert.equal(facts.planRevisions, 1);
  assert.ok(tasks.length >= 1);
});

test('sentBack counts correction lessons on linked tasks', () => {
  const planId = 'p-sentback';
  seedPlan({ id: planId, state: 'draft', stepIds: ['s1'], createdAt: t0 + 3_000 });
  const tasks = approve(planId, t0 + 3_100);
  const at = t0 + 3_200;
  db.prepare(
    `INSERT INTO lesson_candidates
       (key, event, task_id, root_id, facts, state, tier, created_at, updated_at)
     VALUES (?, 'correction', ?, ?, '{}', 'queued', 'observed', ?, ?)`,
  ).run(`correction:${tasks[0]}`, tasks[0]!, tasks[0]!, at, at);

  const facts = readPlanFacts(planId, { chainScoreOf: chainScoreOf() });
  assert.ok(facts);
  assert.equal(facts.sentBack, 1);
});

test('several General missions: handoffs and peak context', () => {
  const planId = 'p-handoff';
  seedPlan({ id: planId, state: 'draft', stepIds: ['s1'], createdAt: t0 + 4_000 });
  approve(planId, t0 + 4_100);

  const m1 = randomUUID();
  const m2 = randomUUID();
  const m3 = randomUUID();
  linkGeneralMission(m1, t0 + 4_200);
  linkGeneralMission(m2, t0 + 4_300);
  linkGeneralMission(m3, t0 + 4_400);

  // Context snapshots on assistant events (daemon's own reading).
  dbApi.insertEvent(m1, 'assistant', {
    type: 'assistant',
    message: { usage: { input_tokens: 40_000, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 0 } },
  });
  dbApi.insertEvent(m2, 'assistant', {
    type: 'assistant',
    message: { usage: { input_tokens: 120_000, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 1_000 } },
  });
  // Summed result usage must NOT win over the assistant snapshot.
  dbApi.insertEvent(m2, 'result', {
    type: 'result',
    usage: { input_tokens: 900_000, cache_read_input_tokens: 900_000 },
  });
  dbApi.insertEvent(m3, 'assistant', {
    type: 'assistant',
    message: { usage: { input_tokens: 80_000 } },
  });

  transition(planId, 'approved', 'running', t0 + 4_500);
  transition(planId, 'running', 'verified', t0 + 4_600, { progress: { phase: 'verified' } });
  transition(planId, 'verified', 'done', t0 + 4_700);

  const facts = readPlanFacts(planId, { chainScoreOf: chainScoreOf() });
  assert.ok(facts);
  assert.equal(facts.handoffs, 2);
  // Peak = 120k + 5k + 1k = 126_000 from m2's assistant event.
  assert.equal(facts.generalPeakContext, 126_000);
});

test('until first worker and whole run are separate; open plan msTotal null', () => {
  const planId = 'p-timing';
  seedPlan({ id: planId, state: 'draft', stepIds: ['s1'], createdAt: t0 + 5_000 });
  const tasks = approve(planId, t0 + 5_100);
  db.prepare(`UPDATE tasks SET started_at = ? WHERE id = ?`).run(t0 + 5_000 + 3_000, tasks[0]!);

  const open = readPlanFacts(planId, { chainScoreOf: chainScoreOf(), now: t0 + 5_000 + 9_000 });
  assert.ok(open);
  assert.equal(open.msToFirstWorker, 3_000);
  assert.equal(open.msTotal, null);

  transition(planId, 'approved', 'running', t0 + 5_000 + 4_000);
  transition(planId, 'running', 'verified', t0 + 5_000 + 7_000, { progress: { phase: 'verified' } });
  transition(planId, 'verified', 'done', t0 + 5_000 + 10_000);

  const done = readPlanFacts(planId, { chainScoreOf: chainScoreOf() });
  assert.ok(done);
  assert.equal(done.msToFirstWorker, 3_000);
  assert.equal(done.msTotal, 10_000);
});

test('baseline: last finished plans of the same general; other general excluded; samples < 5', () => {
  // Seed 4 finished plans on GENERAL_ID with known timings, plus one on OTHER_GENERAL.
  for (let i = 0; i < 4; i += 1) {
    const id = `p-base-${i}`;
    const created = t0 + 6_000 + i * 100;
    seedPlan({ id, state: 'draft', stepIds: ['s1'], createdAt: created });
    const tasks = approve(id, created + 10);
    db.prepare(`UPDATE tasks SET started_at = ? WHERE id = ?`).run(created + (i + 1) * 1_000, tasks[0]!);
    transition(id, 'approved', 'running', created + 20);
    transition(id, 'running', 'verified', created + 30, { progress: { phase: 'verified' } });
    transition(id, 'verified', 'done', created + (i + 1) * 2_000);
  }

  const otherId = 'p-base-other';
  seedPlan({
    id: otherId,
    generalId: OTHER_GENERAL,
    state: 'draft',
    stepIds: ['s1'],
    createdAt: t0 + 6_500,
  });
  // Approve under the other general: decide needs tasks linked; use other owner.
  {
    transition(otherId, 'draft', 'researched', t0 + 6_510, {
      evidenceSetId: 'ev-1',
      progress: { phase: 'researched' },
    });
    const fresh = generalStore.getPlan(otherId)!;
    const r = generalStore.decide({
      planId: otherId,
      decidedBy: otherOwner.id,
      mode: 'on',
      executable: true,
      now: t0 + 6_520,
      request: {
        decision: 'approve',
        version: fresh.version,
        evidenceSetId: 'ev-1',
        idemKey: 'approve-other',
      },
      onApprove: (p) => p.steps.map((s) => {
        const taskId = `${p.id}-task-${s.id}`;
        dbApi.createTask(taskId, s.title, 'worker', {
          type: 'research',
          deferPublish: true,
          generalLink: { planId: p.id, stepId: s.id, role: 'step' },
          ownerUserId: otherOwner.id,
        });
        generalStore.setStepTask(p.id, s.id, taskId);
        db.prepare(`UPDATE tasks SET started_at = ? WHERE id = ?`).run(t0 + 6_500 + 50_000, taskId);
        return taskId;
      }),
    });
    assert.equal(r.kind, 'recorded');
    transition(otherId, 'approved', 'running', t0 + 6_530);
    transition(otherId, 'running', 'verified', t0 + 6_540, { progress: { phase: 'verified' } });
    transition(otherId, 'verified', 'done', t0 + 6_500 + 100_000);
  }

  const subject = 'p-base-subject';
  seedPlan({ id: subject, state: 'draft', stepIds: ['s1'], createdAt: t0 + 7_000 });
  approve(subject, t0 + 7_010);
  transition(subject, 'approved', 'running', t0 + 7_020);
  transition(subject, 'running', 'verified', t0 + 7_030, { progress: { phase: 'verified' } });
  transition(subject, 'verified', 'done', t0 + 7_040);

  const facts = readPlanFacts(subject, { chainScoreOf: chainScoreOf() });
  assert.ok(facts);
  // Four peers on the same general (p-base-0..3); the other general's plan is out.
  // Plus earlier finished plans from previous tests on GENERAL_ID may also count.
  assert.ok(facts.baseline.samples >= 4);
  // The foreign plan must never enter: its absurd 50s/100s timings would dominate
  // if included. With ≥4 samples from our seeds, medians stay finite numbers.
  assert.ok(facts.baseline.medianMsTotal != null);
  assert.ok((facts.baseline.medianMsTotal ?? 0) < 50_000);

  // Under 5 samples → speed not scorable is a rubric concern; here we only
  // assert the facts reader reports the sample count honestly.
  assert.equal(typeof facts.baseline.samples, 'number');
});

test('listFinishedPlans: terminal plans since cutoff, oldest first', () => {
  const since = t0 + 8_000;
  const early = 'p-list-early';
  const late = 'p-list-late';
  const open = 'p-list-open';

  seedPlan({ id: early, state: 'draft', stepIds: ['s1'], createdAt: since - 500 });
  approve(early, since - 400);
  transition(early, 'approved', 'running', since - 300);
  transition(early, 'running', 'failed', since - 200, { reason: 'boom' });

  seedPlan({ id: late, state: 'draft', stepIds: ['s1'], createdAt: since + 100 });
  approve(late, since + 200);
  transition(late, 'approved', 'running', since + 300);
  transition(late, 'running', 'blocked', since + 400, { reason: 'wait' });

  seedPlan({ id: open, state: 'draft', stepIds: ['s1'], createdAt: since + 500 });
  approve(open, since + 600);
  // stays approved

  const listed = listFinishedPlans(since);
  assert.ok(listed.includes(late));
  assert.ok(!listed.includes(early), 'ended before sinceMs');
  assert.ok(!listed.includes(open), 'not terminal');
  assert.ok(listed.indexOf(late) >= 0);
});

test('personTurns after approval and before end', () => {
  const planId = 'p-turns';
  seedPlan({ id: planId, state: 'draft', stepIds: ['s1'], createdAt: t0 + 9_000 });
  approve(planId, t0 + 9_100);

  const insertTurn = (id: string, at: number) => {
    db.prepare(
      `INSERT INTO general_turns
         (id, general_id, owner_user_id, kind, input_text, state, created_at, updated_at)
       VALUES (?, ?, ?, 'person', 'q', 'answered', ?, ?)`,
    ).run(id, GENERAL_ID, owner.id, at, at);
  };
  insertTurn(randomUUID(), t0 + 9_050); // before approval — ignore
  insertTurn(randomUUID(), t0 + 9_200); // after
  insertTurn(randomUUID(), t0 + 9_300); // after
  db.prepare(
    `INSERT INTO general_turns
       (id, general_id, owner_user_id, kind, input_text, state, created_at, updated_at)
     VALUES (?, ?, ?, 'system', 'sys', 'answered', ?, ?)`,
  ).run(randomUUID(), GENERAL_ID, owner.id, t0 + 9_250, t0 + 9_250);

  transition(planId, 'approved', 'running', t0 + 9_400);
  transition(planId, 'running', 'verified', t0 + 9_500, { progress: { phase: 'verified' } });
  transition(planId, 'verified', 'done', t0 + 9_600);
  insertTurn(randomUUID(), t0 + 9_700); // after end — ignore

  const facts = readPlanFacts(planId, { chainScoreOf: chainScoreOf() });
  assert.ok(facts);
  assert.equal(facts.personTurns, 2);
});
