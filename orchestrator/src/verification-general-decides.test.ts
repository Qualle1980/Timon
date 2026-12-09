/**
 * The General decides like a senior developer (live test 09/12/2026): a Codex review refused a
 * correct booking-slot module three times for dates before the year 100, and the General could
 * not overrule it. Proven here: the reviewer's brief asks for real-world relevance; a refusal
 * whose own record shows every criterion met, a check green and nothing blocking is a pass with
 * notes; the General accepts or sends back a review with its reason on record (past the round
 * cap too, and past the checks gate); the messages name all three ways; the plan record keeps
 * the decision. Each test names the wrong variant it catches.
 *
 * `npm test -- src/verification-general-decides.test.ts`
 */
import '../tests/helpers/no-load-gate.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-general-decides-test-'));
const { dbApi } = await import('./db.js');
await import('../tests/helpers/claude-provider.js');
const { runVerificationChain, settleReviewAsGeneral, VERIFICATION_MAX_ITERATIONS } = await import('./verification-loop.js');
const { effectiveReviewVerdict, hasBlockingFinding, parseReviewVerdict } = await import('./review-verdict.js');
const { planReportRecord } = await import('./plan-report.js');
const { upsertAgent } = await import('./agent.js');
const { setMainAgentName } = await import('./main-agent.js');
const { registerRoutes } = await import('./plugins-bundled/kanban/routes.js');
type PlanItemView = import('./plan-service.js').PlanItemView;

const GENERAL = 'decides-general';
upsertAgent({ name: GENERAL, system_prompt: 'the General', config: { backend: 'claude', model: 'opus', role: 'orchestrator', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
upsertAgent({ name: 'p.coder', system_prompt: 'a worker', config: { backend: 'claude', model: 'opus', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
setMainAgentName(GENERAL);

/** The live test's review: correct work, every criterion met, a green check, one absurd wish. */
const ABSURD = [
  'verdict: changes_requested',
  'checks: npm test -> pass',
  'criterion 1: met',
  'criterion 2: met',
  '```json',
  '{"findings": [{"severity": "low", "file": "slots.js", "evidence": "a date before the year 100 is read as 19xx", "fix": "use setFullYear"}],',
  ' "suggested_fixes": "handle dates before the year 100"}',
  '```',
].join('\n');
const REAL_BUG = 'verdict: changes_requested\nchecks: npm test -> fail\n\n{"suggested_fixes": "a double booking is accepted"}';

function gitRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'timon-decides-repo-'));
  const git = (...args: string[]): void => {
    execFileSync('git', ['-C', repo, ...args], {
      stdio: 'ignore',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    });
  };
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'base\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'feat');
  writeFileSync(join(repo, 'a.txt'), 'work\n');
  git('add', '-A');
  git('commit', '-qm', 'work');
  return repo;
}

/** A code task chained through the real loop: its review, as the reviewer receives it. */
async function codeWithReview(): Promise<{ codeId: string; reviewId: string }> {
  const codeId = randomUUID();
  dbApi.createTask(codeId, 'booking slots', 'p.coder', { type: 'code', project: 'demo' });
  dbApi.setTaskWorktree(codeId, gitRepo(), 'feat', 'main');
  dbApi.updateTaskStatus(codeId, 'DONE', { doneComment: 'work done' });
  await runVerificationChain(dbApi.getTask(codeId)!);
  const review = dbApi.listTasks().find((t) => t.type === 'review' && t.parent_task_id === codeId);
  assert.ok(review, 'the chain created a review');
  return { codeId, reviewId: review.id };
}

async function close(id: string, comment: string): Promise<void> {
  dbApi.updateTaskStatus(id, 'DONE', { doneComment: comment });
  await runVerificationChain(dbApi.getTask(id)!);
}

const mergesOf = (id: string) => dbApi.listTasks()
  .filter((t) => t.type === 'merge' && (JSON.parse(t.deps) as string[]).includes(id));
const roundOf = (rootId: string, iteration: number) => dbApi.listTasksByVerificationRoot(rootId)
  .filter((t) => t.type === 'code' && t.iteration === iteration);

test('the reviewer brief asks for real-world relevance and the project decisions (Wrong: theoretical edge cases block)', async () => {
  const { reviewId } = await codeWithReview();
  const brief = dbApi.getTask(reviewId)!.description ?? '';
  assert.match(brief, /built for real users today/);
  assert.match(brief, /only when a real user can hit it in\s+realistic use/);
  assert.match(brief, /dates far in the past or future/);
  assert.match(brief, /deviations from a template or example that do not change behaviour/);
  assert.match(brief, /they never block/);
  assert.match(brief, /If every acceptance criterion is met and the checks ran\s+green, the verdict is `pass`/);
  assert.match(brief, /`docs\/DECISIONS\.md`/);
});

test('parser: criteria met + a green check + nothing blocking turns changes_requested into pass with notes (Wrong: the live-test loop)', () => {
  const settled = parseReviewVerdict(ABSURD);
  assert.equal(settled.verdict, 'pass');
  assert.equal(settled.settledBy, 'criteria_met');
  assert.match(settled.notes ?? '', /before the year 100/);
  // Each condition alone keeps the refusal.
  assert.equal(parseReviewVerdict(ABSURD.replace('"low"', '"high"')).verdict, 'changes_requested', 'a high finding blocks');
  assert.equal(parseReviewVerdict(ABSURD.replace('"low"', '"blocking"')).verdict, 'changes_requested', 'a blocking finding blocks');
  assert.equal(parseReviewVerdict(ABSURD.replace('criterion 2: met', 'criterion 2: not met')).verdict, 'changes_requested', 'an unmet criterion blocks');
  assert.equal(parseReviewVerdict(ABSURD.replace('npm test -> pass', 'npm test -> fail')).verdict, 'changes_requested', 'a failed check blocks');
  assert.equal(parseReviewVerdict(ABSURD.replace('npm test -> pass', 'npm test -> not-run')).verdict, 'changes_requested', 'no check ran');
  assert.equal(parseReviewVerdict(ABSURD.replace(/criterion \d: met\n/g, '')).verdict, 'changes_requested', 'no criteria judged');
  assert.equal(hasBlockingFinding('verdict: changes_requested\nseverity: critical - data loss'), true, 'plain-text severity counts');
  // cannot_review is untouched.
  assert.equal(parseReviewVerdict('verdict: cannot_review\ncriterion 1: met\nchecks: a -> pass').verdict, 'cannot_review');
});

test('effective verdict: the General\'s accept is a pass, a send-back a request with its instructions', () => {
  const accept = JSON.stringify({ decision: 'accept', reason: 'no user books before 2026', by: GENERAL, at: 1 });
  const back = JSON.stringify({ decision: 'send_back', reason: 'the double booking is real', instructions: 'refuse an overlapping slot', by: GENERAL, at: 1 });
  const accepted = effectiveReviewVerdict({ done_comment: REAL_BUG, review_decision: accept });
  assert.equal(accepted.verdict, 'pass');
  assert.equal(accepted.settledBy, 'general');
  assert.match(accepted.notes ?? '', /double booking/);
  const sent = effectiveReviewVerdict({ done_comment: 'verdict: pass\nchecks: a -> pass', review_decision: back });
  assert.equal(sent.verdict, 'changes_requested');
  assert.equal(sent.feedback, 'refuse an overlapping slot');
  assert.equal(effectiveReviewVerdict({ done_comment: REAL_BUG, review_decision: 'not json' }).verdict, 'changes_requested');
});

test('through the chain: the settled refusal merges, its findings ride along as notes, no repair round (Wrong: a correct module loops)', async () => {
  const { codeId, reviewId } = await codeWithReview();
  await close(reviewId, ABSURD);
  const merges = mergesOf(reviewId);
  assert.equal(merges.length, 1, 'merged as for a pass');
  assert.match(merges[0]!.description ?? '', /Notes \(not blocking\):/);
  assert.match(merges[0]!.description ?? '', /before the year 100/);
  assert.equal(roundOf(codeId, 2).length, 0, 'no repair round');
});

test('a review asking for changes: the waiting correction names the three ways, none preferred (Wrong: only "fix it")', async () => {
  const { codeId, reviewId } = await codeWithReview();
  await close(reviewId, REAL_BUG);
  const [correction] = roundOf(codeId, 2);
  assert.ok(correction);
  assert.equal(correction.status, 'BLOCKED');
  const reason = correction.blocked_reason ?? '';
  assert.match(reason, /the review is advice, your judgement decides/);
  assert.match(reason, new RegExp(`accept: review_decide ${reviewId}`));
  assert.match(reason, /send back:/);
  assert.match(reason, /ask the person/);
});

test('the General accepts: the waiting correction goes, the reviewed commit goes to merge with the reason (Wrong: the General cannot overrule)', async () => {
  const { codeId, reviewId } = await codeWithReview();
  await close(reviewId, REAL_BUG);
  const [correction] = roundOf(codeId, 2);
  assert.ok(correction);
  const r = await settleReviewAsGeneral(reviewId, { decision: 'accept', reason: 'the overlap is checked by the database constraint', by: GENERAL });
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok(r.mergeId, 'a merge task');
  assert.equal(dbApi.getTask(correction.id), undefined, 'the overruled correction is gone');
  const merge = dbApi.getTask(r.mergeId)!;
  assert.match(merge.description ?? '', /The General accepted it \(decides-general\): the overlap is checked by the database constraint/);
  const recorded = JSON.parse(dbApi.getTask(reviewId)!.review_decision ?? '{}') as { decision?: string; reason?: string };
  assert.equal(recorded.decision, 'accept');
  assert.match(recorded.reason ?? '', /database constraint/);
  // Again: idempotent, one merge.
  const again = await settleReviewAsGeneral(reviewId, { decision: 'accept', reason: 'the overlap is checked by the database constraint', by: GENERAL });
  assert.ok(again.ok);
  assert.equal(mergesOf(reviewId).length, 1);
});

test('at the round cap the General sends back: a new round runs with its instructions, the cap does not stop it (Wrong: the cap binds the General)', async () => {
  const codeId = randomUUID();
  dbApi.createTask(codeId, 'booking slots', 'p.coder', { type: 'code', project: 'demo' });
  dbApi.setTaskWorktree(codeId, gitRepo(), 'feat', 'main');
  dbApi.updateTaskStatus(codeId, 'DONE', { doneComment: 'work done' });
  const reviewId = randomUUID();
  dbApi.createTask(reviewId, 'review — booking slots', 'p.coder', { type: 'review', deps: [codeId], project: 'demo' });
  dbApi.setTaskVerificationMeta(reviewId, VERIFICATION_MAX_ITERATIONS, codeId);
  await close(reviewId, REAL_BUG);
  const held = dbApi.getTask(reviewId)!;
  assert.equal(held.status, 'BLOCKED', 'the cap holds the review');
  assert.match(held.blocked_reason ?? '', /the review is advice, your judgement decides/);
  assert.match(held.blocked_reason ?? '', new RegExp(`send back: review_decide ${reviewId}`));
  assert.match(held.blocked_reason ?? '', /ask the person/);
  assert.doesNotMatch(held.blocked_reason ?? '', /a new task with a corrected brief/);

  const refused = await settleReviewAsGeneral(reviewId, { decision: 'send_back', reason: 'the overlap bug is real', by: GENERAL });
  assert.equal(refused.ok, false, 'a send-back needs instructions');

  const r = await settleReviewAsGeneral(reviewId, {
    decision: 'send_back', reason: 'the overlap bug is real', instructions: 'Refuse a slot that overlaps an existing booking; add a test.', by: GENERAL,
  });
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok(r.codeId);
  const next = dbApi.getTask(r.codeId)!;
  assert.equal(next.iteration, VERIFICATION_MAX_ITERATIONS + 1);
  assert.equal(next.status, 'PENDING', 'ready to run, the General already wrote the instructions');
  assert.match(next.description ?? '', /## The General's instructions\nRefuse a slot that overlaps an existing booking; add a test\./);
  assert.equal(dbApi.getTask(reviewId)!.status, 'DONE', 'the decision settles the held review');
  assert.equal(mergesOf(reviewId).length, 0);
});

test('send back with a correction waiting: it gets the instructions and runs (Wrong: a second correction task)', async () => {
  const { codeId, reviewId } = await codeWithReview();
  await close(reviewId, REAL_BUG);
  const [waiting] = roundOf(codeId, 2);
  assert.ok(waiting);
  const r = await settleReviewAsGeneral(reviewId, { decision: 'send_back', reason: 'the overlap bug is real', instructions: 'Reject overlapping slots.', by: GENERAL });
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.codeId, waiting.id);
  assert.equal(roundOf(codeId, 2).length, 1);
  const task = dbApi.getTask(waiting.id)!;
  assert.equal(task.status, 'PENDING');
  assert.match(task.description ?? '', /## The General's instructions\nReject overlapping slots\./);
  assert.doesNotMatch(task.description ?? '', /The General checks the findings above/);
});

test('the checks gate does not hold the General\'s acceptance (Wrong: "passed without naming a check" blocks it again)', async () => {
  const { config, setConfig } = await import('./config/load.js');
  const cfg = config();
  setConfig({ ...cfg, host: { ...cfg.host, isolation: { ...cfg.host.isolation, windows: { ...cfg.host.isolation.windows, enabled: true } } } });
  try {
    const { reviewId } = await codeWithReview();
    await close(reviewId, 'verdict: pass\nlooks right');
    assert.equal(JSON.parse(dbApi.getTask(reviewId)!.blocked_reason_code ?? '{}').code, 'review_pass_without_checks');
    const r = await settleReviewAsGeneral(reviewId, { decision: 'accept', reason: 'I ran npm test myself: 26 passed', by: GENERAL });
    assert.ok(r.ok, JSON.stringify(r));
    assert.ok(r.mergeId);
    assert.equal(dbApi.getTask(reviewId)!.status, 'DONE');
  } finally {
    setConfig(cfg);
  }
});

test('an accepted review counts as routine for the General\'s integration (Wrong: the accept falls back to the person\'s card)', async () => {
  const { routineRefusal } = await import('./general-integrate-approval.js');
  const { codeId, reviewId } = await codeWithReview();
  const severe = 'verdict: changes_requested\nchecks: npm test -> fail\n\n{"findings": [{"severity": "high", "evidence": "overlap"}]}';
  await close(reviewId, severe);
  const r = await settleReviewAsGeneral(reviewId, { decision: 'accept', reason: 'the overlap cannot happen: slots are fixed hours', by: GENERAL });
  assert.ok(r.ok && r.mergeId, JSON.stringify(r));
  assert.equal(routineRefusal(dbApi.getTask(r.mergeId)!), null, 'the General\'s accept stands for checks and findings');
  // Without the accept the same review is refused as routine.
  dbApi.setTaskReviewDecision(reviewId, null);
  assert.match(routineRefusal(dbApi.getTask(r.mergeId)!) ?? '', /no check that passed|critical or high/);
  assert.ok(codeId);
});

test('the plan record keeps the General\'s decision and reason (Wrong: the decision leaves no trace)', async () => {
  const { codeId, reviewId } = await codeWithReview();
  await close(reviewId, REAL_BUG);
  await settleReviewAsGeneral(reviewId, { decision: 'accept', reason: 'no real user books overlapping slots here', by: GENERAL });
  const item = { id: 7, text: 'booking slots', stage: 'integrate', task_id: codeId, assignment: null } as unknown as PlanItemView;
  const record = planReportRecord([item]);
  assert.match(record, /Reviews the General decided/);
  assert.match(record, new RegExp(`\\| #7 \\| \`${reviewId}\` \\(round 1\\) \\| accepted by ${GENERAL} \\| no real user books overlapping slots here \\|`));
});

async function withApi<T>(fn: (base: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.header('X-Test-Anonymous')) { next(); return; }
    const mission = req.header('X-Test-Mission');
    req.auth = mission
      ? { kind: 'api-token', user: null, actorId: 'u-owner', isSuperadmin: true, missionId: mission, permissions: ['kanban:write'] } as unknown as typeof req.auth
      : { kind: 'daemon-token', user: null, isSuperadmin: true };
    next();
  });
  registerRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

test('route: anonymous 401, a worker\'s mission 403, a bad body 400, the General decides (Wrong: any caller overrules a review)', async () => {
  const { reviewId } = await codeWithReview();
  await close(reviewId, REAL_BUG);
  const worker = randomUUID();
  dbApi.createMission(worker, 'p.coder', 'a worker');
  const general = randomUUID();
  dbApi.createMission(general, GENERAL, 'the General');
  const post = (base: string, headers: Record<string, string>, body: unknown) => fetch(`${base}/api/tasks/${reviewId}/review-decision`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const good = { decision: 'accept', reason: 'no user can reach the overlap in this flow' };
  await withApi(async (base) => {
    assert.equal((await post(base, { 'X-Test-Anonymous': '1' }, good)).status, 401);
    const byWorker = await post(base, { 'X-Test-Mission': worker }, good);
    assert.equal(byWorker.status, 403, await byWorker.clone().text());
    assert.equal(dbApi.getTask(reviewId)!.review_decision ?? null, null, 'nothing recorded for a refused caller');
    assert.equal((await post(base, { 'X-Test-Mission': general }, { decision: 'merge', reason: 'x' })).status, 400);
    const ok = await post(base, { 'X-Test-Mission': general }, good);
    assert.equal(ok.status, 200, await ok.clone().text());
    const body = await ok.json() as { decision: string; mergeId: string | null };
    assert.equal(body.decision, 'accept');
    assert.ok(body.mergeId);
    assert.equal((JSON.parse(dbApi.getTask(reviewId)!.review_decision ?? '{}') as { by?: string }).by, GENERAL);
  });
});
