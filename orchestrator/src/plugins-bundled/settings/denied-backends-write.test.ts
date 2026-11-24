/**
 * TIMON_DENIED_BACKENDS must not be liftable by a mission api-token
 * (developer-owner missions inherit `*` and would otherwise clear it).
 */
import { createTestAccount } from '../../../tests/helpers/accounts.js';
import '../../test-home.js';
import '../../../tests/helpers/paid-license.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { registerRoutes } from './routes.js';
import { createDaemonAuthMiddleware } from '../http/auth.js';
import { dbApi } from '../../db.js';
import { hashSessionToken, SESSION_COOKIE } from '../../users/session.js';
import { issueMissionApiToken } from '../../users/api-tokens.js';
import { invalidateSettingsCache, resolve, setSetting } from '../../settings.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
delete process.env.TIMON_DENIED_BACKENDS;

const app = express();
app.use(createDaemonAuthMiddleware({ token: 'test-daemon', required: true }));
app.use(express.json());
registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); });

const admin = createTestAccount(dbApi, {
  email: 'denied-admin@example.com', name: 'Admin', passwordHash: 'unused', isSuperadmin: true,
});
dbApi.createSession({
  userId: admin.id, tokenHash: hashSessionToken('denied-admin-session'), expiresAt: Date.now() + 60_000,
});

function put(key: string, value: string | null, headers: Record<string, string>) {
  return fetch(`${base}/api/settings/${key}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ value }),
  });
}

test('settings route accepts an explicit empty TIMON_DENIED_BACKENDS from a person', async () => {
  setSetting('TIMON_DENIED_BACKENDS', null);
  invalidateSettingsCache();
  const res = await put('TIMON_DENIED_BACKENDS', '', {
    cookie: `${SESSION_COOKIE}=denied-admin-session`,
  });
  assert.equal(res.status, 200);
  invalidateSettingsCache();
  assert.equal(resolve('TIMON_DENIED_BACKENDS')?.value, '');
  setSetting('TIMON_DENIED_BACKENDS', null);
  invalidateSettingsCache();
});

test('a mission api-token cannot lift TIMON_DENIED_BACKENDS even with full grants', async () => {
  setSetting('TIMON_DENIED_BACKENDS', null);
  invalidateSettingsCache();
  assert.equal(resolve('TIMON_DENIED_BACKENDS')?.value, 'codex');

  dbApi.createMission('mission-denied-lift-0001', 'witness', 'try to lift denial', undefined, admin.id);
  const raw = issueMissionApiToken('mission-denied-lift-0001');

  const res = await put('TIMON_DENIED_BACKENDS', '', {
    authorization: `Bearer ${raw}`,
  });
  assert.equal(res.status, 403);
  invalidateSettingsCache();
  assert.equal(resolve('TIMON_DENIED_BACKENDS')?.value, 'codex');
});

test('the daemon token, which agents hold, cannot lift TIMON_DENIED_BACKENDS', async () => {
  setSetting('TIMON_DENIED_BACKENDS', null);
  invalidateSettingsCache();
  const res = await put('TIMON_DENIED_BACKENDS', '', { authorization: 'Bearer test-daemon' });
  assert.equal(res.status, 403);
  invalidateSettingsCache();
  assert.equal(resolve('TIMON_DENIED_BACKENDS')?.value, 'codex');
});

test('an anonymous request cannot lift TIMON_DENIED_BACKENDS', async () => {
  const res = await put('TIMON_DENIED_BACKENDS', '', {});
  assert.ok(res.status === 401 || res.status === 403, String(res.status));
  invalidateSettingsCache();
  assert.equal(resolve('TIMON_DENIED_BACKENDS')?.value, 'codex');
});
