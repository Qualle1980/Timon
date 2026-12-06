/**
 * Review lenses through the real chain (software factory, 04/12/2026): a code task asking for
 * the security lens gets two reviews of the same commit; the chain moves only once both have
 * answered, with one merge depending on both, or one repair round carrying every finding. The
 * merge sweep in between creates nothing.
 *
 * `npm test -- src/verification-lenses.test.ts`
 */
import '../tests/helpers/no-load-gate.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-lenses-test-'));
const { dbApi } = await import('./db.js');
await import('../tests/helpers/claude-provider.js');
const { runVerificationChain, reconcileMissingMerges } = await import('./verification-loop.js');

function gitRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), 'timon-lenses-repo-'));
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

/** A done code task that asked for the security lens, chained once. Returns its two reviews. */
async function twoLensRound(): Promise<{ codeId: string; code: string; security: string }> {
  const codeId = randomUUID();
  dbApi.createTask(codeId, 'code — part', 'p.coder', { type: 'code', project: 'demo', reviewRoles: ['security'] });
  dbApi.setTaskWorktree(codeId, gitRepo(), 'feat', 'main');
  dbApi.updateTaskStatus(codeId, 'DONE', { doneComment: 'work done' });
  await runVerificationChain(dbApi.getTask(codeId)!);
  const reviews = dbApi.listTasks().filter((t) => t.type === 'review' && t.parent_task_id === codeId);
  assert.equal(reviews.length, 2, 'one review per lens');
  const code = reviews.find((r) => (r.review_role ?? 'code') === 'code');
  const security = reviews.find((r) => r.review_role === 'security');
  assert.ok(code && security, 'a code lens and a security lens');
  assert.equal(code.reviewed_commit_sha, security.reviewed_commit_sha, 'both judge the same commit');
  return { codeId, code: code.id, security: security.id };
}

const mergesOf = (ids: string[]): string[] => dbApi.listTasks()
  .filter((t) => t.type === 'merge' && ids.some((id) => (JSON.parse(t.deps) as string[]).includes(id)))
  .map((t) => t.id);

async function close(id: string, comment: string): Promise<void> {
  dbApi.updateTaskStatus(id, 'DONE', { doneComment: comment });
  await runVerificationChain(dbApi.getTask(id)!);
}

test('a round of two lenses: one pass waits, the second pass makes exactly one merge on both', async () => {
  const { code, security } = await twoLensRound();
  await close(code, 'verdict: pass\nchecks: npm test -> pass');
  assert.deepEqual(mergesOf([code, security]), [], 'no merge while the security lens has not answered');
  await reconcileMissingMerges();
  assert.deepEqual(mergesOf([code, security]), [], 'the merge sweep does not jump the round either');

  await close(security, 'verdict: pass\nchecks: read the diff for secrets -> pass');
  const merges = mergesOf([code, security]);
  assert.equal(merges.length, 1, 'one merge for the round');
  assert.deepEqual([...(JSON.parse(dbApi.getTask(merges[0]!)!.deps) as string[])].sort(), [code, security].sort());
});

test('a round where one lens asks for changes: one repair round with that lens\'s findings', async () => {
  const { codeId, code, security } = await twoLensRound();
  await close(security, 'verdict: changes_requested\n{"suggested_fixes":"do not log the token"}');
  const root = dbApi.getTask(codeId)!.verification_root_id ?? codeId;
  const iterationsNow = (): number => dbApi.listTasksByVerificationRoot(root).filter((t) => t.type === 'code' && t.iteration === 2).length;
  assert.equal(iterationsNow(), 0, 'the round is still open');

  await close(code, 'verdict: pass\nchecks: npm test -> pass');
  assert.equal(iterationsNow(), 1, 'one repair round');
  const iteration = dbApi.listTasksByVerificationRoot(root).find((t) => t.type === 'code' && t.iteration === 2)!;
  assert.match(iteration.description ?? '', /### security\ndo not log the token/);
  assert.deepEqual(mergesOf([code, security]), [], 'no merge');
});

test('the correction round after a code-lens finding reviews code only, not the security lens that passed', async () => {
  const { codeId, code, security } = await twoLensRound();
  await close(security, 'verdict: pass\nchecks: read the diff for secrets -> pass');
  await close(code, 'verdict: changes_requested\n{"suggested_fixes":"handle the empty cart"}');
  const root = dbApi.getTask(codeId)!.verification_root_id ?? codeId;
  const iteration = dbApi.listTasksByVerificationRoot(root).find((t) => t.type === 'code' && t.iteration === 2)!;
  assert.ok(iteration, 'one repair round');
  const repo = dbApi.getTask(codeId)!.worktree_path!;
  execFileSync('git', ['-C', repo, 'commit', '-qam', 'fix', '--allow-empty'], {
    stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  });
  dbApi.updateTaskStatus(iteration.id, 'DONE', { doneComment: 'fixed' });
  await runVerificationChain(dbApi.getTask(iteration.id)!);
  const roles = dbApi.listTasks()
    .filter((t) => t.type === 'review' && t.parent_task_id === iteration.id)
    .map((t) => t.review_role ?? 'code');
  assert.deepEqual(roles, ['code'], 'one review: the security lens passed and is not run again');
});
