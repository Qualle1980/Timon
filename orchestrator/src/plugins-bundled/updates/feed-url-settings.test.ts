/**
 * Who may write the update and notice feed URLs: only a signed-in person with
 * settings:write. A mission token and the daemon token get 403; a person gets
 * 200. An invalid URL is refused at write time (400).
 */
import { createTestAccount } from '../../../tests/helpers/accounts.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-feed-url-settings-'));
await import('../../../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { dbApi } = await import('../../db.js');
const { hashPassword } = await import('../../users/password.js');
const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerRoutes } = await import('../settings/routes.js');
const { issueMissionApiToken } = await import('../../users/api-tokens.js');
const { SESSION_COOKIE } = await import('../../users/session.js');
const { invalidateSettingsCache, resolve } = await import('../../settings.js');
const { FEED_URL_OFF, UPDATES_FEED_URL_SETTING, NOTICES_FEED_URL_SETTING } = await import('./feed-url.js');
const { RELEASES_URL } = await import('./manifest.js');

const DAEMON_TOKEN = 'feed-url-daemon-token';

const app = express();
app.use(createDaemonAuthMiddleware({ token: DAEMON_TOKEN, required: false }));
app.use(express.json());
registerUserRoutes(app, { setupPolicy: 'free' });
registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); });

async function login(email = 'admin@example.com', password = 'admin-secret'): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200);
  for (const line of res.headers.getSetCookie()) {
    const match = new RegExp(`(?:^|,\\s*)${SESSION_COOKIE}=([^;]+)`).exec(line);
    if (match?.[1]) return `${SESSION_COOKIE}=${match[1]}`;
  }
  throw new Error('no session cookie');
}

async function put(key: string, value: string | null, headers: Record<string, string>) {
  const res = await fetch(`${base}/api/settings/${encodeURIComponent(key)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ value }),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

let missionToken = '';
test('accounts exist from here on', async () => {
  createTestAccount(dbApi, {
    email: 'admin@example.com', name: 'Admin',
    passwordHash: await hashPassword('admin-secret'), isSuperadmin: true,
  });
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'acme.coder', 'work');
  missionToken = issueMissionApiToken(missionId);
});

test('a mission token cannot write a feed URL (403)', async () => {
  const before = resolve(UPDATES_FEED_URL_SETTING)?.value;
  const res = await put(UPDATES_FEED_URL_SETTING, 'https://cdn.example.test/releases.json', {
    authorization: `Bearer ${missionToken}`,
  });
  assert.equal(res.status, 403);
  invalidateSettingsCache();
  assert.equal(resolve(UPDATES_FEED_URL_SETTING)?.value, before);
});

test('the daemon token cannot write a feed URL (403)', async () => {
  const before = resolve(NOTICES_FEED_URL_SETTING)?.value;
  const res = await put(NOTICES_FEED_URL_SETTING, FEED_URL_OFF, {
    authorization: `Bearer ${DAEMON_TOKEN}`,
  });
  assert.equal(res.status, 403);
  invalidateSettingsCache();
  assert.equal(resolve(NOTICES_FEED_URL_SETTING)?.value, before);
});

test('a signed-in person with settings:write may set a feed URL (200)', async () => {
  const cookie = await login();
  const configured = 'https://cdn.example.test/timon-releases.json';
  const res = await put(UPDATES_FEED_URL_SETTING, configured, { cookie });
  assert.equal(res.status, 200);
  invalidateSettingsCache();
  assert.equal(resolve(UPDATES_FEED_URL_SETTING)?.value, configured);

  const off = await put(NOTICES_FEED_URL_SETTING, FEED_URL_OFF, { cookie });
  assert.equal(off.status, 200);
  invalidateSettingsCache();
  assert.equal(resolve(NOTICES_FEED_URL_SETTING)?.value, FEED_URL_OFF);

  const restored = await put(UPDATES_FEED_URL_SETTING, null, { cookie });
  assert.equal(restored.status, 200);
  invalidateSettingsCache();
  assert.equal(resolve(UPDATES_FEED_URL_SETTING)?.value, RELEASES_URL);
});

test('an invalid feed URL is refused at write (400) and leaves the previous value', async () => {
  const cookie = await login();
  await put(UPDATES_FEED_URL_SETTING, RELEASES_URL, { cookie });
  const bad = await put(UPDATES_FEED_URL_SETTING, 'https://user:pw@evil.example/x', { cookie });
  assert.equal(bad.status, 400);
  invalidateSettingsCache();
  assert.equal(resolve(UPDATES_FEED_URL_SETTING)?.value, RELEASES_URL);
});
