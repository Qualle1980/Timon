/**
 * `GET /api/missions` names the backend each mission runs on: its override,
 * else the agent's configured backend, else the install's default. The
 * cockpit's task rail shows it, so a worker reads as the provider it is.
 * Each test names the wrong variant it catches.
 */
import { createTestAccount } from '../tests/helpers/accounts.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-mission-list-backend-'));
await import('../tests/helpers/paid-license.js');
await import('../tests/helpers/claude-provider.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { dbApi } = await import('./db.js');
const { upsertAgent } = await import('./agent.js');
const { defaultBackendName } = await import('./backends/index.js');
const { hashPassword } = await import('./users/password.js');
const { createDaemonAuthMiddleware } = await import('./plugins-bundled/http/auth.js');
const { registerRoutes: registerMissionRoutes } = await import('./plugins-bundled/missions/routes.js');
const { registerRoutes: registerUserRoutes } = await import('./plugins-bundled/users/routes.js');
const { SESSION_COOKIE } = await import('./users/session.js');

createTestAccount(dbApi, { email: 'admin@example.com', name: 'Admin', passwordHash: await hashPassword('admin-secret'), isSuperadmin: true });

const { TIMON_HOME } = await import('./paths.js');
upsertAgent({ name: 'worker.configured', system_prompt: 'x', config: { cwd: TIMON_HOME, backend: 'codex' } });
upsertAgent({ name: 'worker.plain', system_prompt: 'x', config: { cwd: TIMON_HOME } });

const configured = randomUUID();
const overridden = randomUUID();
const plain = randomUUID();
dbApi.createMission(configured, 'worker.configured', 'configured');
dbApi.createMission(overridden, 'worker.configured', 'overridden');
dbApi.setMissionLlmOverrides(overridden, 'grok', null);
dbApi.createMission(plain, 'worker.plain', 'plain');

const app = express();
app.use(createDaemonAuthMiddleware({ token: 'witness-daemon-token', required: true }));
app.use(express.json());
registerUserRoutes(app, { setupPolicy: 'free' });
registerMissionRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); });

async function login(): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'admin-secret' }),
  });
  assert.equal(res.status, 200);
  for (const line of res.headers.getSetCookie()) {
    const match = new RegExp(`(?:^|,\\s*)${SESSION_COOKIE}=([^;]+)`).exec(line);
    if (match?.[1]) return decodeURIComponent(match[1]);
  }
  throw new Error('no session cookie');
}

test('anonymous: the list is refused', async () => {
  const res = await fetch(`${base}/api/missions?limit=100`);
  assert.equal(res.status, 401);
});

test('each mission names its backend: override, else the agent\'s, else the default', async () => {
  const res = await fetch(`${base}/api/missions?limit=100`, { headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(await login())}` } });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { missions: { id: string; backend?: string }[] };
  const backendOf = (id: string) => body.missions.find((m) => m.id === id)?.backend;
  assert.equal(backendOf(configured), 'codex', 'wrong variant: the agent\'s configured backend is not read');
  assert.equal(backendOf(overridden), 'grok', 'wrong variant: the mission\'s own override loses to the agent\'s backend');
  let expected: string | null;
  try { expected = defaultBackendName(); } catch { expected = null; }
  assert.equal(backendOf(plain), expected, 'wrong variant: an agent without a backend gets neither the default nor an explicit null');
});
