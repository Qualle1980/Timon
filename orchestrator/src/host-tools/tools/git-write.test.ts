/**
 * P11 S6: git write tools — git_add, git_commit.
 *
 * Each test names the wrong variant it catches and runs real git in a temp
 * repository. Hooks and filters planted in the fixture prove the calls go
 * through neutralGitCall with a configuration scan. One test drives
 * createExecutor (S5) end to end with a fake approval.
 */
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import Database from 'better-sqlite3';
import { z } from 'zod';

// Isolate TIMON_HOME before git-neutral / journal pull in paths and db.
import '../../test-home.js';

const { createHostToolJournal } = await import('../journal.js');
const { createExecutor } = await import('../executor.js');
const { createPathCheck } = await import('../path-guard.js');
const { ToolRegistry } = await import('../registry.js');
const { classify } = await import('../classify.js');
const { ToolEffectError } = await import('../types.js');
const { gitAddTool, gitCommitTool, createGitWriteEffects } = await import('./git-write.js');
import type { EffectContext } from '../executor.js';
import type { ResolvedTarget, ToolCallRequest } from '../types.js';

const hasGit = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'p11-s6-git-')));
after(() => { fs.rmSync(base, { recursive: true, force: true }); });
let n = 0;
const pathCheck = createPathCheck();

interface Fixture { root: string; env: NodeJS.ProcessEnv; git: (...args: string[]) => string; marker: string }

/** A repo on `branch` with one commit; the global config lives outside the repo. */
function fixtureRepo(branch = 'feature'): Fixture {
  const root = path.join(base, `r${n++}`);
  fs.mkdirSync(root, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  delete env.GIT_ALLOW_PROTOCOL;
  const globalFile = path.join(base, `global-${n}.gitconfig`);
  fs.writeFileSync(globalFile, '[user]\n\tname = T\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n');
  env.GIT_CONFIG_GLOBAL = globalFile;
  const git = (...args: string[]): string => {
    const r = spawnSync('git', ['-C', root, ...args], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q');
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello\n');
  git('add', 'a.txt');
  git('commit', '-qm', 'base');
  if (branch !== 'main') git('checkout', '-qb', branch);
  return { root, env, git, marker: path.join(base, `marker-${n}`) };
}

function plantHook(f: Fixture, name: string): void {
  const hooks = path.join(f.root, '.git', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\necho fired > "${f.marker.replace(/\\/g, '/')}"\n`, { mode: 0o755 });
}

function targetFor(root: string, raw: readonly string[] = []): ResolvedTarget {
  if (raw.length === 0) return { root, paths: [], refs: [], pathspecs: [] };
  const r = pathCheck(raw, root);
  assert.ok(r.ok, r.ok ? '' : r.detail);
  return { root, paths: r.resolved, refs: [], pathspecs: [...raw] };
}

function ctxFor(root: string, input: unknown, raw: readonly string[] = []): EffectContext {
  return { missionId: 'm1', callId: `c${n++}`, input, target: targetFor(root, raw) };
}

test('git_add schema rejects -A, ., globs, :(magic), options and dirs-as-dot (wrong: free pathspec strings)', () => {
  // Wrong variant caught: a files array of plain strings — `-A`, `.`, `*`,
  // `:(glob)**` or `:/` add far more than the named files.
  for (const spec of ['-A', '--all', '-u', '.', './', 'src/.', '..', 'src/..', '*', 'src/*.ts', 'a?b', '[ab].ts', ':(glob)**', ':/', ':!x', 'dir/', '']) {
    assert.equal(gitAddTool.input.safeParse({ files: [spec] }).success, false, `schema must reject ${JSON.stringify(spec)}`);
  }
  assert.equal(gitAddTool.input.safeParse({ files: [] }).success, false, 'at least one file');
  assert.equal(gitAddTool.input.safeParse({ files: ['a.txt'], all: true }).success, false, 'no extra fields');
  assert.equal(gitAddTool.input.safeParse({ files: ['src/a.ts', 'b.txt'] }).success, true);
});

test('git_add pathspecs also hit the classify BLOCK rule (mutation: schema loosened)', () => {
  // Wrong variant caught: relying on the schema alone. A tool with the same
  // target but a loose schema must still be BLOCK via target.pathspecs.
  const root = fixtureLessRoot();
  const registry = new ToolRegistry();
  registry.register({ ...gitAddTool, input: z.strictObject({ files: z.array(z.string()) }) } as never);
  for (const spec of ['-A', '.', 'src/*.ts', ':(glob)**']) {
    const out = classify(registry, {
      missionId: 'm1', ownerUserId: null, callId: 'c', tool: 'git_add', version: gitAddTool.version,
      schemaHash: registry.get('git_add', gitAddTool.version)!.schemaHash, input: { files: [spec] },
    }, { root, conversionMission: false, checkPaths: pathCheck });
    assert.ok(!out.ok || out.class === 'BLOCK', spec);
  }
});

function fixtureLessRoot(): string {
  const root = path.join(base, `plain${n++}`);
  fs.mkdirSync(root, { recursive: true });
  return root;
}

test('git_commit schema has no ref, amend, no-verify, -c or author field (wrong: free argv)', () => {
  // Wrong variant caught: HEAD:main / +branch / refs/heads/main or an override
  // flag smuggled in as an extra input field.
  for (const extra of [
    { ref: 'HEAD:main' }, { branch: '+feature' }, { ref: 'refs/heads/main' }, { amend: true },
    { noVerify: true }, { config: 'core.hooksPath=x' }, { author: 'X <x@y>' }, { args: ['--amend'] },
  ]) {
    assert.equal(gitCommitTool.input.safeParse({ message: 'm', ...extra }).success, false, JSON.stringify(extra));
  }
  assert.equal(gitCommitTool.input.safeParse({ message: 'x'.repeat(5001) }).success, false, 'max 5000 chars');
  assert.equal(gitCommitTool.input.safeParse({ message: '' }).success, false);
  assert.equal(gitCommitTool.input.safeParse({ message: '--amend' }).success, true, 'a message is never an option');
});

test('git_add and git_commit register as ASK git_write', () => {
  assert.equal(gitAddTool.class, 'ASK');
  assert.equal(gitCommitTool.class, 'ASK');
  assert.equal(gitAddTool.effect, 'git_write');
  assert.equal(gitCommitTool.effect, 'git_write');
});

test('git_add stages only the named file and refuses a directory (wrong: `git add <dir>` stages everything below)', { skip: !hasGit }, async () => {
  const f = fixtureRepo();
  const fx = createGitWriteEffects({ env: f.env });
  fs.writeFileSync(path.join(f.root, 'a.txt'), 'changed\n');
  fs.writeFileSync(path.join(f.root, 'other.txt'), 'untracked\n');
  fs.mkdirSync(path.join(f.root, 'dir'));
  fs.writeFileSync(path.join(f.root, 'dir', 'inner.txt'), 'inner\n');
  await fx.git_add(ctxFor(f.root, { files: ['a.txt'] }, ['a.txt']));
  assert.equal(f.git('diff', '--cached', '--name-only'), 'a.txt');
  await assert.rejects(fx.git_add(ctxFor(f.root, { files: ['dir'] }, ['dir'])));
  assert.equal(f.git('diff', '--cached', '--name-only'), 'a.txt', 'nothing below dir staged');
});

test('git_add does not run a planted clean filter (wrong: neutralGitCall without the config scan)', { skip: !hasGit }, async () => {
  // Wrong variant caught: neutralGitCall(args, null, ...) — the fixed -c pairs
  // do not cover filter.<x>.clean from the repository's own config.
  const f = fixtureRepo();
  const script = path.join(base, `filter-${n}.sh`);
  fs.writeFileSync(script, `#!/bin/sh\necho fired > "${f.marker.replace(/\\/g, '/')}"\ncat\n`, { mode: 0o755 });
  f.git('config', 'filter.trap.clean', `sh "${script.replace(/\\/g, '/')}"`);
  fs.writeFileSync(path.join(f.root, '.gitattributes'), '*.txt filter=trap\n');
  fs.writeFileSync(path.join(f.root, 'b.txt'), 'b\n');
  // The trap is live under plain git.
  const plain = spawnSync('git', ['-C', f.root, 'add', '--', '.gitattributes'], { env: f.env, encoding: 'utf8' });
  assert.equal(plain.status, 0, plain.stderr);
  spawnSync('git', ['-C', f.root, 'add', '--', 'a.txt'], { env: f.env, encoding: 'utf8' });
  fs.writeFileSync(path.join(f.root, 'a.txt'), 'again\n');
  spawnSync('git', ['-C', f.root, 'add', '--', 'a.txt'], { env: f.env, encoding: 'utf8' });
  assert.ok(fs.existsSync(f.marker), 'plain git add must run the planted clean filter');
  fs.rmSync(f.marker, { force: true });

  const fx = createGitWriteEffects({ env: f.env });
  await fx.git_add(ctxFor(f.root, { files: ['b.txt'] }, ['b.txt']));
  assert.ok(!fs.existsSync(f.marker), 'git_add must not run the planted filter');
  assert.match(f.git('diff', '--cached', '--name-only'), /b\.txt/);
});

test('git_commit does not run a planted pre-commit hook (wrong: plain `git commit`)', { skip: !hasGit }, async () => {
  const f = fixtureRepo();
  plantHook(f, 'pre-commit');
  plantHook(f, 'commit-msg');
  fs.writeFileSync(path.join(f.root, 'a.txt'), 'one\n');
  f.git('add', 'a.txt');
  // Live trap: plain git runs the hook.
  const plain = spawnSync('git', ['-C', f.root, 'commit', '-qm', 'plain'], { env: f.env, encoding: 'utf8' });
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(fs.existsSync(f.marker), 'plain git commit must run the hook');
  fs.rmSync(f.marker, { force: true });

  fs.writeFileSync(path.join(f.root, 'a.txt'), 'two\n');
  f.git('add', 'a.txt');
  const fx = createGitWriteEffects({ env: f.env });
  const out = await fx.git_commit(ctxFor(f.root, { message: '--amend\n\nbody' })) as { commit: string; branch: string };
  assert.ok(!fs.existsSync(f.marker), 'git_commit must not run the planted hook');
  assert.equal(out.branch, 'feature');
  assert.equal(f.git('rev-parse', 'HEAD'), out.commit);
  assert.equal(f.git('log', '-1', '--format=%s'), '--amend', 'message stays a message, never an option');
  assert.equal(f.git('rev-list', '--count', 'HEAD'), '3', 'a new commit, not an amend');
});

test('git_commit on main, master or a configured protected branch is refused (wrong: only refs checked in classify)', { skip: !hasGit }, async () => {
  // Wrong variant caught: commit has no ref in its input, so classify never
  // sees the branch; the effect must read HEAD itself.
  for (const [branch, protectedBranches] of [['main', []], ['master', []], ['release', ['refs/heads/Release']]] as const) {
    const f = fixtureRepo(branch);
    const before = f.git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(f.root, 'a.txt'), `${branch}\n`);
    f.git('add', 'a.txt');
    const fx = createGitWriteEffects({ env: f.env, protectedBranches: () => protectedBranches });
    await assert.rejects(fx.git_commit(ctxFor(f.root, { message: 'x' })), (e: unknown) => e instanceof ToolEffectError && e.code === 'blocked', branch);
    assert.equal(f.git('rev-parse', 'HEAD'), before, `${branch}: no commit`);
  }
  // Detached HEAD: no branch to judge, refused as well.
  const f = fixtureRepo();
  f.git('checkout', '-q', '--detach');
  fs.writeFileSync(path.join(f.root, 'a.txt'), 'detached\n');
  f.git('add', 'a.txt');
  const before = f.git('rev-parse', 'HEAD');
  await assert.rejects(createGitWriteEffects({ env: f.env }).git_commit(ctxFor(f.root, { message: 'x' })));
  assert.equal(f.git('rev-parse', 'HEAD'), before);
});

test('executor: git_add + git_commit end to end with a card; commit on main ends blocked (wrong: no card / commit lands on main)', { skip: !hasGit }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p11-s6-gitjournal-'));
  const db = new Database(path.join(dir, 'journal.db'));
  after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const journal = createHostToolJournal(db);
  journal.ensureSchema();
  const registry = new ToolRegistry();
  registry.register(gitAddTool);
  registry.register(gitCommitTool);

  const run = async (f: Fixture, tool: string, input: unknown, callId: string) => {
    const cards: unknown[] = [];
    const fx = createGitWriteEffects({ env: f.env });
    const executor = createExecutor({
      registry,
      effects: (t) => (t.name === 'git_add' || t.name === 'git_commit' ? fx[t.name] : undefined),
      missionContext: () => ({ root: f.root, conversionMission: false }),
      pathCheck,
      journal,
      requestApproval: async (r) => { cards.push(r); return { kind: 'allow' }; },
      isUnattended: () => false,
      hasWorktree: () => true,
      emitEvent: () => {},
      redact: (t) => t,
    });
    const req: ToolCallRequest = {
      missionId: `m-${callId}`, ownerUserId: 'u1', callId, tool, version: 1,
      schemaHash: registry.get(tool, 1)!.schemaHash, input,
    };
    return { res: await executor.callTool(req), cards };
  };

  const f = fixtureRepo();
  fs.writeFileSync(path.join(f.root, 'a.txt'), 'via executor\n');
  const add = await run(f, 'git_add', { files: ['a.txt'] }, 'add1');
  assert.ok(add.res.ok, add.res.ok ? '' : add.res.error.message);
  assert.equal(add.cards.length, 1);
  const commit = await run(f, 'git_commit', { message: 'via executor' }, 'commit1');
  assert.ok(commit.res.ok, commit.res.ok ? '' : commit.res.error.message);
  assert.equal(commit.cards.length, 1);
  assert.equal(f.git('log', '-1', '--format=%s'), 'via executor');

  // -A never reaches a card.
  const all = await run(f, 'git_add', { files: ['-A'] }, 'add2');
  assert.equal(all.res.ok, false);
  assert.equal(!all.res.ok && all.res.error.code, 'invalid_input');
  assert.equal(all.cards.length, 0);

  const m = fixtureRepo('main');
  const before = m.git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(m.root, 'a.txt'), 'main\n');
  m.git('add', 'a.txt');
  const onMain = await run(m, 'git_commit', { message: 'onto main' }, 'commit2');
  assert.equal(onMain.res.ok, false);
  assert.equal(!onMain.res.ok && onMain.res.error.code, 'blocked');
  assert.equal(!onMain.res.ok && onMain.res.error.ruleId, 'block.protected_branch');
  assert.equal(m.git('rev-parse', 'HEAD'), before, 'main unchanged');
});
