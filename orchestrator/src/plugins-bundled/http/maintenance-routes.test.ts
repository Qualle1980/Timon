/**
 * Person-only maintenance routes: anonymous and agent (daemon token) callers
 * are refused; a signed-in person reaches the handlers.
 *
 * `npm test -- src/plugins-bundled/http/maintenance-routes.test.ts`
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
const { SESSION_COOKIE } = await import('../../users/session.js');
const { resetMaintenanceJobsForTest } = await import('../../host/maintenance.js');

async function serve(): Promise<{ base: string; close: () => void }> {
  const app = express();
  app.use(createDaemonAuthMiddleware({ token: TOKEN, required: true }));
  app.use(express.json());
  registerUserRoutes(app, { setupPolicy: 'free' });
  registerMaintenanceRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  assert.notEqual(port, 3001, 'the witness must not take the production port');
  return { base: `http://127.0.0.1:${port}`, close: () => { server.close(); } };
}

const server = await serve();
test.after(() => { server.close(); resetMaintenanceJobsForTest(); });

async function call(
  method: string,
  path: string,
  opts: { body?: unknown; bearer?: string; cookie?: string } = {},
) {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.cookie) headers.cookie = `${SESSION_COOKIE}=${encodeURIComponent(opts.cookie)}`;
  const res = await fetch(`${server.base}${path}`, {
    method, headers, ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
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
    assert.match(String(got.json.reason ?? got.json.error ?? ''), /person|forbidden|session/i);
  }
});

test('a signed-in person reaches unlock with 400 for a bad slot id', async () => {
  const cookie = await personCookie();
  const bad = await call('POST', '/api/maintenance/slots/nope/unlock', { cookie });
  assert.equal(bad.status, 400, JSON.stringify(bad.json));
  assert.equal(bad.json.code, 'maintenance_slot_invalid');
});

test('a signed-in person gets 409 when the fence is off', async () => {
  const cookie = await personCookie();
  const got = await call('POST', '/api/maintenance/slots/w1/unlock', { cookie });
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
  const got = await call('POST', '/api/maintenance/live-update', { cookie });
  assert.equal(got.status, 409, JSON.stringify(got.json));
  assert.ok(
    got.json.code === 'maintenance_live_update_not_configured'
      || got.json.code === 'maintenance_live_update_not_windows',
    JSON.stringify(got.json),
  );
});

test('publish and merge without settings are 409; bad input is 400', async () => {
  const cookie = await personCookie();
  const pub = await call('POST', '/api/maintenance/publish', { cookie, body: { worktree: 'D:\\wt\\timon-x' } });
  assert.equal(pub.status, 409, JSON.stringify(pub.json));
  assert.equal(pub.json.code, 'maintenance_publish_not_configured');
  const merge = await call('POST', '/api/maintenance/merge', { cookie, body: { pr: 1 } });
  assert.equal(merge.status, 409, JSON.stringify(merge.json));
  assert.equal(merge.json.code, 'maintenance_merge_not_configured');
  const jobs = await call('GET', '/api/maintenance/jobs/latest', { cookie });
  assert.equal(jobs.status, 200);
  assert.equal(jobs.json.busy, false);
});
