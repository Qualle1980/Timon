/**
 * A review's `pass` counts for the commit it judged (P01): the dispatcher
 * records the head of the reviewed code when the review starts, and a merge is
 * held, with a reason the interface can translate, as soon as that head moved,
 * cannot be read, or was never recorded.
 *
 * Real git repositories; fake host spawn (an idle node process), stand-in CLI,
 * throwaway TIMON_HOME.
 *
 * `npm test -- src/verification-review-sha.test.ts`
 */
import '../tests/helpers/no-load-gate.js';
import { after, afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.TIMON_HOME = realpathSync.native(mkdtempSync(join(tmpdir(), 'timon-review-sha-test-')));
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_MAX_PARALLEL = '8';
process.env.TIMON_DAY_MAX_PARALLEL = '8';
process.env.TIMON_BREAKER_ENABLED = '0';

const { db, dbApi } = await import('./db.js');
import type { TaskRow, TaskType } from './db.js';
const { mountOfficialProviders, stubCliBinaries } = await import('../tests/helpers/official-providers.js');
await stubCliBinaries('claude');
await mountOfficialProviders();
const { getHost } = await import('./host/index.js');
const { upsertAgent } = await import('./agent.js');
const { startDispatcher, resolveWorktree, worktreeDirective } = await import('./dispatcher.js');
const { mergeCloseRefusal } = await import('./code-gate.js');
const { runVerificationChain } = await import('./verification-loop.js');
const { writeRoles } = await import('./projects.js');
const { disposeWorktree } = await import('./worktree.js');
import type { WorktreeInfo } from './worktree.js';

const host = getHost();
const originalSpawn = host.spawn;
const originalSetTaskWorktree = dbApi.setTaskWorktree;
const children: ChildProcess[] = [];
const worktrees: WorktreeInfo[] = [];
host.spawn = ((name: string, ...rest: unknown[]) => {
  // `git worktree add` runs through execTree, hence host.spawn: git stays real, only agents are witnesses.
  if (name === 'git') return (originalSpawn as (...a: unknown[]) => ChildProcess).call(host, name, ...rest);
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child);
  return child;
}) as unknown as typeof host.spawn;

afterEach(async () => {
  dbApi.setTaskWorktree = originalSetTaskWorktree;
  db.prepare(`UPDATE tasks SET status = 'BLOCKED' WHERE status <> 'BLOCKED'`).run();
  const live = children.splice(0);
  await Promise.all(live.map((child) => new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
    child.once('close', () => resolve());
    child.kill();
  })));
  for (const wt of worktrees.splice(0)) await disposeWorktree(wt, true).catch(() => undefined);
});
after(() => { host.spawn = originalSpawn; });

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}

function commit(cwd: string, file: string): string {
  writeFileSync(join(cwd, file), `${randomUUID()}\n`);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', `add ${file}`);
  return git(cwd, 'rev-parse', 'HEAD');
}

/** A repository on `main`, with an agent working in it. */
function newRepo(): { repo: string; agent: string } {
  const repo = join(process.env.TIMON_HOME!, `repo-${randomUUID()}`);
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'a.txt');
  // The user's checkout stands elsewhere, as it usually does: `main` then moves by reference.
  git(repo, 'checkout', '-q', '-b', 'elsewhere');
  const agent = `sha-agent-${randomUUID().slice(0, 8)}`;
  upsertAgent({
    name: agent,
    system_prompt: 'witness, does nothing.',
    config: { backend: 'claude', cwd: repo, skills: [], mcp_servers: [], memory_scope: 'NONE' },
  });
  return { repo, agent };
}

function newTask(agent: string, type: TaskType, deps: string[] = []): string {
  const id = randomUUID();
  dbApi.createTask(id, `${type} ${id.slice(0, 8)}`, agent, {
    type, deps, baseBranch: 'main', backendOverride: 'claude', fallbackBackendOverride: 'none',
  });
  return id;
}

/** A DONE code task with one commit on its own branch. */
async function doneCode(agent: string): Promise<{ id: string; wt: WorktreeInfo; head: string }> {
  const id = newTask(agent, 'code');
  const wt = await resolveWorktree(dbApi.getTask(id)!);
  assert.ok(wt);
  worktrees.push(wt);
  const head = commit(wt.path, `work-${id.slice(0, 8)}.txt`);
  dbApi.updateTaskStatus(id, 'DONE', { doneComment: 'work done' });
  return { id, wt, head };
}

/** One dispatch pass, until `done`. */
async function onePass(done: () => boolean): Promise<void> {
  const stop = startDispatcher(3_600_000);
  try {
    for (let waited = 0; waited < 20_000 && !done(); waited += 20) await new Promise((r) => setTimeout(r, 20));
    assert.ok(done(), 'condition never reached');
    await new Promise((r) => setTimeout(r, 100));
  } finally {
    stop();
  }
}

const started = (id: string) => () => !!dbApi.getTask(id)?.mission_id;
const settled = (id: string) => () => !!dbApi.getTask(id)?.mission_id || dbApi.getTask(id)?.status === 'BLOCKED';
const pass = (id: string) => dbApi.updateTaskStatus(id, 'DONE', { doneComment: 'verdict: pass' });
/** Sends a review back to the queue, its former verdict still in the row, until it runs again. */
async function rerun(review: string): Promise<void> {
  const before = dbApi.getTask(review)?.mission_id;
  dbApi.setTaskStatusOnly(review, 'PENDING');
  await onePass(() => {
    const t = dbApi.getTask(review);
    return t?.status === 'IN_PROGRESS' && !!t.mission_id && t.mission_id !== before;
  });
}

function heldCode(id: string): string | null {
  const task = dbApi.getTask(id)!;
  assert.equal(task.status, 'BLOCKED', 'the task is held');
  assert.ok(task.blocked_reason, 'with a reason');
  return task.blocked_reason_code ? (JSON.parse(task.blocked_reason_code) as { code: string }).code : null;
}

/** Pre-wired pipeline: code (done) -> review (run and passed) -> merge (pending). */
async function approved(): Promise<{ repo: string; agent: string; code: Awaited<ReturnType<typeof doneCode>>; review: string; merge: string }> {
  const { repo, agent } = newRepo();
  const code = await doneCode(agent);
  const review = newTask(agent, 'review', [code.id]);
  const merge = newTask(agent, 'merge', [review]);
  await onePass(started(review));
  pass(review);
  return { repo, agent, code, review, merge };
}

/** The merge agent's work: the code branch merged, `main` moved by reference. */
async function integrate(merge: string, branch: string): Promise<string> {
  const wt = await resolveWorktree(dbApi.getTask(merge)!);
  assert.ok(wt);
  worktrees.push(wt);
  git(wt.path, 'merge', '-q', '--no-ff', '-m', 'merge: integrate the task branch into main', branch);
  const sha = git(wt.path, 'rev-parse', 'HEAD');
  git(wt.sourceRepo, 'update-ref', 'refs/heads/main', sha);
  return sha;
}

const closeRefusal = (merge: string, sha: string): string | null => mergeCloseRefusal(dbApi.getTask(merge)!, sha);

test('a review created beforehand records the head it starts on, and its merge starts and closes', async () => {
  const { code, review, merge } = await approved();
  assert.equal(dbApi.getTask(review)?.reviewed_commit_sha, code.head);
  await onePass(settled(merge));
  assert.equal(dbApi.getTask(merge)?.status, 'IN_PROGRESS', dbApi.getTask(merge)?.blocked_reason ?? '');
  const sha = await integrate(merge, code.wt.branch);
  assert.equal(closeRefusal(merge, sha), null);
});

test('a commit after the approval holds the merge, and a new review of the head frees it', async () => {
  const { code, review, merge } = await approved();
  const later = commit(code.wt.path, 'later.txt');
  await onePass(settled(merge));
  assert.equal(heldCode(merge), 'merge_held_stale_approval');
  assert.match(dbApi.getTask(merge)!.blocked_reason!, new RegExp(`${code.head.slice(0, 12)}[\\s\\S]*${later.slice(0, 12)}`));

  // The re-run drops the former verdict and records the new head.
  await rerun(review);
  assert.equal(dbApi.getTask(review)?.reviewed_commit_sha, later);
  assert.equal(dbApi.getTask(review)?.done_comment, null, 'a verdict belongs to one run');
  pass(review);
  dbApi.updateTaskStatus(merge, 'PENDING');
  await onePass(settled(merge));
  assert.equal(dbApi.getTask(merge)?.status, 'IN_PROGRESS', dbApi.getTask(merge)?.blocked_reason ?? '');
});

test('a change made between the gate check and the start of the merge holds it', async () => {
  const { code, merge } = await approved();
  // The merge's worktree is created after the gate was read and before the claim.
  dbApi.setTaskWorktree = (id, path, branch, base) => {
    originalSetTaskWorktree(id, path, branch, base);
    if (id === merge) commit(code.wt.path, 'sneaked-in.txt');
  };
  await onePass(settled(merge));
  assert.equal(heldCode(merge), 'merge_held_stale_approval');
});

test('a branch whose head cannot be read holds the merge', async () => {
  const { repo, code, merge } = await approved();
  git(repo, 'update-ref', '-d', `refs/heads/${code.wt.branch}`);
  await onePass(settled(merge));
  assert.equal(heldCode(merge), 'merge_held_code_unreadable');
});

test('a review from before this field holds the merge and says to run it again', async () => {
  const { review, merge } = await approved();
  dbApi.setTaskReviewedCommit(review, null);
  await onePass(settled(merge));
  assert.equal(heldCode(merge), 'merge_held_unbound_review');
  assert.match(dbApi.getTask(merge)!.blocked_reason!, /[Rr]un the review again/);
});

test('a review that starts on an unreadable branch overwrites the commit of its former run', async () => {
  const { repo, code, review } = await approved();
  git(repo, 'update-ref', '-d', `refs/heads/${code.wt.branch}`);
  await rerun(review);
  assert.equal(dbApi.getTask(review)?.reviewed_commit_sha, null);
});

test('the code dependency is the one judged, whatever its place in the deps', async () => {
  const { agent } = newRepo();
  const earlier = newTask(agent, 'merge');
  const wt = await resolveWorktree(dbApi.getTask(earlier)!);
  assert.ok(wt);
  worktrees.push(wt);
  db.prepare(`UPDATE tasks SET status = 'DONE' WHERE id = ?`).run(earlier);
  const code = await doneCode(agent);
  const review = newTask(agent, 'review', [earlier, code.id]);
  await onePass(started(review));
  assert.equal(dbApi.getTask(review)?.reviewed_commit_sha, code.head);
  assert.equal(dbApi.getTask(review)?.branch_name, code.wt.branch, 'it runs where that code is');
});

test('a review of several code tasks approves every branch: a change in the second one holds', async () => {
  const { agent } = newRepo();
  const first = await doneCode(agent);
  const second = await doneCode(agent);
  const review = newTask(agent, 'review', [first.id, second.id]);
  const merge = newTask(agent, 'merge', [review]);
  await onePass(started(review));
  pass(review);
  commit(second.wt.path, 'later.txt');
  await onePass(settled(merge));
  assert.equal(heldCode(merge), 'merge_held_stale_approval');
  git(second.wt.path, 'update-ref', `refs/heads/${second.wt.branch}`, second.head);
  dbApi.updateTaskStatus(merge, 'PENDING');
  await onePass(settled(merge));
  assert.equal(dbApi.getTask(merge)?.status, 'IN_PROGRESS', dbApi.getTask(merge)?.blocked_reason ?? '');
});

test('a project outside git has no commit to bind: its merge is not checked', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'timon-review-nogit-'));
  const agent = `sha-nogit-${randomUUID().slice(0, 8)}`;
  upsertAgent({ name: agent, system_prompt: 'W.', config: { backend: 'claude', cwd, skills: [], mcp_servers: [], memory_scope: 'NONE' } });
  const code = newTask(agent, 'code');
  dbApi.updateTaskStatus(code, 'DONE', { doneComment: 'done' });
  const review = newTask(agent, 'review', [code]);
  pass(review);
  const merge = newTask(agent, 'merge', [review]);
  assert.equal(mergeCloseRefusal(dbApi.getTask(merge)!, null), null);
});

test('a review with no code branch in a git project holds the merge with its own reason', async () => {
  const { agent } = newRepo();
  const review = newTask(agent, 'review');
  pass(review);
  const merge = newTask(agent, 'merge', [review]);
  await onePass(settled(merge));
  assert.equal(heldCode(merge), 'merge_held_no_branch');
});

// -- The close of the merge --

test('a commit merged on top of the approved one is refused at the close', async () => {
  const { code, merge } = await approved();
  await onePass(settled(merge));
  commit(code.wt.path, 'unreviewed.txt');
  const sha = await integrate(merge, code.wt.branch);
  assert.match(closeRefusal(merge, sha) ?? '', /stale approval/);
});

test('a branch rewritten during the merge is refused with the way out, and passes once reviewed again', async () => {
  const { repo, code, review, merge } = await approved();
  await onePass(settled(merge));
  const before = git(repo, 'rev-parse', 'main');
  const other = git(repo, 'commit-tree', `${before}^{tree}`, '-p', before, '-m', 'another task');
  git(repo, 'update-ref', 'refs/heads/main', other);
  git(code.wt.path, 'rebase', '-q', 'main');
  const sha = await integrate(merge, code.wt.branch);
  assert.match(closeRefusal(merge, sha) ?? '', /stale approval[\s\S]*run the review again/i);
  await rerun(review);
  assert.match(closeRefusal(merge, sha) ?? '', /not approved/i, 'no close while the review runs again');
  pass(review);
  assert.equal(closeRefusal(merge, sha), null);
});

test('a source branch deleted during the merge is refused, and accepted once restored', async () => {
  const { repo, code, merge } = await approved();
  await onePass(settled(merge));
  const sha = await integrate(merge, code.wt.branch);
  git(repo, 'update-ref', '-d', `refs/heads/${code.wt.branch}`);
  assert.match(closeRefusal(merge, sha) ?? '', /cannot be read/);
  git(repo, 'update-ref', `refs/heads/${code.wt.branch}`, code.head);
  assert.equal(closeRefusal(merge, sha), null);
});

test('the merge brief names the approved commit', async () => {
  const { code, merge } = await approved();
  const wt = await resolveWorktree(dbApi.getTask(merge)!);
  assert.ok(wt);
  worktrees.push(wt);
  assert.match(worktreeDirective(dbApi.getTask(merge)!, wt), new RegExp(`Approved commit[\\s\\S]*${code.head}`));
});

// -- Correction iterations --

const PROJECT = 'shaloop';

/** Iteration 1 refused by a review, and its iteration 2 on the same worktree. */
async function refused(): Promise<{ repo: string; code: Awaited<ReturnType<typeof doneCode>>; review: string; second: () => TaskRow }> {
  const { repo, agent } = newRepo();
  writeRoles(PROJECT, { review: { agent, backend: 'claude', model: 'sonnet' } });
  const code = await doneCode(agent);
  db.prepare('UPDATE tasks SET project = ? WHERE id = ?').run(PROJECT, code.id);
  await runVerificationChain(dbApi.getTask(code.id)!);
  const review = dbApi.listTasksByVerificationRoot(code.id).find((t) => t.type === 'review');
  assert.ok(review);
  assert.equal(review.reviewed_commit_sha, code.head);
  dbApi.updateTaskStatus(review.id, 'DONE', { doneComment: 'verdict: changes_requested' });
  await runVerificationChain(dbApi.getTask(review.id)!);
  const second = (): TaskRow => dbApi.listTasksByVerificationRoot(code.id).find((t) => t.type === 'code' && t.iteration === 2)!;
  assert.ok(second());
  return { repo, code, review: review.id, second };
}

const reviewsOf = (rootId: string, iteration: number): TaskRow[] =>
  dbApi.listTasksByVerificationRoot(rootId).filter((t) => t.type === 'review' && t.iteration === iteration);

async function closeSecond(task: TaskRow): Promise<void> {
  dbApi.updateTaskStatus(task.id, 'DONE', { doneComment: 'corrected' });
  await runVerificationChain(dbApi.getTask(task.id)!);
}

test('a correction committed in the same second as its predecessor is reviewed', async () => {
  const { code, second } = await refused();
  const head = commit(code.wt.path, 'fix.txt');
  // Another write to the predecessor after the fix: its `updated_at` says nothing about the code.
  db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(Date.now() + 5_000, code.id);
  await closeSecond(second());
  assert.notEqual(second().status, 'BLOCKED', second().blocked_reason ?? '');
  const [review] = reviewsOf(code.id, 2);
  assert.equal(review?.reviewed_commit_sha, head);
});

test('a correction without a commit is blocked, also when the predecessor row is older than the head', async () => {
  const { code, second } = await refused();
  db.prepare('UPDATE tasks SET updated_at = 1 WHERE id = ?').run(code.id);
  await closeSecond(second());
  assert.equal(heldCode(second().id), 'verification_correction_unchanged');
  assert.equal(reviewsOf(code.id, 2).length, 0);
});

test('the base brought into the branch is not a correction', async () => {
  const { repo, code, second } = await refused();
  const before = git(repo, 'rev-parse', 'main');
  git(repo, 'update-ref', 'refs/heads/main', git(repo, 'commit-tree', `${before}^{tree}`, '-p', before, '-m', 'another task'));
  git(code.wt.path, 'merge', '-q', '--no-edit', 'main');
  await closeSecond(second());
  assert.equal(heldCode(second().id), 'verification_correction_unchanged');
});

test('a correction amending the refused commit is reviewed', async () => {
  const { code, second } = await refused();
  writeFileSync(join(code.wt.path, 'amended.txt'), 'x\n');
  git(code.wt.path, 'add', 'amended.txt');
  git(code.wt.path, 'commit', '-q', '--amend', '--no-edit');
  await closeSecond(second());
  assert.notEqual(second().status, 'BLOCKED', second().blocked_reason ?? '');
  assert.equal(reviewsOf(code.id, 2).length, 1);
});

test('a correction amending the merge from a base refresh is reviewed', async () => {
  const { repo, code, second } = await refused();
  const before = git(repo, 'rev-parse', 'main');
  git(repo, 'update-ref', 'refs/heads/main', git(repo, 'commit-tree', `${before}^{tree}`, '-p', before, '-m', 'another task'));
  // Dispatcher refresh at the start of iter:2: tip becomes a merge commit.
  await resolveWorktree(second());
  writeFileSync(join(code.wt.path, 'amended.txt'), 'x\n');
  git(code.wt.path, 'add', 'amended.txt');
  git(code.wt.path, 'commit', '-q', '--amend', '--no-edit');
  await closeSecond(second());
  assert.notEqual(second().status, 'BLOCKED', second().blocked_reason ?? '');
  assert.equal(reviewsOf(code.id, 2).length, 1);
});

test('a base refresh alone is still not a correction once spawn recorded the tip', async () => {
  const { repo, code, second } = await refused();
  const before = git(repo, 'rev-parse', 'main');
  git(repo, 'update-ref', 'refs/heads/main', git(repo, 'commit-tree', `${before}^{tree}`, '-p', before, '-m', 'another task'));
  await resolveWorktree(second());
  await closeSecond(second());
  assert.equal(heldCode(second().id), 'verification_correction_unchanged');
});

test('a correction committed before its mission was interrupted still counts once re-dispatched', async () => {
  const { code, second } = await refused();
  await resolveWorktree(second());
  commit(code.wt.path, 'fix.txt');
  // The daemon stops, the task is dispatched again: the recorded tip is now the fix itself.
  await resolveWorktree(second());
  await closeSecond(second());
  assert.notEqual(second().status, 'BLOCKED', second().blocked_reason ?? '');
  assert.equal(reviewsOf(code.id, 2).length, 1);
});

test('a merge amended before its mission was interrupted still counts once re-dispatched', async () => {
  const { repo, code, second } = await refused();
  const before = git(repo, 'rev-parse', 'main');
  git(repo, 'update-ref', 'refs/heads/main', git(repo, 'commit-tree', `${before}^{tree}`, '-p', before, '-m', 'another task'));
  await resolveWorktree(second());
  writeFileSync(join(code.wt.path, 'amended.txt'), 'x\n');
  git(code.wt.path, 'add', 'amended.txt');
  git(code.wt.path, 'commit', '-q', '--amend', '--no-edit');
  await resolveWorktree(second());
  await closeSecond(second());
  assert.notEqual(second().status, 'BLOCKED', second().blocked_reason ?? '');
  assert.equal(reviewsOf(code.id, 2).length, 1);
});

test('a merge commit made after spawn counts as a correction', async () => {
  const { repo, code, second } = await refused();
  await resolveWorktree(second());
  const before = git(repo, 'rev-parse', 'main');
  git(repo, 'update-ref', 'refs/heads/main', git(repo, 'commit-tree', `${before}^{tree}`, '-p', before, '-m', 'later on main'));
  git(code.wt.path, 'merge', '-q', '--no-edit', 'main');
  await closeSecond(second());
  assert.notEqual(second().status, 'BLOCKED', second().blocked_reason ?? '');
  assert.equal(reviewsOf(code.id, 2).length, 1);
});

test('after rebase and delete, recreating at the landed tip and re-reviewing closes', async () => {
  const { repo, code, review, merge } = await approved();
  await onePass(settled(merge));
  const before = git(repo, 'rev-parse', 'main');
  const other = git(repo, 'commit-tree', `${before}^{tree}`, '-p', before, '-m', 'another task');
  git(repo, 'update-ref', 'refs/heads/main', other);
  git(code.wt.path, 'rebase', '-q', 'main');
  const landed = git(code.wt.path, 'rev-parse', 'HEAD');
  const sha = await integrate(merge, code.wt.branch);
  git(repo, 'update-ref', '-d', `refs/heads/${code.wt.branch}`);
  const held = closeRefusal(merge, sha) ?? '';
  assert.match(held, /cannot be read/);
  assert.match(held, /landed|mark-merged|mark the merge as merged/i);
  // Restoring the approved tip must still refuse: that tip never entered the base
  // (ancestry) and is not the approved head of a rewritten branch (stale).
  git(repo, 'update-ref', `refs/heads/${code.wt.branch}`, code.head);
  assert.notEqual(closeRefusal(merge, sha), null, 'restoring the pre-rebase tip still refuses');
  // The recovery that works: recreate at the landed tip, re-run the review.
  git(repo, 'update-ref', `refs/heads/${code.wt.branch}`, landed);
  await rerun(review);
  pass(review);
  assert.equal(closeRefusal(merge, sha), null);
});

test('the review brief names the commit the run binds', async () => {
  const { code, review } = await approved();
  const wt = await resolveWorktree(dbApi.getTask(review)!);
  assert.ok(wt);
  worktrees.push(wt);
  const binding = dbApi.getTask(review)?.reviewed_commit_sha;
  assert.equal(binding, code.head);
  // Same argument the dispatcher passes after reviewBinding at spawn.
  assert.match(
    worktreeDirective(dbApi.getTask(review)!, wt, null, binding),
    new RegExp(`Judged commit[\\s\\S]*${code.head}`),
  );
});

test('bindReviewRun reports whether it changed the row', () => {
  const id = newTask('bind-agent', 'review');
  const claim = randomUUID();
  const sha = 'a'.repeat(40);
  assert.equal(dbApi.bindReviewRun(id, claim, sha, null), false, 'no claim yet');
  dbApi.claimTaskForSpawn(id, claim);
  assert.equal(dbApi.bindReviewRun(id, claim, sha, null), true);
  assert.equal(dbApi.getTask(id)?.reviewed_commit_sha, sha);
  assert.equal(dbApi.bindReviewRun(id, randomUUID(), 'b'.repeat(40), null), false, 'wrong claim');
  assert.equal(dbApi.getTask(id)?.reviewed_commit_sha, sha, 'former binding stands');
});
