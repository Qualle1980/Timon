/**
 * The settings that name the program the video studio runs (STUDIO_DIR, STUDIO_NODE) and where its mail goes
 * (DOT_MAIL_ENABLED, DOT_MAIL_FROM, DOT_MAIL_TO), and the mailboxes of the mail module with their own server
 * (MAIL_CONTACT_*, MAIL_STUDIO_*): only a signed-in person may write them, never a mission token
 * (a developer-owned mission inherits `*`) nor the daemon token the agents hold.
 * Wrong variant caught: these keys writable like any other setting.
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
const KEYS = ['STUDIO_DIR', 'STUDIO_NODE', 'STUDIO_LIBRARY_DIR', 'DOT_MAIL_ENABLED', 'DOT_MAIL_FROM', 'DOT_MAIL_TO', 'FLOW_MUSIC_ENABLED', 'FLOW_MUSIC_VOICE', 'FLOW_MUSIC_MAX_PER_DAY',
  'MAIL_CONTACT_ENABLED', 'MAIL_CONTACT_HOST', 'MAIL_CONTACT_PORT', 'MAIL_CONTACT_ADDRESS', 'MAIL_CONTACT_SEND_ENABLED', 'MAIL_CONTACT_SMTP_HOST', 'MAIL_CONTACT_SMTP_PORT', 'MAIL_STUDIO_ENABLED', 'MAIL_STUDIO_HOST', 'MAIL_STUDIO_PORT', 'MAIL_STUDIO_ADDRESS', 'MAIL_STUDIO_SEND_ENABLED', 'MAIL_STUDIO_SMTP_HOST', 'MAIL_STUDIO_SMTP_PORT'] as const;
const VALUE: Record<(typeof KEYS)[number], string> = {
  STUDIO_DIR: 'C:\\somewhere', STUDIO_NODE: 'C:\\node.exe', STUDIO_LIBRARY_DIR: 'C:\\library', DOT_MAIL_ENABLED: 'true', DOT_MAIL_FROM: 'a@gmail.com', DOT_MAIL_TO: 'b@dotmail.com',
  FLOW_MUSIC_ENABLED: 'true', FLOW_MUSIC_VOICE: 'Other', FLOW_MUSIC_MAX_PER_DAY: '9',
  MAIL_CONTACT_ENABLED: 'true', MAIL_CONTACT_HOST: 'imap.example.org', MAIL_CONTACT_PORT: '1993', MAIL_CONTACT_ADDRESS: 'me@example.org', MAIL_CONTACT_SEND_ENABLED: 'true', MAIL_CONTACT_SMTP_HOST: 'smtp.example.org', MAIL_CONTACT_SMTP_PORT: '587', MAIL_STUDIO_ENABLED: 'true', MAIL_STUDIO_HOST: 'imap.example.org', MAIL_STUDIO_PORT: '1993', MAIL_STUDIO_ADDRESS: 'me@example.org', MAIL_STUDIO_SEND_ENABLED: 'true', MAIL_STUDIO_SMTP_HOST: 'smtp.example.org', MAIL_STUDIO_SMTP_PORT: '587',
};
for (const key of KEYS) delete process.env[key];

const app = express();
app.use(createDaemonAuthMiddleware({ token: 'test-daemon', required: true }));
app.use(express.json());
registerRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); });

const admin = createTestAccount(dbApi, { email: 'studio-keys-admin@example.com', name: 'Admin', passwordHash: 'unused', isSuperadmin: true });
dbApi.createSession({ userId: admin.id, tokenHash: hashSessionToken('studio-keys-admin-session'), expiresAt: Date.now() + 60_000 });

const put = (key: string, value: string | null, headers: Record<string, string>) => fetch(`${base}/api/settings/${key}`, {
  method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ value }),
});
function reset(): void {
  for (const key of KEYS) setSetting(key, null);
  invalidateSettingsCache();
}
const stored = (key: (typeof KEYS)[number]): string => { invalidateSettingsCache(); return String(resolve(key)?.value); };

test('a signed-in person may write every one of the studio and mail settings', async () => {
  for (const key of KEYS) {
    reset();
    const res = await put(key, VALUE[key], { cookie: `${SESSION_COOKIE}=studio-keys-admin-session` });
    assert.equal(res.status, 200, key);
    assert.equal(stored(key), VALUE[key], key);
  }
  reset();
});

test('a mission api-token cannot write them, even with full grants', async () => {
  dbApi.createMission('mission-studio-keys-0001', 'witness', 'try to point the studio somewhere', undefined, admin.id);
  const raw = issueMissionApiToken('mission-studio-keys-0001');
  for (const key of KEYS) {
    reset();
    const res = await put(key, VALUE[key], { authorization: `Bearer ${raw}` });
    assert.equal(res.status, 403, key);
    assert.notEqual(stored(key), VALUE[key], key);
  }
});

test('the daemon token, which agents hold, cannot write them', async () => {
  for (const key of KEYS) {
    reset();
    const res = await put(key, VALUE[key], { authorization: 'Bearer test-daemon' });
    assert.equal(res.status, 403, key);
    assert.notEqual(stored(key), VALUE[key], key);
  }
});

test('an anonymous request cannot write them', async () => {
  for (const key of KEYS) {
    reset();
    const res = await put(key, VALUE[key], {});
    assert.ok(res.status === 401 || res.status === 403, `${key} ${res.status}`);
    assert.notEqual(stored(key), VALUE[key], key);
  }
});
