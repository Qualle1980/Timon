/**
 * Person-only workday-end routes: anonymous, agent token and non-superadmin
 * are refused; a signed-in superadmin reaches the handlers.
 *
 * `npm test -- src/plugins-bundled/http/workday-end-routes.test.ts`
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-workday-end-routes-'));
await import('../../../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const TOKEN = 'witness-daemon-token-workday-end';
writeFileSync(join(process.env.TIMON_HOME, 'daemon-token'), TOKEN, { encoding: 'utf8', mode: 0o600 });
process.env.TIMON_WORKDAY_END_TASK = 'TimonWorkdayEndGuard';

const { createDaemonAuthMiddleware } = await import('./auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerWorkdayEndRoutes } = await import('./workday-end-routes.js');
const { SESSION_COOKIE, hashSessionToken, issueSessionToken } = await import('../../users/session.js');
const { invalidateSettingsCache } = await import('../../settings.js');
const { createTestAccount } = await import('../../../tests/helpers/accounts.js');
const { hashPasswordSync } = await import('../../users/password.js');
const { dbApi } = await import('../../db.js');
const {
  resetWorkdayEndForTest,
  setWorkdayEndDepsForTest,
} = await import('../../workday-end.js');

invalidateSettingsCache();

async function serve(): Promise<{ base: string; close: () => void }> {
  const app = express();
  app.use(createDaemonAuthMiddleware({ token: TOKEN, required: true }));
  app.use(express.json());
  registerUserRoutes(app, { setupPolicy: 'free' });
  registerWorkdayEndRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  assert.notEqual(port, 3001, 'the witness must not take the production port');
  return { base: `http://127.0.0.1:${port}`, close: () => { server.close(); } };
}

const server = await serve();
after(() => {
  server.close();
  resetWorkdayEndForTest();
  delete process.env.TIMON_WORKDAY_END_TASK;
  invalidateSettingsCache();
});

before(() => {
  setWorkdayEndDepsForTest({
    now: () => Date.now(),
    sleep: async () => undefined,
    listRunningMissions: () => [],
    startGuardTask: async () => ({ ok: true, detail: 'started' }),
    runJudge: async () => ({ detail: 'ok', done: 0, total: 0 }),
    runCleanup: async () => ({ detail: 'ok' }),
    runCliUpdateTask: async () => ({ ok: true, detail: 'ok', timedOut: false }),
    runBackup: async () => ({ out: join(process.env.TIMON_HOME!, 'x.tar.gz'), bytes: 1 }),
    evaluationOn: () => false,
    judgeOn: () => false,
    advanceBackupNextRun: () => undefined,
  });
});

async function call(
  method: string,
  path: string,
  opts: { body?: unknown; bearer?: string; cookie?: string; headers?: Record<string, string> } = {},
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.cookie) headers.cookie = `${SESSION_COOKIE}=${encodeURIComponent(opts.cookie)}`;
  const res = await fetch(`${server.base}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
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
    body: { email: 'owner-workday@example.com', name: 'Owner', password: 'owner-secret-1' },
  });
  if (setup.status === 201) return sessionCookie(setup.res);
  const login = await call('POST', '/api/auth/login', {
    body: { email: 'owner-workday@example.com', password: 'owner-secret-1' },
  });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  return sessionCookie(login.res);
}

async function nonSuperadminCookie(): Promise<string> {
  await personCookie();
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

test('anonymous GET is refused', async () => {
  const res = await call('GET', '/api/workday-end');
  assert.ok(res.status === 401 || res.status === 403, JSON.stringify(res.json));
});

test('daemon / agent token gets 403 on GET and POST', async () => {
  const get = await call('GET', '/api/workday-end', { bearer: TOKEN });
  assert.equal(get.status, 403, JSON.stringify(get.json));
  const post = await call('POST', '/api/workday-end', {
    bearer: TOKEN,
    body: { probe: false },
    headers: { origin: `http://127.0.0.1:${new URL(server.base).port}` },
  });
  assert.equal(post.status, 403, JSON.stringify(post.json));
});

test('non-superadmin session is refused', async () => {
  const cookie = await nonSuperadminCookie();
  const res = await call('GET', '/api/workday-end', { cookie });
  assert.equal(res.status, 403, JSON.stringify(res.json));
});

test('superadmin GET returns configured status; POST starts a probe run', async () => {
  resetWorkdayEndForTest();
  setWorkdayEndDepsForTest({
    now: () => Date.now(),
    sleep: async () => undefined,
    listRunningMissions: () => [],
    startGuardTask: async () => ({ ok: true, detail: 'started' }),
    runJudge: async () => ({ detail: 'ok', done: 0, total: 0 }),
    runCleanup: async () => ({ detail: 'ok' }),
    runCliUpdateTask: async () => ({ ok: true, detail: 'ok', timedOut: false }),
    runBackup: async () => {
      writeFileSync(join(process.env.TIMON_HOME!, 'x.tar.gz'), 'x');
      return { out: join(process.env.TIMON_HOME!, 'x.tar.gz'), bytes: 1 };
    },
    evaluationOn: () => false,
    judgeOn: () => false,
    advanceBackupNextRun: () => undefined,
  });
  const cookie = await personCookie();
  const get = await call('GET', '/api/workday-end', { cookie });
  assert.equal(get.status, 200, JSON.stringify(get.json));
  assert.equal(get.json.configured, true);

  const origin = `http://127.0.0.1:${new URL(server.base).port}`;
  const post = await call('POST', '/api/workday-end', {
    cookie,
    body: { probe: true },
    headers: { origin },
  });
  assert.equal(post.status, 202, JSON.stringify(post.json));
  assert.equal((post.json.run as { probe: boolean }).probe, true);

  const cancel = await call('POST', '/api/workday-end/cancel', {
    cookie,
    body: {},
    headers: { origin },
  });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.json));
});

test('not configured returns 409', async () => {
  resetWorkdayEndForTest();
  delete process.env.TIMON_WORKDAY_END_TASK;
  invalidateSettingsCache();
  const cookie = await personCookie();
  const origin = `http://127.0.0.1:${new URL(server.base).port}`;
  const post = await call('POST', '/api/workday-end', {
    cookie,
    body: { probe: false },
    headers: { origin },
  });
  assert.equal(post.status, 409, JSON.stringify(post.json));
  process.env.TIMON_WORKDAY_END_TASK = 'TimonWorkdayEndGuard';
  invalidateSettingsCache();
});
