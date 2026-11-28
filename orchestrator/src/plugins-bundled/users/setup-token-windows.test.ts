/**
 * P16a §4.3: on Windows a worker slot account on the same PC reaches the
 * loopback too, so the first superadmin needs the one-time setup token even
 * when nothing is exposed. The test runner turns the rule off for the other
 * HTTP suites (`TIMON_SETUP_TOKEN_LOCAL=off`); this suite turns it back on.
 */
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const home = mkdtempSync(join(tmpdir(), 'timon-setup-token-win-'));
process.env.TIMON_HOME = home;
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_SETUP_TOKEN_LOCAL = 'on';
writeFileSync(join(home, 'timon.config.json'), JSON.stringify({
  daemon: { listen: { host: '127.0.0.1', port: 3100 } },
  app: { enabled: true, listen: { host: '127.0.0.1', port: 3101 } },
}));

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes } = await import('./routes.js');
const { setupTokenRequired } = await import('../../users/setup-token.js');

const TOKEN = 'witness-daemon-token';
const app = express();
app.use(createDaemonAuthMiddleware({ token: TOKEN, required: false }));
app.use(express.json());
registerRoutes(app, { setupPolicy: 'free' });
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); });

const loopback = {
  daemon: { listen: { host: '127.0.0.1' }, behindTlsProxy: false },
  app: { listen: { host: '127.0.0.1' } },
};
const onWindows = process.platform === 'win32';
const account = { email: 'admin@example.com', name: 'Admin', password: 'admin-secret' };
const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${base}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});

test('the rule asks for the token on Windows only, unless the switch is off', () => {
  assert.equal(setupTokenRequired(loopback, 'win32', true), true);
  assert.equal(setupTokenRequired(loopback, 'win32', false), false);
  assert.equal(setupTokenRequired(loopback, 'linux', true), false);
  assert.equal(setupTokenRequired(loopback, 'darwin', true), false);
  const exposed = { ...loopback, app: { listen: { host: '0.0.0.0' } } };
  assert.equal(setupTokenRequired(exposed, 'linux', false), true, 'an exposed listener always needs it');
});

test('the switch reads off, 0 and false from the environment, anything else keeps it on', () => {
  const before = process.env.TIMON_SETUP_TOKEN_LOCAL;
  try {
    for (const off of ['off', '0', 'false', ' OFF ']) {
      process.env.TIMON_SETUP_TOKEN_LOCAL = off;
      assert.equal(setupTokenRequired(loopback, 'win32'), false, off);
    }
    for (const on of ['on', '1', '', 'yes']) {
      process.env.TIMON_SETUP_TOKEN_LOCAL = on;
      assert.equal(setupTokenRequired(loopback, 'win32'), true, on);
    }
  } finally {
    process.env.TIMON_SETUP_TOKEN_LOCAL = before;
  }
});

test('on a loopback-only Windows PC the setup form is told a token is required', async () => {
  const me = (await (await fetch(`${base}/api/auth/me`)).json()) as { needsSetup: boolean; setupRequiresToken: boolean };
  assert.equal(me.needsSetup, true);
  assert.equal(me.setupRequiresToken, onWindows);
});

test('on a loopback-only Windows PC a caller without the token cannot create the superadmin', { skip: !onWindows }, async () => {
  const none = await post('/api/auth/setup', account);
  assert.equal(none.status, 403);
  assert.equal(((await none.json()) as { error: string }).error, 'setup_token_required');
  const code = await post('/api/auth/setup/email-code', { email: account.email });
  assert.equal(code.status, 403);
  assert.equal(((await code.json()) as { error: string }).error, 'setup_token_required');
});

test('the daemon token holder reads the token and the superadmin is created with it', { skip: !onWindows }, async () => {
  const op = await post('/api/auth/setup-token', {}, { authorization: `Bearer ${TOKEN}` });
  assert.equal(op.status, 200);
  const { token, required } = (await op.json()) as { token: string; required: boolean };
  assert.equal(required, true);
  const ok = await post('/api/auth/setup', { ...account, setupToken: token });
  assert.equal(ok.status, 201);
  assert.equal(existsSync(join(home, 'setup-token')), false);
});
