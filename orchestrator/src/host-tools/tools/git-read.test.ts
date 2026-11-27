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

test('git_diff with a path spelled "--no-textconv" still disables the textconv driver', {
  skip: !hasGit,
}, async () => {
  // Wrong variant caught: the neutralizer scans the whole argv, takes the path
  // after `--` for the option, omits the real `--no-textconv`, and the
  // repository's textconv driver runs as Timon.
  const { root, marker, env } = fixtureRepo(false);
  const script = path.join(root, '..', `textconv-${n}.sh`);
  fs.writeFileSync(script, `#!/bin/sh\necho fired > "${marker.replace(/\\/g, '/')}"\ncat "$1"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(root, '.gitattributes'), '*.txt diff=conv\n');
  const set = spawnSync('git', ['-C', root, 'config', 'diff.conv.textconv', script.replace(/\\/g, '/')], { env, encoding: 'utf8' });
  assert.equal(set.status, 0, set.stderr);
  // The trap is live under a plain git.
  spawnSync('git', ['-C', root, 'diff', '--', 'a.txt'], { env, encoding: 'utf8', timeout: 30_000 });
  assert.ok(fs.existsSync(marker), 'plain git diff must run the textconv driver');
  fs.rmSync(marker, { force: true });

  const out = await gitDiffEffect(targetFor(root), { scope: 'worktree', paths: ['--no-textconv', 'a.txt'] }, { env });
  assert.ok(out.ok, out.ok ? '' : out.error);
  assert.match(out.ok ? out.diff : '', /world/);
  assert.ok(!fs.existsSync(marker), 'the textconv driver must not run');
});

test('git tools refuse a root that is a subfolder of a checkout', {
  skip: !hasGit,
}, async () => {
  // Wrong variant caught: git discovers the enclosing repository from the
  // subfolder and git_log / git_diff return history and changes outside the root.
  const { root, env } = fixtureRepo(false);
  const sub = path.join(root, 'sub');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'b.txt'), 'b\n');
  const log = await gitLogEffect(targetFor(sub), {}, { env });
  assert.equal(log.ok, false, 'git_log from a subfolder must be refused');
  const diff = await gitDiffEffect(targetFor(sub), { scope: 'worktree' }, { env });
  assert.equal(diff.ok, false, 'git_diff from a subfolder must be refused');
  assert.doesNotMatch(diff.ok ? diff.diff : '', /world/);
  const status = await gitStatusEffect(targetFor(sub), {}, { env });
  assert.equal(status.ok, false, 'git_status from a subfolder must be refused');
  // The checkout's own root still works.
  const own = await gitLogEffect(targetFor(root), {}, { env });
  assert.ok(own.ok, own.ok ? '' : own.error);
});

test('runNeutralGit pins discovery: ceiling at the root\'s parent, no GIT_DIR, toplevel must be the root', async () => {
  // Wrong variants caught, each on its own: (a) no GIT_CEILING_DIRECTORIES (or
  // a caller's GIT_DIR / GIT_WORK_TREE kept), so git may find an enclosing
  // repository; (b) git's reported toplevel never compared with the root, so a
  // checkout found elsewhere is used.
  const { runNeutralGit } = await import('./git-run.js');
  const root = path.join(base, `pin${n++}`);
  fs.mkdirSync(root, { recursive: true });
  const real = fs.realpathSync.native(root);
  const gitDir = path.join(real, '.git');
  fs.mkdirSync(gitDir, { recursive: true });
  const seen: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
  const fake = (top: string, dirs: { gitDir: string; commonDir: string } = { gitDir, commonDir: gitDir }) =>
    async (args: readonly string[], opts: { env: NodeJS.ProcessEnv }) => {
      seen.push({ args, env: opts.env });
      if (args.includes('rev-parse')) {
        if (args.includes('--show-toplevel')) return { code: 0, stdout: `${top}\n`, stderr: '' };
        if (args.includes('--absolute-git-dir')) return { code: 0, stdout: `${dirs.gitDir}\n`, stderr: '' };
        if (args.includes('--git-common-dir')) return { code: 0, stdout: `${dirs.commonDir}\n`, stderr: '' };
        return { code: 0, stdout: `${top}\n`, stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
  const env = { ...gitEnv(), GIT_DIR: path.join(base, 'elsewhere', '.git'), GIT_WORK_TREE: base };
  const ok = await runNeutralGit(['log', '--max-count=1'], root, { env, exec: fake(real) });
  assert.ok(ok.ok, ok.ok ? '' : ok.error);
  for (const call of seen) {
    const keys = Object.keys(call.env).map((k) => k.toUpperCase());
    assert.ok(!keys.includes('GIT_DIR') && !keys.includes('GIT_WORK_TREE'), 'a caller GIT_DIR must not reach git');
    assert.equal(call.env.GIT_CEILING_DIRECTORIES, path.dirname(real));
  }
  assert.ok(seen.some((c) => c.args.includes('log')));

  seen.length = 0;
  const refused = await runNeutralGit(['log', '--max-count=1'], root, { env, exec: fake(base) });
  assert.equal(refused.ok, false, 'a toplevel other than the root is refused');
  assert.ok(!seen.some((c) => c.args.includes('log')), 'the command itself never runs');
});

test('git_log refuses a chat root whose .git file points at another repo (wrong: toplevel-only probe)', {
  skip: !hasGit,
}, async () => {
  // Wrong variant caught: only `--show-toplevel` is checked, so a `.git` file
  // that redirects at another checkout's metadata still passes when git reports
  // the mission directory as the worktree, and git_log returns that repo's subjects.
  const foreign = fixtureRepo(false);
  const subject = `FOREIGN_PRIVATE_SUBJECT_${n}`;
  const run = (...args: string[]) => {
    const r = spawnSync('git', ['-C', foreign.root, ...args], { env: foreign.env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  fs.writeFileSync(path.join(foreign.root, 'secret.txt'), 'private\n');
  run('add', 'secret.txt');
  run('commit', '-qm', subject);

  const chatRoot = path.join(base, `chat-gitfile-${n++}`);
  fs.mkdirSync(chatRoot, { recursive: true });
  const add = spawnSync(
    'git',
    ['-C', foreign.root, 'worktree', 'add', '--detach', chatRoot],
    { env: foreign.env, encoding: 'utf8' },
  );
  assert.equal(add.status, 0, add.stderr);
  // Prove the trap: plain git_log from the chat root sees the foreign subject.
  const plain = spawnSync(
    'git',
    ['-C', chatRoot, 'log', '--max-count=5', '--format=%s'],
    { env: foreign.env, encoding: 'utf8' },
  );
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, new RegExp(subject));

  const log = await gitLogEffect(targetFor(chatRoot), { maxCount: 5 }, { env: foreign.env });
  assert.equal(log.ok, false, 'git_log must refuse a redirected .git outside the chat root');
  assert.match(log.ok ? '' : log.error, /git_dir_outside_root/);
  assert.doesNotMatch(JSON.stringify(log), new RegExp(subject));
});

test('a real task worktree (git worktree add) still runs git_log when taskWorktree is set', {
  skip: !hasGit,
}, async () => {
  // Wrong variant caught: binding absolute-git-dir / common-dir inside the
  // mission root also refuses a legitimate Timon task worktree, whose metadata
  // lives in the source repository outside the worktree folder.
  const main = fixtureRepo(false);
  const timonHome = path.join(base, `timon-home-${n++}`);
  fs.mkdirSync(timonHome, { recursive: true });
  const wt = path.join(timonHome, 'worktrees', `t-${n}`);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  const add = spawnSync(
    'git',
    ['-C', main.root, 'worktree', 'add', '-b', `timon/task/t-${n}`, wt],
    { env: main.env, encoding: 'utf8' },
  );
  assert.equal(add.status, 0, add.stderr);
  const log = await gitLogEffect(
    targetFor(wt),
    { maxCount: 5 },
    { env: main.env, taskWorktree: true, timonHome, taskSourceRepo: main.root },
  );
  assert.ok(log.ok, log.ok ? '' : log.error);
  assert.ok((log.ok ? log.entries : []).some((e) => e.subject === 'base'));
});

test('task worktree whose .git points at another repo is refused (wrong: anywhere outside TIMON_HOME)', {
  skip: !hasGit,
}, async () => {
  // Wrong variant caught: taskWorktree accepted any git metadata outside
  // TIMON_HOME, so a reused worktree folder whose `.git` file redirected at a
  // foreign checkout still returned that checkout's private commit subjects.
  const source = fixtureRepo(false);
  const foreign = fixtureRepo(false);
  const subject = `FOREIGN_TASK_WT_SUBJECT_${n}`;
  const runForeign = (...args: string[]) => {
    const r = spawnSync('git', ['-C', foreign.root, ...args], { env: foreign.env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  fs.writeFileSync(path.join(foreign.root, 'secret.txt'), 'private\n');
  runForeign('add', 'secret.txt');
  runForeign('commit', '-qm', subject);

  const timonHome = path.join(base, `timon-home-foreign-${n++}`);
  fs.mkdirSync(timonHome, { recursive: true });
  const wt = path.join(timonHome, 'worktrees', `t-foreign-${n}`);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  // Attach the "task worktree" folder to the FOREIGN repo, not the task source.
  const add = spawnSync(
    'git',
    ['-C', foreign.root, 'worktree', 'add', '-b', `timon/task/foreign-${n}`, wt],
    { env: foreign.env, encoding: 'utf8' },
  );
  assert.equal(add.status, 0, add.stderr);
  const plain = spawnSync(
    'git',
    ['-C', wt, 'log', '--max-count=5', '--format=%s'],
    { env: foreign.env, encoding: 'utf8' },
  );
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, new RegExp(subject));

  const log = await gitLogEffect(
    targetFor(wt),
    { maxCount: 5 },
    { env: foreign.env, taskWorktree: true, timonHome, taskSourceRepo: source.root },
  );
  assert.equal(log.ok, false, 'git_log must refuse metadata that is not the task source repo');
  assert.match(log.ok ? '' : log.error, /git_dir_outside_root/);
  assert.doesNotMatch(JSON.stringify(log), new RegExp(subject));

  // Unknown source repo also refuses (no silent fallback to "outside TIMON_HOME").
  const noSource = await gitLogEffect(
    targetFor(wt),
    { maxCount: 5 },
    { env: foreign.env, taskWorktree: true, timonHome },
  );
  assert.equal(noSource.ok, false);
  assert.match(noSource.ok ? '' : noSource.error, /git_dir_outside_root/);
});

test('task worktree made from a linked-checkout subdirectory cwd still works (wrong: assuming <cwd>/.git is the gitdir)', {
  skip: !hasGit,
}, async () => {
  const main = fixtureRepo(false);
  const run = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', ['-C', cwd, ...args], { env: main.env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  fs.mkdirSync(path.join(main.root, 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(main.root, 'pkg', 'a.txt'), 'a\n');
  run(main.root, 'add', 'pkg/a.txt');
  run(main.root, 'commit', '-qm', `LINKED_SOURCE_SUBJECT_${n}`);
  // The agent's configured cwd: a subdirectory of a LINKED checkout (its .git is a file).
  const linked = path.join(base, `linked-${n++}`);
  run(main.root, 'worktree', 'add', '-b', `linked-${n}`, linked);
  const agentCwd = path.join(linked, 'pkg');
  // The dispatcher creates the task worktree from that cwd.
  const timonHome = path.join(base, `timon-home-linked-${n++}`);
  const wt = path.join(timonHome, 'worktrees', `t-linked-${n}`);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  run(agentCwd, 'worktree', 'add', '-b', `timon/task/linked-${n}`, wt);

  const log = await gitLogEffect(
    targetFor(wt),
    { maxCount: 5 },
    { env: main.env, taskWorktree: true, timonHome, taskSourceRepo: agentCwd },
  );
  assert.equal(log.ok, true, log.ok ? '' : log.error);
  assert.match(JSON.stringify(log), /LINKED_SOURCE_SUBJECT_/);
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
