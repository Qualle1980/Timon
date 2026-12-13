/**
 * Preview links for the Jobs panel: URL rule, last-write / expiry, mission
 * authorisation (own project or General), and anonymous GET refused.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-preview-links-'));
await import('../tests/helpers/paid-license.js');

const {
  announcePreview,
  clearAllPreviews,
  listPreviews,
  parsePreviewUrl,
  PreviewUrlError,
  PREVIEW_TTL_MS,
} = await import('./preview-links.js');
const { registerPreviewRoutes } = await import('./plugins-bundled/general/preview-routes.js');
const { dbApi, generalStore } = await import('./db.js');
const { createTestAccount } = await import('../tests/helpers/accounts.js');
const { hashPassword } = await import('./users/password.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { createDaemonAuthMiddleware } = await import('./plugins-bundled/http/auth.js');
const { hashSessionToken, SESSION_COOKIE } = await import('./users/session.js');

test.beforeEach(() => {
  clearAllPreviews();
});

// ── URL rule ────────────────────────────────────────────────────────────────

test('parsePreviewUrl accepts loopback http(s) with an explicit port', () => {
  assert.equal(parsePreviewUrl('http://localhost:5173/'), 'http://localhost:5173/');
  assert.equal(parsePreviewUrl('https://127.0.0.1:3000/app'), 'https://127.0.0.1:3000/app');
  assert.equal(parsePreviewUrl('http://[::1]:8080/'), 'http://[::1]:8080/');
  assert.equal(parsePreviewUrl('http://localhost:80/'), 'http://localhost:80/');
});

test('parsePreviewUrl refuses non-loopback, missing port, credentials and other schemes', () => {
  const refuse = (raw: string, bit: RegExp) => {
    assert.throws(() => parsePreviewUrl(raw), (err: unknown) => {
      assert.ok(err instanceof PreviewUrlError);
      assert.match(err.message, bit);
      return true;
    });
  };
  refuse('http://example.com:3000/', /localhost|127\.0\.0\.1|\[::1\]/);
  refuse('http://192.168.1.1:3000/', /localhost|127\.0\.0\.1|\[::1\]/);
  refuse('http://localhost/', /explicit port/);
  refuse('https://127.0.0.1/', /explicit port/);
  refuse('http://user:pass@localhost:3000/', /username or password/);
  refuse('http://user@localhost:3000/', /username or password/);
  refuse('file:///tmp/x', /http:\/\/ or https:\/\//);
  refuse('ftp://localhost:21/', /http:\/\/ or https:\/\//);
  refuse('not a url', /not a valid address/);
});

// ── Registry ────────────────────────────────────────────────────────────────

test('last write per project wins; entries older than 12 h are dropped', () => {
  const t0 = 1_700_000_000_000;
  announcePreview({ project: 'web', url: 'http://localhost:3000/', missionId: 'm1', label: 'first' }, t0);
  announcePreview({ project: 'web', url: 'http://localhost:4000/', missionId: 'm2', label: 'second' }, t0 + 1000);
  const list = listPreviews(t0 + 1000);
  assert.equal(list.length, 1);
  assert.equal(list[0]!.url, 'http://localhost:4000/');
  assert.equal(list[0]!.label, 'second');
  assert.equal(list[0]!.missionId, 'm2');

  announcePreview({ project: 'api', url: 'http://127.0.0.1:9000/', missionId: 'm3' }, t0);
  assert.equal(listPreviews(t0 + 1).length, 2);

  // Past the TTL of the newest write: both gone.
  assert.deepEqual(listPreviews(t0 + 1000 + PREVIEW_TTL_MS + 1), []);
});

// ── HTTP routes ─────────────────────────────────────────────────────────────

const owner = createTestAccount(dbApi, {
  email: 'preview-owner@example.com',
  name: 'Preview Owner',
  passwordHash: await hashPassword('preview-secret'),
  isSuperadmin: true,
});

const webMission = randomUUID();
dbApi.createMission(webMission, 'web.coder', 'build the preview', undefined, owner.id);
dbApi.setMissionMemoryProject(webMission, 'web');
const webToken = issueMissionApiToken(webMission);

const otherMission = randomUUID();
dbApi.createMission(otherMission, 'api.coder', 'other project work', undefined, owner.id);
dbApi.setMissionMemoryProject(otherMission, 'api');
const otherToken = issueMissionApiToken(otherMission);

const generalMission = randomUUID();
dbApi.createMission(generalMission, 'preview-general', 'general conversation', undefined, owner.id);
generalStore.ensureInstance({
  id: 'g-preview',
  ownerUserId: owner.id,
  agentName: 'preview-general',
  now: Date.now(),
});
generalStore.linkGeneralMission({ generalId: 'g-preview', missionId: generalMission, now: Date.now() });
const generalToken = issueMissionApiToken(generalMission);

const sessionToken = randomUUID();
dbApi.createSession({
  tokenHash: hashSessionToken(sessionToken),
  userId: owner.id,
  expiresAt: Date.now() + 60_000,
});
const personCookie = `${SESSION_COOKIE}=${sessionToken}`;

const DAEMON = 'daemon-token-preview-test';
const app = express();
app.use(createDaemonAuthMiddleware({ token: DAEMON, required: true }));
app.use(express.json());
registerPreviewRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.close(); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function call(
  method: 'GET' | 'POST',
  path: string,
  opts: { bearer?: string; cookie?: string; body?: unknown } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const r = await fetch(base + path, {
    method,
    headers,
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
  });
  return { status: r.status, body: await r.json() as Record<string, unknown> };
}

test('an anonymous GET of previews is refused', async () => {
  const r = await call('GET', '/api/previews');
  assert.equal(r.status, 401);
});

test('a signed-in person lists current previews', async () => {
  clearAllPreviews();
  announcePreview({
    project: 'web',
    url: 'http://localhost:5173/',
    missionId: webMission,
    label: 'Vite',
  });
  const r = await call('GET', '/api/previews', { cookie: personCookie });
  assert.equal(r.status, 200);
  const previews = r.body.previews as Array<{ project: string; url: string; label: string | null }>;
  assert.equal(previews.length, 1);
  assert.equal(previews[0]!.project, 'web');
  assert.equal(previews[0]!.url, 'http://localhost:5173/');
  assert.equal(previews[0]!.label, 'Vite');
});

test('a mission announces for its own project', async () => {
  clearAllPreviews();
  const r = await call('POST', '/api/previews', {
    bearer: webToken,
    body: { project: 'web', url: 'http://127.0.0.1:4173/', label: 'Preview' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const preview = r.body.preview as { project: string; url: string; missionId: string };
  assert.equal(preview.project, 'web');
  assert.equal(preview.url, 'http://127.0.0.1:4173/');
  assert.equal(preview.missionId, webMission);
});

test('a mission of another project cannot announce', async () => {
  clearAllPreviews();
  const r = await call('POST', '/api/previews', {
    bearer: otherToken,
    body: { project: 'web', url: 'http://localhost:5173/' },
  });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'preview_project_denied');
  assert.deepEqual(listPreviews(), []);
});

test('the General may announce for any project', async () => {
  clearAllPreviews();
  const r = await call('POST', '/api/previews', {
    bearer: generalToken,
    body: { project: 'web', url: 'http://[::1]:5000/', label: 'General preview' },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((r.body.preview as { missionId: string }).missionId, generalMission);
});

test('POST refuses a bad URL with a clear error', async () => {
  const r = await call('POST', '/api/previews', {
    bearer: webToken,
    body: { project: 'web', url: 'http://evil.example:80/' },
  });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'invalid_url');
  assert.match(String(r.body.error), /localhost|127\.0\.0\.1|\[::1\]/);
});

test('a session cannot announce (mission only)', async () => {
  const r = await call('POST', '/api/previews', {
    cookie: personCookie,
    body: { project: 'web', url: 'http://localhost:5173/' },
  });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'preview_mission_only');
});
