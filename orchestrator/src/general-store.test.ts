/**
 * P13 S1 — General store transactions (design §3.1, §3.2, §2.2; §9 Nr. 7, Nr. 8 store part).
 * Each test names the wrong variant it catches.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

const { db, dbApi, generalStore } = await import('./db.js');
const { bus } = await import('./bus.js');
const { createGeneralStore } = await import('./general/store.js');
const { deriveScope, scopeDigest } = await import('./general/scope.js');
type Plan = import('./general/types.js').Plan;
type PlanStep = import('./general/types.js').PlanStep;
type PlanState = import('./general/types.js').PlanState;

const now = 1_800_000_000_000;
const general = { kind: 'general' as const, id: 'g-store' };
const person = { kind: 'person' as const, id: 'u-store' };

function step(id: string): PlanStep {
  return {
    id, title: `step ${id}`, kind: 'research', repo: null, repoPath: null, targetBranch: null, baseSha: null,
    paths: [], agentName: 'worker', acceptance: 'a testable acceptance line', dependsOn: [], userOverride: null, taskId: null,
  };
}

function seedPlan(id: string, state: PlanState, stepIds: string[] = ['s1']): Plan {
  const steps = stepIds.map(step);
  const scope = deriveScope({ goal: 'goal', steps, dependencies: [] });
  const plan: Plan = {
    id, generalId: 'g-store', goal: 'goal', state, version: 1, evidenceSetId: state === 'researched' ? 'ev-1' : null,
    scope, scopeDigest: scopeDigest(scope), steps, blockedReason: null, followsPlanId: null,
  };
  assert.equal(generalStore.insertPlan(plan, general, now).kind, 'ok');
  return plan;
}

function taskCreatedEvents(): { ids: string[]; stop: () => void } {
  const ids: string[] = [];
  const on = (ev: { kind: string; taskId?: string }) => { if (ev.kind === 'task_created' && ev.taskId) ids.push(ev.taskId); };
  bus.on('event', on);
  return { ids, stop: () => bus.off('event', on) };
}

const count = (sql: string, ...p: unknown[]) => (db.prepare(sql).get(...p) as { n: number }).n;

// ── §9 Nr. 7: version lock ───────────────────────────────────────────────────

test('7: two concurrent transitions on the same (version, state) — one wins, the other gets conflict', () => {
  // Catches: a lock on version only (a transition keeps the version, so the stale second writer would pass),
  // or no lock at all (last writer wins). Two connections stand for two concurrent callers.
  seedPlan('p-race', 'draft');
  const other = createGeneralStore(new Database(db.name));
  const a = generalStore.getPlan('p-race')!;
  const b = other.getPlan('p-race')!;
  const first = generalStore.transition({
    planId: a.id, expectedVersion: a.version, expectedState: a.state, to: 'researched', actor: general, now,
    evidenceSetId: 'ev-a', progress: { phase: 'researched' },
  });
  const second = other.transition({
    planId: b.id, expectedVersion: b.version, expectedState: b.state, to: 'blocked', actor: general, reason: 'quota', now,
  });
  assert.equal(first.kind, 'ok');
  assert.deepEqual(second, { kind: 'conflict', currentVersion: 1, currentState: 'researched' });
  assert.equal(count(`SELECT COUNT(*) n FROM general_plan_transitions WHERE plan_id = 'p-race'`), 2); // submit + one
  assert.equal(count(`SELECT COUNT(*) n FROM general_progress WHERE plan_id = 'p-race'`), 1);
});

test('7: a transition overlapping another open write transaction returns conflict; a fresh retry wins', () => {
  // Catches: deferred write transactions (B reads, then fails the lock upgrade with SQLITE_BUSY /
  // SQLITE_BUSY_SNAPSHOT) or a busy error thrown to the caller instead of the `conflict` result.
  seedPlan('p-overlap', 'draft');
  const holder = new Database(db.name);
  const otherDb = new Database(db.name);
  otherDb.pragma('busy_timeout = 50'); // do not wait the default 5 s in the test
  const other = createGeneralStore(otherDb);
  try {
    const b = other.getPlan('p-overlap')!;
    holder.exec('BEGIN IMMEDIATE');
    holder.prepare(`UPDATE general_plans SET updated_at = updated_at + 1 WHERE id = 'p-overlap'`).run();
    const blocked = other.transition({
      planId: b.id, expectedVersion: b.version, expectedState: b.state, to: 'blocked', actor: general, reason: 'quota', now,
    });
    assert.equal(blocked.kind, 'conflict');
    holder.exec('COMMIT');
    const fresh = other.getPlan('p-overlap')!;
    const retried = other.transition({
      planId: fresh.id, expectedVersion: fresh.version, expectedState: fresh.state, to: 'blocked', actor: general, reason: 'quota', now,
    });
    assert.equal(retried.kind, 'ok');
  } finally {
    if (holder.inTransaction) holder.exec('ROLLBACK');
    holder.close();
    otherDb.close();
  }
});

test('7: two revisions on the same base version — the first bumps the version, the second gets conflict', () => {
  // Catches: revise without a version check (a voice edit silently overwritten by a concurrent edit).
  seedPlan('p-rev', 'researched');
  const r1 = generalStore.revisePlan({ planId: 'p-rev', expectedVersion: 1, edit: { goal: 'goal two' }, actor: general, now });
  const r2 = generalStore.revisePlan({ planId: 'p-rev', expectedVersion: 1, edit: { goal: 'goal three' }, actor: general, now });
  assert.equal(r1.kind, 'ok');
  assert.equal(r1.kind === 'ok' && r1.plan.version, 2);
  assert.equal(r1.kind === 'ok' && r1.plan.state, 'draft');
  assert.equal(r1.kind === 'ok' && r1.plan.evidenceSetId, null);
  assert.deepEqual(r2, { kind: 'conflict', currentVersion: 2, currentState: 'draft' });
  assert.equal(generalStore.getPlan('p-rev')!.goal, 'goal two');
});

test('an invalid edge writes nothing; blocked returns only into the state it came from', () => {
  // Catches: the store writing a transition row before checking the edge, or blocked jumping ahead (blocked → done).
  seedPlan('p-edge', 'draft');
  assert.equal(generalStore.transition({ planId: 'p-edge', expectedVersion: 1, expectedState: 'draft', to: 'running', actor: general, now }).kind, 'invalid');
  assert.equal(count(`SELECT COUNT(*) n FROM general_plan_transitions WHERE plan_id = 'p-edge'`), 1);
  const blocked = generalStore.transition({ planId: 'p-edge', expectedVersion: 1, expectedState: 'draft', to: 'blocked', actor: general, reason: 'base missing', now });
  assert.equal(blocked.kind === 'ok' && blocked.plan.blockedReason, 'base missing');
  assert.equal(generalStore.transition({ planId: 'p-edge', expectedVersion: 1, expectedState: 'blocked', to: 'researched', actor: general, now }).kind, 'invalid');
  const back = generalStore.transition({ planId: 'p-edge', expectedVersion: 1, expectedState: 'blocked', to: 'draft', actor: general, now });
  assert.equal(back.kind === 'ok' && back.plan.state, 'draft');
  assert.equal(back.kind === 'ok' && back.plan.blockedReason, null);
});

// ── §9 Nr. 8 (store part): approve transaction ───────────────────────────────

function approveInput(planId: string, idemKey: string, onApprove: (plan: Plan) => string[]) {
  return {
    planId, decidedBy: 'u-store', mode: 'on' as const, executable: true, now,
    request: { decision: 'approve' as const, version: 1, evidenceSetId: 'ev-1', idemKey },
    onApprove,
  };
}

function createStepTasks(plan: Plan, failAt: number | null): string[] {
  return plan.steps.map((s, i) => {
    if (i === failAt) throw new Error(`task ${i + 1} failed`);
    const taskId = `${plan.id}-task-${s.id}`;
    dbApi.createTask(taskId, s.title, s.agentName ?? 'worker', {
      type: 'research', deferPublish: true, generalLink: { planId: plan.id, stepId: s.id, role: 'step' },
    });
    generalStore.setStepTask(plan.id, s.id, taskId);
    return taskId;
  });
}

test('8: a failure on the third task inside approve — no tasks, plan stays researched, nothing published', () => {
  // Catches: tasks created outside the decide transaction, a decision/transition surviving the failure,
  // or task_created published before commit.
  seedPlan('p-fail', 'researched', ['s1', 's2', 's3']);
  const seen = taskCreatedEvents();
  try {
    assert.throws(() => generalStore.decide(approveInput('p-fail', 'k-fail', (plan) => createStepTasks(plan, 2))), /task 3 failed/);
    assert.equal(count(`SELECT COUNT(*) n FROM tasks WHERE id LIKE 'p-fail-task-%'`), 0);
    assert.equal(count(`SELECT COUNT(*) n FROM general_task_links WHERE plan_id = 'p-fail'`), 0);
    assert.equal(generalStore.getDecision('p-fail', 1), null);
    assert.equal(count(`SELECT COUNT(*) n FROM general_progress WHERE plan_id = 'p-fail'`), 0);
    const plan = generalStore.getPlan('p-fail')!;
    assert.equal(plan.state, 'researched');
    assert.equal(plan.version, 1);
    assert.ok(plan.steps.every((s) => s.taskId === null));
    assert.deepEqual(seen.ids, []);
  } finally {
    seen.stop();
  }
});

test('8: a successful approve commits decision, approved, progress and all tasks; the caller publishes after commit', () => {
  // Catches: approve without progress `approved`, tasks without links, or the store publishing itself.
  seedPlan('p-ok', 'researched', ['s1', 's2', 's3']);
  const seen = taskCreatedEvents();
  try {
    const r = generalStore.decide(approveInput('p-ok', 'k-ok', (plan) => createStepTasks(plan, null)));
    assert.equal(r.kind, 'recorded');
    assert.deepEqual(seen.ids, [], 'the store must not publish');
    const created = r.kind === 'recorded' ? r.result! : [];
    for (const id of created) dbApi.publishTaskCreated(id);
    assert.deepEqual(seen.ids, ['p-ok-task-s1', 'p-ok-task-s2', 'p-ok-task-s3']);
    assert.equal(generalStore.getPlan('p-ok')!.state, 'approved');
    assert.equal(count(`SELECT COUNT(*) n FROM general_task_links WHERE plan_id = 'p-ok' AND role = 'step'`), 3);
    assert.deepEqual(generalStore.listProgress('p-ok'), [{ planVersion: 1, phase: 'approved' }]);
    assert.equal(generalStore.getDecision('p-ok', 1)?.decision, 'approve');

    // Lost answer: the same request again replays, no second tasks.
    let calls = 0;
    const replay = generalStore.decide(approveInput('p-ok', 'k-ok', () => { calls++; return []; }));
    assert.equal(replay.kind, 'replay');
    assert.equal(calls, 0);
    // Another request on the decided version: the existing decision, no writes.
    const other = generalStore.decide({ ...approveInput('p-ok', 'k-other', () => []), request: { decision: 'reject', version: 1, evidenceSetId: 'ev-1', idemKey: 'k-other' } });
    assert.equal(other.kind, 'refused');
    assert.deepEqual(other.kind === 'refused' && other.outcome, { kind: 'already_decided', decision: 'approve' });
  } finally {
    seen.stop();
  }
});

test('shadow decisions are logged separately and take no general_decisions slot', () => {
  // Catches: a shadow approval occupying the executable slot (the later real approval would only replay).
  seedPlan('p-shadow', 'researched');
  const s = generalStore.decide({ ...approveInput('p-shadow', 'k-shadow', () => ['never']), mode: 'shadow', wouldCreate: ['would-task'] });
  assert.equal(s.kind, 'recorded');
  assert.equal(s.kind === 'recorded' && s.outcome.kind, 'shadow_record');
  assert.equal(generalStore.getDecision('p-shadow', 1), null);
  assert.equal(generalStore.getPlan('p-shadow')!.state, 'researched');
  assert.equal(generalStore.listShadowDecisions('p-shadow').length, 1);
  const real = generalStore.decide(approveInput('p-shadow', 'k-real', (plan) => createStepTasks(plan, null)));
  assert.equal(real.kind === 'recorded' && real.outcome.kind, 'approve');
});

test('an executable approve that creates no task for a stored step rolls back and frees the slot', () => {
  // Catches: an approval committing with nothing to dispatch (empty onApprove result, a step left out,
  // or onApprove missing), which occupies the decision slot so a correct retry only replays.
  seedPlan('p-empty', 'researched', ['s1', 's2']);
  const transitionsBefore = generalStore.listTransitions('p-empty').length;
  const empty = generalStore.decide(approveInput('p-empty', 'k-empty', () => []));
  assert.deepEqual(empty, { kind: 'no_tasks_for_steps', stepIds: ['s1', 's2'] });
  // Only s1 gets a task: s2 is reported, s1's task is rolled back with the rest.
  const partial = generalStore.decide(approveInput('p-empty', 'k-partial', (plan) => createStepTasks({ ...plan, steps: plan.steps.slice(0, 1) }, null)));
  assert.deepEqual(partial, { kind: 'no_tasks_for_steps', stepIds: ['s2'] });
  assert.equal(dbApi.getTask('p-empty-task-s1'), undefined);
  const { onApprove: _drop, ...withoutCallback } = approveInput('p-empty', 'k-none', () => []);
  assert.deepEqual(generalStore.decide(withoutCallback), { kind: 'no_tasks_for_steps', stepIds: ['s1', 's2'] });
  assert.equal(generalStore.getDecision('p-empty', 1), null);
  assert.equal(generalStore.getPlan('p-empty')!.state, 'researched');
  assert.equal(generalStore.listTransitions('p-empty').length, transitionsBefore);
  assert.equal(count(`SELECT COUNT(*) n FROM general_task_links WHERE plan_id = 'p-empty'`), 0);
  const ok = generalStore.decide(approveInput('p-empty', 'k-good', (plan) => createStepTasks(plan, null)));
  assert.equal(ok.kind === 'recorded' && ok.outcome.kind, 'approve');
  assert.equal(generalStore.getPlan('p-empty')!.state, 'approved');
});

test('reject is researched → draft with the decision stored for that version', () => {
  // Catches: reject leaving the plan researched (the card would offer approval again) or taking no slot.
  seedPlan('p-reject', 'researched');
  const r = generalStore.decide({ ...approveInput('p-reject', 'k-rej', () => []), request: { decision: 'reject', version: 1, evidenceSetId: 'ev-1', idemKey: 'k-rej' } });
  assert.equal(r.kind === 'recorded' && r.plan.state, 'draft');
  assert.equal(generalStore.getDecision('p-reject', 1)?.decision, 'reject');
});

// ── general_step_checks ──────────────────────────────────────────────────────

test('step checks: one check task per step and attempt; a rolled-back create frees the claim', () => {
  // Catches: a second check task after a crash/replay, or a claim row surviving a failed task creation.
  seedPlan('p-check', 'researched');
  assert.throws(() => db.transaction(() => {
    generalStore.claimStepCheck({ planId: 'p-check', stepId: 's1', attempt: 1, checkTaskId: 'chk-lost', now });
    throw new Error('crash before the task');
  })());
  assert.equal(count(`SELECT COUNT(*) n FROM general_step_checks WHERE plan_id = 'p-check'`), 0);
  db.transaction(() => {
    assert.deepEqual(generalStore.claimStepCheck({ planId: 'p-check', stepId: 's1', attempt: 1, checkTaskId: 'chk-1', now }), { kind: 'claimed' });
    dbApi.createTask('chk-1', 'check', 'worker', { deferPublish: true, generalLink: { planId: 'p-check', stepId: 's1', role: 'check' } });
  })();
  assert.deepEqual(
    generalStore.claimStepCheck({ planId: 'p-check', stepId: 's1', attempt: 1, checkTaskId: 'chk-2', now }),
    { kind: 'exists', checkTaskId: 'chk-1' },
  );
  assert.deepEqual(generalStore.claimStepCheck({ planId: 'p-check', stepId: 's1', attempt: 2, checkTaskId: 'chk-2', now }), { kind: 'claimed' });
});

// ── turn inbox (§2.2) ────────────────────────────────────────────────────────

const ATT = { name: 'plan.pdf', path: '/attachments/m-g/t/plan.pdf', size: 3, mime: 'application/pdf' };

test('turn inbox: the input is stored with the receipt; a retry with the same key is the same turn; a restart reads it back', () => {
  // Catches: a receipt without its input (restart would need the client), or a second turn on a lost-answer retry.
  generalStore.ensureInstance({ id: 'g-turns', ownerUserId: 'u-turns', agentName: 'general-turns', now });
  const base = {
    generalId: 'g-turns', ownerUserId: 'u-turns', kind: 'person' as const, fingerprint: 'fp-1', surface: 'voice' as const,
    mode: 'steer' as const, inputText: 'change step two', inputAttachments: [ATT], now,
  };
  const first = generalStore.reserveTurn({ ...base, id: 'turn-1', idemKey: 'utt-1' });
  assert.equal(first.kind, 'reserved');
  const retry = generalStore.reserveTurn({ ...base, id: 'turn-1b', idemKey: 'utt-1' });
  assert.equal(retry.kind, 'duplicate');
  assert.equal(retry.turn.id, 'turn-1');
  assert.equal(retry.kind === 'duplicate' && retry.sameFingerprint, true);
  generalStore.reserveTurn({ ...base, id: 'turn-2', idemKey: 'utt-2', inputText: 'second', inputAttachments: [], now: now + 1 });

  // "Restart": a fresh store over a fresh connection sees the stored input in order.
  const restarted = createGeneralStore(new Database(db.name));
  const inbox = restarted.listInbox('g-turns');
  assert.deepEqual(inbox.map((t) => [t.id, t.inputText, t.inputAttachments]), [
    ['turn-1', 'change step two', [ATT]],
    ['turn-2', 'second', []],
  ]);

  // Compare-and-set: a stale writer gets conflict; a settled turn leaves the inbox.
  assert.equal(restarted.updateTurn('turn-1', 'reserved', { state: 'linked', missionId: 'm-g' }, now + 2), 'ok');
  assert.equal(generalStore.updateTurn('turn-1', 'reserved', { state: 'failed', error: 'stale' }, now + 3), 'conflict');
  assert.equal(generalStore.updateTurn('turn-1', 'linked', { state: 'answered', answerEventId: 42 }, now + 4), 'ok');
  assert.deepEqual(generalStore.listInbox('g-turns').map((t) => t.id), ['turn-2']);
  assert.equal(generalStore.getTurn('turn-1')?.answerEventId, 42);
});

test('a General mission is found by its full id or the first characters a fenced request file names, and nothing else is (wrong: the Windows fence puts a worker in the General\'s slot, or misses the General)', () => {
  const id = 'abcdef12-0000-4000-8000-0000000000f1';
  generalStore.linkGeneralMission({ generalId: 'g-store', missionId: id, now });
  assert.equal(generalStore.isGeneralMission(id), true);
  assert.equal(generalStore.isGeneralMissionPrefix('abcdef12'), true);
  assert.equal(generalStore.isGeneralMissionPrefix('ABCDEF12'), true);
  assert.equal(generalStore.isGeneralMissionPrefix('abcdef13'), false);
  assert.equal(generalStore.isGeneralMissionPrefix('%'), false, 'no pattern matching');
  assert.equal(generalStore.isGeneralMissionPrefix(''), false);
});
