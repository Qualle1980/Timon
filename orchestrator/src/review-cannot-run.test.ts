/**
 * "I could not review" is not "the code is bad" (cycle test 3c, 04/12/2026): a reviewer whose
 * slot lacked the commit asked for changes, which started an empty repair round, a blocked task
 * and an urgent alert to the person. Proven here: the parser knows `cannot_review`, `checks:`
 * lines and severities; the chain holds such a review without a repair iteration.
 *
 * `npm test -- src/review-cannot-run.test.ts`
 */
import '../tests/helpers/no-load-gate.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-review-cannot-run-test-'));
const { dbApi } = await import('./db.js');
const { runTaskChain } = await import('./task-chain.js');
const { parseReviewVerdict, parseChecks, reviewRanChecks, hasSevereFinding } = await import('./review-verdict.js');

function mkChain(comment: string): { rootId: string; reviewId: string } {
  const rootId = randomUUID();
  dbApi.createTask(rootId, 'code — part', 'p.coder', { type: 'code' });
  dbApi.updateTaskStatus(rootId, 'DONE', { doneComment: 'code done' });
  const reviewId = randomUUID();
  dbApi.createTask(reviewId, 'review — part', 'p.reviewer', { type: 'review', deps: [rootId] });
  dbApi.setTaskVerificationMeta(reviewId, 1, rootId);
  dbApi.updateTaskStatus(reviewId, 'DONE', { doneComment: comment });
  return { rootId, reviewId };
}

test('the parser reads cannot_review in its spellings', () => {
  assert.equal(parseReviewVerdict('verdict: cannot_review\nthe commit 4d6df9e is not in this checkout').verdict, 'cannot_review');
  assert.equal(parseReviewVerdict('verdict: could not review').verdict, 'cannot_review');
  assert.equal(parseReviewVerdict('{"verdict":"not_reviewable"}').verdict, 'cannot_review');
});

test('checks lines: three arrows, not run, and what counts as ran', () => {
  const comment = [
    'verdict: pass',
    'checks: npm test -> pass',
    'checks: node -e export check → passed',
    'check: read the diff => not run',
  ].join('\n');
  assert.deepEqual(parseChecks(comment).map((c) => c.result), ['pass', 'pass', 'not-run']);
  assert.equal(reviewRanChecks(comment), true);
  assert.equal(reviewRanChecks('verdict: pass\nchecks: npm test -> not-run'), false, 'nothing ran');
  assert.equal(reviewRanChecks('verdict: pass\nchecks: a -> pass\nchecks: b -> fail'), false, 'a failed check is no pass');
  assert.equal(reviewRanChecks('verdict: pass\nall good'), false, 'no checks line');
});

test('a pass that names a high finding is a request for changes', () => {
  const comment = 'verdict: pass\n{"findings":[{"severity":"high","file":"a.js","evidence":"x","fix":"y"}]}';
  assert.equal(hasSevereFinding(comment), true);
  assert.equal(parseReviewVerdict(comment).verdict, 'changes_requested');
  // As reviews write it: in a ```json block, with text after it (wrong: the fence hid the finding).
  const fenced = 'verdict: pass\nchecks: npm test -> pass\n\n```json\n{"findings":[{"severity":"critical","evidence":"x"}]}\n```\nDone.';
  assert.equal(hasSevereFinding(fenced), true);
  assert.equal(parseReviewVerdict(fenced).verdict, 'changes_requested');
  const low = 'verdict: pass\n{"findings":[{"severity":"low","evidence":"style"}]}';
  assert.equal(parseReviewVerdict(low).verdict, 'pass');
});

test('a review that could not run is held, with no repair iteration', async () => {
  const { rootId, reviewId } = mkChain('verdict: cannot_review\nthe bound commit is not in my checkout');
  await runTaskChain(reviewId);
  const review = dbApi.getTask(reviewId)!;
  assert.equal(review.status, 'BLOCKED', 'the review is held for the pilot');
  assert.match(review.blocked_reason ?? '', /could not run \(its environment, not the code\)/);
  assert.equal(JSON.parse(review.blocked_reason_code ?? '{}').code, 'review_could_not_run');
  const iterations = dbApi.listTasksByVerificationRoot(rootId).filter((t) => t.type === 'code' && t.iteration === 2);
  assert.equal(iterations.length, 0, 'no repair round for an environment problem');
  assert.equal(dbApi.getTask(rootId)!.status, 'DONE', 'the code task stays done');
});

test('with the General integrating, a pass without a check that ran is held', async () => {
  const { config, setConfig } = await import('./config/load.js');
  const { upsertAgent } = await import('./agent.js');
  const { setMainAgentName } = await import('./main-agent.js');
  const cfg = config();
  setConfig({ ...cfg, host: { ...cfg.host, isolation: { ...cfg.host.isolation, windows: { ...cfg.host.isolation.windows, enabled: true } } } });
  upsertAgent({ name: 'cannot-run-general', system_prompt: 'the General', config: { backend: 'claude', model: 'opus', role: 'orchestrator', skills: [], mcp_servers: [], memory_scope: 'NONE' } });
  setMainAgentName('cannot-run-general');
  try {
    const { reviewId } = mkChain('verdict: pass\nlooks fine to me');
    await runTaskChain(reviewId);
    const review = dbApi.getTask(reviewId)!;
    assert.equal(review.status, 'BLOCKED');
    assert.equal(JSON.parse(review.blocked_reason_code ?? '{}').code, 'review_pass_without_checks');

    const ran = mkChain('verdict: pass\nchecks: npm test -> pass');
    await runTaskChain(ran.reviewId);
    assert.notEqual(
      JSON.parse(dbApi.getTask(ran.reviewId)!.blocked_reason_code ?? '{}').code,
      'review_pass_without_checks',
      'a pass naming a check that ran goes on',
    );
  } finally {
    setConfig(cfg);
  }
});
