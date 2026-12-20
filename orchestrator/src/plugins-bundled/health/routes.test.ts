/** `GET /api/admin/health`: about the install, so for its operators only; reading it never starts a look. */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const ROOT = mkdtempSync(join(tmpdir(), 'timon-health-routes-'));
process.env.TIMON_HOME = join(ROOT, 'home');
mkdirSync(process.env.TIMON_HOME, { recursive: true });
await import('../../../tests/helpers/paid-license.js');
const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerHealthRoutes } = await import('./routes.js');
const { dbApi } = await import('../../db.js');
const { SESSION_COOKIE } = await import('../../users/session.js');

const report = { at: 5, worst: 'yellow' as const, checks: [] };
let latest: typeof report | null = null;
const app = express();
const daemon = createDaemonAuthMiddleware({ token: 'witness-daemon-token', required: true });
app.use((req, res, next) => {
  const user = req.header('x-test-user');
  if (user) req.auth = { kind: 'session', user: dbApi.listUsers().find((u) => u.id === user)!, isSuperadmin: false };
  else { daemon(req, res, next); return; }
  next();
});
app.use(express.json());
registerUserRoutes(app, { setupPolicy: 'free' });
registerHealthRoutes(app, { latest: () => latest });
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* swept later */ } });

const setup = await fetch(`${base}/api/auth/setup`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'admin@example.com', name: 'Admin', password: 'admin-secret' }),
});
assert.equal(setup.status, 201);
const cookie = setup.headers.getSetCookie().find((l) => l.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]!;
const guest = dbApi.createUser({ email: 'guest@example.com', name: 'Guest', passwordHash: 'x', source: 'test' }).id;
const get = (headers: Record<string, string>) => fetch(`${base}/api/admin/health`, { headers });

test('an anonymous request is refused, another account is refused, the operator reads the last look', async () => {
  assert.equal((await get({})).status, 401);
  assert.equal((await get({ 'x-test-user': guest })).status, 403);
  const before = await get({ cookie });
  assert.deepEqual([before.status, await before.json()], [200, { report: null }]);
  latest = report;
  assert.deepEqual(await (await get({ cookie })).json(), { report });
});
