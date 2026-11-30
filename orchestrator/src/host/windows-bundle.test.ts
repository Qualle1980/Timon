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

const { createBaseBundle, importResultBundle } = await import('./windows-bundle.js');

const hasGit = spawnSync('git', ['--version']).status === 0;
let counter = 0;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', env: process.env,
  });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A source repository: base A on `main`, result B on `feature` (A ← B), sibling D on `other` (A ← D). */
function fixture() {
  const dir = join(ROOT, `case-${++counter}`);
  mkdirSync(dir, { recursive: true });
  const repo = join(dir, 'src');
  git(dir, 'init', '-q', '-b', 'main', repo);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', 'a.txt');
  git(repo, 'commit', '-q', '-m', 'A');
  const a = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', '-b', 'feature');
  writeFileSync(join(repo, 'b.txt'), 'b\n'.repeat(2000));
  git(repo, 'add', 'b.txt');
  git(repo, 'commit', '-q', '-m', 'B');
  const b = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', '-b', 'other', a);
  writeFileSync(join(repo, 'd.txt'), 'd\n');
  git(repo, 'add', 'd.txt');
  git(repo, 'commit', '-q', '-m', 'D');
  const d = git(repo, 'rev-parse', 'HEAD');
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
  return { dir, repo, a, b, d, source, opts, ref: `refs/timon/staging/${missionId}` };
}

function refOf(stagingRepo: string, ref: string): string | null {
  const r = spawnSync('git', ['--git-dir', stagingRepo, 'rev-parse', '--verify', '-q', ref], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

test('a good bundle is imported to refs/timon/staging/<id> at the reported SHA (catches: no import at all, wrong ref)', { skip: !hasGit }, () => {
  const f = fixture();
  const r = importResultBundle(f.opts);
  assert.deepEqual(r, { ok: true, sha: f.b, ref: f.ref, reused: false });
  assert.equal(refOf(f.opts.stagingRepo, f.ref), f.b);
  assert.ok(existsSync(join(f.opts.quarantineDir, `${f.opts.missionId}.bundle`)));
});

test('createBaseBundle writes <inDir>/base.bundle of the base and reports its SHA (catches: bundle of the wrong ref)', { skip: !hasGit }, () => {
  const f = fixture();
  const inDir = join(f.dir, 'slot', 'in');
  const out = createBaseBundle({ repo: f.repo, baseRef: 'main', inDir, missionId: f.opts.missionId });
  assert.equal(out.path, join(inDir, 'base.bundle'));
  assert.equal(out.baseSha, f.a);
  const clone = join(f.dir, 'clone');
  git(f.dir, 'clone', '-q', '-b', 'main', out.path, clone);
  assert.equal(git(clone, 'rev-parse', 'HEAD'), f.a);
});

test('a bundle with flipped bytes is refused as verify_failed (catches: verify skipped, pack never checked)', { skip: !hasGit }, () => {
  const f = fixture();
  const bytes = readFileSync(f.source);
  const at = bytes.length - 100;
  bytes[at] = bytes[at]! ^ 0xff;
  writeFileSync(f.source, bytes);
  const r = importResultBundle(f.opts);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.code, 'verify_failed');
  assert.equal(refOf(f.opts.stagingRepo, f.ref), null);
});

test('a truncated bundle is refused as verify_failed (catches: a partial copy accepted)', { skip: !hasGit }, () => {
  const f = fixture();
  const bytes = readFileSync(f.source);
  writeFileSync(f.source, bytes.subarray(0, bytes.length - 37));
  const r = importResultBundle(f.opts);
  assert.equal(!r.ok && r.code, 'verify_failed');
  assert.equal(refOf(f.opts.stagingRepo, f.ref), null);
});

test('a bundle above maxBytes is refused as too_large before any copy (catches: size limit ignored)', { skip: !hasGit }, () => {
  const f = fixture();
  const r = importResultBundle({ ...f.opts, maxBytes: statSync(f.source).size - 1 });
  assert.equal(!r.ok && r.code, 'too_large');
  assert.equal(existsSync(join(f.opts.quarantineDir, `${f.opts.missionId}.bundle`)), false);
});

test('a symbolic link as source is refused (catches: lstat replaced by stat, link followed)', { skip: !hasGit }, (t) => {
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
  const r = importResultBundle(f.opts);
  assert.equal(!r.ok && r.code, 'reparse');
  assert.equal(refOf(f.opts.stagingRepo, f.ref), null);
});

test('a reported SHA other than the bundle\'s is refused and the staging ref removed (catches: SHA taken on trust)', { skip: !hasGit }, () => {
  const f = fixture();
  const r = importResultBundle({ ...f.opts, expectedSha: f.d });
  assert.equal(!r.ok && r.code, 'sha_mismatch');
  assert.equal(refOf(f.opts.stagingRepo, f.ref), null);
});

test('a base that is no ancestor of the result is refused (catches: ancestry not checked)', { skip: !hasGit }, () => {
  const f = fixture();
  const r = importResultBundle({ ...f.opts, baseSha: f.d });
  assert.equal(!r.ok && r.code, 'base_not_ancestor');
  assert.equal(refOf(f.opts.stagingRepo, f.ref), null);
});

test('hooks and core.fsmonitor of the source repo and the global configuration never run (catches: git without neutral -c)', { skip: !hasGit }, () => {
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
    createBaseBundle({ repo: f.repo, baseRef: 'main', inDir: join(f.dir, 'slot', 'in'), missionId: f.opts.missionId });
    const r = importResultBundle(f.opts);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(existsSync(canary), false, 'a hook or fsmonitor ran');
  } finally {
    process.env.GIT_CONFIG_GLOBAL = EMPTY_GLOBAL;
  }
});

test('verify and fetch read the quarantine copy, not the source (catches: source re-read after the copy)', { skip: !hasGit }, () => {
  const f = fixture();
  const original = readFileSync(f.source);
  const r = importResultBundle(f.opts, {
    afterCopy: () => {
      writeFileSync(f.source, Buffer.from('garbage, not a bundle\n'));
      rmSync(f.source);
    },
  });
  assert.deepEqual(r, { ok: true, sha: f.b, ref: f.ref, reused: false });
  assert.deepEqual(readFileSync(join(f.opts.quarantineDir, `${f.opts.missionId}.bundle`)), original);
});

test('a second call for the same SHA is ok without a new fetch (catches: re-import, quarantine overwrite)', { skip: !hasGit }, () => {
  const f = fixture();
  assert.equal(importResultBundle(f.opts).ok, true);
  rmSync(f.source);
  const r = importResultBundle(f.opts);
  assert.deepEqual(r, { ok: true, sha: f.b, ref: f.ref, reused: true });
});

test('a mission id that is no safe ref or file name is refused (catches: path or ref injection)', { skip: !hasGit }, () => {
  const f = fixture();
  for (const missionId of ['../x', 'a/b', '-x', 'a..b', 'x.lock', '']) {
    const r = importResultBundle({ ...f.opts, missionId });
    assert.equal(!r.ok && r.code, 'bad_input', missionId);
  }
});
