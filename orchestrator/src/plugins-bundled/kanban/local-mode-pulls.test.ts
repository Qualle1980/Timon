/**
 * The Pull requests tab of a project that lands locally: its open pull requests, read only. A project folder
 * with a github.com remote lists them; one without says why; and every route that acts on a pull request keeps
 * refusing the project. The host is a recorder: `git` and `gh` answer from fixtures, nothing reaches GitHub.
 *
 * `npm test -- src/plugins-bundled/kanban/local-mode-pulls.test.ts`
 */
import '../../test-home.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';
import express from 'express';
import { dbApi } from '../../db.js';
import { getHost } from '../../host/index.js';
import type { ExecOpts, ExecResult } from '../../host/types.js';
import { listPullRequests } from '../../external-pr-review.js';
import { listLocalModePulls } from '../../local-mode-pulls.js';
import { registerExternalPrRoutes } from './external-pr-routes.js';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'timon-local-pulls-')));
const folder = (name: string): string => { const p = join(home, name); mkdirSync(p, { recursive: true }); return p; };
dbApi.upsertProject('shop', { cwd: folder('shop') });
dbApi.upsertProject('plain', { cwd: folder('plain') });
dbApi.upsertProject('nofolder', {});
dbApi.upsertProject('onpr', { cwd: folder('onpr') });
dbApi.setProjectIntegration('onpr', JSON.stringify({
  mode: 'pr', remote: 'origin', target: 'main', forge: 'github', account: 'ai-bot',
  gh_config_dir: null, branch_prefix: 'feat/', remote_url: 'git@github.com:acme/onpr.git',
}));

const LIST = [
  { number: 7, title: 'Add checkout', author: { login: 'someone' }, url: 'https://github.com/acme/shop/pull/7', isDraft: false, updatedAt: '2026-12-01T10:00:00Z', headRepositoryOwner: { login: 'acme' } },
  { number: 8, title: 'Evil link', author: { login: 'x' }, url: 'javascript:alert(1)', isDraft: true, updatedAt: '2026-12-02T10:00:00Z', headRepositoryOwner: { login: 'acme' } },
];

type Call = { name: string; args: string[] };
let calls: Call[] = [];
let remoteUrl: string | null = 'https://github.com/acme/shop.git';
let ghFails = false;

mock.method(getHost(), 'execAsync', async (name: string, args: string[], _opts: ExecOpts = {}): Promise<ExecResult> => {
  calls.push({ name, args });
  const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '' });
  if (name === 'git') {
    const [, cwd, ...rest] = args;
    const plain = String(cwd).endsWith('plain');
    if (rest[0] === 'rev-parse') return ok('true\n');
    if (rest[0] === 'remote' && rest.length === 1) return plain ? ok('') : ok('origin\n');
    if (rest[0] === 'remote' && rest[1] === 'get-url') return remoteUrl && !plain ? ok(`${remoteUrl}\n`) : { code: 1, stdout: '', stderr: '' };
    return { code: 1, stdout: '', stderr: '' };
  }
  if (name === 'gh') {
    if (ghFails) return { code: 1, stdout: '', stderr: 'You are not logged into any GitHub hosts. Run gh auth login' };
    if (args[0] === 'pr' && args[1] === 'list') return ok(JSON.stringify(LIST));
  }
  return { code: 1, stdout: '', stderr: 'no process in this test' };
});

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const who = req.header('x-test-who');
  if (who === 'manager') req.auth = { kind: 'api-token', user: null, isSuperadmin: false, permissions: ['projects:manage'] };
  else if (who === 'reader') req.auth = { kind: 'api-token', user: null, isSuperadmin: false, permissions: ['projects:read'] };
  next();
});
registerExternalPrRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.close(); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const call = (method: string, path: string, who?: 'manager' | 'reader', body?: unknown) =>
  fetch(`${base}${path}`, {
    method, headers: { 'content-type': 'application/json', ...(who ? { 'x-test-who': who } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const URL = '/api/projects/shop/local-pull-requests';

beforeEach(() => { calls = []; remoteUrl = 'https://github.com/acme/shop.git'; ghFails = false; });

test('a local project whose folder has a GitHub remote lists its open pull requests, only the safe links', async () => {
  const res = await call('GET', URL, 'manager');
  assert.equal(res.status, 200);
  const body = await res.json() as { repo: string; pulls: Array<Record<string, unknown>> };
  assert.equal(body.repo, 'acme/shop');
  assert.deepEqual(body.pulls, [{ number: 7, title: 'Add checkout', url: 'https://github.com/acme/shop/pull/7', isDraft: false, updatedAt: '2026-12-01T10:00:00Z' }]);
});

test('the listing only reads: git asks for the remote, gh only lists', async () => {
  await call('GET', URL, 'manager');
  for (const c of calls) {
    if (c.name === 'git') assert.ok(['rev-parse', 'remote'].includes(c.args[2]!), c.args.join(' '));
    else assert.deepEqual(c.args.slice(0, 2), ['pr', 'list'], c.args.join(' '));
  }
  assert.ok(calls.some((c) => c.name === 'gh'));
});

test('anonymous and a caller without projects:manage are refused, nothing runs', async () => {
  assert.equal((await call('GET', URL)).status, 401);
  assert.equal((await call('GET', URL, 'reader')).status, 403);
  assert.deepEqual(calls, []);
});

test('no GitHub remote says why', async () => {
  const res = await call('GET', '/api/projects/plain/local-pull-requests', 'manager');
  assert.equal(res.status, 409);
  const body = await res.json() as { code: string; error?: string; message?: string };
  assert.equal(body.code, 'pr_repository_unknown');
  assert.ok(!calls.some((c) => c.name === 'gh'), 'gh is not asked');
  assert.equal((await call('GET', '/api/projects/nofolder/local-pull-requests', 'manager')).status, 409);
  remoteUrl = 'git@gitlab.com:acme/shop.git';
  assert.equal((await listLocalModePulls('shop')).ok, false, 'another forge is no GitHub remote');
});

test('gh not signed in says why, and does not leak the stderr as a success', async () => {
  ghFails = true;
  const res = await call('GET', URL, 'manager');
  assert.equal(res.status, 502);
  assert.equal(((await res.json()) as { code: string }).code, 'forge_read_failed');
});

test('a project on pull requests is not listed here, an unknown one is 404', async () => {
  const out = await listLocalModePulls('onpr');
  assert.equal(out.ok, false);
  assert.equal((await call('GET', '/api/projects/ghost/local-pull-requests', 'manager')).status, 404);
});

test('every acting route keeps refusing a local project, and the full list too', async () => {
  const n = '/api/projects/shop/pull-requests';
  const refused = async (method: string, path: string, body?: unknown): Promise<void> => {
    const res = await call(method, path, 'manager', body);
    assert.equal(res.status, 409, `${method} ${path}`);
    assert.equal(((await res.json()) as { code: string }).code, 'integration_not_pr');
  };
  await refused('GET', n);
  await refused('GET', `${n}/7`);
  await refused('GET', `${n}/7/diff`);
  await refused('GET', `${n}/7/check-log?url=${encodeURIComponent('https://github.com/acme/shop/actions/runs/1/job/2')}`);
  await refused('POST', `${n}/7/review`, {});
  assert.equal((await listPullRequests('shop')).ok, false);
  assert.ok(!calls.some((c) => c.name === 'gh'), 'none of them reached the forge');
});
