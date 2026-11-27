/**
 * Push and delete-branch refuse protected targets. Local bare repositories
 * with default branch `trunk` on a remote called `upstream`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-git-protected-'));
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
writeFileSync(
  join(process.env.TIMON_HOME, 'timon.config.json'),
  JSON.stringify({ host: { isolation: { filesystem: 'off' } } }),
);

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes } = await import('./routes.js');
const { writeMeta } = await import('../../projects.js');
const {
  plainBranchName,
  destinationHintFromRef,
  isProtectedBranchName,
  decidePushTarget,
  decideDeleteTarget,
  remoteDefaultBranch,
  resolvePushRemote,
} = await import('./protected-branch.js');

const TOKEN = 'witness-protected-token';
const app = express();
app.use(createDaemonAuthMiddleware({ token: TOKEN, required: true }));
app.use(express.json());
registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

const dir = mkdtempSync(join(tmpdir(), 'timon-git-protected-repo-'));
const bare = join(dir, 'remote.git');
const work = join(dir, 'work');
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}
execFileSync('git', ['init', '-q', '--bare', '-b', 'trunk', bare]);
execFileSync('git', ['init', '-q', '-b', 'trunk', work]);
git(work, 'config', 'user.email', 'test@timon.local');
git(work, 'config', 'user.name', 'timon-test');
git(work, 'remote', 'add', 'upstream', bare);
writeFileSync(join(work, 'a'), 'a');
git(work, 'add', '.');
git(work, 'commit', '-qm', 'first');
git(work, 'push', '-q', '-u', 'upstream', 'trunk');
git(work, 'checkout', '-qb', 'feature');
writeFileSync(join(work, 'b'), 'b');
git(work, 'add', '.');
git(work, 'commit', '-qm', 'feature');
writeMeta('protproj', { cwd: work });

test.after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

async function post(path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const r = await fetch(`${base}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() as Record<string, unknown> };
}

// --- Point 1: non-plain forms are never reinterpreted ---

test('plainBranchName accepts only a plain name or refs/heads/<name>', () => {
  assert.equal(plainBranchName('feature'), 'feature');
  assert.equal(plainBranchName('refs/heads/feature'), 'feature');
  assert.equal(plainBranchName(' topic '), null);
  assert.equal(plainBranchName('+feature'), null);
  assert.equal(plainBranchName('topic:other'), null);
  assert.equal(plainBranchName('refs/remotes/upstream/trunk'), null);
  assert.equal(plainBranchName('HEAD:trunk'), null);
});

test('topic:other is refused and never pushes the local branch other', async () => {
  git(work, 'checkout', '-q', 'feature');
  if (!git(work, 'branch', '--list', 'other')) {
    git(work, 'branch', 'other');
  }
  const beforeOther = git(bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/other');
  const decision = await decidePushTarget(work, 'topic:other');
  assert.equal(decision.refuse, true);
  if (decision.refuse) assert.equal(decision.reason, 'undetermined');
  const r = await post('/api/git-remote/protproj/push', { branch: 'topic:other' });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'git_push_target_unknown');
  assert.equal(git(bare, 'for-each-ref', '--format=%(refname)', 'refs/heads/other'), beforeOther);
});

test('a refspec whose destination is protected is 403 git_protected_branch', async () => {
  for (const branch of ['HEAD:trunk', '+trunk', ':trunk', 'feature:trunk', ' feature:trunk ']) {
    const decision = await decidePushTarget(work, branch);
    assert.equal(decision.refuse, true, branch);
    if (decision.refuse) {
      assert.equal(decision.reason, 'protected', branch);
      assert.equal(decision.target?.toLowerCase(), 'trunk', branch);
    }
    const r = await post('/api/git-remote/protproj/push', { branch });
    assert.equal(r.status, 403, `branch=${JSON.stringify(branch)} → ${JSON.stringify(r.json)}`);
    assert.equal(r.json.code, 'git_protected_branch');
    assert.equal((r.json.params as { detail: string }).detail.toLowerCase(), 'trunk');
  }
});

test('leading +, refs/remotes, and surrounding spaces are refused without reinterpretation', async () => {
  for (const branch of ['+feature', 'refs/remotes/upstream/feature', ' feature ']) {
    const decision = await decidePushTarget(work, branch);
    assert.equal(decision.refuse, true, branch);
    if (decision.refuse) assert.equal(decision.reason, 'undetermined', branch);
    const r = await post('/api/git-remote/protproj/push', { branch });
    assert.ok(r.status === 400 || r.status === 403, JSON.stringify(r.json));
    assert.ok(
      r.json.code === 'git_push_target_unknown' || r.json.code === 'git_protected_branch',
      JSON.stringify(r.json),
    );
  }
});

// --- Point 2: default branch from the push target remote ---

test('default branch is read from the push target remote (upstream, not a hard-coded origin)', async () => {
  const def = await remoteDefaultBranch(work, 'upstream');
  assert.equal(def.status, 'ok');
  if (def.status === 'ok') assert.equal(def.name, 'trunk');
  assert.equal(await resolvePushRemote(work, 'feature'), 'upstream');
  const decision = await decidePushTarget(work, 'trunk');
  assert.equal(decision.refuse, true);
  if (decision.refuse) {
    assert.equal(decision.reason, 'protected');
    assert.equal(decision.target, 'trunk');
  }
});

test('a branch that is the default of the body remote is protected whatever its name', async () => {
  const second = join(dir, 'second.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'develop', second]);
  git(work, 'remote', 'add', 'mirror', second);
  try {
    git(work, 'push', '-q', 'mirror', 'trunk:develop');
    git(work, 'fetch', '-q', 'mirror');
    // Point the local remote HEAD so default is develop on mirror.
    git(work, 'remote', 'set-head', 'mirror', 'develop');
    const decision = await decidePushTarget(work, 'develop', { remote: 'mirror' });
    assert.equal(decision.refuse, true);
    if (decision.refuse) {
      assert.equal(decision.reason, 'protected');
      assert.equal(decision.target, 'develop');
    }
    const r = await post('/api/git-remote/protproj/push', { branch: 'develop', remote: 'mirror' });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'git_protected_branch');
    assert.equal((r.json.params as { detail: string }).detail, 'develop');
  } finally {
    git(work, 'remote', 'remove', 'mirror');
  }
});

test('delete refuses a branch that is the default of any declared remote', async () => {
  const decision = await decideDeleteTarget(work, 'trunk');
  assert.equal(decision.refuse, true);
  if (decision.refuse) assert.equal(decision.reason, 'protected');
  const r = await post('/api/git/delete-branch', { slug: 'protproj', branch: 'trunk', force: true });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'git_protected_branch');
});

// --- Point 3: async / ls-remote failure / delete offline-safe ---

test('ls-remote failure on push refuses as undetermined', async () => {
  const ghost = mkdtempSync(join(tmpdir(), 'timon-git-ghost-'));
  const ghostWork = join(ghost, 'work');
  execFileSync('git', ['init', '-q', '-b', 'feature', ghostWork]);
  git(ghostWork, 'config', 'user.email', 'test@timon.local');
  git(ghostWork, 'config', 'user.name', 'timon-test');
  writeFileSync(join(ghostWork, 'a'), 'a');
  git(ghostWork, 'add', '.');
  git(ghostWork, 'commit', '-qm', 'first');
  git(ghostWork, 'remote', 'add', 'upstream', join(ghost, 'missing.git'));
  try {
    // No local remotes/upstream/HEAD; ls-remote to a missing path fails.
    const def = await remoteDefaultBranch(ghostWork, 'upstream');
    assert.equal(def.status, 'failed');
    const decision = await decidePushTarget(ghostWork, 'feature');
    assert.equal(decision.refuse, true);
    if (decision.refuse) assert.equal(decision.reason, 'undetermined');
  } finally {
    rmSync(ghost, { recursive: true, force: true });
  }
});

test('delete still refuses main/master when remotes are unreachable', async () => {
  const offline = mkdtempSync(join(tmpdir(), 'timon-git-offline-'));
  const offlineWork = join(offline, 'work');
  execFileSync('git', ['init', '-q', '-b', 'feature', offlineWork]);
  git(offlineWork, 'config', 'user.email', 'test@timon.local');
  git(offlineWork, 'config', 'user.name', 'timon-test');
  writeFileSync(join(offlineWork, 'a'), 'a');
  git(offlineWork, 'add', '.');
  git(offlineWork, 'commit', '-qm', 'first');
  git(offlineWork, 'branch', 'main');
  git(offlineWork, 'branch', 'to-drop');
  git(offlineWork, 'remote', 'add', 'upstream', join(offline, 'missing.git'));
  try {
    const main = await decideDeleteTarget(offlineWork, 'main');
    assert.equal(main.refuse, true);
    if (main.refuse) assert.equal(main.reason, 'protected');
    const drop = await decideDeleteTarget(offlineWork, 'to-drop');
    assert.equal(drop.refuse, false);
  } finally {
    rmSync(offline, { recursive: true, force: true });
  }
});

// --- Point 4: case-insensitive names + upstream merge ---

test('main, master and the default branch are protected case-insensitively', () => {
  assert.equal(isProtectedBranchName('Trunk', 'trunk'), true);
  assert.equal(isProtectedBranchName('Master', null), true);
  assert.equal(isProtectedBranchName('feature', 'trunk'), false);
});

test('push refuses when the upstream merge target is protected (case-insensitive)', async () => {
  git(work, 'checkout', '-q', 'feature');
  git(work, 'branch', '-u', 'upstream/trunk', 'feature');
  try {
    const decision = await decidePushTarget(work, 'feature');
    assert.equal(decision.refuse, true);
    if (decision.refuse) {
      assert.equal(decision.reason, 'protected');
      assert.equal(decision.target?.toLowerCase(), 'trunk');
    }
    const r = await post('/api/git-remote/protproj/push', { branch: 'feature' });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'git_protected_branch');
  } finally {
    git(work, 'branch', '--unset-upstream', 'feature');
  }
});

test('destinationHintFromRef reads merge-style refs for the upstream check', () => {
  assert.equal(destinationHintFromRef('refs/heads/Trunk'), 'Trunk');
  assert.equal(destinationHintFromRef('refs/heads/main'), 'main');
});

// --- Point 5: error detail is the branch name; undetermined uses its own code ---

test('protected error detail is the branch name only', async () => {
  const r = await post('/api/git-remote/protproj/push', { branch: 'trunk' });
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'git_protected_branch');
  assert.equal((r.json.params as { detail: string }).detail, 'trunk');
  assert.match(r.json.error as string, /trunk/);
});

test('undetermined push target uses git_push_target_unknown without params', async () => {
  const r = await post('/api/git-remote/protproj/push', { branch: 'HEAD:' });
  assert.equal(r.status, 400);
  assert.equal(r.json.code, 'git_push_target_unknown');
  assert.equal(r.json.params, undefined);
});

// --- Happy path ---

test('push of the current branch refuses when it is protected', async () => {
  git(work, 'checkout', '-q', 'trunk');
  const r = await post('/api/git-remote/protproj/push', {});
  assert.equal(r.status, 403);
  assert.equal(r.json.code, 'git_protected_branch');
  assert.equal((r.json.params as { detail: string }).detail, 'trunk');
});

test('a feature branch still pushes and deletes against the local bare repository', async () => {
  git(work, 'checkout', '-q', 'feature');
  const push = await post('/api/git-remote/protproj/push', { branch: 'feature' });
  assert.equal(push.status, 200, JSON.stringify(push.json));
  assert.equal(git(bare, 'rev-parse', 'refs/heads/feature'), git(work, 'rev-parse', 'HEAD'));

  git(work, 'branch', '-q', 'to-drop');
  const del = await post('/api/git/delete-branch', { slug: 'protproj', branch: 'to-drop' });
  assert.equal(del.status, 200, JSON.stringify(del.json));
  assert.equal(git(work, 'branch', '--list', 'to-drop'), '');
});

test('delete-branch refuses main/master including force', async () => {
  for (const body of [
    { slug: 'protproj', branch: 'main' },
    { slug: 'protproj', branch: 'refs/heads/main' },
    { slug: 'protproj', branch: 'MASTER', force: true },
  ]) {
    const r = await post('/api/git/delete-branch', body);
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.equal(r.json.code, 'git_protected_branch');
  }
});

test('a remote whose name holds a slash keeps its default branch protected', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'timon-git-slash-remote-'));
  try {
    execFileSync('git', ['init', '-q', '-b', 'work', repo]);
    git(repo, 'remote', 'add', 'team/fork', join(repo, 'gone.git'));
    git(repo, 'symbolic-ref', 'refs/remotes/team/fork/HEAD', 'refs/remotes/team/fork/trunk');
    const decision = await decidePushTarget(repo, 'trunk', { remote: 'team/fork' });
    assert.deepEqual(decision, { refuse: true, reason: 'protected', target: 'trunk' });
    assert.equal((await decideDeleteTarget(repo, 'trunk')).refuse, true);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('the default branch is asked at the remote: a stale or planted local HEAD does not lift it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'timon-git-stale-head-'));
  try {
    const far = join(root, 'far.git');
    const repo = join(root, 'repo');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'develop', far]);
    execFileSync('git', ['init', '-q', '-b', 'develop', repo]);
    git(repo, 'remote', 'add', 'origin', far);
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first');
    git(repo, 'push', '-q', 'origin', 'develop');
    git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/decoy');
    assert.deepEqual(await decidePushTarget(repo, 'develop'), { refuse: true, reason: 'protected', target: 'develop' });
    assert.deepEqual(await decidePushTarget(repo, 'decoy'), { refuse: true, reason: 'protected', target: 'decoy' });
    assert.equal((await decideDeleteTarget(repo, 'develop')).refuse, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an upstream on main does not stop a push of the branch to another remote', async () => {
  const root = mkdtempSync(join(tmpdir(), 'timon-git-mirror-'));
  try {
    const repo = join(root, 'repo');
    execFileSync('git', ['init', '-q', '-b', 'feature', repo]);
    for (const name of ['origin', 'mirror']) {
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, name)]);
      git(repo, 'remote', 'add', name, join(root, name));
    }
    git(repo, 'config', 'branch.feature.remote', 'origin');
    git(repo, 'config', 'branch.feature.merge', 'refs/heads/main');
    assert.equal((await decidePushTarget(repo, 'feature', { remote: 'mirror' })).refuse, false);
    assert.equal((await decidePushTarget(repo, 'feature', { remote: 'origin' })).refuse, true);
    assert.equal((await decidePushTarget(repo, 'feature')).refuse, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a push address apart from the fetch address is refused: its default branch cannot be known', async () => {
  const root = mkdtempSync(join(tmpdir(), 'timon-git-pushurl-'));
  try {
    const repo = join(root, 'repo');
    execFileSync('git', ['init', '-q', '-b', 'develop', repo]);
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first');
    for (const [name, head] of [['fetch.git', 'trunk'], ['push.git', 'develop']] as const) {
      execFileSync('git', ['init', '-q', '--bare', '-b', head, join(root, name)]);
      git(repo, 'push', '-q', join(root, name), `develop:${head}`);
    }
    git(repo, 'remote', 'add', 'origin', join(root, 'fetch.git'));
    assert.equal((await decidePushTarget(repo, 'feature')).refuse, false);
    const undetermined = (target: string) => ({ refuse: true, reason: 'undetermined', target });
    git(repo, 'config', 'remote.origin.pushurl', join(root, 'push.git'));
    for (const branch of ['develop', 'feature']) assert.deepEqual(await decidePushTarget(repo, branch), undetermined(branch));
    assert.deepEqual(await decidePushTarget(repo, 'trunk'), { refuse: true, reason: 'protected', target: 'trunk' });
    // A deletion counts both ends.
    for (const branch of ['develop', 'trunk']) assert.equal((await decideDeleteTarget(repo, branch)).refuse, true, branch);
    assert.equal((await decideDeleteTarget(repo, 'feature')).refuse, false);
    git(repo, 'config', '--unset', 'remote.origin.pushurl');
    // A rewrite rule for pushes only, and a second url, are separate addresses too.
    const base = root.replaceAll('\\', '/');
    git(repo, 'remote', 'set-url', 'origin', `${base}/fetch.git`);
    git(repo, 'config', `url.${base}/push.git.pushInsteadOf`, `${base}/fetch.git`);
    assert.deepEqual(await decidePushTarget(repo, 'feature'), undetermined('feature'));
    git(repo, 'config', '--unset', `url.${base}/push.git.pushInsteadOf`);
    assert.equal((await decidePushTarget(repo, 'feature')).refuse, false);
    git(repo, 'remote', 'set-url', '--add', 'origin', `${base}/push.git`);
    assert.deepEqual(await decidePushTarget(repo, 'feature'), undetermined('feature'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('remotes git refuses to list are not no remotes: push and deletion are refused', async () => {
  const root = mkdtempSync(join(tmpdir(), 'timon-git-list-'));
  try {
    const repo = join(root, 'repo');
    execFileSync('git', ['init', '-q', '-b', 'feature', repo]);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'trunk', join(root, 'origin.git')]);
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first');
    git(repo, 'push', '-q', join(root, 'origin.git'), 'feature:trunk');
    git(repo, 'remote', 'add', 'origin', join(root, 'origin.git'));
    assert.equal((await decideDeleteTarget(repo, 'trunk')).refuse, true);
    git(repo, 'config', 'remote.origin.receivepack', 'git-receive-pack');
    assert.equal((await decideDeleteTarget(repo, 'trunk')).refuse, true);
    assert.equal((await decidePushTarget(repo, 'feature', { remote: 'origin' })).refuse, true);
    assert.equal((await decidePushTarget(repo, 'feature')).refuse, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the question runs the git of the host: a planted ssh command is not executed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'timon-git-neutral-'));
  try {
    const repo = join(root, 'repo');
    const mark = join(root, 'ran').replaceAll('\\', '/');
    execFileSync('git', ['init', '-q', '-b', 'feature', repo]);
    git(repo, 'remote', 'add', 'origin', 'ssh://nobody@127.0.0.1:1/app.git');
    git(repo, 'config', 'core.sshCommand', `sh -c 'echo ran > "${mark}"; exit 1' --`);
    assert.equal((await decidePushTarget(repo, 'feature')).refuse, true);
    assert.equal(existsSync(mark), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A remote with branches but no HEAD (HEAD on a branch with no commit yet)
// cannot say which branch is its default: refused, never assumed free. A
// remote with no branch at all has nothing to protect yet.
test('a remote with branches but no default branch refuses the upload', async () => {
  const root = mkdtempSync(join(tmpdir(), 'timon-git-nohead-'));
  try {
    const repo = join(root, 'repo');
    const bare = join(root, 'origin.git');
    execFileSync('git', ['init', '-q', '-b', 'trunk', repo]);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'trunk', bare]);
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first');
    git(repo, 'branch', 'feature');
    git(repo, 'remote', 'add', 'origin', bare);
    assert.equal((await decidePushTarget(repo, 'feature')).refuse, false, 'an empty remote has nothing to protect');
    git(repo, 'push', '-q', bare, 'trunk:other');
    const trunk = await decidePushTarget(repo, 'trunk');
    assert.equal(trunk.refuse, true, 'the unborn default of a remote with branches');
    const feature = await decidePushTarget(repo, 'feature');
    assert.equal(feature.refuse, true, 'any branch while the remote names no default');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
