/**
 * The evaluator's store: one evaluation per job end, nothing new without new
 * figures, a CI result is a new revision, a changed row breaks the digest
 * chain, and a failing evaluator never touches the task. Temporary TIMON_HOME.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-evaluation-home-'));
process.env.TIMON_DENIED_BACKENDS = '';
await import('../tests/helpers/paid-license.js');

const { createTestAccount } = await import('../tests/helpers/accounts.js');
const { db, dbApi } = await import('./db.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const { releaseBootWork, resetBootWorkForTests } = await import('./deferred-boot.js');
const { recordIntegrationCi } = await import('./evaluation-ci.js');
const {
  evaluateChain, evaluateChainSafely, evaluationSummary, getEvaluation, sweepEvaluations, verifyEvaluationChain, watchEvaluations,
} = await import('./evaluation.js');

const owner = createTestAccount(dbApi, { email: 'evaluation-store@example.test', name: 'Eval', passwordHash: 'x' });

function doneJob(title = 'job'): string {
  const id = randomUUID();
  dbApi.createTask(id, title, 'coder', { type: 'code', ownerUserId: owner.id });
  dbApi.updateTaskStatus(id, 'DONE', { doneComment: 'verified, all tests green' });
  return id;
}

function rows(root: string): { revision: number; role: string; score: number | null; trigger: string }[] {
  return db.prepare(
    `SELECT revision, role, score, trigger FROM evaluations WHERE subject_id = ? ORDER BY role, revision`,
  ).all(root) as { revision: number; role: string; score: number | null; trigger: string }[];
}

test('an empty store reads as nothing evaluated, with an intact record', () => {
  const s = evaluationSummary(owner.id);
  assert.equal(s.evaluated, 0);
  assert.equal(s.averageScore, null);
  assert.deepEqual(s.recent, []);
  assert.equal(s.chainIntact, true);
  assert.equal(s.trial, false);
});

test('a job end writes one evaluation; the same figures again write nothing', () => {
  const root = doneJob('Add the export button');
  assert.equal(evaluateChain(root, 'chain_end'), 1);
  assert.equal(evaluateChain(root, 'sweep'), 0);
  const stored = rows(root);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.role, 'builder');
  assert.equal(stored[0]!.revision, 1);
  const detail = getEvaluation(owner.id, root);
  assert.ok(detail);
  assert.equal(detail.item.title, 'Add the export button');
  assert.equal(detail.judged, false);
  assert.equal(getEvaluation('someone-else', root), null, 'another person does not read it');
});

test('a new CI result on the job is a second revision', () => {
  const root = doneJob();
  const series = randomUUID();
  db.prepare(`UPDATE tasks SET series_id = ? WHERE id = ?`).run(series, root);
  evaluateChain(root, 'chain_end');
  const integration = randomUUID();
  db.prepare(
    `INSERT INTO integrations (id, repo, branch, remote, target, mode, series_id, head_sha, checks, created_at, updated_at)
     VALUES (?, 'repo', ?, 'origin', 'main', 'pr', ?, 'h1', ?, 1, 1)`,
  ).run(integration, `b-${integration.slice(0, 8)}`, series, JSON.stringify({ items: [{ status: 'fail' }] }));
  assert.equal(recordIntegrationCi(integration), true);
  assert.equal(evaluateChain(root, 'ci'), 1);
  const stored = rows(root);
  assert.deepEqual(stored.map((r) => [r.revision, r.trigger]), [[1, 'chain_end'], [2, 'ci']]);
  assert.ok((stored[1]!.score ?? 100) < (stored[0]!.score ?? 0), 'a red CI lowers the score');
});

test('a quota stop does not lower the score', () => {
  const plain = doneJob();
  const quota = doneJob();
  db.prepare(`UPDATE tasks SET blind_quota_deaths = 2 WHERE id = ?`).run(quota);
  evaluateChain(plain, 'chain_end');
  evaluateChain(quota, 'chain_end');
  assert.equal(rows(quota)[0]!.score, rows(plain)[0]!.score);
});

test("the worker's own words count for nothing", () => {
  const a = doneJob();
  const b = randomUUID();
  dbApi.createTask(b, 'job', 'coder', { type: 'code', ownerUserId: owner.id });
  dbApi.updateTaskStatus(b, 'DONE', { doneComment: 'done' });
  evaluateChain(a, 'chain_end');
  evaluateChain(b, 'chain_end');
  assert.equal(rows(a)[0]!.score, rows(b)[0]!.score);
});

test('a row changed afterwards breaks the record', () => {
  assert.equal(verifyEvaluationChain(), true);
  const victim = db.prepare(`SELECT id, score FROM evaluations ORDER BY rowid ASC LIMIT 1`).get() as { id: string; score: number };
  db.prepare(`UPDATE evaluations SET score = COALESCE(score, 0) + 1 WHERE id = ?`).run(victim.id);
  assert.equal(verifyEvaluationChain(), false);
  assert.equal(evaluationSummary(owner.id).chainIntact, false);
  db.prepare(`UPDATE evaluations SET score = ? WHERE id = ?`).run(victim.score, victim.id);
  assert.equal(verifyEvaluationChain(), true);
});

test('off by default; a failing evaluator leaves the task DONE and throws nothing', () => {
  const root = doneJob();
  evaluateChainSafely(root, 'chain_end');
  assert.equal(rows(root).length, 0, 'the switch is off');

  setSetting('TIMON_EVALUATION_ENABLED', '1');
  invalidateSettingsCache();
  try {
    db.exec(`ALTER TABLE evaluations RENAME TO evaluations_away`);
    try {
      assert.doesNotThrow(() => evaluateChainSafely(root, 'chain_end'));
    } finally {
      db.exec(`ALTER TABLE evaluations_away RENAME TO evaluations`);
    }
    assert.equal(dbApi.getTask(root)?.status, 'DONE');
    evaluateChainSafely(root, 'chain_end');
    assert.equal(rows(root).length, 1);
  } finally {
    setSetting('TIMON_EVALUATION_ENABLED', '0');
    invalidateSettingsCache();
  }
});

test('the sweep catches up a job the event missed, and the summary counts it', () => {
  const root = doneJob('Missed by the event');
  const before = evaluationSummary(owner.id).evaluated;
  assert.ok(sweepEvaluations(Date.now() - 60_000) >= 1);
  assert.equal(rows(root).length, 1);
  const s = evaluationSummary(owner.id);
  assert.equal(s.evaluated, before + 1);
  assert.equal(s.trial, true);
  assert.ok(s.recent.length <= 5);
});

test('the ten-minute tick asks the model only while no end-of-workday run is set up', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let asked = 0;
  let sweptAndAsked: () => void = () => {};
  const tick = async (ms: number, expectAsk: boolean): Promise<void> => {
    const answered = new Promise<void>((resolve) => { sweptAndAsked = resolve; });
    mock.timers.tick(ms);
    // The sweep gives the event loop a turn now and then: let it end (it asks only when it may).
    if (expectAsk) await answered;
    else for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  setSetting('TIMON_EVALUATION_ENABLED', '1');
  resetBootWorkForTests();
  releaseBootWork();
  const stop = watchEvaluations({ ask: async () => { asked += 1; sweptAndAsked(); } });
  try {
    delete process.env.TIMON_WORKDAY_END_TASK;
    invalidateSettingsCache();
    await tick(30_000, true);
    assert.equal(asked, 1, 'unset: the tick asks, as before');
    process.env.TIMON_WORKDAY_END_TASK = 'Timon Feierabend';
    invalidateSettingsCache();
    await tick(10 * 60_000, false);
    assert.equal(asked, 1, 'set up: the tick scores from figures and leaves the model to the run');
  } finally {
    stop();
    delete process.env.TIMON_WORKDAY_END_TASK;
    setSetting('TIMON_EVALUATION_ENABLED', '0');
    invalidateSettingsCache();
    mock.timers.reset();
  }
});
