/**
 * Facts reader for one verification chain (plan §4.4). Temporary TIMON_HOME;
 * tasks and missions only through dbApi, experience through recordTaskExperience.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-evalfacts-home-'));
process.env.TIMON_DENIED_BACKENDS = '';
await import('../tests/helpers/paid-license.js');

const { createTestAccount } = await import('../tests/helpers/accounts.js');
const { db, dbApi, ensureTaskExperienceSchema } = await import('./db.js');
const { recordTaskExperience } = await import('./experience.js');
const { ensureLessonSchema } = await import('./lessons.js');
const { ensureLessonPatternSchema, recordRulesShown } = await import('./lesson-patterns.js');
const { listFinishedChainRoots, readChainFacts } = await import('./evaluation-facts.js');

ensureTaskExperienceSchema(db);
ensureLessonSchema();
ensureLessonPatternSchema();

const owner = createTestAccount(dbApi, {
  email: 'eval-facts@example.test',
  name: 'Eval',
  passwordHash: 'x',
});

function addMission(taskId: string, agent: string, opts: {
  cost?: number | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  backend?: string | null;
  model?: string | null;
} = {}): string {
  const missionId = randomUUID();
  dbApi.createMission(missionId, agent, 'run', undefined, owner.id);
  dbApi.setMissionLineage(missionId, { taskId });
  if (opts.backend !== undefined || opts.model !== undefined) {
    dbApi.setMissionLlmOverrides(missionId, opts.backend ?? null, opts.model ?? null);
  }
  if (opts.cost != null || opts.tokensIn != null || opts.tokensOut != null) {
    dbApi.updateMissionUsage(
      missionId,
      opts.cost ?? null,
      opts.tokensIn ?? null,
      opts.tokensOut ?? null,
    );
  }
  dbApi.assignTaskMission(taskId, missionId);
  return missionId;
}

function seedExperience(opts: {
  taskType?: 'code' | 'research' | 'chore' | 'doc';
  durationMs: number;
  costUsd: number;
  endedAt: number;
  project?: string;
}): string {
  const taskId = randomUUID();
  dbApi.createTask(taskId, `baseline-${taskId.slice(0, 8)}`, 'base.coder', {
    type: opts.taskType ?? 'code',
    project: opts.project ?? 'baseline',
    ownerUserId: owner.id,
  });
  addMission(taskId, 'base.coder', { cost: opts.costUsd });
  dbApi.updateTaskStatus(taskId, 'DONE', { doneComment: 'baseline' });
  const started = dbApi.getTask(taskId)?.started_at;
  assert.equal(typeof started, 'number');
  // Pin started_at so duration is exact.
  db.prepare(`UPDATE tasks SET started_at = ? WHERE id = ?`).run(opts.endedAt - opts.durationMs, taskId);
  const row = recordTaskExperience(taskId, opts.endedAt);
  assert.ok(row);
  // Force the figures the baseline median reads (recordTaskExperience derives duration from started_at).
  db.prepare(
    `UPDATE task_experience SET duration_ms = ?, cost_usd = ?, ended_at = ? WHERE id = ?`,
  ).run(opts.durationMs, opts.costUsd, opts.endedAt, row.id);
  return taskId;
}

test('missing root → null', () => {
  assert.equal(readChainFacts(randomUUID()), null);
});

test('merged chain with two review rounds, criteria, settledBy reviewer', () => {
  const rootId = randomUUID();
  dbApi.createTask(rootId, 'Ship the fix', 'worker.coder', {
    type: 'code',
    project: 'demo',
    ownerUserId: owner.id,
    backendOverride: 'claude',
    modelOverride: 'sonnet',
  });
  addMission(rootId, 'worker.coder', { cost: 1.5, tokensIn: 100, tokensOut: 50, backend: 'claude', model: 'sonnet' });
  dbApi.setTaskVerificationMeta(rootId, 1, null);
  db.prepare(`UPDATE tasks SET started_at = ? WHERE id = ?`).run(1_000, rootId);
  dbApi.updateTaskStatus(rootId, 'DONE', { doneComment: 'code done' });
  recordTaskExperience(rootId, 2_000);

  const review1 = randomUUID();
  dbApi.createTask(review1, 'Review 1', 'worker.reviewer', {
    type: 'review',
    project: 'demo',
    ownerUserId: owner.id,
    parentTaskId: rootId,
    deps: [rootId],
  });
  dbApi.setTaskVerificationMeta(review1, 1, rootId);
  dbApi.updateTaskStatus(review1, 'DONE', {
    doneComment: 'verdict: changes_requested\ncriterion 1: met\ncriterion 2: not met\nsuggested_fixes: tweak',
  });

  const repair = randomUUID();
  dbApi.createTask(repair, 'Repair', 'worker.coder', {
    type: 'code',
    project: 'demo',
    ownerUserId: owner.id,
    parentTaskId: review1,
    deps: [review1],
  });
  dbApi.setTaskVerificationMeta(repair, 2, rootId);
  addMission(repair, 'worker.coder', { cost: 0.5 });
  dbApi.updateTaskStatus(repair, 'DONE', { doneComment: 'fixed' });
  recordTaskExperience(repair, 3_000);

  const review2 = randomUUID();
  dbApi.createTask(review2, 'Review 2', 'worker.reviewer', {
    type: 'review',
    project: 'demo',
    ownerUserId: owner.id,
    parentTaskId: repair,
    deps: [repair],
  });
  dbApi.setTaskVerificationMeta(review2, 2, rootId);
  dbApi.updateTaskStatus(review2, 'DONE', {
    doneComment: 'verdict: pass\ncriterion 1: met\ncriterion 2: met',
  });

  const merge = randomUUID();
  dbApi.createTask(merge, 'Merge', 'worker.coder', {
    type: 'merge',
    project: 'demo',
    ownerUserId: owner.id,
    parentTaskId: review2,
    deps: [review2],
  });
  dbApi.setTaskVerificationMeta(merge, 2, rootId);
  dbApi.setTaskMergedSha(merge, 'abc123def');
  dbApi.updateTaskStatus(merge, 'DONE', { doneComment: 'merged' });

  const facts = readChainFacts(rootId, {
    ciOf: () => ({ first: 'failure', last: 'success', redRounds: 1 }),
    now: 4_000,
  });
  assert.ok(facts);
  assert.equal(facts.rootTaskId, rootId);
  assert.equal(facts.title, 'Ship the fix');
  assert.equal(facts.agent, 'worker.coder');
  assert.equal(facts.reviewerAgent, 'worker.reviewer');
  assert.equal(facts.outcome, 'merged');
  assert.equal(facts.reviewRounds, 2);
  assert.equal(facts.firstReview, 'changes_requested');
  assert.equal(facts.criteriaMet, 1);
  assert.equal(facts.criteriaTotal, 2);
  assert.equal(facts.settledBy, 'reviewer');
  assert.equal(facts.finalReview, 'pass');
  assert.equal(facts.finalCriteriaMet, 2);
  assert.equal(facts.finalCriteriaTotal, 2);
  assert.equal(facts.runs, 2);
  assert.equal(facts.failedRuns, 0);
  assert.equal(facts.ci?.first, 'failure');
  assert.equal(facts.ci?.last, 'success');
  assert.equal(facts.ci?.redRounds, 1);
  assert.ok((facts.durationMs ?? 0) > 0);
  assert.equal(facts.costUsd, 2);
  assert.equal(facts.tokensIn, 100);
  assert.equal(facts.tokensOut, 50);
  assert.equal(facts.taskType, 'code');
  assert.equal(facts.project, 'demo');
});

test('failed chain outcome and experience failedRuns', () => {
  const rootId = randomUUID();
  dbApi.createTask(rootId, 'Will fail', 'worker.coder', {
    type: 'code',
    project: 'fail',
    ownerUserId: owner.id,
  });
  addMission(rootId, 'worker.coder', { cost: 0.1 });
  dbApi.setTaskInterrupted(rootId, 'permission_denied', 'tool refused');
  const row = recordTaskExperience(rootId, Date.now());
  assert.equal(row?.outcome, 'failed');

  const facts = readChainFacts(rootId);
  assert.ok(facts);
  assert.equal(facts.outcome, 'failed');
  assert.equal(facts.runs, 1);
  assert.equal(facts.failedRuns, 1);
  assert.equal(facts.firstReview, 'none');
  assert.equal(facts.settledBy, null);
});

test('a run a person stopped is no failed run; a struck package leaves no result', () => {
  const rootId = randomUUID();
  dbApi.createTask(rootId, 'Stopped once', 'worker.coder', { type: 'code', project: 'stop', ownerUserId: owner.id });
  addMission(rootId, 'worker.coder');
  dbApi.setTaskInterrupted(rootId, 'user_stop', 'stopped by hand');
  assert.equal(recordTaskExperience(rootId, 1_000)?.outcome, 'cancelled');
  const stopped = readChainFacts(rootId)!;
  assert.equal(stopped.runs, 1);
  assert.equal(stopped.failedRuns, 0);

  dbApi.updateTaskStatus(rootId, 'DONE', { doneComment: 'done' });
  assert.equal(readChainFacts(rootId)!.outcome, 'done');
  const todo = db.prepare(
    `INSERT INTO project_todo (project, text, status, drop_reason, created_at, updated_at) VALUES ('stop', 'x', 'done', 'no longer wanted', 1, 1)`,
  ).run().lastInsertRowid;
  db.prepare(`UPDATE tasks SET todo_id = ? WHERE id = ?`).run(todo, rootId);
  assert.equal(readChainFacts(rootId)!.outcome, 'cancelled');
});

test('quota deaths are read from blind_quota_deaths', () => {
  const rootId = randomUUID();
  dbApi.createTask(rootId, 'Quota', 'worker.coder', {
    type: 'code',
    project: 'quota',
    ownerUserId: owner.id,
  });
  addMission(rootId, 'worker.coder', { cost: 0.2 });
  dbApi.countBlindQuotaDeath(rootId);
  dbApi.countBlindQuotaDeath(rootId);
  dbApi.updateTaskStatus(rootId, 'DONE', { doneComment: 'done after quota' });
  recordTaskExperience(rootId, Date.now());

  const facts = readChainFacts(rootId);
  assert.ok(facts);
  assert.equal(facts.quotaDeaths, 2);
  assert.equal(facts.outcome, 'done');
});

test('personCorrections counts correction lessons on the chain', () => {
  const rootId = randomUUID();
  dbApi.createTask(rootId, 'Corrected', 'worker.coder', {
    type: 'code',
    project: 'corr',
    ownerUserId: owner.id,
  });
  addMission(rootId, 'worker.coder');
  dbApi.updateTaskStatus(rootId, 'DONE', { doneComment: 'ok' });
  recordTaskExperience(rootId, Date.now());

  const at = Date.now();
  db.prepare(
    `INSERT INTO lesson_candidates
       (key, event, task_id, root_id, facts, state, tier, created_at, updated_at)
     VALUES (?, 'correction', ?, ?, '{}', 'queued', 'observed', ?, ?)`,
  ).run(`correction:${rootId}`, rootId, rootId, at, at);

  const facts = readChainFacts(rootId);
  assert.ok(facts);
  assert.equal(facts.personCorrections, 1);
});

test('rulesShown and rulesMissed from lesson_rule_shown vs lesson_pattern_events', () => {
  const rootId = randomUUID();
  dbApi.createTask(rootId, 'Rules', 'worker.coder', {
    type: 'code',
    project: 'rules',
    ownerUserId: owner.id,
  });
  addMission(rootId, 'worker.coder');
  dbApi.updateTaskStatus(rootId, 'DONE', { doneComment: 'ok' });
  recordTaskExperience(rootId, Date.now());

  const patternId = randomUUID();
  const at = Date.now();
  db.prepare(
    `INSERT INTO lesson_patterns (id, label, advice, first_at, last_at, state, occurrences)
     VALUES (?, 'label', 'avoid X', ?, ?, 'rule', 1)`,
  ).run(patternId, at, at);
  recordRulesShown(rootId, [patternId], at);
  db.prepare(
    `INSERT INTO lesson_pattern_events (pattern_id, candidate_key, task_id, at)
     VALUES (?, ?, ?, ?)`,
  ).run(patternId, `cand:${rootId}`, rootId, at);

  const facts = readChainFacts(rootId);
  assert.ok(facts);
  assert.equal(facts.rulesShown, 1);
  assert.equal(facts.rulesMissed, 1);
});

test('baseline median over seeded experience rows of the same task type', () => {
  const base = Date.now();
  // Own task_type so other tests' `code` rows do not shift the median.
  // Durations 100..500 → median 300; costs 1..5 → median 3.
  for (let i = 0; i < 5; i += 1) {
    seedExperience({
      taskType: 'research',
      durationMs: (i + 1) * 100,
      costUsd: i + 1,
      endedAt: base + i,
      project: 'base-seed',
    });
  }

  const rootId = randomUUID();
  dbApi.createTask(rootId, 'With baseline', 'worker.coder', {
    type: 'research',
    project: 'base-seed',
    ownerUserId: owner.id,
  });
  addMission(rootId, 'worker.coder', { cost: 9 });
  db.prepare(`UPDATE tasks SET started_at = ? WHERE id = ?`).run(base - 900, rootId);
  dbApi.updateTaskStatus(rootId, 'DONE', { doneComment: 'done' });
  recordTaskExperience(rootId, base + 100);

  const facts = readChainFacts(rootId);
  assert.ok(facts);
  assert.equal(facts.baseline.samples, 5);
  assert.equal(facts.baseline.medianDurationMs, 300);
  assert.equal(facts.baseline.medianCostUsd, 3);
});

test('ci defaults to null without ciOf; listFinishedChainRoots finds ended chains', () => {
  const rootId = randomUUID();
  dbApi.createTask(rootId, 'Sweep me', 'worker.coder', {
    type: 'chore',
    project: 'sweep',
    ownerUserId: owner.id,
  });
  addMission(rootId, 'worker.coder');
  const end = Date.now();
  dbApi.updateTaskStatus(rootId, 'DONE', { doneComment: 'done' });
  recordTaskExperience(rootId, end);

  const facts = readChainFacts(rootId);
  assert.ok(facts);
  assert.equal(facts.ci, null);

  const roots = listFinishedChainRoots(end - 1_000);
  assert.ok(roots.includes(rootId));
  assert.deepEqual(listFinishedChainRoots(end + 60_000), []);
});

test('general settle maps settledBy to general', () => {
  const rootId = randomUUID();
  dbApi.createTask(rootId, 'Overruled', 'worker.coder', {
    type: 'code',
    project: 'settle',
    ownerUserId: owner.id,
  });
  addMission(rootId, 'worker.coder');
  dbApi.updateTaskStatus(rootId, 'DONE', { doneComment: 'code' });
  recordTaskExperience(rootId, Date.now());

  const reviewId = randomUUID();
  dbApi.createTask(reviewId, 'Review', 'worker.reviewer', {
    type: 'review',
    project: 'settle',
    ownerUserId: owner.id,
    parentTaskId: rootId,
    deps: [rootId],
  });
  dbApi.setTaskVerificationMeta(reviewId, 1, rootId);
  dbApi.updateTaskStatus(reviewId, 'DONE', {
    doneComment: 'verdict: changes_requested\nsuggested_fixes: more work',
  });
  dbApi.setTaskReviewDecision(reviewId, JSON.stringify({
    decision: 'accept',
    reason: 'good enough',
    by: 'general',
    at: Date.now(),
  }));

  const facts = readChainFacts(rootId);
  assert.ok(facts);
  assert.equal(facts.firstReview, 'changes_requested');
  assert.equal(facts.settledBy, 'general');
});
