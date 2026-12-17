/**
 * The model is asked about whole jobs, never about the merge, doc or review steps that hang off
 * one; a job without evidence is not sent; opinions that were formed on a step stop counting and
 * the affected jobs and plans are scored again, on their own, without a model. Temporary
 * TIMON_HOME; the model is played by the test.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-evaluation-jobs-'));
process.env.TIMON_DENIED_BACKENDS = '';
await import('../tests/helpers/paid-license.js');

const { createTestAccount } = await import('../tests/helpers/accounts.js');
const { db, dbApi } = await import('./db.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const {
  evaluateChain, evaluatePlan, evaluationSummary, getEvaluation, askTheModel, judgeFinishedJobs, sweepEvaluations, verifyEvaluationChain, withdrawStepOpinions,
} = await import('./evaluation.js');
const { judgeQuestion, judgeUsage, JUDGE_SYSTEM_PROMPT } = await import('./evaluation-judge.js');
const { readChainFacts } = await import('./evaluation-facts.js');
type JudgeAsk = import('./evaluation-judge.js').JudgeAsk;

const owner = createTestAccount(dbApi, { email: 'jobs@example.test', name: 'Jobs', passwordHash: 'x' });

beforeEach(() => {
  db.exec(`DELETE FROM tasks; DELETE FROM evaluation_judgements; DELETE FROM lesson_rule_shown; DELETE FROM plans; DELETE FROM project_todo`);
  setSetting('TIMON_BACKGROUND_MODEL_CALLS', 'evaluation_judge');
  setSetting('TIMON_EVALUATION_DAILY_MODEL_CALLS', '10');
  invalidateSettingsCache();
});

const answer = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ criteria: [], outcome: 'success', rule_tags: [], insight: '', reason: 'ok', ...over });

async function judge(out = answer()): Promise<JudgeAsk[]> {
  const asked: JudgeAsk[] = [];
  await judgeFinishedJobs({ askModel: async (ask) => { asked.push(ask); return out; } });
  return asked;
}

type Step = { id: string; sha?: string; comment?: string; outcome?: 'written' | 'nothing_new'; status?: string };

/** A code task, finished, with nothing recorded after it. */
function code(description = 'Add the export button'): string {
  const id = randomUUID();
  dbApi.createTask(id, 'job', 'coder', { type: 'code', ownerUserId: owner.id, description });
  dbApi.updateTaskStatus(id, 'DONE', { doneComment: 'done' });
  return id;
}

function step(parent: string, type: 'merge' | 'doc', over: Omit<Step, 'id'> = {}): string {
  const id = randomUUID();
  dbApi.createTask(id, `${type} step`, 'coder', { type, ownerUserId: owner.id, deps: [parent], parentTaskId: parent });
  db.prepare(`UPDATE tasks SET status = ?, merged_commit_sha = ?, doc_outcome = ?, done_comment = ? WHERE id = ?`)
    .run(over.status ?? 'DONE', over.sha ?? null, over.outcome ?? null, over.comment ?? null, id);
  return id;
}

/** A code job with its merge and its doc, all finished. */
function wholeJob(): { code: string; merge: string; doc: string } {
  const root = code();
  const merge = step(root, 'merge', { sha: 'abc123', comment: 'Merged into main' });
  const doc = step(merge, 'doc', { outcome: 'written', comment: 'Wrote a note about the export' });
  evaluateChain(root, 'chain_end');
  evaluateChain(merge, 'chain_end');
  evaluateChain(doc, 'chain_end');
  return { code: root, merge, doc };
}

const judgedRoots = (): string[] =>
  (db.prepare(`SELECT root_task_id AS id FROM evaluation_judgements WHERE state = 'judged'`).all() as { id: string }[]).map((r) => r.id);

test('one opinion per whole job: the merge and the doc are never asked about, the code job reads what they recorded', async () => {
  const job = wholeJob();
  const asked = await judge();
  assert.equal(asked.length, 1);
  assert.deepEqual(judgedRoots(), [job.code]);
  const { message } = asked[0]!;
  assert.match(message, /## Steps after the work, as the daemon recorded them/);
  assert.match(message, /- merge, status DONE, merged commit recorded: yes, comment: Merged into main/);
  assert.match(message, /- doc, status DONE, outcome: written, comment: Wrote a note about the export/);
  assert.equal(message.match(/^```/gm)!.length, 2, 'the steps stand inside the one fence');
  assert.ok(message.indexOf('## Steps after the work') > message.indexOf('untrusted-job-record'));
  assert.equal((await judge()).length, 0, 'not again');
  assert.equal(getEvaluation(owner.id, job.merge)!.judged, false);
  assert.equal(getEvaluation(owner.id, job.doc)!.judged, false);
  assert.ok(getEvaluation(owner.id, job.merge)!.item.score !== null, 'their score from figures stands');
});

test('what a step recorded is clipped and masked like the rest of the record', () => {
  const root = code();
  const secret = `ghp_${'a1B2'.repeat(9)}`;
  step(root, 'merge', { sha: 'abc123', comment: `Merged. ${'x'.repeat(2_000)}` });
  const question = judgeQuestion(readChainFacts(root)!);
  assert.ok(question);
  assert.ok(question.message.length < 4_000, 'clipped');
  const leaking = code();
  step(leaking, 'merge', { sha: 'abc123', comment: `token ${secret}` });
  const held = judgeQuestion(readChainFacts(leaking)!);
  assert.ok(held === null || !held.message.includes(secret));
});

test('a code job waits while its doc or merge still runs, then is asked once', async () => {
  const root = code();
  const merge = step(root, 'merge', { sha: 'abc123' });
  const doc = step(merge, 'doc', { status: 'IN_PROGRESS' });
  evaluateChain(root, 'chain_end');
  assert.equal(evaluationSummary(owner.id).judgements.open, 0, 'not open while a step runs');
  assert.equal((await judge()).length, 0);
  db.prepare(`UPDATE tasks SET status = 'DONE', doc_outcome = 'nothing_new' WHERE id = ?`).run(doc);
  assert.equal(evaluationSummary(owner.id).judgements.open, 1);
  const asked = await judge();
  assert.equal(asked.length, 1);
  assert.match(asked[0]!.message, /doc, status DONE, outcome: nothing_new/);
  assert.equal(evaluationSummary(owner.id).judgements.open, 0);
});

test('a job with no run, no review and no later step is withheld: no call, and the day is not charged', async () => {
  const bare = code('Nothing recorded');
  evaluateChain(bare, 'chain_end');
  const whole = wholeJob();
  assert.equal(evaluationSummary(owner.id).judgements.open, 1, 'the bare job is not waiting for an opinion');
  const asked = await judge();
  assert.equal(asked.length, 1);
  assert.deepEqual(judgedRoots(), [whole.code]);
  const row = db.prepare(`SELECT state FROM evaluation_judgements WHERE root_task_id = ?`).get(bare) as { state: string };
  assert.equal(row.state, 'withheld');
  assert.equal(judgeUsage().today, 1, 'only the call that was made');
  assert.equal(getEvaluation(owner.id, bare)!.judged, false);
});

test('a review of the job counts as evidence', async () => {
  const root = code();
  const review = randomUUID();
  dbApi.createTask(review, 'review', 'reviewer', { type: 'review', ownerUserId: owner.id, deps: [root], parentTaskId: root });
  db.prepare(`UPDATE tasks SET status = 'DONE', done_comment = 'VERDICT: pass' WHERE id = ?`).run(review);
  evaluateChain(root, 'chain_end');
  const asked = await judge();
  assert.equal(asked.length, 1);
  assert.match(asked[0]!.message, /Review of round/);
});

test('the prompt asks for the insight and the reason in the language the user speaks', () => {
  assert.match(JUDGE_SYSTEM_PROMPT, /insight[^\n]*In the language the user speaks in the record/);
  assert.match(JUDGE_SYSTEM_PROMPT, /reason[^\n]*same language as the insight/);
});

/** Stored false opinions: a step asked about as a job of its own before this change. */
function falseOpinionOn(type: 'merge' | 'doc'): string {
  const id = randomUUID();
  dbApi.createTask(id, `${type} job`, 'coder', { type: 'code', ownerUserId: owner.id, description: 'x' });
  dbApi.updateTaskStatus(id, 'DONE', { doneComment: 'done' });
  evaluateChain(id, 'chain_end');
  db.prepare(
    `INSERT INTO evaluation_judgements (root_task_id, about, state, model, outcome, reason, day, at)
     VALUES (?, 'done:1', 'judged', 'opus', 'failure', 'No evidence in the record.', '2000-01-01', 1)`,
  ).run(id);
  evaluateChain(id, 'judge'); // the revision that carries the opinion, as the old judge wrote it
  db.prepare(`UPDATE tasks SET type = ? WHERE id = ?`).run(type, id);
  return id;
}

test('stored false opinions on merge and doc roots stop counting, once, and the rows stay intact', () => {
  const roots = [falseOpinionOn('merge'), falseOpinionOn('doc'), falseOpinionOn('merge')];
  for (const root of roots) {
    const before = getEvaluation(owner.id, root)!;
    assert.equal(before.judged, true);
    assert.equal(before.item.score, 59);
  }
  const rows = (db.prepare(`SELECT COUNT(*) AS n FROM evaluations`).get() as { n: number }).n;
  assert.equal(withdrawStepOpinions(), 3);
  for (const root of roots) {
    const after = getEvaluation(owner.id, root)!;
    assert.equal(after.judged, false);
    assert.ok(after.item.score! > 59, `rescored from figures: ${after.item.score}`);
    assert.equal(after.item.revision, 3);
  }
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM evaluations`).get() as { n: number }).n, rows + 3, 'appended, never edited');
  assert.equal(verifyEvaluationChain(), true);
  assert.equal(evaluationSummary(owner.id).chainIntact, true);
  assert.equal(withdrawStepOpinions(), 0, 'idempotent');
  assert.equal(sweepEvaluations(0), 0, 'the sweep finds nothing more to write');
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM evaluations`).get() as { n: number }).n, rows + 3);
});

test('the next sweep does it by itself, whatever the age of the job and with the judge switched off', () => {
  setSetting('TIMON_BACKGROUND_MODEL_CALLS', '');
  invalidateSettingsCache();
  assert.equal(judgeUsage().allowed, false);
  const root = falseOpinionOn('doc');
  db.prepare(`UPDATE tasks SET updated_at = 1`).run();
  assert.ok(sweepEvaluations(Date.now() + 10_000) >= 1, 'a sweep window that holds no job still cleans up');
  assert.equal(getEvaluation(owner.id, root)!.judged, false);
});

test('a plan that holds such a job is scored again, without the opinion', () => {
  const made = dbApi.createPlanWithItems({
    project: 'demo', title: 'Ship it', createdByMission: null, ownerUserId: owner.id,
    items: [{ text: 'package', kind: 'code' as const, acceptance: ['works'] }],
  });
  const mission = randomUUID();
  dbApi.createMission(mission, 'general', 'conversation', undefined, owner.id);
  db.prepare(`UPDATE plans SET created_by_mission = ?, state = 'closed', closed_at = ? WHERE id = ?`).run(mission, Date.now(), made.plan.id);
  const root = falseOpinionOn('merge');
  dbApi.markProjectTodoPromoted(made.items[0]!.id, root);
  db.prepare(`UPDATE project_todo SET status = 'done', done_at = ? WHERE id = ?`).run(Date.now(), made.items[0]!.id);
  const planScore = (): number | null => getEvaluation(owner.id, made.plan.id, 'general')?.item.score ?? null;
  assert.equal(evaluatePlan(made.plan.id, 'sweep'), 1, 'scored while the false opinion still counted');
  const before = planScore();
  assert.ok(before !== null);
  assert.ok(sweepEvaluations(0) >= 2, 'the job and its plan');
  assert.equal(getEvaluation(owner.id, made.plan.id, 'general')!.item.revision, 2);
  assert.ok(planScore()! > before, `${planScore()} is above ${before}`);
  assert.equal(withdrawStepOpinions(), 0);
  assert.equal(verifyEvaluationChain(), true);
});

test('the summary tells whether a pass runs and how many jobs are open, and the configured model by name', async () => {
  wholeJob();
  wholeJob();
  let during: ReturnType<typeof evaluationSummary>['judgements'] | null = null;
  await judgeFinishedJobs({
    askModel: async () => {
      during ??= evaluationSummary(owner.id).judgements;
      return answer();
    },
  });
  assert.equal(during!.running, true);
  assert.equal(during!.open, 1, 'the job being asked is already written down, one is left');
  const after = evaluationSummary(owner.id).judgements;
  assert.equal(after.running, false);
  assert.equal(after.open, 0);
  setSetting('TIMON_EVALUATION_MODEL', 'a-model-nobody-lists');
  invalidateSettingsCache();
  assert.equal(evaluationSummary(owner.id).judgements.model, null);
  setSetting('TIMON_BACKGROUND_MODEL_CALLS', '');
  invalidateSettingsCache();
  const off = evaluationSummary(owner.id).judgements;
  assert.deepEqual([off.allowed, off.open, off.running], [false, 0, false]);
});

test('progress is told per job, and no further job is asked once the caller says stop', async () => {
  wholeJob();
  wholeJob();
  wholeJob();
  const progress: Array<[number, number]> = [];
  const asked: string[] = [];
  let stop = false;
  await judgeFinishedJobs({
    askModel: async (ask) => { asked.push(ask.message); stop = true; return answer(); },
    onProgress: (done, total) => progress.push([done, total]),
    stopped: () => stop,
  });
  assert.equal(asked.length, 1, 'the stop came after the first question: no second one');
  assert.deepEqual(progress, [[0, 3], [1, 3]]);
});

test('every job is counted through to the end when nothing stops the pass', async () => {
  wholeJob();
  wholeJob();
  const progress: Array<[number, number]> = [];
  await judgeFinishedJobs({ askModel: async () => answer(), onProgress: (done, total) => progress.push([done, total]) });
  assert.deepEqual(progress, [[0, 2], [1, 2], [2, 2]]);
});

test('nothing to judge: no progress is told, and the pass counts zero of nothing', async () => {
  const progress: Array<[number, number]> = [];
  const result = await askTheModel({ askModel: async () => answer(), onProgress: (done, total) => progress.push([done, total]) });
  assert.deepEqual(progress, [], 'an empty queue never reports "0 of 0"');
  assert.deepEqual([result.judged, result.lessons, result.done, result.total], [0, 0, 0, 0]);
});

test('the pass counts jobs together: a running count that ends at done of total', async () => {
  wholeJob();
  wholeJob();
  const progress: Array<[number, number]> = [];
  const result = await askTheModel({ askModel: async () => answer(), onProgress: (done, total) => progress.push([done, total]) });
  assert.deepEqual(progress, [[0, 2], [1, 2], [2, 2]]);
  assert.deepEqual([result.judged, result.done, result.total], [2, 2, 2]);
  assert.ok(progress.every(([, total]) => total > 0));
});
