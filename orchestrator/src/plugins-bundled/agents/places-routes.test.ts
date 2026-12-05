/**
 * `GET /api/places`: the slot bar's read. An anonymous caller is refused whether or not auth
 * is required; a signed-in person reads the four places. Real auth middleware, isolated
 * TIMON_HOME, witness on :0.
 *
 * `npm test -- src/plugins-bundled/agents/places-routes.test.ts`
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-places-routes-'));
await import('../../../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
const TOKEN = 'witness-daemon-token';
writeFileSync(join(process.env.TIMON_HOME, 'daemon-token'), TOKEN, { encoding: 'utf8', mode: 0o600 });

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes: registerUserRoutes } = await import('../users/routes.js');
const { registerPlacesRoutes } = await import('./places-routes.js');
const { SESSION_COOKIE } = await import('../../users/session.js');

async function serve(required: boolean): Promise<{ base: string; close: () => void }> {
  const app = express();
  app.use(createDaemonAuthMiddleware({ token: TOKEN, required }));
  app.use(express.json());
  registerUserRoutes(app, { setupPolicy: 'free' });
  registerPlacesRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  assert.notEqual(port, 3001, 'the witness must not take the production port');
  return { base: `http://127.0.0.1:${port}`, close: () => { server.close(); } };
}

const strict = await serve(true);
const open = await serve(false);
test.after(() => { strict.close(); open.close(); });

async function call(method: string, path: string, opts: { body?: unknown; bearer?: string; cookie?: string; base?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.cookie) headers.cookie = `${SESSION_COOKIE}=${encodeURIComponent(opts.cookie)}`;
  const res = await fetch(`${opts.base ?? strict.base}${path}`, {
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

test('an anonymous caller is refused, whether or not auth is required (wrong: the board is open on a first run)', async () => {
  for (const base of [strict.base, open.base]) {
    assert.equal((await call('GET', '/api/places', { base })).status, 401);
  }
  assert.equal((await call('GET', '/api/places', { bearer: 'wrong-token' })).status, 401);
});

test('a signed-in person reads the four places, G first', async () => {
  const setup = await call('POST', '/api/auth/setup', { body: { email: 'admin@example.com', name: 'Admin', password: 'admin-secret' } });
  assert.equal(setup.status, 201);
  const got = await call('GET', '/api/places', { cookie: sessionCookie(setup.res) });
  assert.equal(got.status, 200, JSON.stringify(got.json));
  const places = got.json.places as Array<{ id: string; state: string }>;
  assert.deepEqual(places.map((p) => p.id), ['g', 'w1', 'w2', 'w3']);
  assert.equal(typeof got.json.generalIdleLimitMs, 'number');
  assert.equal(got.res.headers.get('cache-control'), 'no-store');
});
