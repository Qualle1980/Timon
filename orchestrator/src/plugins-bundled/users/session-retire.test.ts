/**
 * p13s7codex5 H1 — a login over a live browser session retires that session: its row is
 * deleted and the streams it holds are closed, whoever signs in. Logout closes them too.
 * Both through the real HTTP routes. Witness server on 127.0.0.1:0, never :3000.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-session-retire-'));
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { createDaemonAuthMiddleware } = await import('../http/auth.js');
const { registerRoutes } = await import('./routes.js');
const { registerGeneralRoutes } = await import('../general/routes.js');
const { SESSION_COOKIE, hashSessionToken } = await import('../../users/session.js');
const { dbApi } = await import('../../db.js');
const { setSetting, invalidateSettingsCache } = await import('../../settings.js');

const app = express();
app.use(createDaemonAuthMiddleware({ token: 'witness-daemon-token', required: true }));
app.use(express.json());
registerRoutes(app, { setupPolicy: 'free' });
registerGeneralRoutes(app);

const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); });

setSetting('TIMON_GENERAL', 'on');
invalidateSettingsCache();

function cookieOf(res: Response): string {
  for (const line of res.headers.getSetCookie()) {
    const match = new RegExp(`^${SESSION_COOKIE}=([^;]+)`).exec(line);
    if (match?.[1]) return decodeURIComponent(match[1]);
  }
  throw new Error('no session cookie');
}

function post(path: string, body: unknown, cookie?: string): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cookie) headers.cookie = `${SESSION_COOKIE}=${encodeURIComponent(cookie)}`;
  return fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
}

/** Opens the General stream under a cookie; `ended` resolves once the daemon closes it. */
async function openStream(cookie: string): Promise<{ status: number; ended: Promise<void>; close: () => void }> {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/general/stream`, {
    headers: { cookie: `${SESSION_COOKIE}=${encodeURIComponent(cookie)}` },
    signal: ctrl.signal,
  });
  const ended = (async () => {
    try { for await (const _ of res.body as unknown as AsyncIterable<Uint8Array>) { /* drain */ } } catch { /* closed */ }
  })();
  return { status: res.status, ended, close: () => ctrl.abort() };
}

async function closedWithin(p: Promise<void>, ms = 2000): Promise<boolean> {
  return Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);
}

const EMAIL = 'robin@example.com';
const PASSWORD = 'super-secret';
let cookie = '';

test('setup opens the first session', async () => {
  const res = await post('/api/auth/setup', { email: EMAIL, name: 'Robin', password: PASSWORD });
  assert.equal(res.status, 201);
  cookie = cookieOf(res);
});

test('p13s7codex5 H1: a login over a live session deletes it and closes its stream', async () => {
  const s = await openStream(cookie);
  assert.equal(s.status, 200);
  assert.equal(await closedWithin(s.ended, 300), false, 'the stream is open before the login');
  const login = await post('/api/auth/login', { email: EMAIL, password: PASSWORD }, cookie);
  assert.equal(login.status, 200);
  const next = cookieOf(login);
  assert.notEqual(next, cookie);
  assert.ok(await closedWithin(s.ended), "wrong: the previous session's stream outlives the login");
  assert.ok(!dbApi.getLiveSession(hashSessionToken(cookie)), 'wrong: the previous session row is still live');
  assert.ok(dbApi.getLiveSession(hashSessionToken(next)), 'the new session lives');
  s.close();
  cookie = next;
});

test('a failed login leaves the live session and its stream alone', async () => {
  const s = await openStream(cookie);
  assert.equal(s.status, 200);
  const wrong = await post('/api/auth/login', { email: EMAIL, password: 'nope-nope' }, cookie);
  assert.equal(wrong.status, 401);
  assert.equal(await closedWithin(s.ended, 300), false, 'wrong: a failed login ends the session');
  assert.ok(dbApi.getLiveSession(hashSessionToken(cookie)));
  s.close();
});

test('p13s7codex4 H2: logout over HTTP closes the stream of the session at once', async () => {
  const s = await openStream(cookie);
  assert.equal(s.status, 200);
  const out = await post('/api/auth/logout', {}, cookie);
  assert.equal(out.status, 200);
  assert.ok(await closedWithin(s.ended), 'wrong: logout leaves the stream open');
  assert.ok(!dbApi.getLiveSession(hashSessionToken(cookie)));
  s.close();
});
