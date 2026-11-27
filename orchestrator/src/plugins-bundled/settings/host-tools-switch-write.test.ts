/**
 * TIMON_HOST_TOOLS_ENABLED (P11) lets remote agents act on this machine: only a
 * signed-in person may switch it, never a mission api-token (a developer-owned
 * mission inherits `*`) nor the daemon token the agents hold.
 * Wrong variant caught: the switch writable like any other setting.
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
delete process.env.TIMON_HOST_TOOLS_ENABLED;
const KEY = 'TIMON_HOST_TOOLS_ENABLED';

const app = express();
app.use(createDaemonAuthMiddleware({ token: 'test-daemon', required: true }));
app.use(express.json());
registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); });

const admin = createTestAccount(dbApi, {
  email: 'host-tools-admin@example.com', name: 'Admin', passwordHash: 'unused', isSuperadmin: true,
});
dbApi.createSession({
  userId: admin.id, tokenHash: hashSessionToken('host-tools-admin-session'), expiresAt: Date.now() + 60_000,
});

function put(value: string | null, headers: Record<string, string>) {
  return fetch(`${base}/api/settings/${KEY}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ value }),
  });
}

function reset(): void {
  setSetting(KEY, null);
  invalidateSettingsCache();
}

test('a person may switch the host tools on', async () => {
  reset();
  const res = await put('true', { cookie: `${SESSION_COOKIE}=host-tools-admin-session` });
  assert.equal(res.status, 200);
  invalidateSettingsCache();
  assert.equal(resolve(KEY)?.value, true);
  reset();
});

test('a mission api-token cannot switch the host tools on, even with full grants', async () => {
  reset();
  dbApi.createMission('mission-host-tools-on-0001', 'witness', 'try to switch host tools on', undefined, admin.id);
  const raw = issueMissionApiToken('mission-host-tools-on-0001');
  const res = await put('true', { authorization: `Bearer ${raw}` });
  assert.equal(res.status, 403);
  invalidateSettingsCache();
  assert.equal(resolve(KEY)?.value, false);
});

test('the daemon token, which agents hold, cannot switch the host tools on', async () => {
  reset();
  const res = await put('true', { authorization: 'Bearer test-daemon' });
  assert.equal(res.status, 403);
  invalidateSettingsCache();
  assert.equal(resolve(KEY)?.value, false);
});

test('an anonymous request cannot switch the host tools on', async () => {
  reset();
  const res = await put('true', {});
  assert.ok(res.status === 401 || res.status === 403, String(res.status));
  invalidateSettingsCache();
  assert.equal(resolve(KEY)?.value, false);
});
