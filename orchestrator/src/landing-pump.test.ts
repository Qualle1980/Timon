/**
 * P16d-5 Teil B: the landing pump and the slot hook, with real git in
 * mkdtemp. Each test names the wrong variant it catches.
 *
 * `node --test --import tsx src/landing-pump.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-landing-pump-test-'));
process.env.TIMON_HOME = join(ROOT, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });
const EMPTY_GLOBAL = join(ROOT, 'empty.gitconfig');
writeFileSync(EMPTY_GLOBAL, '');
process.env.GIT_CONFIG_GLOBAL = EMPTY_GLOBAL;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const { dbApi } = await import('./db.js');
const { config, setConfig } = await import('./config/load.js');
const { landingOf, moveLanding, openLanding, submitResult } = await import('./task-landings.js');
const { pumpLandings, setLandingPumpDepsForTest, RESULT_BUNDLE_MAX_BYTES, RESULT_BUNDLE_REF } = await import('./landing-pump.js');
const { carriedRefAfterClone, daemonGitIdentity, fencedDirective, fencedSlotChoice, fencedSlotLaunch, missionWorkFolder, prepareFencedStart, primeDaemonGitIdentity, projectBaseOf, resetDaemonGitIdentityForTest, resultBundlePath, winfenceGitDir } = await import('./fenced-landing.js');
const { slotGitConfig } = await import('./host/windows-slot-files.js');
const { importResultBundle } = await import('./host/windows-bundle.js');
const { WORKTREES_ROOT } = await import('./worktree.js');

function fence(on: boolean): void {
  const cfg = config();
  setConfig({ ...cfg, host: { ...cfg.host, isolation: { ...cfg.host.isolation, windows: { ...cfg.host.isolation.windows, enabled: on } } } });
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(repo: string, file: string, content: string): string {
  writeFileSync(join(repo, file), content);
  git(repo, 'add', file);
  git(repo, 'commit', '-q', '-m', file);
  return git(repo, 'rev-parse', 'HEAD');
}

let n = 0;
/** The user's repository (main at A), a slot whose mission cloned it and bundled B on top. */
function fixture(options: { checkedOut: boolean; type?: 'code' | 'merge' }) {
  const dir = join(ROOT, `case-${++n}`);
  const repo = join(dir, 'repo');
  const slot = join(dir, 'w1');
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(slot, 'out'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  const a = commit(repo, 'a.txt', 'a\n');
  // Not checked out: the compare-and-swap path; checked out: the fast-forward in that copy.
  if (!options.checkedOut) git(repo, 'checkout', '-q', '-b', 'side');
  const clone = join(slot, 'repo');
  git(dir, 'clone', '-q', '--branch', 'main', repo, clone);
  const b = commit(clone, 'b.txt', 'b\n');
  git(clone, 'bundle', 'create', '-q', join(slot, 'out', 'result.bundle'), 'HEAD');

  const missionId = randomUUID();
  const taskId = randomUUID();
  dbApi.createMission(missionId, 'p.coder', 'brief');
  // A `merge` task moves its base; a `code` task's result goes to its task branch.
  dbApi.createTask(taskId, 'fenced work', 'p.coder', { type: options.type ?? 'merge', baseBranch: 'main' });
  dbApi.assignTaskMission(taskId, missionId);
  openLanding({ task_id: taskId, mission_id: missionId, slot: 'w1', base_branch: 'main', base_sha: a });
  submitResult(taskId, b);
  return { repo, slot, clone, missionId, taskId, a, b };
}

type Fixture = ReturnType<typeof fixture>;
const closes: string[] = [];

/** The pump against one fixture; `close` counts and closes like the real one. */
function pumpFor(f: Pick<Fixture, 'repo' | 'slot'>): void {
  setLandingPumpDepsForTest({
    enabled: () => config().host.isolation.windows.enabled === true,
    slotRoot: () => f.slot,
    repoOf: () => f.repo,
    close: async (task, sha) => {
      closes.push(task.id);
      dbApi.setTaskMergedSha(task.id, sha);
      dbApi.updateTaskStatus(task.id, 'DONE', { doneComment: `Taken over as ${sha}` });
    },
    closeForReview: async (task, sha, branch) => {
      closes.push(task.id);
      dbApi.updateTaskStatus(task.id, 'DONE', { doneComment: `Result ${sha} on branch ${branch}` });
    },
  });
}

test('code: the result lands on its task branch with a review worktree, the base never moves, DONE without a merged sha (Wrong: a worker\'s code in main unreviewed, 04/12/2026)', async () => {
  fence(true);
  const f = fixture({ checkedOut: false, type: 'code' });
  pumpFor(f);
  await pumpLandings();
  assert.equal(git(f.repo, 'rev-parse', 'main'), f.a);
  const branch = `timon/task/${f.taskId}`;
  assert.equal(git(f.repo, 'rev-parse', `refs/heads/${branch}`), f.b);
  const task = dbApi.getTask(f.taskId);
  assert.equal(task?.status, 'DONE');
  assert.equal(task?.merged_commit_sha, null);
  assert.equal(task?.branch_name, branch);
  assert.equal(task?.base_branch, 'main');
  assert.equal(task?.worktree_path, join(WORKTREES_ROOT, f.taskId));
  // What the review reads: `main...HEAD` in that worktree shows the change.
  assert.equal(git(task!.worktree_path!, 'rev-parse', 'HEAD'), f.b);
  assert.match(git(task!.worktree_path!, 'diff', '--stat', 'main...HEAD'), /b\.txt/);
  const row = landingOf(f.taskId);
  assert.equal(row?.state, 'landed');
  assert.equal(row?.landed_sha, f.b);
});

test('code: a base that moved meanwhile does not matter, the branch takes the result (Wrong: parallel workers send each other back to PENDING and BLOCKED)', async () => {
  fence(true);
  const f = fixture({ checkedOut: false, type: 'code' });
  git(f.repo, 'checkout', '-q', 'main');
  const c = commit(f.repo, 'c.txt', 'c\n');
  git(f.repo, 'checkout', '-q', 'side');
  pumpFor(f);
  await pumpLandings();
  assert.equal(git(f.repo, 'rev-parse', 'main'), c);
  assert.equal(git(f.repo, 'rev-parse', `refs/heads/timon/task/${f.taskId}`), f.b);
  assert.equal(dbApi.getTask(f.taskId)?.status, 'DONE');
  assert.equal(landingOf(f.taskId)?.attempts, 0);
});

test('code: a repair iteration moves the chain\'s branch and its worktree; a dirty review worktree stops the landing (Wrong: the review reads the old result, or unsaved work is overwritten)', async () => {
  fence(true);
  const f = fixture({ checkedOut: false, type: 'code' });
  pumpFor(f);
  await pumpLandings();
  const root = dbApi.getTask(f.taskId)!;
  // The iteration: same branch and worktree (pre-filled by verification-loop), its mission built D on B.
  const iterId = randomUUID();
  const missionId = randomUUID();
  dbApi.createTask(iterId, 'fenced work [iter:2]', 'p.coder', { type: 'code', baseBranch: 'main' });
  dbApi.setTaskWorktree(iterId, root.worktree_path!, root.branch_name!, 'main');
  dbApi.createMission(missionId, 'p.coder', 'repair');
  dbApi.assignTaskMission(iterId, missionId);
  openLanding({ task_id: iterId, mission_id: missionId, slot: 'w1', base_branch: root.branch_name!, base_sha: f.b });
  const d = commit(f.clone, 'd.txt', 'd\n');
  git(f.clone, 'bundle', 'create', '-q', join(f.slot, 'out', 'result.bundle'), 'HEAD');
  submitResult(iterId, d);

  writeFileSync(join(root.worktree_path!, 'b.txt'), 'someone typed here\n');
  await pumpLandings();
  assert.equal(landingOf(iterId)?.state, 'landing_failed');
  assert.match(landingOf(iterId)?.reason ?? '', /uncommitted changes/);
  assert.equal(dbApi.getTask(iterId)?.status, 'IN_PROGRESS');

  git(root.worktree_path!, 'checkout', '--', 'b.txt');
  await pumpLandings();
  assert.equal(landingOf(iterId)?.state, 'landed');
  assert.equal(git(f.repo, 'rev-parse', `refs/heads/${root.branch_name}`), d);
  assert.equal(git(root.worktree_path!, 'rev-parse', 'HEAD'), d);
  const iter = dbApi.getTask(iterId);
  assert.equal(iter?.worktree_path, root.worktree_path);
  assert.equal(iter?.branch_name, root.branch_name);
  assert.equal(iter?.merged_commit_sha, null);
  assert.equal(git(f.repo, 'rev-parse', 'main'), f.a);
});

test('code: the task branch checked out in its own review worktree (worktree_create) lands all the same (Wrong: App-Test 8, 676754a4, checkout_dirty at every pass)', async () => {
  fence(true);
  const f = fixture({ checkedOut: false, type: 'code' });
  const branch = `timon/task/${f.taskId}`;
  const own = join(WORKTREES_ROOT, f.taskId);
  git(f.repo, 'worktree', 'add', '-q', '-b', branch, own, 'main');
  pumpFor(f);
  await pumpLandings();
  assert.equal(landingOf(f.taskId)?.state, 'landed', landingOf(f.taskId)?.reason ?? '');
  assert.equal(git(f.repo, 'rev-parse', `refs/heads/${branch}`), f.b);
  assert.equal(git(own, 'rev-parse', 'HEAD'), f.b);
  assert.equal(dbApi.getTask(f.taskId)?.status, 'DONE');
});

test('code: the task branch checked out in another copy fails the same way three passes in a row, then BLOCKED with the result kept (Wrong: IN_PROGRESS forever, the General never woken)', async () => {
  fence(true);
  const f = fixture({ checkedOut: false, type: 'code' });
  const branch = `timon/task/${f.taskId}`;
  git(f.repo, 'worktree', 'add', '-q', '-b', branch, join(f.repo, '..', 'person-copy'), 'main');
  pumpFor(f);
  await pumpLandings();
  await pumpLandings();
  assert.equal(dbApi.getTask(f.taskId)?.status, 'IN_PROGRESS');
  assert.equal(landingOf(f.taskId)?.state, 'landing_failed');
  assert.match(landingOf(f.taskId)?.reason ?? '', /is checked out in/);
  await pumpLandings();
  const task = dbApi.getTask(f.taskId);
  assert.equal(task?.status, 'BLOCKED');
  assert.match(task?.blocked_reason ?? '', /failed to land 3 times in a row/);
  assert.equal(landingOf(f.taskId)?.result_sha, f.b);
  assert.equal(git(f.repo, 'rev-parse', `refs/heads/${branch}`), f.a);
  // A blocked task is no longer pumped.
  await pumpLandings();
  assert.equal(dbApi.getTask(f.taskId)?.status, 'BLOCKED');
});

test('merge: submitted → imported → landed: base on the result, task DONE with the sha (Wrong: nothing lands, or DONE without a sha)', async () => {
  fence(true);
  const f = fixture({ checkedOut: false });
  pumpFor(f);
  await pumpLandings();
  assert.equal(git(f.repo, 'rev-parse', 'main'), f.b);
  const row = landingOf(f.taskId);
  assert.equal(row?.state, 'landed');
  assert.equal(row?.landed_sha, f.b);
  const task = dbApi.getTask(f.taskId);
  assert.equal(task?.status, 'DONE');
  assert.equal(task?.merged_commit_sha, f.b);
});

test('restart between import and landing: lands exactly once (Wrong: a second fetch or a second landing)', async () => {
  fence(true);
  const f = fixture({ checkedOut: false });
  // What the pass before the restart did: the staging ref holds B, the row says imported.
  const imported = await importResultBundle({
    source: join(f.slot, 'out', 'result.bundle'), missionId: f.missionId, expectedSha: f.b, baseSha: f.a,
    branch: RESULT_BUNDLE_REF, maxBytes: RESULT_BUNDLE_MAX_BYTES,
    quarantineDir: join(winfenceGitDir(), 'quarantine'), stagingRepo: join(winfenceGitDir(), 'staging.git'),
  });
  assert.ok(imported.ok);
  assert.equal(moveLanding(f.taskId, 'result_submitted', 'imported'), true);
  // The slot's bundle is gone: a second import would fail, so the landing must not need it.
  rmSync(join(f.slot, 'out', 'result.bundle'));
  pumpFor(f);
  const before = closes.length;
  await Promise.all([pumpLandings(), pumpLandings(), pumpLandings()]);
  await pumpLandings();
  assert.equal(git(f.repo, 'rev-parse', 'main'), f.b);
  assert.equal(closes.length - before, 1);
  assert.equal(closes.filter((id) => id === f.taskId).length, 1);
  // One reflog entry for the creation, one for the landing.
  assert.equal(git(f.repo, 'reflog', 'show', '--format=%H', 'refs/heads/main').split('\n').length, 2);
  assert.equal(landingOf(f.taskId)?.state, 'landed');
});

test('base moved: back to result_submitted with its reason, task PENDING; the second move blocks it (Wrong: silent hang, or endless retries)', async () => {
  fence(true);
  const f = fixture({ checkedOut: false });
  // Someone else lands on main between the start and the landing.
  git(f.repo, 'checkout', '-q', 'main');
  const c = commit(f.repo, 'c.txt', 'c\n');
  git(f.repo, 'checkout', '-q', 'side');
  pumpFor(f);
  await pumpLandings();
  assert.equal(git(f.repo, 'rev-parse', 'main'), c);
  let row = landingOf(f.taskId);
  assert.equal(row?.state, 'result_submitted');
  assert.equal(row?.reason, 'base branch moved');
  assert.equal(row?.result_sha, null);
  assert.equal(row?.attempts, 1);
  assert.equal(dbApi.getTask(f.taskId)?.status, 'PENDING');

  // The new integration: a new mission from C, its result D, and main moves again.
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'p.coder', 'brief again');
  dbApi.assignTaskMission(f.taskId, missionId);
  openLanding({ task_id: f.taskId, mission_id: missionId, slot: 'w1', base_branch: 'main', base_sha: c });
  git(f.clone, 'fetch', '-q', 'origin', 'main');
  git(f.clone, 'reset', '-q', '--hard', 'origin/main');
  const d = commit(f.clone, 'd.txt', 'd\n');
  git(f.clone, 'bundle', 'create', '-q', join(f.slot, 'out', 'result.bundle'), 'HEAD');
  submitResult(f.taskId, d);
  git(f.repo, 'checkout', '-q', 'main');
  const e = commit(f.repo, 'e.txt', 'e\n');
  git(f.repo, 'checkout', '-q', 'side');
  await pumpLandings();
  assert.equal(git(f.repo, 'rev-parse', 'main'), e);
  row = landingOf(f.taskId);
  assert.equal(row?.attempts, 2);
  assert.equal(row?.result_sha, null);
  const task = dbApi.getTask(f.taskId);
  assert.equal(task?.status, 'BLOCKED');
  assert.match(task?.blocked_reason ?? '', /moved twice/);
});

test('dirty checkout of the base: landing_failed with the reason, still IN_PROGRESS, retried every pass (Wrong: landing over unsaved work, or BLOCKED)', async () => {
  fence(true);
  const f = fixture({ checkedOut: true });
  writeFileSync(join(f.repo, 'a.txt'), 'unsaved work\n');
  pumpFor(f);
  await pumpLandings();
  await pumpLandings();
  let row = landingOf(f.taskId);
  assert.equal(row?.state, 'landing_failed');
  assert.match(row?.reason ?? '', /uncommitted changes/);
  assert.equal(dbApi.getTask(f.taskId)?.status, 'IN_PROGRESS');
  assert.equal(git(f.repo, 'rev-parse', 'main'), f.a);
  assert.equal(git(f.repo, 'status', '--porcelain', '--untracked-files=no'), 'M a.txt');

  // Saved elsewhere, the checkout is clean: the next pass lands, files and all.
  git(f.repo, 'checkout', '--', 'a.txt');
  await pumpLandings();
  row = landingOf(f.taskId);
  assert.equal(row?.state, 'landed');
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), f.b);
  assert.ok(existsSync(join(f.repo, 'b.txt')));
  assert.equal(dbApi.getTask(f.taskId)?.status, 'DONE');
});

test('fence off: the pump reads nothing and lands nothing (Wrong: the switch does not gate the pump)', async () => {
  fence(false);
  const f = fixture({ checkedOut: false });
  pumpFor(f);
  await pumpLandings();
  assert.equal(landingOf(f.taskId)?.state, 'result_submitted');
  assert.equal(git(f.repo, 'rev-parse', 'main'), f.a);
  assert.equal(dbApi.getTask(f.taskId)?.status, 'IN_PROGRESS');
  fence(true);
});

test('slot hook: every launch of a mission commits as the project repository identity (Wrong: the worker commits as timon-w2 and the outbox holds the PR for good, plan test run 07/12/2026)', async () => {
  const dir = join(ROOT, `hook-${++n}`);
  const repo = join(dir, 'repo');
  const slot = join(dir, 'w2');
  mkdirSync(repo, { recursive: true });
  mkdirSync(slot, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'a.txt', 'a\n');
  git(repo, 'config', 'user.name', 'Pat Example');
  git(repo, 'config', 'user.email', 'pat@example.invalid');
  const policyFile = (missionId: string, seq: string) => join(dir, `timon-x-mission-${missionId.slice(0, 8)}-${seq}.policy`);
  const identity = { name: 'Pat Example', email: 'pat@example.invalid' };

  fence(true);
  const start = await prepareFencedStart({ id: randomUUID() }, repo, 'main');
  const work = missionWorkFolder(slot, start.missionId);
  assert.deepEqual(fencedSlotLaunch({ policyFile: policyFile(start.missionId, '1'), slot: 'w2', root: slot }), { cwd: work, gitIdentity: identity });
  assert.deepEqual(fencedSlotLaunch({ policyFile: policyFile(start.missionId, '2'), slot: 'w2', root: slot }), { cwd: work, gitIdentity: identity }, 'a later turn too');
});

test('slot hook: a launch the project names no identity for (the General\'s) gets the daemon account\'s global one as fallback (Wrong: the General commits as timon-wg, PR #277 on 07/12/2026)', async () => {
  const dir = join(ROOT, `hook-${++n}`);
  const repo = join(dir, 'repo');
  const slot = join(dir, 'wg');
  mkdirSync(repo, { recursive: true });
  mkdirSync(slot, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'a.txt', 'a\n');
  git(repo, 'config', 'user.name', 'Pat Example');
  git(repo, 'config', 'user.email', 'pat@example.invalid');
  const policyFile = (missionId: string, seq: string) => join(dir, `timon-x-mission-${missionId.slice(0, 8)}-${seq}.policy`);
  const daemon = { name: 'Dana Daemon', email: 'dana@example.invalid' };
  // The daemon account's own global file, read by real git (never the real home's).
  const global = join(dir, 'daemon.gitconfig');
  writeFileSync(global, `[user]\n\tname = ${daemon.name}\n\temail = ${daemon.email}\n`);
  process.env.GIT_CONFIG_GLOBAL = global;
  try {
    assert.deepEqual(await daemonGitIdentity(), daemon);
  } finally {
    process.env.GIT_CONFIG_GLOBAL = EMPTY_GLOBAL;
  }

  fence(true);
  const general = randomUUID();
  try {
    assert.deepEqual(fencedSlotLaunch({ policyFile: policyFile(general, '1'), slot: 'wg', root: slot }), {}, 'not primed: no fallback, no git run');
    await primeDaemonGitIdentity(async () => daemon);
    assert.deepEqual(fencedSlotLaunch({ policyFile: policyFile(general, '2'), slot: 'wg', root: slot }), { fallbackGitIdentity: daemon });
    // A worker whose project names an identity keeps it: the fallback is not offered over it.
    const start = await prepareFencedStart({ id: randomUUID() }, repo, 'main');
    assert.deepEqual(fencedSlotLaunch({ policyFile: policyFile(start.missionId, '1'), slot: 'w2', root: join(dir, 'w2') }),
      { cwd: missionWorkFolder(join(dir, 'w2'), start.missionId), gitIdentity: { name: 'Pat Example', email: 'pat@example.invalid' } });
  } finally {
    resetDaemonGitIdentityForTest();
  }
});

test('the fallback identity is a global configuration: a repository with an identity of its own keeps it, one without commits as the fallback (Wrong: GIT_AUTHOR_* would put the daemon over every repository)', () => {
  const dir = join(ROOT, `ident-${++n}`);
  const home = join(dir, 'home');
  const own = join(dir, 'own');
  const bare = join(dir, 'bare');
  for (const d of [home, own, bare]) mkdirSync(d, { recursive: true });
  const file = join(dir, 'timon.gitconfig');
  writeFileSync(file, slotGitConfig({ name: 'Dana "D" Daemon', email: 'dana@example.invalid' })!);
  // The slot account's own global file, included: kept for what it sets, under the fallback's identity.
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = timon-wg\n[core]\n\tabbrev = 9\n');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: file, HOME: home, USERPROFILE: home };
  const ident = (cwd: string): string => {
    const r = spawnSync('git', ['var', 'GIT_AUTHOR_IDENT'], { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.replace(/ \d+ [+-]\d{4}\s*$/, '');
  };
  const run = (cwd: string, ...args: string[]): string => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  run(bare, 'init', '-q');
  run(own, 'init', '-q');
  run(own, 'config', 'user.name', 'Pat Example');
  run(own, 'config', 'user.email', 'pat@example.invalid');
  assert.equal(ident(bare), 'Dana "D" Daemon <dana@example.invalid>');
  assert.equal(ident(own), 'Pat Example <pat@example.invalid>');
  assert.equal(run(bare, 'config', '--get', 'core.abbrev'), '9', 'the slot account\'s own global settings still apply');
  assert.equal(slotGitConfig({ name: 'two\nlines', email: 'x@example.invalid' }), null);
});

test('slot hook: the first launch gets the base bundle and opens the row, later ones start in the clone (Wrong: a mission in a slot without its base, or a landing with no slot)', async () => {
  const dir = join(ROOT, `hook-${++n}`);
  const repo = join(dir, 'repo');
  const slot = join(dir, 'w2');
  mkdirSync(repo, { recursive: true });
  mkdirSync(slot, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  const a = commit(repo, 'a.txt', 'a\n');
  const taskId = randomUUID();
  const policyFile = (missionId: string, seq: string) => join(dir, `timon-x-mission-${missionId.slice(0, 8)}-${seq}.policy`);

  fence(false);
  const off = await prepareFencedStart({ id: taskId }, repo, 'main');
  assert.deepEqual(fencedSlotLaunch({ policyFile: policyFile(off.missionId, '1'), slot: 'w2', root: slot }), {});
  assert.equal(landingOf(taskId), null);
  assert.equal(existsSync(join(slot, 'in', 'base.bundle')), false);

  fence(true);
  const start = await prepareFencedStart({ id: taskId }, repo, 'main');
  assert.equal(start.baseSha, a);
  const work = missionWorkFolder(slot, start.missionId);
  assert.deepEqual(fencedSlotLaunch({ policyFile: policyFile(start.missionId, '1'), slot: 'w2', root: slot }), { cwd: work });
  assert.ok(existsSync(join(work, 'in', 'base.bundle')));
  assert.ok(existsSync(join(work, 'out')), 'the result folder is there for the result bundle');
  assert.equal(existsSync(join(slot, 'in')), false, 'nothing in the slot\'s shared folders');
  const row = landingOf(taskId);
  assert.equal(row?.mission_id, start.missionId);
  assert.equal(row?.slot, 'w2');
  assert.equal(row?.base_sha, a);
  // The mission cloned its base: the next turn starts there.
  assert.deepEqual(fencedSlotLaunch({ policyFile: policyFile(start.missionId, '2'), slot: 'w2', root: slot }), { cwd: work }, 'no clone yet: its own folder');
  git(dir, 'clone', '-q', '--branch', 'main', join(work, 'in', 'base.bundle'), join(work, 'repo'));
  assert.deepEqual(fencedSlotLaunch({ policyFile: policyFile(start.missionId, '3'), slot: 'w2', root: slot }), { cwd: join(work, 'repo') });
  // Any other launch (no mission unit, an unknown mission) starts in the slot root.
  assert.deepEqual(fencedSlotLaunch({ policyFile: join(dir, 'timon-script-abc.policy'), slot: 'w2', root: slot }), {});
  assert.deepEqual(fencedSlotLaunch({ policyFile: policyFile(randomUUID(), '3'), slot: 'w2', root: slot }), {});
});

test('two missions one after the other in the same slot: each its own folder, the first result stays and lands (Wrong: A6, App-Test 8, one `repo` and one `out` per slot, the next worker deletes or overwrites them)', async () => {
  fence(true);
  const dir = join(ROOT, `two-${++n}`);
  const repo = join(dir, 'repo');
  const slot = join(dir, 'w2');
  mkdirSync(repo, { recursive: true });
  mkdirSync(slot, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  const a = commit(repo, 'a.txt', 'a\n');
  git(repo, 'checkout', '-q', '-b', 'side');
  const policyFile = (missionId: string, seq: string) => join(dir, `timon-x-mission-${missionId.slice(0, 8)}-${seq}.policy`);

  // The first mission clones, commits and hands in its result, then its process ends.
  const firstTask = randomUUID();
  dbApi.createTask(firstTask, 'first', 'p.coder', { type: 'merge', baseBranch: 'main' });
  const first = await prepareFencedStart({ id: firstTask }, repo, 'main');
  dbApi.createMission(first.missionId, 'p.coder', 'first');
  dbApi.assignTaskMission(firstTask, first.missionId);
  const firstWork = fencedSlotLaunch({ policyFile: policyFile(first.missionId, '1'), slot: 'w2', root: slot }).cwd!;
  git(firstWork, 'clone', '-q', '--branch', 'main', join('in', 'base.bundle'), 'repo');
  const b = commit(join(firstWork, 'repo'), 'b.txt', 'b\n');
  git(join(firstWork, 'repo'), 'bundle', 'create', '-q', join('..', 'out', 'result.bundle'), 'HEAD');
  submitResult(firstTask, b);
  dbApi.finishMission(first.missionId, 'completed', 0);
  const handedIn = readFileSync(join(firstWork, 'out', 'result.bundle'));

  // The second mission gets the same slot before the first result landed.
  const secondTask = randomUUID();
  dbApi.createTask(secondTask, 'second', 'p.coder', { type: 'merge', baseBranch: 'main' });
  const second = await prepareFencedStart({ id: secondTask }, repo, 'main');
  dbApi.createMission(second.missionId, 'p.coder', 'second');
  dbApi.assignTaskMission(secondTask, second.missionId);
  const secondWork = fencedSlotLaunch({ policyFile: policyFile(second.missionId, '1'), slot: 'w2', root: slot }).cwd!;
  assert.notEqual(secondWork, firstWork);
  git(secondWork, 'clone', '-q', '--branch', 'main', join('in', 'base.bundle'), 'repo');
  commit(join(secondWork, 'repo'), 'c.txt', 'c\n');
  git(join(secondWork, 'repo'), 'bundle', 'create', '-q', join('..', 'out', 'result.bundle'), 'HEAD');

  assert.deepEqual(readFileSync(join(firstWork, 'out', 'result.bundle')), handedIn, 'the first result is untouched');
  assert.equal(git(join(firstWork, 'repo'), 'rev-parse', 'HEAD'), b, 'the first clone is untouched');
  pumpFor({ repo, slot });
  await pumpLandings();
  assert.equal(landingOf(firstTask)?.state, 'landed');
  assert.equal(git(repo, 'rev-parse', 'main'), b, 'the first mission\'s result landed, read from its own folder');
  assert.equal(landingOf(secondTask)?.result_sha, null, 'the second is still at work');
  assert.notEqual(a, b);
  // Leaves no live mission bound to w2 behind for the slot choice test.
  dbApi.finishMission(second.missionId, 'completed', 0);
});

test('a code task start carries its base: the directive names origin/main, the clone has it, a merge of it lands (Wrong: live test F8, a conflict fix with no main in the copy)', async () => {
  const dir = join(ROOT, `carry-${++n}`);
  const repo = join(dir, 'repo');
  const slot = join(dir, 'w3');
  mkdirSync(repo, { recursive: true });
  mkdirSync(slot, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'a.txt', 'a\n');
  const branch = `timon/task/${randomUUID()}`;
  git(repo, 'checkout', '-q', '-b', branch);
  const start = commit(repo, 'c.txt', 'task\n');
  git(repo, 'checkout', '-q', 'main');
  const mainNow = commit(repo, 'c.txt', 'main\n');
  const taskId = randomUUID();

  fence(true);
  const fenced = await prepareFencedStart({ id: taskId }, repo, branch, { carryBase: 'main' });
  assert.equal(fenced.baseSha, start, 'the landing still checks the task branch');
  assert.deepEqual(fenced.carried, { sha: mainNow, ref: 'refs/heads/main' });
  const directive = fencedDirective(fenced.worktree.base, fenced.baseSha, fenced.carried);
  assert.match(directive, new RegExp(`git clone --branch ${branch} in\\\\base\\.bundle repo`));
  assert.match(directive, /`origin\/main`/);
  assert.match(directive, /git merge origin\/main/);
  assert.match(directive, /Do not rebase/);
  assert.equal(fencedDirective(branch, start).includes('origin/main'), false, 'no carried base, no promise of one');

  const { cwd } = fencedSlotLaunch({ policyFile: join(dir, `timon-x-mission-${fenced.missionId.slice(0, 8)}-1.policy`), slot: 'w3', root: slot });
  assert.equal(cwd, missionWorkFolder(slot, fenced.missionId));
  // What the directive tells the worker, from its own folder.
  git(cwd!, 'clone', '-q', '--branch', branch, join('in', 'base.bundle'), 'repo');
  const clone = join(cwd!, 'repo');
  assert.equal(git(clone, 'rev-parse', carriedRefAfterClone('refs/heads/main').name), mainNow);
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', 'origin/main'], { cwd: clone });
  writeFileSync(join(clone, 'c.txt'), 'both\n');
  git(clone, 'add', 'c.txt');
  git(clone, 'commit', '-q', '--no-edit');
  const result = git(clone, 'rev-parse', 'HEAD');
  // `..\out\result.bundle` from `repo`, as the directive says.
  git(clone, 'bundle', 'create', '-q', join('..', 'out', 'result.bundle'), 'HEAD');
  assert.equal(resultBundlePath(slot, fenced.missionId), join(cwd!, 'out', 'result.bundle'));
  const imported = await importResultBundle({
    source: resultBundlePath(slot, fenced.missionId), missionId: fenced.missionId, expectedSha: result, baseSha: start, branch: RESULT_BUNDLE_REF,
    maxBytes: RESULT_BUNDLE_MAX_BYTES, quarantineDir: join(dir, 'quarantine'), stagingRepo: join(dir, 'staging.git'),
  });
  assert.equal(imported.ok, true, JSON.stringify(imported));
  assert.equal(git(repo, 'rev-parse', 'main'), mainNow, 'the user\'s main is untouched');
});

test('a fix based on another task\'s branch carries the project base, not that branch (Wrong: live test F8 again, the copy holds applyCoupon twice and no main)', () => {
  const first = randomUUID();
  dbApi.createTask(first, 'applyCoupon', 'p.coder', { type: 'code', baseBranch: 'main' });
  const fix = randomUUID();
  dbApi.createTask(fix, 'R-fix applyCoupon', 'p.coder', { type: 'code', baseBranch: `timon/task/${first}` });
  assert.equal(projectBaseOf(`timon/task/${fix}`), 'main', 'climbs two task branches');
  assert.equal(projectBaseOf(`timon/task/${first}`), 'main');
  assert.equal(projectBaseOf('main'), 'main');
  assert.equal(projectBaseOf('timon/task/unknown'), 'timon/task/unknown', 'no task: the base as it is');
  const loop = randomUUID();
  dbApi.createTask(loop, 'loop', 'p.coder', { type: 'code', baseBranch: `timon/task/${loop}` });
  assert.equal(projectBaseOf(`timon/task/${loop}`), `timon/task/${loop}`, 'a loop ends');
});

test('a ref other than a branch is reached through a fetch from the bundle (Wrong: origin/<ref> that the clone never made)', () => {
  assert.deepEqual(carriedRefAfterClone('refs/heads/release/1.2'), { name: 'origin/release/1.2', fetch: null });
  assert.deepEqual(carriedRefAfterClone('refs/remotes/origin/main'), { name: 'FETCH_HEAD', fetch: 'git fetch ..\\in\\base.bundle refs/remotes/origin/main' });
});

test('slot choice: a running mission keeps its slot, a new fenced start avoids it, an ended mission frees it (Wrong: a later turn starts in another slot, or a new mission deletes a live clone)', async () => {
  fence(true);
  const dir = join(ROOT, `choice-${++n}`);
  const repo = join(dir, 'repo');
  const slot = join(dir, 'w2');
  mkdirSync(repo, { recursive: true });
  mkdirSync(slot, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'a.txt', 'a\n');
  const policyFile = (missionId: string, seq: string) => join(dir, `timon-x-mission-${missionId.slice(0, 8)}-${seq}.policy`);

  const first = await prepareFencedStart({ id: randomUUID() }, repo, 'main');
  dbApi.createMission(first.missionId, '_main', 'fenced first');
  // Other fixtures leave live missions bound to w1; w2 is the slot under test.
  const avoids = (missionId: string) => fencedSlotChoice(policyFile(missionId, '1')).avoid ?? [];
  assert.equal(avoids(first.missionId).includes('w2'), false);
  fencedSlotLaunch({ policyFile: policyFile(first.missionId, '1'), slot: 'w2', root: slot });
  assert.deepEqual(fencedSlotChoice(policyFile(first.missionId, '2')), { only: 'w2' });

  const second = await prepareFencedStart({ id: randomUUID() }, repo, 'main');
  assert.equal(avoids(second.missionId).includes('w2'), true);
  // Not a fenced start, no row: free choice.
  assert.deepEqual(fencedSlotChoice(policyFile(randomUUID(), '1')), {});

  dbApi.finishMission(first.missionId, 'completed', 0);
  assert.equal(avoids(second.missionId).includes('w2'), false);
});
