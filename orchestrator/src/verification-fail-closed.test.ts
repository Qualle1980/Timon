/**
 * Fail closed: a code task whose work cannot be reviewed never stays DONE unreviewed.
 *
 * Evidence (evaluation run 22.11.2026, `reports/05_TESTERGEBNISSE.md`): a code task closed by the
 * orchestrator with no commit was marked DONE, and the review chain went on with unchanged code.
 * The "no diff" exit of `handleCodeDone` used to return silently with the task DONE.
 *
 * Covered: a code task without a reviewable diff is BLOCKED with a reason, creates no review,
 * and keeps the comment the agent left. Not covered yet: the "no reviewer / no project" exit
 * needs a real git branch fixture (the diff check runs first), so it stays a documented gap.
 *
 * `npm test -- src/verification-fail-closed.test.ts`
 */
import '../tests/helpers/no-load-gate.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-verif-failclosed-test-'));
const { dbApi } = await import('./db.js');
const { runTaskChain } = await import('./task-chain.js');
const { headCommitTimeMs } = await import('./code-gate.js');
const { execFileSync } = await import('node:child_process');
const { writeFileSync } = await import('node:fs');

function mkCode(agent = 'p.coder'): string {
  const id = randomUUID();
  dbApi.createTask(id, 'code — fail-closed fixture', agent, { type: 'code', deps: [] });
  return id;
}

test('a code task with no reviewable diff goes BLOCKED and gets no review', async () => {
  const codeId = mkCode();
  dbApi.updateTaskStatus(codeId, 'DONE', { doneComment: 'agent says it is done' });
  await runTaskChain(codeId);

  const after = dbApi.getTask(codeId);
  assert.ok(after, 'task still exists');
  assert.equal(after.status, 'BLOCKED', 'unreviewable work must not stay DONE');
  assert.match(after.blocked_reason ?? '', /No review can run/);
  assert.equal(after.done_comment, 'agent says it is done', 'the agent comment is kept as written');

  const reviews = dbApi.listTasksByVerificationRoot(codeId).filter((t) => t.type === 'review');
  assert.equal(reviews.length, 0, 'no review may be created for work that was never reviewable');
});

test('a code task closed by the orchestrator (no agent work return) is never reviewed as done work', async () => {
  const codeId = mkCode();
  dbApi.updateTaskStatus(codeId, 'DONE', {
    doneComment: '[auto-closed by the orchestrator] The mission ended without the agent closing its task: no work return was reported.',
  });
  await runTaskChain(codeId);

  const after = dbApi.getTask(codeId);
  assert.equal(after?.status, 'BLOCKED', 'an auto-closed code task proves no change and must not pass the chain');
  assert.match(after?.blocked_reason ?? '', /no work return/);
  const reviews = dbApi.listTasksByVerificationRoot(codeId).filter((t) => t.type === 'review');
  assert.equal(reviews.length, 0, 'no review of an auto-closed code task');
});

test('headCommitTimeMs reads the newest commit of a task branch, and null when the branch is missing', () => {
  const repo = mkdtempSync(join(tmpdir(), 'timon-headcommit-test-'));
  const g = (args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
  g(['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  g(['add', 'a.txt']);
  g(['commit', '-q', '-m', 'one']);
  g(['checkout', '-q', '-b', 'timon/task/x']);
  writeFileSync(join(repo, 'a.txt'), 'two\n');
  g(['commit', '-q', '-am', 'two']);
  const ms = headCommitTimeMs(repo, 'timon/task/x');
  assert.equal(typeof ms, 'number');
  assert.ok((ms as number) > 1_600_000_000_000, 'a real commit time in milliseconds');
  assert.equal(headCommitTimeMs(repo, 'timon/task/missing'), null);
  assert.equal(headCommitTimeMs(null, 'timon/task/x'), null);
});
