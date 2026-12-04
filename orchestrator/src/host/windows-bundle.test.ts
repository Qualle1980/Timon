import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-windows-bundle-'));
process.env.TIMON_HOME = join(ROOT, 'home');
// Every git in this file, the module's included, sees only the configuration a test writes.
const EMPTY_GLOBAL = join(ROOT, 'empty.gitconfig');
writeFileSync(EMPTY_GLOBAL, '');
process.env.GIT_CONFIG_GLOBAL = EMPTY_GLOBAL;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const { createBaseBundle, ensureTaskBranch, importResultBundle } = await import('./windows-bundle.js');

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

/** A source repository: base A on `main`, result B on `feature` (A ← B), sibling D on `other` (A ← D). */
function fixture() {
  const dir = join(ROOT, `case-${++counter}`);
  mkdirSync(dir, { recursive: true });
  const repo = join(dir, 'src');
  git(dir, 'init', '-q', '-b', 'main', repo);
  const a = commit(repo, 'a.txt', 'a\n', 'A');
  git(repo, 'checkout', '-q', '-b', 'feature');
  const b = commit(repo, 'b.txt', 'b\n'.repeat(2000), 'B');
  git(repo, 'checkout', '-q', '-b', 'other', a);
  const d = commit(repo, 'd.txt', 'd\n', 'D');
  git(repo, 'checkout', '-q', 'main');
  const slotOut = join(dir, 'slot', 'out');
  mkdirSync(slotOut, { recursive: true });
  const source = join(slotOut, 'result.bundle');
  git(repo, 'bundle', 'create', '-q', source, 'feature', 'other');
  const missionId = `m${counter}`;
  const opts = {
    source, missionId, expectedSha: b, baseSha: a, branch: 'feature', maxBytes: 10 * 1024 * 1024,
    quarantineDir: join(dir, 'quarantine'), stagingRepo: join(dir, 'staging.git'),
  };
  const quarantined = join(opts.quarantineDir, `${missionId}.bundle`);
  return { dir, repo, a, b, d, source, opts, quarantined, ref: `refs/timon/staging/${missionId}` };
}

function refOf(stagingRepo: string, ref: string): string | null {
  const r = spawnSync('git', ['--git-dir', stagingRepo, 'rev-parse', '--verify', '-q', ref], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

test('a good bundle is imported to refs/timon/staging/<id> at the reported SHA, the copy removed (catches: no import, wrong ref, copy left)', { skip: !hasGit }, async () => {
  const f = fixture();
  const r = await importResultBundle(f.opts);
  assert.deepEqual(r, { ok: true, sha: f.b, ref: f.ref, reused: false });
  assert.equal(refOf(f.opts.stagingRepo, f.ref), f.b);
  assert.equal(existsSync(f.quarantined), false);
});

test('createBaseBundle writes <inDir>/base.bundle of the base and reports its SHA (catches: bundle of the wrong ref)', { skip: !hasGit }, async () => {
  const f = fixture();
  const inDir = join(f.dir, 'slot', 'in');
  const out = await createBaseBundle({ repo: f.repo, baseRef: 'main', inDir, missionId: f.opts.missionId });
  assert.equal(out.path, join(inDir, 'base.bundle'));
  assert.equal(out.baseSha, f.a);
  const clone = join(f.dir, 'clone');
  git(f.dir, 'clone', '-q', '-b', 'main', out.path, clone);
  assert.equal(git(clone, 'rev-parse', 'HEAD'), f.a);
});

test('ensureTaskBranch makes timon/task/<id> at the base, the bundle of it clones on that branch, main untouched (catches: a worker cloning and committing on main)', { skip: !hasGit }, async () => {
  const f = fixture();
  const branch = 'timon/task/1111-aaaa';
  const sha = await ensureTaskBranch({ repo: f.repo, branch, baseRef: 'main' });
  assert.equal(sha, f.a);
  assert.equal(git(f.repo, 'rev-parse', `refs/heads/${branch}`), f.a);
  const inDir = join(f.dir, 'slot', 'in');
  const out = await createBaseBundle({ repo: f.repo, baseRef: branch, inDir, missionId: f.opts.missionId });
  const clone = join(f.dir, 'clone-task');
  git(f.dir, 'clone', '-q', '-b', branch, out.path, clone);
  assert.equal(git(clone, 'rev-parse', '--abbrev-ref', 'HEAD'), branch);
  commit(clone, 'w.txt', 'worker\n', 'W');
  assert.equal(git(f.repo, 'rev-parse', 'main'), f.a);
});

test('a code task\'s bundle carries the base too: the clone is on the task branch, origin/main is the current base and merges in (catches: live test F8, "there is no ref main")', { skip: !hasGit }, async () => {
  const f = fixture();
  const branch = 'timon/task/2222-bbbb';
  await ensureTaskBranch({ repo: f.repo, branch, baseRef: 'main' });
  // The task branch and main diverge on the same file: the conflict the General hit.
  git(f.repo, 'checkout', '-q', branch);
  const start = commit(f.repo, 'c.txt', 'task\n', 'T');
  git(f.repo, 'checkout', '-q', 'main');
  const mainNow = commit(f.repo, 'c.txt', 'main\n', 'M');

  const inDir = join(f.dir, 'slot', 'in');
  const out = await createBaseBundle({ repo: f.repo, baseRef: branch, inDir, missionId: f.opts.missionId, alsoRef: 'main' });
  assert.equal(out.baseSha, start, 'the base the landing checks is the task branch, not main');
  assert.deepEqual(out.carried, { sha: mainNow, ref: 'refs/heads/main' });
  const heads = git(f.repo, 'bundle', 'list-heads', out.path).split(/\r?\n/).map((l) => l.trim()).sort();
  assert.deepEqual(heads, [`${mainNow} refs/heads/main`, `${start} refs/heads/${branch}`].sort());

  const clone = join(f.dir, 'clone-carried');
  git(f.dir, 'clone', '-q', '--branch', branch, out.path, clone);
  assert.equal(git(clone, 'rev-parse', '--abbrev-ref', 'HEAD'), branch);
  assert.equal(git(clone, 'rev-parse', 'origin/main'), mainNow);
  const merge = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'merge', '-q', 'origin/main'], { cwd: clone, encoding: 'utf8' });
  assert.notEqual(merge.status, 0, 'the conflict shows up in the worker copy');
  writeFileSync(join(clone, 'c.txt'), 'task and main\n');
  git(clone, 'add', 'c.txt');
  git(clone, 'commit', '-q', '--no-edit');
  const result = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'merge-base', '--is-ancestor', start, result);
  git(clone, 'merge-base', '--is-ancestor', mainNow, result);
  assert.equal(git(f.repo, 'rev-parse', 'main'), mainNow, 'the user\'s main is untouched');
});

test('createBaseBundle without a carried ref keeps one head, and refuses a carried ref that is no ref (catches: a bundle of the wrong ref)', { skip: !hasGit }, async () => {
  const f = fixture();
  const inDir = join(f.dir, 'slot', 'in');
  const same = await createBaseBundle({ repo: f.repo, baseRef: 'main', inDir, missionId: f.opts.missionId, alsoRef: 'main' });
  assert.equal(same.baseSha, f.a);
  assert.equal(same.carried, null);
  assert.equal(git(f.repo, 'bundle', 'list-heads', same.path).split(/\r?\n/).length, 1);
  await assert.rejects(createBaseBundle({ repo: f.repo, baseRef: 'feature', inDir, missionId: f.opts.missionId, alsoRef: '--all' }), /bad carried ref/);
  await assert.rejects(createBaseBundle({ repo: f.repo, baseRef: 'feature', inDir, missionId: f.opts.missionId, alsoRef: 'nope' }), /base bundle failed/);
});

test('ensureTaskBranch leaves an existing task branch where it is (catches: a repair round reset onto the base)', { skip: !hasGit }, async () => {
  const f = fixture();
  const branch = 'timon/task/2222-bbbb';
  git(f.repo, 'branch', branch, f.b);
  assert.equal(await ensureTaskBranch({ repo: f.repo, branch, baseRef: 'main' }), f.b);
  assert.equal(git(f.repo, 'rev-parse', `refs/heads/${branch}`), f.b);
});

test('ensureTaskBranch refuses a name outside timon/task/ or with injection, and a missing base (catches: a worker branch on main or a ref option)', { skip: !hasGit }, async () => {
  const f = fixture();
  for (const branch of ['main', 'timon/task/../main', '-x', 'timon/task/a b']) {
    await assert.rejects(ensureTaskBranch({ repo: f.repo, branch, baseRef: 'main' }), /task branch refused/);
  }
  await assert.rejects(ensureTaskBranch({ repo: f.repo, branch: 'timon/task/3333', baseRef: 'nope' }), /base nope not found/);
  assert.equal(git(f.repo, 'rev-parse', 'main'), f.a);
});

test('a bundle with flipped bytes is refused as verify_failed (catches: verify skipped, pack never checked)', { skip: !hasGit }, async () => {
  const f = fixture();
  const bytes = readFileSync(f.source);
  const at = bytes.length - 100;
  bytes[at] = bytes[at]! ^ 0xff;
  writeFileSync(f.source, bytes);
  const r = await importResultBundle(f.opts);
  assert.equal(!r.ok && r.code, 'verify_failed');
  assert.equal(refOf(f.opts.stagingRepo, f.ref), null);
  assert.equal(existsSync(f.quarantined), false);
});

test('a truncated bundle is refused as verify_failed (catches: a partial copy accepted)', { skip: !hasGit }, async () => {
  const f = fixture();
  const bytes = readFileSync(f.source);
  writeFileSync(f.source, bytes.subarray(0, bytes.length - 37));
  const r = await importResultBundle(f.opts);
  assert.equal(!r.ok && r.code, 'verify_failed');
  assert.equal(refOf(f.opts.stagingRepo, f.ref), null);
});

test('a bundle above maxBytes is refused as too_large before any copy (catches: size limit ignored)', { skip: !hasGit }, async () => {
  const f = fixture();
  const r = await importResultBundle({ ...f.opts, maxBytes: statSync(f.source).size - 1 });
  assert.equal(!r.ok && r.code, 'too_large');
  assert.equal(existsSync(f.quarantined), false);
});

test('a symbolic link as source is refused (catches: lstat replaced by stat, link followed)', { skip: !hasGit }, async (t) => {
  const f = fixture();
  const real = join(f.dir, 'elsewhere.bundle');
  writeFileSync(real, readFileSync(f.source));
  rmSync(f.source);
  try {
    symlinkSync(real, f.source, 'file');
  } catch (error) {
    if (process.platform === 'win32') return t.skip(`no symlink privilege: ${(error as Error).message}`);
    throw error;
  }
  const r = await importResultBundle(f.opts);
  assert.equal(!r.ok && r.code, 'reparse');
  assert.equal(refOf(f.opts.stagingRepo, f.ref), null);
});

test('a reported SHA other than the bundle\'s is refused and the staging ref removed (catches: SHA taken on trust)', { skip: !hasGit }, async () => {
  const f = fixture();
  const r = await importResultBundle({ ...f.opts, expectedSha: f.d });
  assert.equal(!r.ok && r.code, 'sha_mismatch');
  assert.equal(refOf(f.opts.stagingRepo, f.ref), null);
});

test('a base that is no ancestor of the result is refused (catches: ancestry not checked)', { skip: !hasGit }, async () => {
  const f = fixture();
  const r = await importResultBundle({ ...f.opts, baseSha: f.d });
  assert.equal(!r.ok && r.code, 'base_not_ancestor');
  assert.equal(refOf(f.opts.stagingRepo, f.ref), null);
});

test('hooks and core.fsmonitor of the source repo and the global configuration never run (catches: git without neutral -c)', { skip: !hasGit }, async () => {
  const f = fixture();
  const canary = join(f.dir, 'canary.txt').replace(/\\/g, '/');
  const script = `#!/bin/sh\necho ran >> "${canary}"\nexit 0\n`;
  const plant = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    for (const name of ['post-checkout', 'reference-transaction', 'pre-auto-gc', 'post-index-change']) {
      writeFileSync(join(dir, name), script);
      chmodSync(join(dir, name), 0o755);
    }
  };
  plant(join(f.repo, '.git', 'hooks'));
  const evilHooks = join(f.dir, 'evil-hooks');
  plant(evilHooks);
  const monitor = join(f.dir, 'fsmonitor.sh');
  writeFileSync(monitor, script);
  chmodSync(monitor, 0o755);
  git(f.repo, 'config', 'core.fsmonitor', monitor.replace(/\\/g, '/'));
  const evilGlobal = join(f.dir, 'evil.gitconfig');
  writeFileSync(evilGlobal, `[core]\n\thooksPath = ${evilHooks.replace(/\\/g, '/')}\n\tfsmonitor = ${monitor.replace(/\\/g, '/')}\n`);
  // The staging repository exists already, with the same hooks planted.
  git(f.dir, 'init', '-q', '--bare', f.opts.stagingRepo);
  plant(join(f.opts.stagingRepo, 'hooks'));
  process.env.GIT_CONFIG_GLOBAL = evilGlobal;
  try {
    // Control: plain git does run them, so a missing canary below means something.
    git(f.repo, 'checkout', '-q', '-b', 'control');
    assert.ok(existsSync(canary), 'the planted hook must run under plain git');
    rmSync(canary);
    const base = await createBaseBundle({ repo: f.repo, baseRef: 'main', inDir: join(f.dir, 'slot', 'in'), missionId: f.opts.missionId });
    const r = await importResultBundle({ ...f.opts, baseBundle: base.path });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(existsSync(canary), false, 'a hook or fsmonitor ran');
  } finally {
    process.env.GIT_CONFIG_GLOBAL = EMPTY_GLOBAL;
  }
});

test('verify and fetch read the quarantine copy, not the source (catches: source re-read after the copy)', { skip: !hasGit }, async () => {
  const f = fixture();
  let copied: Buffer | null = null;
  const r = await importResultBundle(f.opts, {
    afterCopy: () => {
      copied = readFileSync(f.quarantined);
      writeFileSync(f.source, Buffer.from('garbage, not a bundle\n'));
      rmSync(f.source);
    },
  });
  assert.deepEqual(r, { ok: true, sha: f.b, ref: f.ref, reused: false });
  assert.ok(copied, 'the copy existed after the copy step');
});

test('a second call for the same SHA is ok without a new fetch (catches: re-import, quarantine overwrite)', { skip: !hasGit }, async () => {
  const f = fixture();
  assert.equal((await importResultBundle(f.opts)).ok, true);
  rmSync(f.source);
  const r = await importResultBundle(f.opts);
  assert.deepEqual(r, { ok: true, sha: f.b, ref: f.ref, reused: true });
  assert.equal(existsSync(f.quarantined), false);
});

test('the same mission submits a second result with a new SHA after a success (catches: stale copy or old ref blocking it)', { skip: !hasGit }, async () => {
  const f = fixture();
  assert.equal((await importResultBundle(f.opts)).ok, true);
  // A copy an interrupted attempt left behind must not block the next one.
  mkdirSync(f.opts.quarantineDir, { recursive: true });
  writeFileSync(f.quarantined, 'stale');
  git(f.repo, 'checkout', '-q', 'feature');
  const e = commit(f.repo, 'e.txt', 'e\n', 'E');
  git(f.repo, 'checkout', '-q', 'main');
  rmSync(f.source);
  git(f.repo, 'bundle', 'create', '-q', f.source, 'feature');
  const r = await importResultBundle({ ...f.opts, expectedSha: e });
  assert.deepEqual(r, { ok: true, sha: e, ref: f.ref, reused: false });
  assert.equal(refOf(f.opts.stagingRepo, f.ref), e);
});

test('a result cut at the base (base..branch) is imported into an empty staging repo through the base bundle (catches: prerequisite never supplied)', { skip: !hasGit }, async () => {
  const f = fixture();
  rmSync(f.source);
  git(f.repo, 'bundle', 'create', '-q', f.source, 'main..feature');
  const base = await createBaseBundle({ repo: f.repo, baseRef: 'main', inDir: join(f.dir, 'slot', 'in'), missionId: f.opts.missionId });
  const r = await importResultBundle({ ...f.opts, baseBundle: base.path });
  assert.deepEqual(r, { ok: true, sha: f.b, ref: f.ref, reused: false });
  assert.equal(refOf(f.opts.stagingRepo, `refs/timon/base/${f.opts.missionId}`), f.a);
});

test('a result cut at the base without a base bundle is refused as fetch_failed with a clear reason (catches: a vague verify error)', { skip: !hasGit }, async () => {
  const f = fixture();
  rmSync(f.source);
  git(f.repo, 'bundle', 'create', '-q', f.source, 'main..feature');
  const r = await importResultBundle(f.opts);
  assert.equal(!r.ok && r.code, 'fetch_failed');
  assert.match(!r.ok ? r.reason : '', /prerequisite.*no base bundle/);
  assert.equal(refOf(f.opts.stagingRepo, f.ref), null);
});

test('a mission id that is no safe ref or file name is refused (catches: path or ref injection)', { skip: !hasGit }, async () => {
  const f = fixture();
  for (const missionId of ['../x', 'a/b', '-x', 'a..b', 'x.lock', '']) {
    const r = await importResultBundle({ ...f.opts, missionId });
    assert.equal(!r.ok && r.code, 'bad_input', missionId);
  }
});
