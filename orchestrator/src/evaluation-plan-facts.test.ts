/**
 * Facts and evaluation of one work plan of the General, on the clockwork's own
 * tables (`plans`, `project_todo`). Temporary TIMON_HOME; plans, missions and
 * tasks through dbApi, only their times set by hand.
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
const { db, dbApi } = await import('./db.js');
const { listFinishedPlans, readPlanFacts } = await import('./evaluation-plan-facts.js');
const { evaluatePlan, evaluationSummary, getEvaluation, sweepEvaluations, verifyEvaluationChain } = await import('./evaluation.js');

const MIN = 60_000;
const T0 = 1_700_000_000_000;
const GENERAL = 'general-x';
const noScore = { chainScoreOf: () => null };
let people = 0;
let usageEvent = 1_000_000;

function person(): string {
  people += 1;
  return createTestAccount(dbApi, { email: `plan-facts-${people}@example.test`, name: 'P', passwordHash: 'x' }).id;
}

function mission(owner: string, startedAt: number, agent = GENERAL, channel?: string): string {
  const id = randomUUID();
  dbApi.createMission(id, agent, 'conversation', undefined, owner);
  db.prepare(`UPDATE missions SET started_at = ?, source_channel = ? WHERE id = ?`).run(startedAt, channel ?? null, id);
  return id;
}

function plan(owner: string, author: string | null, createdAt: number, packages = 2): { id: string; items: number[] } {
  const made = dbApi.createPlanWithItems({
    project: 'demo', title: 'Ship it\nsecond line', createdByMission: author, ownerUserId: owner,
    items: Array.from({ length: packages }, (_, i) => ({ text: `package ${i + 1}`, kind: 'code' as const, acceptance: ['works'] })),
  });
  db.prepare(`UPDATE plans SET created_at = ?, updated_at = ? WHERE id = ?`).run(createdAt, createdAt, made.plan.id);
  db.prepare(`UPDATE project_todo SET created_at = ?, updated_at = ? WHERE plan_id = ?`).run(createdAt, createdAt, made.plan.id);
  return { id: made.plan.id, items: made.items.map((i) => i.id) };
}

function start(todoId: number, owner: string, startedAt: number): string {
  const id = randomUUID();
  dbApi.createTask(id, 'work', 'coder', { type: 'code', ownerUserId: owner });
  dbApi.markProjectTodoPromoted(todoId, id);
  db.prepare(`UPDATE tasks SET todo_id = ?, started_at = ?, updated_at = ? WHERE id = ?`).run(todoId, startedAt, startedAt, id);
  return id;
}

function finish(todoId: number, at: number): void {
  db.prepare(`UPDATE project_todo SET status = 'done', done_at = ? WHERE id = ?`).run(at, todoId);
}

function close(planId: string, at: number): void {
  db.prepare(`UPDATE plans SET state = 'closed', closed_at = ?, updated_at = ? WHERE id = ?`).run(at, at, planId);
}

function event(missionId: string, type: string, payload: unknown, at: number): void {
  db.prepare(`INSERT INTO events (mission_id, type, timestamp, payload) VALUES (?, ?, ?, ?)`)
    .run(missionId, type, at, JSON.stringify(payload));
}

function request(missionId: string, tokens: number, at: number, parent: string | null = null): void {
  event(missionId, 'assistant', {
    type: 'assistant', parent_tool_use_id: parent, message: { usage: { input_tokens: 10, cache_read_input_tokens: tokens - 10 } },
  }, at);
}

function turn(missionId: string, cost: number | null, at: number): void {
  db.prepare(
    `INSERT INTO turn_usage (id, mission_id, turn_key, event_id, ts, status, cost_usd) VALUES (?, ?, ?, ?, ?, 'reported', ?)`,
  ).run(randomUUID(), missionId, randomUUID(), ++usageEvent, at, cost);
}

test('the conversation that wrote the plan is older than it: its context and cost count, cut to the plan', () => {
  const owner = person();
  const general = mission(owner, T0 - 60 * MIN);
  const p = plan(owner, general, T0);
  close(p.id, T0 + 40 * MIN);

  request(general, 300_000, T0 - 10 * MIN); // earlier work
  request(general, 90_000, T0 + MIN);
  request(general, 250_000, T0 + 2 * MIN, 'toolu_helper'); // a helper's own context
  request(general, 400_000, T0 + 50 * MIN); // after the plan
  turn(general, 5, T0 - 10 * MIN);
  turn(general, 1, T0 + 2 * MIN);
  turn(general, 0.5, T0 + 30 * MIN);
  turn(general, 7, T0 + 50 * MIN);

  const facts = readPlanFacts(p.id, noScore);
  assert.ok(facts);
  assert.equal(facts.generalPeakContext, 90_000);
  assert.equal(facts.generalCostUsd, 1.5);
  assert.equal(facts.handoffs, 0);
  assert.equal(facts.msTotal, 40 * MIN);
  assert.equal(facts.title, 'Ship it');
  assert.equal(facts.agent, GENERAL);

  turn(general, null, T0 + 3 * MIN);
  assert.equal(readPlanFacts(p.id, noScore)!.generalCostUsd, null, 'an unknown turn makes the sum unknown');
});

test('a compaction and a conversation that took over are handoffs; workers and other people are not', () => {
  const owner = person();
  const general = mission(owner, T0 - MIN);
  const p = plan(owner, general, T0);
  close(p.id, T0 + 60 * MIN);
  const next = mission(owner, T0 + 10 * MIN);
  const worker = mission(owner, T0 + 11 * MIN, GENERAL, 'dispatcher');
  const other = mission(person(), T0 + 12 * MIN);
  mission(owner, T0 + 90 * MIN);
  event(general, 'context_compacted', { before_tokens: 120_000, after_tokens: 5_000 }, T0 + 5 * MIN);
  request(next, 130_000, T0 + 15 * MIN);
  request(worker, 900_000, T0 + 15 * MIN);
  request(other, 900_000, T0 + 15 * MIN);

  const facts = readPlanFacts(p.id, noScore)!;
  assert.equal(facts.handoffs, 2);
  assert.equal(facts.generalPeakContext, 130_000);
});

test('a package counts as done only when its idea is closed; a struck one is a change, not undone work', () => {
  const owner = person();
  const general = mission(owner, T0 - MIN);
  const p = plan(owner, general, T0, 3);
  const first = start(p.items[0]!, owner, T0 + 5 * MIN);
  start(p.items[1]!, owner, T0 + 3 * MIN);
  finish(p.items[0]!, T0 + 20 * MIN);
  // The worker of package 2 reported done: its review is still to come.
  db.prepare(`UPDATE tasks SET status = 'DONE' WHERE todo_id = ?`).run(p.items[1]!);
  dbApi.dropPlanItem(p.items[2]!, 'not needed');
  db.prepare(`UPDATE project_todo SET done_at = ? WHERE id = ?`).run(T0 + 25 * MIN, p.items[2]!);
  close(p.id, T0 + 60 * MIN);

  const facts = readPlanFacts(p.id, { chainScoreOf: (root) => (root === first ? 70 : null) })!;
  assert.equal(facts.stepsTotal, 2);
  assert.equal(facts.stepsDone, 1);
  assert.equal(facts.stepsDropped, 1);
  assert.equal(facts.planChanges, 1);
  assert.equal(facts.msToFirstWorker, 3 * MIN);
  assert.deepEqual(facts.chainScores, [70]);
});

test('packages added or struck together are one change, hours apart are two', () => {
  const owner = person();
  const p = plan(owner, mission(owner, T0 - MIN), T0, 1);
  const at = (minutes: number): void => {
    const item = dbApi.appendPlanItem(p.id, { text: 'more', kind: 'code', acceptance: ['works'] })!;
    db.prepare(`UPDATE project_todo SET created_at = ? WHERE id = ?`).run(T0 + minutes * MIN, item.id);
  };
  assert.equal(readPlanFacts(p.id, noScore)!.planChanges, 0);
  at(30);
  at(32);
  assert.equal(readPlanFacts(p.id, noScore)!.planChanges, 1);
  at(200);
  assert.equal(readPlanFacts(p.id, noScore)!.planChanges, 2);
});

test('the baseline counts each measure on its own, only from plans that ended earlier', () => {
  const owner = person();
  const general = mission(owner, T0 - MIN);
  const earlier = plan(owner, general, T0, 1);
  start(earlier.items[0]!, owner, T0 + 4 * MIN);
  close(earlier.id, T0 + 20 * MIN);
  const neverStarted = plan(owner, general, T0, 1);
  close(neverStarted.id, T0 + 10 * MIN);
  const later = plan(owner, general, T0, 1);
  close(later.id, T0 + 900 * MIN);
  const p = plan(owner, general, T0 + 100 * MIN, 1);
  close(p.id, T0 + 130 * MIN);

  assert.deepEqual(readPlanFacts(p.id, noScore)!.baseline, {
    medianMsToFirstWorker: 4 * MIN, samplesToFirstWorker: 1, medianMsTotal: 15 * MIN, samplesTotal: 2,
  });
});

test('an open plan ended only once every package is settled and half an hour quiet; a person\'s plan is never scored', () => {
  const owner = person();
  const base = T0 + 10_000 * MIN;
  const p = plan(owner, mission(owner, base - MIN), base);
  finish(p.items[0]!, base + 10 * MIN);
  const listed = (now: number): boolean => listFinishedPlans(base, now).includes(p.id);
  assert.equal(listed(base + 500 * MIN), false, 'a package is still to do');
  finish(p.items[1]!, base + 20 * MIN);
  assert.equal(listed(base + 45 * MIN), false, 'quiet for 25 minutes only');
  assert.equal(listed(base + 51 * MIN), true);
  assert.equal(readPlanFacts(p.id, { ...noScore, now: base + 51 * MIN })!.endedAt, base + 20 * MIN);

  const byHand = plan(owner, null, base);
  close(byHand.id, base + MIN);
  assert.equal(readPlanFacts(byHand.id, noScore), null);
  assert.equal(listFinishedPlans(base, base + 60 * MIN).includes(byHand.id), false);
});

test('a closed plan gets one evaluation, apart from the jobs, and only its owner reads it', () => {
  const owner = person();
  const now = Date.now();
  const general = mission(owner, now - 120 * MIN);
  const p = plan(owner, general, now - 90 * MIN, 1);
  assert.equal(evaluatePlan(p.id, 'sweep', now), 0, 'still running');
  finish(p.items[0]!, now - 70 * MIN);
  close(p.id, now - 60 * MIN);
  request(general, 150_000, now - 80 * MIN);

  sweepEvaluations(now - 100 * MIN, now);
  assert.equal(evaluatePlan(p.id, 'sweep', now), 0, 'the same figures write nothing');

  const detail = getEvaluation(owner, p.id, 'general');
  assert.ok(detail);
  assert.equal(detail.item.subjectKind, 'plan');
  assert.equal(detail.item.biggestDeduction, 'context');
  assert.equal('feedback' in detail, false);
  assert.equal(getEvaluation('someone-else', p.id, 'general'), null);
  assert.equal(getEvaluation(owner, p.id), null, 'not a job');

  const s = evaluationSummary(owner, now);
  assert.equal(s.evaluated, 0);
  assert.equal(s.plans.evaluated, 1);
  // steps 100x30, corrections 100x20, context 50x15 over 65
  assert.equal(s.plans.averageScore, 88);
  assert.equal(s.plans.recent[0]!.subjectId, p.id);
  assert.equal(verifyEvaluationChain(), true);

  const struck = plan(owner, general, now - 50 * MIN, 1);
  dbApi.dropPlanItem(struck.items[0]!, 'replaced by another plan');
  close(struck.id, now - 40 * MIN);
  assert.equal(evaluatePlan(struck.id, 'sweep', now), 0, 'a plan struck as a whole has no result to score');
});
