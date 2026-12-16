/**
 * Sweep, ownership and judge wiring for General helper runs. Temporary TIMON_HOME.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, beforeEach, test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-run-eval-home-'));
process.env.TIMON_DENIED_BACKENDS = '';
await import('../tests/helpers/paid-license.js');

const { createTestAccount } = await import('../tests/helpers/accounts.js');
const { db, dbApi } = await import('./db.js');
const { upsertAgent } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const {
  evaluateChain, evaluateRun, evaluationSummary, getEvaluation, judgeFinishedJobs, sweepEvaluations, verifyEvaluationChain,
} = await import('./evaluation.js');
const { judgeRunQuestion, JUDGE_RECORD_LABEL } = await import('./evaluation-judge.js');
const { readRunFacts } = await import('./evaluation-run-facts.js');

const MIN = 60_000;
/** Recent enough for the judge's maximum age. */
const T0 = Date.now() - 60 * MIN;
const GENERAL = 'general-runeval';
let people = 0;

before(() => {
  upsertAgent({
    name: GENERAL,
    system_prompt: 'general — does nothing.',
    config: { backend: 'claude', cwd: process.env.TIMON_HOME!, skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });
  setMainAgentName(GENERAL);
});

beforeEach(() => {
  db.exec(`DELETE FROM evaluations; DELETE FROM evaluation_judgements; DELETE FROM events; DELETE FROM missions; DELETE FROM tasks`);
  setSetting('TIMON_EVALUATION_ENABLED', 'true');
  setSetting('TIMON_BACKGROUND_MODEL_CALLS', 'evaluation_judge');
  setSetting('TIMON_EVALUATION_DAILY_MODEL_CALLS', '10');
  invalidateSettingsCache();
});

function person(email = `run-eval-${++people}@example.test`): string {
  return createTestAccount(dbApi, { email, name: 'P', passwordHash: 'x' }).id;
}

function mission(owner: string, startedAt: number, endedAt: number | null = null): string {
  const id = randomUUID();
  dbApi.createMission(id, GENERAL, 'conversation', undefined, owner);
  db.prepare(`UPDATE missions SET started_at = ?, ended_at = ?, status = ? WHERE id = ?`)
    .run(startedAt, endedAt, endedAt != null ? 'completed' : 'running', id);
  return id;
}

function event(missionId: string, type: string, payload: unknown, at: number): void {
  db.prepare(`INSERT INTO events (mission_id, type, timestamp, payload) VALUES (?, ?, ?, ?)`)
    .run(missionId, type, at, JSON.stringify(payload));
}

function buildingRun(owner: string, startedAt: number, endedAt: number, failed = false): string {
  const id = mission(owner, startedAt, endedAt);
  event(id, 'user', { type: 'user', message: { role: 'user', content: 'Build a small app' } }, startedAt + 1_000);
  event(id, 'system', {
    subtype: 'task_started', task_id: 'h1', subagent_type: 'helfer', description: 'Scaffold', is_backgrounded: true,
  }, startedAt + MIN);
  event(id, 'system', {
    subtype: 'task_notification', task_id: 'h1', status: failed ? 'failed' : 'completed', summary: 'done',
  }, startedAt + 5 * MIN);
  event(id, 'assistant', {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text: 'The app is ready.' }] },
  }, startedAt + 6 * MIN);
  return id;
}

test('ended run is scored once; second sweep writes nothing', () => {
  const owner = person();
  const id = buildingRun(owner, T0, T0 + 20 * MIN);
  assert.equal(evaluateRun(id, 'sweep', T0 + 30 * MIN), 1);
  const first = getEvaluation(owner, id, 'general', 'run')!;
  assert.ok(first);
  assert.equal(first.item.subjectKind, 'run');
  assert.equal(first.item.title, 'Build a small app');
  assert.ok(first.item.score !== null);
  assert.equal(evaluateRun(id, 'sweep', T0 + 30 * MIN), 0, 'same figures write nothing');
  assert.equal(sweepEvaluations(T0, T0 + 30 * MIN), 0);
  assert.equal(verifyEvaluationChain(), true);
});

test('running mission and research-only mission are skipped', () => {
  const owner = person();
  const running = mission(owner, T0, null);
  event(running, 'system', {
    subtype: 'task_started', task_id: 'h1', subagent_type: 'helfer', description: 'Scaffold', is_backgrounded: true,
  }, T0 + MIN);
  assert.equal(evaluateRun(running, 'sweep', T0 + 10 * MIN), 0);

  const research = mission(owner, T0, T0 + 10 * MIN);
  event(research, 'system', {
    subtype: 'task_started', task_id: 'r1', subagent_type: 'recherche', description: 'Look up', is_backgrounded: true,
  }, T0 + MIN);
  event(research, 'system', {
    subtype: 'task_notification', task_id: 'r1', status: 'completed',
  }, T0 + 5 * MIN);
  assert.equal(evaluateRun(research, 'sweep', T0 + 20 * MIN), 0);
  assert.equal(sweepEvaluations(T0, T0 + 20 * MIN), 0);
});

test('foreign owner sees nothing; own owner sees the run', () => {
  const owner = person();
  const other = person();
  const id = buildingRun(owner, T0, T0 + 15 * MIN);
  assert.equal(evaluateRun(id, 'sweep', T0 + 20 * MIN), 1);
  assert.equal(getEvaluation(other, id, 'general', 'run'), null);
  assert.equal(evaluationSummary(other, T0 + 20 * MIN).runs.evaluated, 0);
  assert.equal(evaluationSummary(owner, T0 + 20 * MIN).runs.evaluated, 1);
  assert.ok(getEvaluation(owner, id, 'general', 'run'));
});

test('existing chain and plan scores stay unchanged when a run is scored', () => {
  const owner = person();
  const task = randomUUID();
  dbApi.createTask(task, 'job', 'coder', { type: 'code', ownerUserId: owner });
  dbApi.updateTaskStatus(task, 'DONE', { doneComment: 'done' });
  assert.ok(evaluateChain(task, 'chain_end') >= 1);
  const before = getEvaluation(owner, task)!;
  const score = before.item.score;
  const rows = (db.prepare(`SELECT COUNT(*) AS n FROM evaluations`).get() as { n: number }).n;

  const run = buildingRun(owner, T0, T0 + 10 * MIN);
  assert.equal(evaluateRun(run, 'sweep', T0 + 20 * MIN), 1);
  assert.equal(getEvaluation(owner, task)!.item.score, score);
  assert.equal(getEvaluation(owner, task)!.item.revision, before.item.revision);
  assert.ok((db.prepare(`SELECT COUNT(*) AS n FROM evaluations`).get() as { n: number }).n > rows);
  assert.equal(verifyEvaluationChain(), true);
});

test('secret in the run record withholds the model question', () => {
  const owner = person();
  const id = buildingRun(owner, T0, T0 + 10 * MIN);
  const secret = `ghp_${'a1B2'.repeat(9)}`;
  event(id, 'user', { type: 'user', message: { role: 'user', content: `token ${secret}` } }, T0 + 2 * MIN);
  const facts = readRunFacts(id)!;
  const question = judgeRunQuestion(facts);
  assert.equal(question, null);
});

test('judge record is bounded, uses the untrusted label, and omits raw tool output', async () => {
  const owner = person();
  const id = buildingRun(owner, T0, T0 + 10 * MIN);
  event(id, 'user', {
    type: 'user',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'x', content: 'RAW_TOOL_OUTPUT_SHOULD_NOT_APPEAR' }],
    },
  }, T0 + 3 * MIN);
  const facts = readRunFacts(id)!;
  const question = judgeRunQuestion(facts)!;
  assert.ok(question);
  assert.match(question.message, new RegExp(JUDGE_RECORD_LABEL));
  assert.equal(question.message.includes('RAW_TOOL_OUTPUT_SHOULD_NOT_APPEAR'), false);
  assert.match(question.message, /Build a small app/);
  assert.match(question.message, /helfer/);

  const asked: string[] = [];
  await judgeFinishedJobs({
    askModel: async (ask) => {
      asked.push(ask.message);
      return JSON.stringify({ criteria: [], outcome: 'success', rule_tags: [], insight: '', reason: 'ok' });
    },
  });
  assert.equal(asked.length, 1);
  assert.equal(getEvaluation(owner, id, 'general', 'run')!.judged, true);
  assert.equal((await judgeFinishedJobs({
    askModel: async () => JSON.stringify({ criteria: [], outcome: 'success', rule_tags: [], insight: '', reason: 'ok' }),
  })), 0, 'not again');
});

test('summary lists runs without breaking plans', () => {
  const owner = person();
  const id = buildingRun(owner, T0, T0 + 10 * MIN);
  evaluateRun(id, 'sweep', T0 + 20 * MIN);
  const s = evaluationSummary(owner, T0 + 20 * MIN);
  assert.equal(s.runs.evaluated, 1);
  assert.equal(s.runs.recent[0]!.subjectKind, 'run');
  assert.equal(s.plans.evaluated, 0);
  assert.equal(typeof s.chainIntact, 'boolean');
});
