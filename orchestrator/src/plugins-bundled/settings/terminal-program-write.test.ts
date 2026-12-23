/**
 * The settings that name a program the web terminal starts as the daemon's user
 * (TIMON_TERMINAL_WEB_SHELL, TIMON_TERMINAL_ASSISTANT_SCRIPT): only a signed-in
 * person may write them, never a mission token nor the daemon token the agents hold.
 * Wrong variant caught: an agent naming a program that then runs outside its fence.
 */
import { createTestAccount } from '../../../tests/helpers/accounts.js';
import '../../test-home.js';
import '../../../tests/helpers/paid-license.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { registerRoutes } from './routes.js';
import { createDaemonAuthMiddleware } from '../http/auth.js';
import { dbApi } from '../../db.js';
import { hashSessionToken, SESSION_COOKIE } from '../../users/session.js';
import { issueMissionApiToken } from '../../users/api-tokens.js';
import { invalidateSettingsCache, resolve, setSetting } from '../../settings.js';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const KEYS = ['TIMON_TERMINAL_WEB_SHELL', 'TIMON_TERMINAL_ASSISTANT_SCRIPT'] as const;
for (const key of KEYS) delete process.env[key];
const VALUE = join(tmpdir(), 'somewhere', 'program');

const app = express();
app.use(createDaemonAuthMiddleware({ token: 'test-daemon', required: true }));
app.use(express.json());
registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); });

const admin = createTestAccount(dbApi, { email: 'terminal-keys-admin@example.com', name: 'Admin', passwordHash: 'unused', isSuperadmin: true });
dbApi.createSession({ userId: admin.id, tokenHash: hashSessionToken('terminal-keys-admin-session'), expiresAt: Date.now() + 60_000 });

const put = (key: string, value: string | null, headers: Record<string, string>) => fetch(`${base}/api/settings/${key}`, {
  method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ value }),
});
const stored = (key: string): string => { invalidateSettingsCache(); return String(resolve(key)?.value); };

test('a signed-in person may write the terminal program settings', async () => {
  for (const key of KEYS) {
    const res = await put(key, VALUE, { cookie: `${SESSION_COOKIE}=terminal-keys-admin-session` });
    assert.equal(res.status, 200, key);
    assert.equal(stored(key), VALUE, key);
    setSetting(key, null);
  }
});

test('a mission token, the daemon token and an anonymous request cannot', async () => {
  dbApi.createMission('mission-terminal-keys-0001', 'witness', 'try to name a program', undefined, admin.id);
  const mission = issueMissionApiToken('mission-terminal-keys-0001');
  for (const key of KEYS) {
    for (const headers of [{ authorization: `Bearer ${mission}` }, { authorization: 'Bearer test-daemon' }, {}] as Record<string, string>[]) {
      const res = await put(key, VALUE, headers);
      assert.ok(res.status === 401 || res.status === 403, `${key} ${res.status}`);
      assert.equal(stored(key), '', key);
    }
  }
});

test('a relative assistant path is refused when written', async () => {
  const res = await put('TIMON_TERMINAL_ASSISTANT_SCRIPT', 'assistant.ps1', { cookie: `${SESSION_COOKIE}=terminal-keys-admin-session` });
  assert.equal(res.status, 400);
  assert.equal(stored('TIMON_TERMINAL_ASSISTANT_SCRIPT'), '');
});
