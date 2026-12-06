/**
 * A new project whose repository pushes to github.com lands through pull
 * requests from the start (`project-auto-pr.ts`): the setting is the one a
 * person writes by hand, the account is the one gh signs in as. Without a
 * GitHub remote nothing changes; when gh cannot name the account the project
 * still gets created, merges locally, and the answer carries a warning. A
 * setting the caller sends wins.
 *
 * Real throwaway repositories for what git answers locally; gh is a stand-in:
 * nothing here reaches GitHub.
 *
 * `npm test -- src/project-auto-pr.test.ts`
 */
import './test-home.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { after, test } from 'node:test';
import express from 'express';
import type { GhLoginOutcome } from './host/gh.js';

const { dbApi } = await import('./db.js');
await import('../tests/helpers/claude-provider.js');
const { enablePrModeOnCreate, isGithubComUrl } = await import('./project-auto-pr.js');
const { readProjectIntegration, updateProjectIntegration, DEFAULT_PROJECT_INTEGRATION } = await import('./project-integration.js');
const { registerRoutes } = await import('./plugins-bundled/projects/routes.js');

const root = realpathSync(mkdtempSync(join(tmpdir(), 'timon-auto-pr-')));
after(() => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

let counter = 0;
/** A repository on `branch`, with the given remotes (name → URL). */
function repo(remotes: Record<string, string> = {}, branch = 'main'): string {
  counter += 1;
  const dir = join(root, `repo-${counter}`);
  execFileSync('git', ['init', '-q', '-b', branch, dir]);
  for (const [name, url] of Object.entries(remotes)) git(dir, 'remote', 'add', name, url);
  return dir;
}

function plainFolder(): string {
  counter += 1;
  const dir = join(root, `folder-${counter}`);
  mkdirSync(dir);
  return dir;
}

type Login = { calls: number; fn: () => Promise<GhLoginOutcome> };
function loginAs(outcome: GhLoginOutcome): Login {
  const login: Login = { calls: 0, fn: async () => { login.calls += 1; return outcome; } };
  return login;
}
const SIGNED_IN: GhLoginOutcome = { ok: true, login: 'ai-bot' };
const SIGNED_OUT: GhLoginOutcome = { ok: false, code: 'gh_failed', reason: 'not logged in to any GitHub hosts' };

function project(cwd: string): string {
  counter += 1;
  const slug = `auto-${counter}`;
  dbApi.upsertProject(slug, { cwd });
  return slug;
}

test('github.com remotes count, other forges and SSH aliases do not', () => {
  for (const url of ['git@github.com:acme/app.git', 'https://github.com/acme/app.git', 'ssh://git@ssh.github.com:443/acme/app.git', 'https://GitHub.com/acme/app']) {
    assert.equal(isGithubComUrl(url), true, url);
  }
  for (const url of ['git@gitlab.com:acme/app.git', 'https://example.com/acme/app.git', 'git@github-work:acme/app.git', 'https://user:secret@github.com/acme/app.git', '/srv/git/app.git']) {
    assert.equal(isGithubComUrl(url), false, url);
  }
});

test('a repository pushing to github.com gets pull-request mode, as a hand-written setting', async () => {
  const dir = repo({ origin: 'git@github.com:acme/app.git' });
  const slug = project(dir);
  const login = loginAs(SIGNED_IN);
  const out = await enablePrModeOnCreate(slug, dir, { login: login.fn });
  assert.equal(out.kind, 'enabled');
  assert.equal(login.calls, 1);
  const read = readProjectIntegration(slug);
  assert.equal(read.configured, true);
  assert.equal(read.invalid, undefined);
  assert.deepEqual(read.integration, {
    ...DEFAULT_PROJECT_INTEGRATION, mode: 'pr', remote: 'origin', target: 'main', account: 'ai-bot', remote_url: 'git@github.com:acme/app.git',
  });
});

test('origin is preferred; another github remote is used when origin is not on GitHub', async () => {
  const both = repo({ upstream: 'git@github.com:other/app.git', origin: 'https://github.com/acme/app.git' });
  const a = project(both);
  assert.equal((await enablePrModeOnCreate(a, both, { login: loginAs(SIGNED_IN).fn })).kind, 'enabled');
  assert.equal(readProjectIntegration(a).integration.remote, 'origin');

  const fork = repo({ origin: 'git@gitlab.com:acme/app.git', hub: 'git@github.com:acme/app.git' }, 'trunk');
  const b = project(fork);
  assert.equal((await enablePrModeOnCreate(b, fork, { login: loginAs(SIGNED_IN).fn })).kind, 'enabled');
  const read = readProjectIntegration(b).integration;
  assert.equal(read.remote, 'hub');
  assert.equal(read.remote_url, 'git@github.com:acme/app.git');
  assert.equal(read.target, 'trunk', 'without a recorded remote HEAD, the branch checked out is the target');
});

test('the default branch the clone recorded is the target', async () => {
  const dir = repo({ origin: 'git@github.com:acme/app.git' }, 'work');
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  const slug = project(dir);
  assert.equal((await enablePrModeOnCreate(slug, dir, { login: loginAs(SIGNED_IN).fn })).kind, 'enabled');
  assert.equal(readProjectIntegration(slug).integration.target, 'develop');
});

test('no GitHub remote, no repository, no folder: nothing changes and gh is not asked', async () => {
  for (const dir of [repo(), repo({ origin: 'git@gitlab.com:acme/app.git' }), plainFolder()]) {
    const slug = project(dir);
    const login = loginAs(SIGNED_IN);
    assert.deepEqual(await enablePrModeOnCreate(slug, dir, { login: login.fn }), { kind: 'skipped' });
    assert.equal(login.calls, 0);
    assert.equal(readProjectIntegration(slug).configured, false);
  }
  assert.deepEqual(await enablePrModeOnCreate(project(plainFolder()), null), { kind: 'skipped' });
});

test('gh signed out, failing or throwing: the project stays local and a warning says why', async () => {
  const outcomes: Array<() => Promise<GhLoginOutcome>> = [
    loginAs(SIGNED_OUT).fn,
    loginAs({ ok: false, code: 'timed_out', reason: 'gh did not answer in time' }).fn,
    async () => { throw new Error('spawn gh ENOENT'); },
  ];
  for (const login of outcomes) {
    const dir = repo({ origin: 'git@github.com:acme/app.git' });
    const slug = project(dir);
    const out = await enablePrModeOnCreate(slug, dir, { login });
    assert.equal(out.kind, 'warning');
    if (out.kind !== 'warning') continue;
    assert.equal(out.warning.field, 'integration');
    assert.equal(out.warning.code, 'pr_mode_sign_in_missing');
    assert.match(out.warning.message, /^pull request mode not turned on: GitHub sign-in missing/);
    assert.equal(readProjectIntegration(slug).configured, false);
  }
});

test('a setting the project already has is never touched', async () => {
  const dir = repo({ origin: 'git@github.com:acme/app.git' });
  const slug = project(dir);
  updateProjectIntegration(slug, { mode: 'local', target: 'release' });
  const login = loginAs(SIGNED_IN);
  assert.deepEqual(await enablePrModeOnCreate(slug, dir, { login: login.fn }), { kind: 'skipped' });
  assert.equal(login.calls, 0);
  assert.equal(readProjectIntegration(slug).integration.target, 'release');
  assert.equal(readProjectIntegration(slug).integration.mode, 'local');
});

// ─── The creation route ─────────────────────────────────────────────────────

async function withServer(login: Login, fn: (post: (body: unknown, who?: 'manager' | 'stranger') => Promise<{ status: number; json: Record<string, unknown> }>) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  // Stand-in for the daemon's auth middleware: an api-token holding the
  // grants of the persona the test names.
  app.use((req, _res, next) => {
    const permissions = req.header('x-test-who') === 'manager' ? ['projects:manage'] : [];
    req.auth = { kind: 'api-token', user: null, isSuperadmin: false, permissions };
    next();
  });
  registerRoutes(app, { autoPr: { login: login.fn } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = (server.address() as AddressInfo).port;
  try {
    await fn(async (body, who = 'manager') => {
      const res = await fetch(`http://127.0.0.1:${port}/api/projects`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-test-who': who }, body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() as Record<string, unknown> };
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('POST /api/projects turns pull-request mode on and answers the setting', async () => {
  const dir = repo({ origin: 'git@github.com:acme/app.git' });
  await withServer(loginAs(SIGNED_IN), async (post) => {
    const res = await post({ slug: 'route-pr', cwd: dir });
    assert.equal(res.status, 200);
    assert.equal((res.json.integration as { mode: string }).mode, 'pr');
    assert.equal(res.json.warnings, undefined);
  });
  assert.equal(readProjectIntegration('route-pr').integration.account, 'ai-bot');
  assert.ok(dbApi.listAuditLog(50).some((row) => row.action === 'project.integration_set' && row.target === 'route-pr:pr'), 'the change leaves its audit row');
});

test('POST /api/projects still creates the project when gh is signed out, with a warning', async () => {
  const dir = repo({ origin: 'git@github.com:acme/app.git' });
  await withServer(loginAs(SIGNED_OUT), async (post) => {
    const res = await post({ slug: 'route-signed-out', cwd: dir });
    assert.equal(res.status, 200);
    assert.equal(res.json.integration, undefined);
    const warnings = res.json.warnings as Array<{ field: string; code: string; message: string }>;
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]!.code, 'pr_mode_sign_in_missing');
  });
  assert.ok(dbApi.getProjectRow('route-signed-out'));
  assert.equal(readProjectIntegration('route-signed-out').configured, false);
});

test('POST /api/projects: the caller\'s own setting wins, null keeps the local merge', async () => {
  const login = loginAs(SIGNED_IN);
  await withServer(login, async (post) => {
    const local = await post({ slug: 'route-local', cwd: repo({ origin: 'git@github.com:acme/app.git' }), integration: null });
    assert.equal(local.status, 200);
    assert.equal(local.json.integration, undefined);

    const given = await post({
      slug: 'route-given', cwd: repo({ origin: 'git@github.com:acme/app.git' }),
      integration: { mode: 'pr', account: 'someone-else', target: 'release', remote_url: 'git@github.com:acme/app.git' },
    });
    assert.equal(given.status, 200);
    assert.equal((given.json.integration as { account: string }).account, 'someone-else');

    const broken = await post({ slug: 'route-broken', cwd: repo(), integration: { mode: 'pr' } });
    assert.equal(broken.status, 400, 'pull-request mode without an account is refused, as on the settings route');

    const resolve = await post({ slug: 'route-resolve', cwd: repo(), integration: { contributor_conflicts: 'resolve' } });
    assert.equal(resolve.status, 403, 'only a person lets Timon resolve conflicts');

    assert.equal((await post({ slug: 'route-anon', cwd: repo() }, 'stranger')).status, 403);
  });
  assert.equal(login.calls, 0, 'gh is not asked when the caller decided');
  assert.equal(readProjectIntegration('route-local').configured, false);
  assert.equal(readProjectIntegration('route-given').integration.target, 'release');
  assert.equal(dbApi.getProjectRow('route-broken'), undefined, 'a refused setting leaves no project behind');
  assert.equal(dbApi.getProjectRow('route-resolve'), undefined);
  assert.equal(dbApi.getProjectRow('route-anon'), undefined);
});
