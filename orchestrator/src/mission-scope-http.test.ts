/**
 * P16d-1 — HTTP: mission tokens get 403 `mission_scope` on operator routes
 * through the real auth middleware; daemon token and api tokens without
 * missionId do not. Pattern: general-guard.test.ts.
 */
import { createTestAccount } from '../tests/helpers/accounts.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-mission-scope-http-'));
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const DAEMON = 'daemon-token-mission-scope-http';
const { dbApi } = await import('./db.js');
const { hashPassword } = await import('./users/password.js');
const { hashApiToken, issueApiTokenSecret, issueMissionApiToken } = await import('./users/api-tokens.js');
const { createDaemonAuthMiddleware } = await import('./plugins-bundled/http/auth.js');

const owner = createTestAccount(dbApi, {
  email: 'owner@example.com',
  name: 'Owner',
  passwordHash: await hashPassword('owner-secret'),
  isSuperadmin: true,
});

const missionId = randomUUID();
dbApi.createMission(missionId, 'worker', 'mission scope http', undefined, owner.id);
const missionToken = issueMissionApiToken(missionId);

const plainRaw = issueApiTokenSecret();
dbApi.createApiToken({
  tokenHash: hashApiToken(plainRaw),
  userId: owner.id,
  label: 'cli-no-mission',
  scope: 'user',
});

const app = express();
app.use(express.json());
app.use(createDaemonAuthMiddleware({ token: DAEMON, required: true }));
// Any route the request reaches answers `reached`: the guard decides before it.
app.use((_req, res) => { res.json({ reached: true }); });
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.close(); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function call(
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
}

/** One real route of each operator category. */
const OPERATOR_SAMPLES: readonly { category: string; method: string; path: string }[] = [
  { category: 'terminal', method: 'POST', path: '/api/terminal/open' },
  { category: 'account-sign-in', method: 'POST', path: '/api/auth/login' },
  { category: 'plugin-installer', method: 'POST', path: '/api/plugins/-/install/confirm' },
  { category: 'deploy-hooks', method: 'POST', path: '/api/orchestrator/self/rebuild' },
  { category: 'config-settings', method: 'PUT', path: '/api/settings/host.tools' },
  { category: 'users-invitations', method: 'GET', path: '/api/invitations' },
  { category: 'setup-onboarding', method: 'POST', path: '/api/setup' },
  { category: 'vault-secrets-admin', method: 'POST', path: '/api/vault/proposals/p1/approve' },
  { category: 'operator-approvals', method: 'POST', path: '/api/triggers/t1/approve-script' },
  { category: 'host-tools-write', method: 'PUT', path: '/api/host/binaries/claude' },
];

function sampleBody(method: string): unknown {
  return method === 'GET' || method === 'HEAD' ? undefined : {};
}

test('mission token → 403 mission_scope on one route of each operator category', async () => {
  for (const sample of OPERATOR_SAMPLES) {
    const r = await call(missionToken, sample.method, sample.path, sampleBody(sample.method));
    assert.equal(r.status, 403, `catches open ${sample.method} ${sample.path}`);
    assert.equal(r.body.code, 'mission_scope', `catches wrong code on ${sample.path}`);
    assert.equal(r.body.error, 'forbidden');
    assert.match(String(r.body.reason), new RegExp(sample.category), `catches missing category in reason for ${sample.path}`);
    assert.ok(!JSON.stringify(r.body).includes(missionId), 'catches echo of mission id');
    assert.ok(!String(r.body.reason).includes(sample.path), 'catches echo of request path in reason');
  }
});

test('daemon token → not 403 mission_scope on the same operator routes', async () => {
  for (const sample of OPERATOR_SAMPLES) {
    const r = await call(DAEMON, sample.method, sample.path, sampleBody(sample.method));
    assert.notEqual(r.body.code, 'mission_scope', `catches daemon blocked as mission on ${sample.path}`);
    assert.equal(r.status, 200, `daemon should reach catch-all for ${sample.path}`);
    assert.equal(r.body.reached, true);
  }
});

test('api token without missionId → not 403 mission_scope on the same operator routes', async () => {
  for (const sample of OPERATOR_SAMPLES) {
    const r = await call(plainRaw, sample.method, sample.path, sampleBody(sample.method));
    assert.notEqual(r.body.code, 'mission_scope', `catches plain api-token blocked as mission on ${sample.path}`);
    assert.equal(r.status, 200, `plain api-token should reach catch-all for ${sample.path}`);
  }
});

test('mission token on a route missions need → not refused with mission_scope', async () => {
  for (const [method, path] of [
    ['GET', '/api/tasks'],
    ['GET', `/api/missions/${missionId}`],
    ['POST', `/api/missions/${missionId}/messages`],
    ['GET', '/api/memory/search'],
    ['GET', '/api/vault/search'],
    ['POST', '/api/permissions/request'],
    // Wrong: a mission can no longer withdraw its own card, or use a credential it was granted.
    ['POST', '/api/permissions/card1/resolve'],
    ['POST', '/api/secrets/broker/http'],
    ['POST', '/api/secrets/broker/git'],
  ] as const) {
    const r = await call(missionToken, method, path, method === 'GET' ? undefined : {});
    assert.notEqual(r.body.code, 'mission_scope', `catches wrong refuse of ${method} ${path}`);
    assert.equal(r.status, 200, `${method} ${path}`);
  }
});

test('path tricks on an operator route still get mission_scope', async () => {
  for (const path of [
    '/api/terminal/open/',
    '/API/TERMINAL/OPEN',
    '/api//terminal//open',
    '/api/terminal%2Fopen',
  ]) {
    const r = await call(missionToken, 'POST', path, {});
    assert.equal(r.status, 403, `catches bypass via ${path}`);
    assert.equal(r.body.code, 'mission_scope', `catches bypass code via ${path}`);
  }
});
