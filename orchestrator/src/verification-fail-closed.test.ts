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
const { db, dbApi } = await import('./db.js');
const { runTaskChain } = await import('./task-chain.js');
const { watchMissionComplete } = await import('./dispatcher.js');
const { upsertAgent } = await import('./agent.js');
const { bus } = await import('./bus.js');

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
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'p.coder', 'code');
  dbApi.assignTaskMission(codeId, missionId);
  const stop = watchMissionComplete();
  try { bus.publish({ kind: 'mission_complete', missionId, status: 'completed', exitCode: 0 }); } finally { stop(); }
  assert.equal(dbApi.getTask(codeId)?.auto_closed, 1, 'recorded as a field');
  // The text decides nothing: a reworded comment changes no verdict.
  db.prepare(`UPDATE tasks SET done_comment = 'reworded' WHERE id = ?`).run(codeId);
  await runTaskChain(codeId);

  const after = dbApi.getTask(codeId);
  assert.equal(after?.status, 'BLOCKED', 'an auto-closed code task proves no change and must not pass the chain');
  assert.match(after?.blocked_reason ?? '', /no work return/);
  const reviews = dbApi.listTasksByVerificationRoot(codeId).filter((t) => t.type === 'review');
  assert.equal(reviews.length, 0, 'no review of an auto-closed code task');
});

test('an agent quoting the automatic sentence is not read as an automatic close', async () => {
  const codeId = mkCode();
  dbApi.updateTaskStatus(codeId, 'DONE', { doneComment: '[auto-closed by the orchestrator] quoted by the agent' });
  assert.equal(dbApi.getTask(codeId)?.auto_closed, 0);
  await runTaskChain(codeId);
  assert.match(dbApi.getTask(codeId)?.blocked_reason_code ?? '', /code_no_reviewable_diff/);
});

test('closing the task again, by hand, drops the mark', () => {
  const codeId = mkCode();
  dbApi.setTaskStatusOnly(codeId, 'DONE', 'sentence', true);
  assert.equal(dbApi.getTask(codeId)?.auto_closed, 1);
  dbApi.updateTaskStatus(codeId, 'BLOCKED', { blockedReason: 'x' });
  dbApi.updateTaskStatus(codeId, 'DONE');
  assert.equal(dbApi.getTask(codeId)?.auto_closed, 0);
});

test('a task marked merged stays DONE, automatic close or not', async () => {
  const codeId = mkCode();
  dbApi.setTaskMergedSha(codeId, 'a'.repeat(40));
  dbApi.setTaskStatusOnly(codeId, 'DONE', 'sentence', true);
  await runTaskChain(codeId);
  assert.equal(dbApi.getTask(codeId)?.status, 'DONE');
});

test('a code-only pipeline is never blocked here', async () => {
  for (const pipeline of ['code-self', 'code-group'] as const) {
    const codeId = randomUUID();
    dbApi.createTask(codeId, 'code only', 'p.coder', { type: 'code', deps: [], pipeline });
    dbApi.setTaskMergedSha(codeId, 'b'.repeat(40));
    dbApi.setTaskStatusOnly(codeId, 'DONE', 'sentence', true);
    await runTaskChain(codeId);
    assert.equal(dbApi.getTask(codeId)?.status, 'DONE', pipeline);
  }
});

test('a project outside git has no branch to review: its code task stays DONE', async () => {
  const agent = 'nogit.coder';
  upsertAgent({ name: agent, system_prompt: 'W.', config: { backend: 'claude', cwd: mkdtempSync(join(tmpdir(), 'timon-nogit-')), skills: [], mcp_servers: [] } });
  const codeId = mkCode(agent);
  dbApi.updateTaskStatus(codeId, 'DONE', { doneComment: 'done' });
  await runTaskChain(codeId);
  assert.equal(dbApi.getTask(codeId)?.status, 'DONE');
});

test('recording a reviewed commit is no activity of the task: updated_at stands', () => {
  const id = randomUUID();
  dbApi.createTask(id, 'review', 'p.reviewer', { type: 'review', deps: [] });
  db.prepare('UPDATE tasks SET updated_at = 5 WHERE id = ?').run(id);
  dbApi.setTaskReviewedCommit(id, 'c'.repeat(40));
  assert.equal(dbApi.getTask(id)?.updated_at, 5);
});

test('a close taken back is not documented', async () => {
  upsertAgent({ name: 'TIMON.librarian', system_prompt: 'W.', config: { backend: 'claude', cwd: tmpdir(), skills: [], mcp_servers: [] } });
  const codeId = mkCode();
  dbApi.updateTaskStatus(codeId, 'DONE', { doneComment: 'done' });
  await runTaskChain(codeId);
  assert.equal(dbApi.getTask(codeId)?.status, 'BLOCKED');
  assert.equal(dbApi.listTasks().filter((t) => t.type === 'doc' && t.deps.includes(codeId)).length, 0);
});

test('a second DONE after fail-closed restarts the chain once, without a twin', async () => {
  const { CHAIN_NEVER, CHAIN_DONE } = await import('./db.js');
  const { execFileSync } = await import('node:child_process');
  const { mkdirSync, writeFileSync, realpathSync } = await import('node:fs');
  const { writeRoles } = await import('./projects.js');
  const { resolveWorktree } = await import('./dispatcher.js');
  const { disposeWorktree } = await import('./worktree.js');

  const repo = realpathSync.native(mkdtempSync(join(tmpdir(), 'timon-second-done-')));
  const gitAt = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], {
      cwd, encoding: 'utf8', stdio: 'pipe',
    }).trim();
  mkdirSync(repo, { recursive: true });
  gitAt(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  gitAt(repo, 'add', 'a.txt');
  gitAt(repo, 'commit', '-q', '-m', 'init');
  gitAt(repo, 'checkout', '-q', '-b', 'elsewhere');

  const agent = 'second-done.coder';
  const project = 'second-done';
  upsertAgent({
    name: agent,
    system_prompt: 'W.',
    config: { backend: 'claude', cwd: repo, skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });
  writeRoles(project, { review: { agent, backend: 'claude', model: 'sonnet' } });

  const codeId = randomUUID();
  dbApi.createTask(codeId, 'code second DONE', agent, {
    type: 'code', deps: [], project, baseBranch: 'main', backendOverride: 'claude', fallbackBackendOverride: 'none',
  });
  const wt = await resolveWorktree(dbApi.getTask(codeId)!);
  assert.ok(wt);
  writeFileSync(join(wt.path, 'work.txt'), `${randomUUID()}\n`);
  gitAt(wt.path, 'add', 'work.txt');
  gitAt(wt.path, 'commit', '-q', '-m', 'work');

  // Automatic close: no work return. The recovery text says set DONE again.
  dbApi.setTaskStatusOnly(codeId, 'DONE', 'sentence', true);
  await runTaskChain(codeId);
  const blocked = dbApi.getTask(codeId)!;
  assert.equal(blocked.status, 'BLOCKED');
  assert.match(blocked.blocked_reason_code ?? '', /code_no_work_return/);
  assert.equal(blocked.chain_ran, CHAIN_NEVER, 'fail-closed must leave the chain restartable');

  // Closed the same way again and again: the recovery must not run out.
  for (let i = 0; i < 4; i++) {
    db.prepare('UPDATE tasks SET done_comment = NULL WHERE id = ?').run(codeId);
    dbApi.setTaskStatusOnly(codeId, 'DONE', 'sentence', true);
    await runTaskChain(codeId);
    assert.equal(dbApi.getTask(codeId)?.status, 'BLOCKED', `close ${i + 2}`);
  }

  dbApi.updateTaskStatus(codeId, 'DONE', { doneComment: 'reviewed as it is' });
  await runTaskChain(codeId);
  assert.equal(dbApi.getTask(codeId)?.status, 'DONE');
  assert.equal(dbApi.getTask(codeId)?.chain_ran, CHAIN_DONE);
  const reviews = () => dbApi.listTasksByVerificationRoot(codeId).filter((t) => t.type === 'review');
  assert.equal(reviews().length, 1, 'second DONE starts the review');

  dbApi.updateTaskStatus(codeId, 'DONE', { doneComment: 'again' });
  await runTaskChain(codeId);
  assert.equal(reviews().length, 1, 'a further DONE creates no twin review');

  await disposeWorktree(wt, true).catch(() => undefined);
});
