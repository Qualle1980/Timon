/**
 * Person-only maintenance routes: anonymous, agent, mission token and
 * non-superadmin callers are refused; a signed-in superadmin reaches the
 * handlers. Same-site CSRF and validation are covered here.
 *
 * `npm test -- src/plugins-bundled/http/maintenance-routes.test.ts`
 */
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-maintenance-routes-'));
await import('../../../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const TOKEN = 'witness-daemon-token-maintenance';
writeFileSync(join(process.env.TIMON_HOME, 'daemon-token'), TOKEN, { encoding: 'utf8', mode: 0o600 });

const { createDaemonAuthMiddleware } = await import('./auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerMaintenanceRoutes } = await import('./maintenance-routes.js');
const { SESSION_COOKIE, hashSessionToken, issueSessionToken } = await import('../../users/session.js');
const {
  resetMaintenanceJobsForTest,
  startMergeJob,
  maintenanceJobBusy,
} = await import('../../host/maintenance.js');
const { dbApi } = await import('../../db.js');
const { invalidateSettingsCache } = await import('../../settings.js');
const { createTestAccount } = await import('../../../tests/helpers/accounts.js');
const { hashPasswordSync } = await import('../../users/password.js');

/** Hidden maintenance settings resolve from the environment only. */
function setMaintEnv(key: string, value: string | null): void {
  if (value === null) delete process.env[key];
  else process.env[key] = value;
  invalidateSettingsCache();
}

async function serve(): Promise<{ base: string; close: () => void; port: number }> {
  const app = express();
  app.use(createDaemonAuthMiddleware({ token: TOKEN, required: true }));
  app.use(express.json());
  registerUserRoutes(app, { setupPolicy: 'free' });
  registerMaintenanceRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  assert.notEqual(port, 3001, 'the witness must not take the production port');
  return { base: `http://127.0.0.1:${port}`, close: () => { server.close(); }, port };
}

const server = await serve();
test.after(() => {
  server.close();
  resetMaintenanceJobsForTest();
  for (const key of [
    'TIMON_PUBLISH_COMMAND', 'TIMON_PUBLISH_CHECK_COMMAND', 'TIMON_MERGE_COMMAND', 'TIMON_LIVE_UPDATE_TASK',
  ]) setMaintEnv(key, null);
});

async function call(
  method: string,
  path: string,
  opts: {
    body?: unknown;
    bearer?: string;
    cookie?: string;
    headers?: Record<string, string>;
    rawBody?: string;
    contentType?: string | null;
  } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined && opts.contentType !== null) {
    headers['content-type'] = opts.contentType ?? 'application/json';
  }
  if (opts.rawBody !== undefined && opts.contentType) {
    headers['content-type'] = opts.contentType;
  }
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.cookie) headers.cookie = `${SESSION_COOKIE}=${encodeURIComponent(opts.cookie)}`;
  const bodyInit = opts.rawBody !== undefined
    ? opts.rawBody
    : opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const res = await fetch(`${server.base}${path}`, {
    method, headers, ...(bodyInit === undefined ? {} : { body: bodyInit }),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { json = { raw: text }; }
  return { status: res.status, json, res };
}

function sessionCookie(res: Response): string {
  for (const line of res.headers.getSetCookie()) {
    const match = new RegExp(`(?:^|,\\s*)${SESSION_COOKIE}=([^;]+)`).exec(line);
    if (match?.[1]) return decodeURIComponent(match[1]);
  }
  throw new Error('no session cookie');
}

async function personCookie(): Promise<string> {
  const setup = await call('POST', '/api/auth/setup', {
    body: { email: 'owner@example.com', name: 'Owner', password: 'owner-secret-1' },
  });
  if (setup.status === 201) return sessionCookie(setup.res);
  const login = await call('POST', '/api/auth/login', {
    body: { email: 'owner@example.com', password: 'owner-secret-1' },
  });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  return sessionCookie(login.res);
}

async function nonSuperadminCookie(): Promise<string> {
  await personCookie(); // ensure owner exists (superadmin)
  const other = createTestAccount(dbApi, {
    email: `employee-${randomUUID().slice(0, 8)}@example.com`,
    name: 'Employee',
    passwordHash: hashPasswordSync('employee-secret-1'),
    isSuperadmin: false,
  });
  const cookie = issueSessionToken();
  dbApi.createSession({ tokenHash: hashSessionToken(cookie), userId: other.id, expiresAt: Date.now() + 600_000 });
  return cookie;
}

const PERSON_PATHS: Array<{ method: string; path: string; body?: unknown }> = [
  { method: 'POST', path: '/api/maintenance/slots/w1/unlock' },
  { method: 'GET', path: '/api/maintenance/live-update' },
  { method: 'POST', path: '/api/maintenance/live-update' },
  { method: 'GET', path: '/api/maintenance/jobs/latest' },
  { method: 'POST', path: '/api/maintenance/publish', body: { worktree: 'D:\\wt\\timon-x' } },
  { method: 'POST', path: '/api/maintenance/merge', body: { pr: 1 } },
];

test('anonymous callers are refused on every maintenance route', async () => {
  for (const route of PERSON_PATHS) {
    const got = await call(route.method, route.path, { body: route.body });
    assert.equal(got.status, 401, `${route.method} ${route.path}: ${JSON.stringify(got.json)}`);
  }
});

test('the daemon token (agent) is refused on every maintenance route', async () => {
  for (const route of PERSON_PATHS) {
    const got = await call(route.method, route.path, { bearer: TOKEN, body: route.body });
    assert.equal(got.status, 403, `${route.method} ${route.path}: ${JSON.stringify(got.json)}`);
    assert.match(String(got.json.reason ?? got.json.error ?? ''), /person|forbidden|session|superadmin/i);
  }
});

test('a mission api-token is refused on every maintenance route', async () => {
  await personCookie();
  const raw = `mission-token-maint-${randomUUID().slice(0, 8)}`;
  dbApi.createApiToken({
    tokenHash: hashSessionToken(raw),
    userId: dbApi.getActiveSuperadmin()!.id,
    scope: 'mission',
    label: 'maintenance-test',
  });
  for (const route of PERSON_PATHS) {
    const got = await call(route.method, route.path, { bearer: raw, body: route.body });
    assert.equal(got.status, 403, `${route.method} ${route.path}: ${JSON.stringify(got.json)}`);
  }
});

test('a non-superadmin session is refused on every maintenance route', async () => {
  const cookie = await nonSuperadminCookie();
  for (const route of PERSON_PATHS) {
    const got = await call(route.method, route.path, { cookie, body: route.body });
    assert.equal(got.status, 403, `${route.method} ${route.path}: ${JSON.stringify(got.json)}`);
  }
});

test('same-site Sec-Fetch-Site is refused; same-origin passes the origin check', async () => {
  const cookie = await personCookie();
  const sameSite = await call('POST', '/api/maintenance/slots/w1/unlock', {
    cookie,
    headers: { 'sec-fetch-site': 'same-site' },
  });
  assert.equal(sameSite.status, 403, JSON.stringify(sameSite.json));
  assert.equal(sameSite.json.code, 'cross_site_refused');

  const originMismatch = await call('POST', '/api/maintenance/slots/w1/unlock', {
    cookie,
    headers: {
      origin: 'http://localhost:5173',
      host: `127.0.0.1:${server.port}`,
    },
  });
  assert.equal(originMismatch.status, 403, JSON.stringify(originMismatch.json));
  assert.equal(originMismatch.json.code, 'cross_site_refused');

  const sameOrigin = await call('POST', '/api/maintenance/slots/w1/unlock', {
    cookie,
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  // Origin check passed; fence is off → 409 (not 403).
  assert.equal(sameOrigin.status, 409, JSON.stringify(sameOrigin.json));
  assert.equal(sameOrigin.json.code, 'maintenance_fence_off');
});

test('a signed-in superadmin reaches unlock with 400 for a bad slot id', async () => {
  const cookie = await personCookie();
  const bad = await call('POST', '/api/maintenance/slots/nope/unlock', {
    cookie,
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(bad.status, 400, JSON.stringify(bad.json));
  assert.equal(bad.json.code, 'maintenance_slot_invalid');
});

test('a signed-in person gets 409 when the fence is off', async () => {
  const cookie = await personCookie();
  const got = await call('POST', '/api/maintenance/slots/w1/unlock', {
    cookie,
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(got.status, 409, JSON.stringify(got.json));
  assert.equal(got.json.code, 'maintenance_fence_off');
});

test('a signed-in person reads live-update status when the feature is off', async () => {
  const cookie = await personCookie();
  const got = await call('GET', '/api/maintenance/live-update', { cookie });
  assert.equal(got.status, 200, JSON.stringify(got.json));
  assert.equal(got.json.configured, false);
  assert.equal(got.json.lastResult, null);
});

test('POST live-update without the setting is 409 for a person', async () => {
  const cookie = await personCookie();
  const got = await call('POST', '/api/maintenance/live-update', {
    cookie,
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(got.status, 409, JSON.stringify(got.json));
  assert.ok(
    got.json.code === 'maintenance_live_update_not_configured'
      || got.json.code === 'maintenance_live_update_not_windows',
    JSON.stringify(got.json),
  );
});

test('POST live-update is 409 while a maintenance job is busy', async () => {
  resetMaintenanceJobsForTest();
  const cookie = await personCookie();
  setMaintEnv('TIMON_LIVE_UPDATE_TASK', 'TIMON-Live-Update-Test');
  assert.equal(startMergeJob({
    pr: 99,
    mergeArgv: [process.execPath, '-e', 'setTimeout(()=>process.exit(0), 400)'],
  }), true);
  assert.equal(maintenanceJobBusy(), true);
  try {
    const got = await call('POST', '/api/maintenance/live-update', {
      cookie,
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(got.status, 409, JSON.stringify(got.json));
    assert.equal(got.json.code, 'maintenance_job_busy');
  } finally {
    const deadline = Date.now() + 5_000;
    while (maintenanceJobBusy() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    resetMaintenanceJobsForTest();
    setMaintEnv('TIMON_LIVE_UPDATE_TASK', null);
  }
});

test('publish and merge without settings are 409; with settings bad input is 400', async () => {
  const cookie = await personCookie();
  const pub = await call('POST', '/api/maintenance/publish', {
    cookie,
    body: { worktree: 'D:\\wt\\timon-x' },
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(pub.status, 409, JSON.stringify(pub.json));
  assert.equal(pub.json.code, 'maintenance_publish_not_configured');
  const merge = await call('POST', '/api/maintenance/merge', {
    cookie,
    body: { pr: 1 },
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(merge.status, 409, JSON.stringify(merge.json));
  assert.equal(merge.json.code, 'maintenance_merge_not_configured');

  setMaintEnv('TIMON_PUBLISH_COMMAND', JSON.stringify([process.execPath, '-e', 'process.exit(0)']));
  setMaintEnv('TIMON_MERGE_COMMAND', JSON.stringify([process.execPath, '-e', 'process.exit(0)']));
  try {
    const badWt = await call('POST', '/api/maintenance/publish', {
      cookie,
      body: { worktree: 'D:\\Projects\\not-a-timon-wt' },
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(badWt.status, 400, JSON.stringify(badWt.json));
    assert.equal(badWt.json.code, 'maintenance_worktree_invalid');

    const missingWt = await call('POST', '/api/maintenance/publish', {
      cookie,
      body: { worktree: 'D:\\wt\\timon-does-not-exist-xyz' },
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(missingWt.status, 400, JSON.stringify(missingWt.json));
    assert.equal(missingWt.json.code, 'maintenance_worktree_missing');

    const badPr = await call('POST', '/api/maintenance/merge', {
      cookie,
      body: { pr: 0 },
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(badPr.status, 400, JSON.stringify(badPr.json));
    assert.equal(badPr.json.code, 'maintenance_merge_invalid');

    const abcPr = await call('POST', '/api/maintenance/merge', {
      cookie,
      body: { pr: 'abc' },
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(abcPr.status, 400, JSON.stringify(abcPr.json));
    assert.equal(abcPr.json.code, 'maintenance_merge_invalid');
  } finally {
    setMaintEnv('TIMON_PUBLISH_COMMAND', null);
    setMaintEnv('TIMON_MERGE_COMMAND', null);
  }

  const jobs = await call('GET', '/api/maintenance/jobs/latest', { cookie });
  assert.equal(jobs.status, 200);
  assert.equal(jobs.json.busy, false);
});

// The route only accepts <drive>:\wt\timon-…, which needs Windows and a D: drive to create.
test('configured publish runs check then push then pr-create through the route', { skip: (process.platform !== 'win32' || !existsSync('D:\\')) && 'needs Windows with a D: drive' }, async () => {
  resetMaintenanceJobsForTest();
  const cookie = await personCookie();
  const worktree = join('D:\\wt', `timon-rt${randomUUID().replace(/-/g, '').slice(0, 10)}`);
  mkdirSync(worktree, { recursive: true });
  const logScript = [
    "const fs=require('fs');const p=require('path').join(process.cwd(),'steps.log');",
    "fs.appendFileSync(p,(process.argv[1]||'x')+'\\n');process.exit(0);",
  ].join('');
  setMaintEnv('TIMON_PUBLISH_COMMAND', JSON.stringify([process.execPath, '-e', logScript]));
  setMaintEnv('TIMON_PUBLISH_CHECK_COMMAND', JSON.stringify([process.execPath, '-e', 'process.exit(0)']));
  try {
    const got = await call('POST', '/api/maintenance/publish', {
      cookie,
      body: { worktree },
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(got.status, 202, JSON.stringify(got.json));
    const deadline = Date.now() + 8_000;
    while (maintenanceJobBusy() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const latest = await call('GET', '/api/maintenance/jobs/latest', { cookie });
    assert.equal(latest.status, 200);
    const job = latest.json.job as { state: string; lines: string[] } | null;
    assert.ok(job);
    assert.equal(job!.state, 'ok');
    assert.ok(job!.lines.some((l) => l.includes('check ok')));
    assert.ok(job!.lines.some((l) => l.includes('push ok')));
    assert.ok(job!.lines.some((l) => l.includes('pr-create ok')));
  } finally {
    resetMaintenanceJobsForTest();
    setMaintEnv('TIMON_PUBLISH_COMMAND', null);
    setMaintEnv('TIMON_PUBLISH_CHECK_COMMAND', null);
    rmSync(worktree, { recursive: true, force: true });
  }
});
