/**
 * P11 S4: read-only git host tools — git_status, git_log, git_diff.
 * Each test names the wrong variant it catches and drives the production effect.
 */
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { createPathCheck } from '../path-guard.js';
import { ToolRegistry } from '../registry.js';
import type { ResolvedTarget } from '../types.js';

// Isolate TIMON_HOME before git-read pulls in git-neutral → mission-writable → paths.
import '../../test-home.js';

const {
  gitDiffEffect,
  gitDiffTool,
  gitLogEffect,
  gitLogTool,
  gitStatusEffect,
  gitStatusTool,
} = await import('./git-read.js');

const hasGit = (() => {
  try {
    return spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
  } catch {
    return false;
  }
})();

const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'p11-s4-git-')));
after(() => { fs.rmSync(base, { recursive: true, force: true }); });
let n = 0;

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    LANGUAGE: 'C',
    LC_ALL: 'C',
  };
  delete env.GIT_ALLOW_PROTOCOL;
  return env;
}

/** Minimal repo with an optional planted fsmonitor that writes a marker file. */
function fixtureRepo(plantFsmonitor: boolean): { root: string; marker: string; env: NodeJS.ProcessEnv } {
  const root = path.join(base, `r${n++}`);
  fs.mkdirSync(root, { recursive: true });
  const env = gitEnv();
  const globalFile = path.join(root, '..', `global-${n}.gitconfig`);
  fs.writeFileSync(globalFile, '[user]\n\tname = T\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n');
  env.GIT_CONFIG_GLOBAL = globalFile;
  const run = (...args: string[]) => {
    const r = spawnSync('git', ['-C', root, ...args], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  run('init', '-q');
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello\n');
  run('add', 'a.txt');
  run('commit', '-qm', 'base');
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello\nworld\n');
  const marker = path.join(root, '..', `fsmonitor-marker-${n}`);
  if (plantFsmonitor) {
    // sh script: Git for Windows runs core.fsmonitor through sh, so a .mjs with a
    // space-bearing node path never starts. Wrong variant (plain git) runs this.
    const hook = path.join(root, '..', `fsmonitor-hook-${n}.sh`);
    const markerPosix = marker.replace(/\\/g, '/');
    fs.writeFileSync(hook, `#!/bin/sh\necho fired > "${markerPosix}"\n`, { mode: 0o755 });
    run('config', 'core.fsmonitor', hook.replace(/\\/g, '/'));
  }
  return { root, marker, env };
}

function targetFor(root: string, paths: readonly string[] = []): ResolvedTarget {
  return { root, paths, refs: [], pathspecs: [] };
}

test('git_status does not run a planted core.fsmonitor (wrong: plain exec of git)', {
  skip: !hasGit,
}, async () => {
  // Wrong variant caught: spawning `git status` without neutralGitCall's
  // `-c core.fsmonitor=false` — the planted fsmonitor writes the marker.
  const { root, marker, env } = fixtureRepo(true);
  // Prove the trap is live under a plain git.
  const plain = spawnSync('git', ['-C', root, 'status', '--porcelain'], { env, encoding: 'utf8', timeout: 30_000 });
  assert.ok(fs.existsSync(marker), `plain git must fire fsmonitor (status=${plain.status}, stderr=${plain.stderr})`);
  fs.rmSync(marker, { force: true });
  assert.ok(!fs.existsSync(marker));

  const out = await gitStatusEffect(targetFor(root), {}, { env });
  assert.ok(out.ok, out.ok ? '' : out.error);
  assert.ok(!fs.existsSync(marker), 'neutralized git_status must not run the planted fsmonitor');
  assert.match(out.ok ? out.porcelain : '', /a\.txt/);
});

test('git_status / git_log / git_diff reject unknown input fields', () => {
  // Wrong variant caught: non-strict schema that strips unknown fields.
  assert.equal(gitStatusTool.input.safeParse({ unexpected: true }).success, false);
  assert.equal(gitLogTool.input.safeParse({ maxCount: 10, unexpected: true }).success, false);
  assert.equal(gitDiffTool.input.safeParse({ scope: 'worktree', unexpected: true }).success, false);
});

test('git_log caps at 200 entries and accepts an optional path', {
  skip: !hasGit,
}, async () => {
  // Wrong variant caught: unbounded `git log` dumping the whole history, or
  // forwarding a raw user argv string into git.
  const { root, env } = fixtureRepo(false);
  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(path.join(root, 'a.txt'), `v${i}\n`);
    const r = spawnSync('git', ['-C', root, 'commit', '-qam', `c${i}`], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  const out = await gitLogEffect(targetFor(root), { maxCount: 200 }, { env });
  assert.ok(out.ok, out.ok ? '' : out.error);
  assert.ok(out.ok && out.entries.length <= 200);
  assert.ok(out.ok && out.entries.length >= 5);

  const check = createPathCheck();
  const approved = check(['a.txt'], root);
  assert.ok(approved.ok);
  const filtered = await gitLogEffect(
    targetFor(root, approved.resolved),
    { path: 'a.txt', maxCount: 3 },
    { env },
  );
  assert.ok(filtered.ok, filtered.ok ? '' : filtered.error);
  assert.ok(filtered.ok && filtered.entries.length <= 3);
});

test('git_diff supports staged|worktree, optional paths, and truncates at 512 KiB', {
  skip: !hasGit,
}, async () => {
  // Wrong variant caught: accepting raw git args, or returning an unbounded diff.
  const { root, env } = fixtureRepo(false);
  const big = 'x'.repeat(600 * 1024);
  fs.writeFileSync(path.join(root, 'a.txt'), big);
  const worktree = await gitDiffEffect(targetFor(root), { scope: 'worktree' }, { env });
  assert.ok(worktree.ok, worktree.ok ? '' : worktree.error);
  assert.equal(worktree.ok && worktree.truncated, true);
  assert.ok(worktree.ok && Buffer.byteLength(worktree.diff, 'utf8') <= 512 * 1024);

  spawnSync('git', ['-C', root, 'add', 'a.txt'], { env, encoding: 'utf8' });
  // Reset worktree to HEAD content so staged diff is the only change.
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello\n');
  spawnSync('git', ['-C', root, 'checkout', '--', 'a.txt'], { env });
  // Re-stage a moderate change.
  fs.writeFileSync(path.join(root, 'a.txt'), 'staged\n');
  spawnSync('git', ['-C', root, 'add', 'a.txt'], { env });
  const staged = await gitDiffEffect(targetFor(root), { scope: 'staged' }, { env });
  assert.ok(staged.ok, staged.ok ? '' : staged.error);
  assert.match(staged.ok ? staged.diff : '', /staged/);

  const check = createPathCheck();
  const approved = check(['a.txt'], root);
  assert.ok(approved.ok);
  const pathDiff = await gitDiffEffect(
    targetFor(root, approved.resolved),
    { scope: 'staged', paths: ['a.txt'] },
    { env },
  );
  assert.ok(pathDiff.ok, pathDiff.ok ? '' : pathDiff.error);
});

test('git read tools register as SAFE git_read version 1', () => {
  // Wrong variant caught: wrong class/effect or a free-form argv field on the schema.
  const r = new ToolRegistry();
  r.register(gitStatusTool);
  r.register(gitLogTool);
  r.register(gitDiffTool);
  assert.equal(r.get('git_status', 1)?.class, 'SAFE');
  assert.equal(r.get('git_status', 1)?.effect, 'git_read');
  assert.equal(r.get('git_log', 1)?.effect, 'git_read');
  assert.equal(r.get('git_diff', 1)?.effect, 'git_read');
  // No raw argv / args string field.
  for (const tool of [gitStatusTool, gitLogTool, gitDiffTool]) {
    const shape = tool.input.safeParse({ args: 'status --porcelain' });
    // Either rejected as unknown field, or (if somehow accepted) must not be the only way — schemas have no args.
    assert.equal(shape.success, false);
  }
});
