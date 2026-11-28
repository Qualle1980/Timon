import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { z } from 'zod';
import { classify } from './classify.js';
import { schemaHash, ToolRegistry } from './registry.js';
import type { ClassifyContext, ClassifyOutcome, PathCheck, ToolCallRequest, ToolClass, ToolEffect } from './types.js';

const ROOT = '/wt/m1';
/** Stand-in for the S2 path guard: joins under the root, refuses `..` and absolute paths elsewhere. */
const fakeCheck: PathCheck = (paths, root) => {
  const out: string[] = [];
  for (const p of paths) {
    if (p.split('/').includes('..') || (p.startsWith('/') && !p.startsWith(`${root}/`))) return { ok: false, detail: `${p} escapes` };
    out.push(p.startsWith('/') ? p : `${root}/${p}`);
  }
  return { ok: true, resolved: out };
};
const ctx = (over: Partial<ClassifyContext> = {}): ClassifyContext => ({ root: ROOT, conversionMission: false, checkPaths: fakeCheck, ...over });

/** A registry with one path tool; `refs` / `pathspecs` add those input fields to its target. */
function reg(name: string, effect: ToolEffect, cls: ToolClass, extra: { refs?: boolean; pathspecs?: boolean } = {}): ToolRegistry {
  const r = new ToolRegistry();
  const input = extra.refs ? z.strictObject({ path: z.string(), ref: z.string() })
    : extra.pathspecs ? z.strictObject({ path: z.string(), specs: z.array(z.string()) })
      : z.strictObject({ path: z.string() });
  r.register({
    name, version: 1, description: name, input, effect, class: cls,
    target: (i: Record<string, unknown>) => ({
      paths: [i.path as string],
      ...(extra.refs ? { refs: [i.ref as string] } : {}),
      ...(extra.pathspecs ? { pathspecs: i.specs as string[] } : {}),
    }),
  } as never);
  return r;
}
function req(r: ToolRegistry, name: string, input: unknown, over: Partial<ToolCallRequest> = {}): ToolCallRequest {
  return { missionId: 'm1', ownerUserId: 'u1', callId: 'c1', tool: name, version: 1, schemaHash: r.get(name, 1)!.schemaHash, input, ...over };
}
const show = (o: ClassifyOutcome): string => (o.ok ? `${o.class}:${o.ruleId}` : `error:${o.error.code}`);

test('delete registered SAFE classifies ASK', () => {
  // Wrong variant caught: the registered class (a whitelist) checked before
  // the delete rule and returned early — a SAFE delete would run without a card.
  const r = reg('file_delete', 'delete', 'SAFE');
  assert.equal(show(classify(r, req(r, 'file_delete', { path: 'a.txt' }), ctx())), 'ASK:delete_needs_ask');
});

test('unknown field is invalid_input (strict schema)', () => {
  // Wrong variant caught: a stripping parse, or validating the raw input and
  // then using it — `recursive: true` would be dropped or passed through silently.
  const r = reg('file_read', 'read', 'SAFE');
  assert.equal(show(classify(r, req(r, 'file_read', { path: 'a', recursive: true }), ctx())), 'error:invalid_input');
  assert.equal(show(classify(r, req(r, 'file_read', { path: 1 }), ctx())), 'error:invalid_input');
});

test('unknown name or version is unknown_tool', () => {
  // Wrong variant caught: lookup by name only — version 9 would run version 1.
  const r = reg('file_read', 'read', 'SAFE');
  assert.equal(show(classify(r, req(r, 'file_read', { path: 'a' }, { tool: 'file_raed' }), ctx())), 'error:unknown_tool');
  assert.equal(show(classify(r, req(r, 'file_read', { path: 'a' }, { version: 9 }), ctx())), 'error:unknown_tool');
});

test('wrong schema hash is schema_hash_mismatch', () => {
  // Wrong variant caught: hash ignored — an agent holding an old schema would
  // call the tool with input it was never shown.
  const r = reg('file_read', 'read', 'SAFE');
  const stale = schemaHash(z.strictObject({}));
  assert.equal(show(classify(r, req(r, 'file_read', { path: 'a' }, { schemaHash: stale }), ctx())), 'error:schema_hash_mismatch');
});

test('path escape is refused, no root is no_worktree, a throwing hook is an escape', () => {
  // Wrong variant caught: path hook skipped, or a hook exception treated as a pass.
  const r = reg('file_read', 'read', 'SAFE');
  assert.equal(show(classify(r, req(r, 'file_read', { path: '../x' }), ctx())), 'error:path_escape');
  assert.equal(show(classify(r, req(r, 'file_read', { path: 'a' }), ctx({ root: null }))), 'error:no_worktree');
  const boom: PathCheck = () => { throw new Error('boom'); };
  assert.equal(show(classify(r, req(r, 'file_read', { path: 'a' }), ctx({ checkPaths: boom }))), 'error:path_escape');
  // Wrong variant caught: the hook given a shorter list than the target (resolved count must match).
  const short: PathCheck = () => ({ ok: true, resolved: [] });
  assert.equal(show(classify(r, req(r, 'file_read', { path: 'a' }), ctx({ checkPaths: short }))), 'error:path_escape');
});

test('conversion mission + write tool = BLOCK, even registered SAFE', () => {
  // Wrong variant caught: the conversion refusal kept only in agent.ts's card
  // gate (sessionPermissionGate) — a SAFE/MONITOR host tool opens no card and would bypass it.
  for (const [name, effect] of [['file_write', 'write'], ['file_read', 'read'], ['git_add', 'git_write']] as const) {
    const r = reg(name, effect, 'SAFE');
    assert.equal(show(classify(r, req(r, name, { path: 'a' }), ctx({ conversionMission: true }))), 'BLOCK:block.conversion_mission', name);
  }
  // A status tool touches no file: allowed in a conversion mission.
  const r = new ToolRegistry();
  r.register({ name: 'mission_status', version: 1, description: 's', input: z.strictObject({}), effect: 'status', class: 'SAFE' });
  assert.equal(show(classify(r, req(r, 'mission_status', {}), ctx({ conversionMission: true, root: null }))), 'SAFE:registered');
});

test('strictest wins: no rule lowers a registration, no registration lowers a rule', () => {
  // Wrong variant caught: "first matching rule wins" or "last rule wins".
  const block = reg('file_delete', 'delete', 'BLOCK');
  assert.equal(show(classify(block, req(block, 'file_delete', { path: 'a' }), ctx())), 'BLOCK:registered');
  const mon = reg('file_delete', 'delete', 'MONITOR');
  assert.equal(show(classify(mon, req(mon, 'file_delete', { path: 'a' }), ctx())), 'ASK:delete_needs_ask');
  const ask = reg('file_write', 'write', 'ASK');
  assert.equal(show(classify(ask, req(ask, 'file_write', { path: 'a' }), ctx())), 'ASK:registered');
  const del = reg('file_delete', 'delete', 'SAFE');
  assert.equal(show(classify(del, req(del, 'file_delete', { path: '.git/config' }), ctx())), 'BLOCK:block.git_dir');
  const safe = reg('file_read', 'read', 'SAFE');
  assert.equal(show(classify(safe, req(safe, 'file_read', { path: 'src/a.ts' }), ctx())), 'SAFE:registered');
});

test('BLOCK rules: protected branches, add-all forms, .git paths, credential files', () => {
  // Wrong variant caught: exact-string match on the branch name — HEAD:<b>,
  // +<b>, refs/heads/<b>, case variants and a configured protected branch would pass.
  const g = reg('git_commit', 'git_write', 'ASK', { refs: true });
  for (const ref of ['main', 'HEAD:main', '+main', 'refs/heads/main', 'master', 'HEAD:refs/heads/Main', 'release']) {
    assert.equal(show(classify(g, req(g, 'git_commit', { path: 'a', ref }), ctx({ protectedBranches: ['release'] }))), 'BLOCK:block.protected_branch', ref);
  }
  assert.equal(show(classify(g, req(g, 'git_commit', { path: 'a', ref: 'claude/p11' }), ctx())), 'ASK:registered');
  // Wrong variant caught: only the literal "-A" refused — --all, -u, ".", globs and :(magic) add everything too.
  const a = reg('git_add', 'git_write', 'ASK', { pathspecs: true });
  for (const spec of ['-A', '--all', '-u', '.', './', 'src/.', 'src/*.ts', ':(glob)**', ':/', 'a?b', '[ab].ts', '']) {
    assert.equal(show(classify(a, req(a, 'git_add', { path: 'a', specs: [spec] }), ctx())), 'BLOCK:block.add_all', spec);
  }
  assert.equal(show(classify(a, req(a, 'git_add', { path: 'a', specs: ['src/a.ts'] }), ctx())), 'ASK:registered');
  // Wrong variant caught: ".git" matched case-sensitively, as a whole path only, or without Windows aliases.
  const w = reg('file_write', 'write', 'SAFE');
  for (const p of ['.git/config', 'sub/.git/hooks/pre-commit', '.GIT/HEAD', '.git', '.git./config', 'GIT~1/config', 'a\\.git\\config']) {
    assert.equal(show(classify(w, req(w, 'file_write', { path: p }), ctx())), 'BLOCK:block.git_dir', p);
  }
  // Wrong variant caught: credential rule keyed on writes only — reading .env leaks it just the same.
  const rd = reg('file_read', 'read', 'SAFE');
  for (const p of ['.env', 'app/.env.local', '.npmrc', '.git-credentials', 'home/.ssh/config', 'id_rsa', 'cert.pem', 'credentials.json', '_netrc', '.ENV']) {
    assert.equal(show(classify(rd, req(rd, 'file_read', { path: p }), ctx())), 'BLOCK:block.credential_file', p);
  }
  assert.equal(show(classify(rd, req(rd, 'file_read', { path: 'docs/env.md' }), ctx())), 'SAFE:registered');
  // Wrong variant caught: host classify knew .env/.ssh but not agent CLI sign-ins
  // (Claude `.credentials.json` / `.claude`, Codex `auth.json` / `.codex`) that lean Claude already refuses.
  for (const p of [
    'proj/.claude/.credentials.json',
    'C:\\Users\\x\\.codex\\auth.json',
    'sub/auth.json',
    'proj/.Claude./settings.json',
    'home/.CODEX/auth.json',
    '.credentials.json',
  ]) {
    assert.equal(show(classify(rd, req(rd, 'file_read', { path: p }), ctx())), 'BLOCK:block.credential_file', p);
  }
  assert.equal(show(classify(rd, req(rd, 'file_read', { path: 'src/auth.ts' }), ctx())), 'SAFE:registered');
});

test('Timon\'s own data folder is a credential for read and write; a worktree below it keeps its files', () => {
  // Wrong variant caught: credential rules keyed on file names only — the daemon
  // token (`daemon-token`) and the rest of TIMON_HOME match none of them.
  const home = '/home/u/.timon';
  const workspace = `${home}/workspace`;
  const rd = reg('file_read', 'read', 'SAFE');
  const w = reg('file_write', 'write', 'SAFE');
  const above = ctx({ root: '/home/u', timonData: { home, realRoot: '/home/u', workspaceDir: workspace } });
  for (const p of ['.timon/daemon-token', '.timon/secret-key', '.timon/timon.db', '.timon/browser-profiles/x', '.timon']) {
    assert.equal(show(classify(rd, req(rd, 'file_read', { path: p }), above)), 'BLOCK:block.credential_file', p);
    assert.equal(show(classify(w, req(w, 'file_write', { path: p }), above)), 'BLOCK:block.credential_file', p);
  }
  // WORKSPACE_DIR is an agent working folder, not a credential store.
  assert.equal(show(classify(rd, req(rd, 'file_read', { path: '.timon/workspace/home/a.txt' }), above)), 'SAFE:registered');
  assert.equal(show(classify(rd, req(rd, 'file_read', { path: 'project/a.ts' }), above)), 'SAFE:registered');
  // The home itself as the root protects everything in it except workspace/.
  const atHome = ctx({ root: home, timonData: { home, realRoot: home, workspaceDir: workspace } });
  assert.equal(show(classify(rd, req(rd, 'file_read', { path: 'daemon-token' }), atHome)), 'BLOCK:block.credential_file');
  // A task worktree under the home reads its own files, never the home's.
  const wt = `${home}/worktrees/t1`;
  const below = ctx({ root: wt, timonData: { home, realRoot: wt, workspaceDir: workspace, taskWorktree: true } });
  assert.equal(show(classify(rd, req(rd, 'file_read', { path: 'src/a.ts' }), below)), 'SAFE:registered');
});

test('default chat workspace under TIMON_HOME/workspace is allowed (wrong: blocking the whole home)', () => {
  // Wrong variant caught: every path under TIMON_HOME was a credential, so the
  // default agent cwd (~/.timon/workspace/home) could not list or read project files.
  const home = '/home/u/.timon';
  const workspace = `${home}/workspace`;
  const chatRoot = `${workspace}/home`;
  const rd = reg('file_read', 'read', 'SAFE');
  const ls = reg('file_list', 'read', 'SAFE');
  const chat = ctx({ root: chatRoot, timonData: { home, realRoot: chatRoot, workspaceDir: workspace } });
  assert.equal(show(classify(rd, req(rd, 'file_read', { path: 'project/a.ts' }), chat)), 'SAFE:registered');
  assert.equal(show(classify(ls, req(ls, 'file_list', { path: '.' }), chat)), 'SAFE:registered');
  // Operator home still blocks secrets and browser profiles; workspace stays open.
  const operator = ctx({ root: '/home/u', timonData: { home, realRoot: '/home/u', workspaceDir: workspace } });
  assert.equal(show(classify(rd, req(rd, 'file_read', { path: '.timon/daemon-token' }), operator)), 'BLOCK:block.credential_file');
  assert.equal(show(classify(rd, req(rd, 'file_read', { path: '.timon/browser-profiles/x' }), operator)), 'BLOCK:block.credential_file');
  assert.equal(show(classify(rd, req(rd, 'file_read', { path: '.timon/workspace/home/a.txt' }), operator)), 'SAFE:registered');
});

test('a chat root under TIMON_HOME (browser-profiles) cannot read its own files (wrong: any-root exemption)', () => {
  // Wrong variant caught: every root strictly below TIMON_HOME got the task-
  // worktree exemption, so a chat rooted at browser-profiles could read a
  // Chromium history database and return visited URLs to the remote driver.
  const home = '/home/u/.timon';
  const workspace = `${home}/workspace`;
  const profiles = `${home}/browser-profiles`;
  const rd = reg('file_read', 'read', 'SAFE');
  const chat = ctx({ root: profiles, timonData: { home, realRoot: profiles, workspaceDir: workspace } });
  assert.equal(
    show(classify(rd, req(rd, 'file_read', { path: 'Default/History' }), chat)),
    'BLOCK:block.credential_file',
  );
  // The same path under a flagged task worktree is still its own file.
  const wt = `${home}/worktrees/t1`;
  const task = ctx({ root: wt, timonData: { home, realRoot: wt, workspaceDir: workspace, taskWorktree: true } });
  assert.equal(show(classify(rd, req(rd, 'file_read', { path: 'src/a.ts' }), task)), 'SAFE:registered');
});

test('envelope carries parsed input, resolved target and rule version', () => {
  // Wrong variant caught: envelope built from the raw request (unresolved
  // path) — the digest would not bind the file actually touched.
  const r = reg('file_read', 'read', 'SAFE');
  const o = classify(r, req(r, 'file_read', { path: 'src/a.ts' }), ctx());
  assert.ok(o.ok);
  assert.deepEqual(o.envelope.target, { root: ROOT, paths: [`${ROOT}/src/a.ts`], refs: [], pathspecs: [] });
  assert.deepEqual(o.envelope.input, { path: 'src/a.ts' });
  assert.equal(o.envelope.effect, 'read');
  assert.ok(o.envelope.ruleVersion.length > 0);
});
