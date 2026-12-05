/**
 * Staged landing onto the base branch (P16d-5 Teil A). Real git in mkdtemp.
 * Each test names the wrong variant it catches.
 */
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-windows-landing-'));
process.env.TIMON_HOME = join(ROOT, 'home');
const EMPTY_GLOBAL = join(ROOT, 'empty.gitconfig');
writeFileSync(EMPTY_GLOBAL, '');
process.env.GIT_CONFIG_GLOBAL = EMPTY_GLOBAL;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const { landStaged, landStagedOnBranch } = await import('./windows-landing.js');

const hasGit = spawnSync('git', ['--version']).status === 0;
let counter = 0;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', env: process.env,
  });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(repo: string, file: string, content: string, message: string): string {
  writeFileSync(join(repo, file), content);
  git(repo, 'add', file);
  git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

/**
 * Source at A on main; result B on feature (A←B); staging bare holds B at
 * refs/timon/staging/<id>. The working copy starts on a side branch so main
 * is not checked out (CAS path), unless a test checks main out again.
 */
function fixture() {
  const dir = join(ROOT, `case-${++counter}`);
  mkdirSync(dir, { recursive: true });
  const repo = join(dir, 'src');
  git(dir, 'init', '-q', '-b', 'main', repo);
  const a = commit(repo, 'a.txt', 'a\n', 'A');
  git(repo, 'checkout', '-q', '-b', 'feature');
  const b = commit(repo, 'b.txt', 'b\n', 'B');
  git(repo, 'checkout', '-q', '-b', 'side', a);
  const stagingRepo = join(dir, 'staging.git');
  git(dir, 'init', '-q', '--bare', stagingRepo);
  const missionId = `m${counter}`;
  const stagingRef = `refs/timon/staging/${missionId}`;
  // Push objects + tip into the bare staging repo under the staging ref.
  const push = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'push', '-q', stagingRepo, `feature:${stagingRef}`], {
    cwd: repo, encoding: 'utf8', env: process.env,
  });
  assert.equal(push.status, 0, push.stderr);
  return {
    dir, repo, a, b, stagingRepo, stagingRef, missionId,
    opts: {
      repo, stagingRepo, stagingRef,
      baseBranch: 'main', baseSha: a, resultSha: b, mode: 'local' as const,
    },
  };
}

function refOf(repo: string, ref: string): string | null {
  const r = spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '-q', ref], { encoding: 'utf8', env: process.env });
  return r.status === 0 ? r.stdout.trim() : null;
}

test('local land with base unmoved moves the ref to resultSha via CAS (Wrong: update-ref without the old value)', { skip: !hasGit }, async () => {
  const f = fixture();
  assert.equal(refOf(f.repo, 'refs/heads/main'), f.a);
  assert.notEqual(git(f.repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  const r = await landStaged(f.opts);
  assert.deepEqual(r, { ok: true, landedSha: f.b, worktreeUpdated: false, note: null });
  assert.equal(refOf(f.repo, 'refs/heads/main'), f.b);
});

test('base moved between start and land returns base_moved and leaves the ref (Wrong: forced overwrite of foreign commits)', { skip: !hasGit }, async () => {
  const f = fixture();
  // Advance main to a third commit C (not resultSha), then leave it unchecked-out.
  git(f.repo, 'checkout', '-q', 'main');
  const c = commit(f.repo, 'c.txt', 'c\n', 'C');
  git(f.repo, 'checkout', '-q', 'side');
  assert.equal(refOf(f.repo, 'refs/heads/main'), c);
  const r = await landStaged(f.opts);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.code, 'base_moved');
    assert.equal(r.retry, 'resubmit');
  }
  assert.equal(refOf(f.repo, 'refs/heads/main'), c);
});

test('checked-out clean base fast-forwards ref and files (Wrong: update-ref on a checked-out branch)', { skip: !hasGit }, async () => {
  const f = fixture();
  git(f.repo, 'checkout', '-q', 'main');
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), f.a);
  assert.equal(existsSync(join(f.repo, 'b.txt')), false);
  const r = await landStaged(f.opts);
  assert.deepEqual(r, { ok: true, landedSha: f.b, worktreeUpdated: true, note: null });
  assert.equal(refOf(f.repo, 'refs/heads/main'), f.b);
  assert.equal(git(f.repo, 'rev-parse', 'HEAD'), f.b);
  assert.equal(readFileSync(join(f.repo, 'b.txt'), 'utf8'), 'b\n');
  assert.equal(git(f.repo, 'status', '--porcelain', '--untracked-files=no'), '');
});

test('checked-out dirty base returns checkout_dirty and leaves ref and file (Wrong: landing over unsaved work)', { skip: !hasGit }, async () => {
  const f = fixture();
  git(f.repo, 'checkout', '-q', 'main');
  writeFileSync(join(f.repo, 'a.txt'), 'dirty\n');
  const r = await landStaged(f.opts);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.code, 'checkout_dirty');
    assert.equal(r.retry, 'again');
    assert.match(r.reason, /uncommitted changes/);
  }
  assert.equal(refOf(f.repo, 'refs/heads/main'), f.a);
  assert.equal(readFileSync(join(f.repo, 'a.txt'), 'utf8'), 'dirty\n');
});

test('base checked out in a linked worktree follows the same clean/dirty rule there (Wrong: update-ref while a worktree has the branch)', { skip: !hasGit }, async () => {
  const f = fixture();
  // Main copy stays on side; linked worktree checks out main at A.
  const wt = join(f.dir, 'wt-main');
  git(f.repo, 'worktree', 'add', '-q', wt, 'main');
  assert.equal(git(wt, 'rev-parse', 'HEAD'), f.a);

  const clean = await landStaged(f.opts);
  assert.deepEqual(clean, { ok: true, landedSha: f.b, worktreeUpdated: true, note: null });
  assert.equal(refOf(f.repo, 'refs/heads/main'), f.b);
  assert.equal(git(wt, 'rev-parse', 'HEAD'), f.b);
  assert.equal(readFileSync(join(wt, 'b.txt'), 'utf8'), 'b\n');

  // Dirty half: reset the worktree (and main) back to A, then edit a file.
  git(wt, 'reset', '--hard', '-q', f.a);
  writeFileSync(join(wt, 'a.txt'), 'wt-dirty\n');
  const r2 = await landStaged(f.opts);
  assert.equal(r2.ok, false);
  if (!r2.ok) assert.equal(r2.code, 'checkout_dirty');
  assert.equal(refOf(f.repo, 'refs/heads/main'), f.a);
  assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8'), 'wt-dirty\n');
});

test('publish failure returns publish_failed; a second call lands without a second update-ref (Wrong: rolling the ref back or double-landing)', { skip: !hasGit }, async () => {
  const f = fixture();
  let publishes = 0;
  let updateRefCount = 0;
  const hooks = join(f.repo, '.git', 'hooks');
  mkdirSync(hooks, { recursive: true });
  // Count reference-transaction attempts under plain git would fire; we only
  // assert idempotence via the publish callback and the final ref.
  const r1 = await landStaged({
    ...f.opts,
    mode: 'remote',
    publish: async () => {
      publishes += 1;
      return { ok: false, reason: 'remote refused' };
    },
  });
  assert.equal(r1.ok, false);
  if (!r1.ok) {
    assert.equal(r1.code, 'publish_failed');
    assert.equal(r1.retry, 'again');
  }
  assert.equal(refOf(f.repo, 'refs/heads/main'), f.b);
  assert.equal(publishes, 1);

  // Plant a reference-transaction hook that would move the ref back if a
  // second update-ref ran under non-neutral git; with neutral -c it never runs,
  // and the idempotent path must not call update-ref at all.
  const canary = join(f.dir, 'update-ref-canary.txt').replace(/\\/g, '/');
  writeFileSync(join(hooks, 'reference-transaction'), `#!/bin/sh\necho ran >> "${canary}"\nexit 0\n`);
  chmodSync(join(hooks, 'reference-transaction'), 0o755);

  const r2 = await landStaged({
    ...f.opts,
    mode: 'remote',
    publish: async () => {
      publishes += 1;
      updateRefCount += 1;
      return { ok: true };
    },
  });
  assert.deepEqual(r2, { ok: true, landedSha: f.b, worktreeUpdated: false, note: null });
  assert.equal(refOf(f.repo, 'refs/heads/main'), f.b);
  assert.equal(publishes, 2);
  assert.equal(existsSync(canary), false, 'a second update-ref must not run');
  void updateRefCount;
});

test('missing staging ref returns staging_missing (Wrong: landing a never-verified SHA)', { skip: !hasGit }, async () => {
  const f = fixture();
  const r = await landStaged({
    ...f.opts,
    stagingRef: 'refs/timon/staging/never-created',
  });
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.equal(r.code, 'staging_missing');
  }
  assert.equal(refOf(f.repo, 'refs/heads/main'), f.a);
});

test('malicious reference-transaction hook and core.fsmonitor never run (Wrong: git without neutral options)', { skip: !hasGit }, async () => {
  const f = fixture();
  const canary = join(f.dir, 'canary.txt').replace(/\\/g, '/');
  const script = `#!/bin/sh\necho ran >> "${canary}"\nexit 0\n`;
  const plant = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    for (const name of ['reference-transaction', 'post-checkout', 'pre-auto-gc', 'post-index-change']) {
      writeFileSync(join(dir, name), script);
      chmodSync(join(dir, name), 0o755);
    }
  };
  plant(join(f.repo, '.git', 'hooks'));
  const monitor = join(f.dir, 'fsmonitor.sh');
  writeFileSync(monitor, script);
  chmodSync(monitor, 0o755);
  git(f.repo, 'config', 'core.fsmonitor', monitor.replace(/\\/g, '/'));
  const evilHooks = join(f.dir, 'evil-hooks');
  plant(evilHooks);
  const evilGlobal = join(f.dir, 'evil.gitconfig');
  writeFileSync(evilGlobal, `[core]\n\thooksPath = ${evilHooks.replace(/\\/g, '/')}\n\tfsmonitor = ${monitor.replace(/\\/g, '/')}\n`);

  // Control: plain git runs the planted hook.
  git(f.repo, 'checkout', '-q', '-b', 'control');
  assert.ok(existsSync(canary), 'the planted hook must run under plain git');
  rmSync(canary);

  process.env.GIT_CONFIG_GLOBAL = evilGlobal;
  try {
    // Back on side so main is free for the CAS path.
    git(f.repo, 'checkout', '-q', 'side');
    if (existsSync(canary)) rmSync(canary);
    const r = await landStaged(f.opts);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(existsSync(canary), false, 'a hook or fsmonitor ran');
    assert.equal(refOf(f.repo, 'refs/heads/main'), f.b);
  } finally {
    process.env.GIT_CONFIG_GLOBAL = EMPTY_GLOBAL;
  }
});

/** The fixture with task branch `timon/task/t1` at A, for a result B landing on it. */
function branchFixture() {
  const f = fixture();
  const branch = 'timon/task/t1';
  git(f.repo, 'branch', branch, f.a);
  const onBranch = (worktreePath: string) => landStagedOnBranch({
    repo: f.repo, stagingRepo: f.stagingRepo, stagingRef: f.stagingRef, branch, resultSha: f.b, worktreePath,
  });
  return { ...f, branch, onBranch };
}

test('task branch checked out in its own clean review worktree: detached, then landed (Wrong: checkout_dirty forever, live run 05/12/2026)', { skip: !hasGit }, async () => {
  const f = branchFixture();
  const own = join(f.dir, 'review-own');
  git(f.repo, 'worktree', 'add', '-q', own, f.branch);
  const r = await f.onBranch(own);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(refOf(f.repo, `refs/heads/${f.branch}`), f.b);
  assert.equal(git(own, 'rev-parse', 'HEAD'), f.b);
  // The review worktree now holds the result on a detached HEAD, not the branch.
  assert.equal(spawnSync('git', ['-C', own, 'symbolic-ref', '-q', 'HEAD'], { env: process.env }).status, 1);
});

test('task branch checked out anywhere else stays refused (Wrong: detaching a copy Timon does not own)', { skip: !hasGit }, async () => {
  const f = branchFixture();
  const elsewhere = join(f.dir, 'person-copy');
  git(f.repo, 'worktree', 'add', '-q', elsewhere, f.branch);
  const r = await f.onBranch(join(f.dir, 'review-missing'));
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.code, 'checkout_dirty');
  assert.equal(refOf(f.repo, `refs/heads/${f.branch}`), f.a);
  assert.equal(git(elsewhere, 'symbolic-ref', 'HEAD'), `refs/heads/${f.branch}`);
});

test('own review worktree with uncommitted changes keeps the branch and is refused (Wrong: landing over unsaved work)', { skip: !hasGit }, async () => {
  const f = branchFixture();
  const own = join(f.dir, 'review-dirty');
  git(f.repo, 'worktree', 'add', '-q', own, f.branch);
  writeFileSync(join(own, 'a.txt'), 'unsaved\n');
  const r = await f.onBranch(own);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.code, 'checkout_dirty');
  assert.equal(refOf(f.repo, `refs/heads/${f.branch}`), f.a);
  assert.equal(git(own, 'symbolic-ref', 'HEAD'), `refs/heads/${f.branch}`);
  assert.equal(readFileSync(join(own, 'a.txt'), 'utf8'), 'unsaved\n');
});
