/**
 * One review per code task, one merge per review (cycle test 3c, 04/12/2026): the close
 * event and the reconcile sweep each extended the same chain, both checked "is there a
 * review?" before an await and created one after, so one code task got two reviews 99 ms
 * apart, with opposite verdicts. Two lines of defence are proven here: one writer per
 * chain in the process, and a unique index in the database.
 *
 * `npm test -- src/verification-single-flight.test.ts`
 */
import '../tests/helpers/no-load-gate.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-single-flight-test-'));
const { dbApi } = await import('./db.js');
await import('../tests/helpers/claude-provider.js');
const { runVerificationChain, reconcileMissingReviews, reconcileMissingMerges } = await import('./verification-loop.js');

/** A real repository on branch `feat`, one commit ahead of `main`: a review needs a diff. */
function gitRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'timon-single-flight-repo-'));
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

function doneCode(): string {
  const id = randomUUID();
  dbApi.createTask(id, 'code — part', 'p.coder', { type: 'code', project: 'demo' });
  dbApi.setTaskWorktree(id, gitRepo(), 'feat', 'main');
  dbApi.updateTaskStatus(id, 'DONE', { doneComment: 'work done' });
  return id;
}

function childrenOf(taskId: string, type: 'review' | 'merge'): string[] {
  return dbApi.listTasks()
    .filter((t) => t.type === type && (JSON.parse(t.deps) as string[]).includes(taskId))
    .map((t) => t.id);
}

test('the close event and the reconcile sweep together create one review', async () => {
  const codeId = doneCode();
  await Promise.all([runVerificationChain(dbApi.getTask(codeId)!), reconcileMissingReviews()]);
  assert.equal(childrenOf(codeId, 'review').length, 1, 'one code task, one review');
});

test('a passed review and the merge sweep together create one merge', async () => {
  const codeId = doneCode();
  await runVerificationChain(dbApi.getTask(codeId)!);
  const [reviewId] = childrenOf(codeId, 'review');
  assert.ok(reviewId, 'the review exists');
  dbApi.updateTaskStatus(reviewId, 'DONE', { doneComment: 'verdict: pass' });
  await Promise.all([runVerificationChain(dbApi.getTask(reviewId)!), reconcileMissingMerges()]);
  assert.equal(childrenOf(reviewId, 'merge').length, 1, 'one review, one merge');
});

test('the database refuses a second review of the same code task, and keeps nothing of it', () => {
  const parent = randomUUID();
  dbApi.createTask(parent, 'code', 'a.coder', { type: 'code' });
  dbApi.createTask(randomUUID(), 'review 1', 'a.reviewer', { type: 'review', parentTaskId: parent });
  assert.throws(
    () => dbApi.createTask(randomUUID(), 'review 2', 'a.reviewer', { type: 'review', parentTaskId: parent }),
    /UNIQUE constraint failed/,
  );
  assert.equal(dbApi.listTasks().filter((t) => t.parent_task_id === parent).length, 1, 'the refused row is rolled back');
});
