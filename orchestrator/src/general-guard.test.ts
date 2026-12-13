/**
 * P13 S3a — the General mission's closed list (design 2.1, tests 12b/12b2): behind the real auth
 * middleware, a General mission's token reaches reads, its evidence and plan routes and the
 * question form only; every other write is 403 `general_no_direct_work`, also for a route added
 * later. A normal mission's token is untouched. A typed form (`kanban_plan`) is refused.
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

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-general-guard-'));
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { dbApi, generalStore } = await import('./db.js');
const { hashPassword } = await import('./users/password.js');
const { issueMissionApiToken } = await import('./users/api-tokens.js');
const { createDaemonAuthMiddleware } = await import('./plugins-bundled/http/auth.js');
const { registerRoutes: registerMissionRoutes } = await import('./plugins-bundled/missions/routes.js');
const { generalRouteAllowed, generalFormRefusal } = await import('./general/guard.js');

const dev = createTestAccount(dbApi, {
  email: 'dev@example.com', name: 'Dev', passwordHash: await hashPassword('dev-secret'), isSuperadmin: true,
});

const now = Date.now();
const generalMission = randomUUID();
dbApi.createMission(generalMission, 'general-guard', 'general conversation', undefined, dev.id);
generalStore.ensureInstance({ id: 'g-guard', ownerUserId: dev.id, agentName: 'general-guard', now });
generalStore.linkGeneralMission({ generalId: 'g-guard', missionId: generalMission, now });
const generalToken = issueMissionApiToken(generalMission);

const plainMission = randomUUID();
dbApi.createMission(plainMission, 'orchestrator', 'plain orchestrator work', undefined, dev.id);
const plainToken = issueMissionApiToken(plainMission);

const app = express();
app.use(express.json());
app.use(createDaemonAuthMiddleware({ token: 'daemon-token-for-test', required: true }));
registerMissionRoutes(app);
// Any route the request reaches answers `reached`: the guard decides before it.
app.use((_req, res) => { res.json({ reached: true }); });
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.close(); });
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

async function call(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) as Record<string, unknown> : {} };
}

const DIRECT_WORK: readonly [string, string][] = [
  ['POST', '/api/tasks'],                       // kanban_add, `timon task create`
  ['POST', '/api/missions'],                    // mission_spawn
  ['POST', '/api/agents/spawn'],
  ['POST', '/api/pipelines/p1/run'],            // runPipeline → dbApi.createTask (12b2)
  ['POST', '/api/agents/lead/send'],
  ['PATCH', '/api/tasks/t1'],
  ['PUT', '/api/agents/lead/memory/notes.md'],
  ['DELETE', '/api/tasks/t1'],
  ['POST', '/api/memory/rules'],
  ['POST', '/api/added-later/write'],           // a route the list never heard of
  ['POST', '/api/general/plans/submit/'],       // trailing slash: not the listed spelling
  ['POST', '/API/general/plans/submit'],        // case: not the listed spelling
  ['POST', '/api/general/evidence/memory/extra'],
  ['POST', '/api/general/submit'],              // the person's entry, never the General's
  ['POST', '/api/vault/proposals/p1/approve'],  // only a person decides a vault proposal
  ['POST', '/api/vault/proposals/'],            // trailing slash: not the listed spelling
];

test('a General mission token gets 403 general_no_direct_work on every unlisted write', async () => {
  for (const [method, path] of DIRECT_WORK) {
    const r = await call(generalToken, method, path, {});
    assert.equal(r.status, 403, `${method} ${path}`);
    assert.equal(r.body.code, 'general_no_direct_work', `${method} ${path}`);
    assert.match(String(r.body.hint), /general_plan_submit/, `${method} ${path}`);
  }
});

test('a General mission token still reads and reaches its evidence and plan routes', async () => {
  for (const [method, path] of [
    ['GET', '/api/tasks'],
    ['GET', '/api/memory/search?q=abc'],
    ['HEAD', '/api/tasks'],
    ['POST', '/api/general/evidence/memory'],
    ['POST', '/api/general/evidence/inventory'],
    ['POST', '/api/general/evidence/upstream-search'],
    ['POST', '/api/general/plans/submit'],
    ['POST', '/api/vault/proposals'],          // vault_propose: a proposal, never a write
    ['POST', '/api/vault/remember'],           // vault_remember: one inbox note at once
    ['POST', '/api/previews'],                 // preview_announce: Jobs panel localhost link
  ] as const) {
    const r = await call(generalToken, method, path, method === 'GET' || method === 'HEAD' ? undefined : {});
    assert.equal(r.status, 200, `${method} ${path}`);
  }
});

test('a normal mission token is not touched by the General list', async () => {
  for (const [method, path] of DIRECT_WORK.slice(0, 4)) {
    const r = await call(plainToken, method, path, {});
    assert.notEqual(r.body.code, 'general_no_direct_work', `${method} ${path}`);
  }
});

test('the General mission asks a question but opens no kanban_plan form', async () => {
  const form = await call(generalToken, 'POST', '/api/permissions/request', {
    mission_id: generalMission, tool_name: 'ask_user', tool_use_id: 'tu-form',
    input: { form: { kind: 'series_plan', chantier: 'x', volets: [] } },
  });
  assert.equal(form.status, 403);
  assert.equal(form.body.code, 'general_no_direct_work');
  // The same form from a normal mission passes the guard (it is refused or served further on, not here).
  const plain = await call(plainToken, 'POST', '/api/permissions/request', {
    mission_id: plainMission, tool_name: 'ask_user', tool_use_id: 'tu-form-plain',
    input: { form: { kind: 'series_plan', chantier: 'x', volets: [] } },
  });
  assert.notEqual(plain.body.code, 'general_no_direct_work');
});

test('pure list: closed by default, only exact spellings', () => {
  assert.equal(generalRouteAllowed('GET', '/api/anything'), true);
  assert.equal(generalRouteAllowed('OPTIONS', '/api/anything'), true);
  assert.equal(generalRouteAllowed('POST', '/api/general/evidence/license'), true);
  assert.equal(generalRouteAllowed('POST', '/api/general/evidence/'), false);
  assert.equal(generalRouteAllowed('POST', '/api/general/evidence/Memory'), false);
  assert.equal(generalRouteAllowed('post', '/api/general/plans/submit'), false);
  assert.equal(generalRouteAllowed('POST', '/api/permissions/request'), true);
  assert.equal(generalRouteAllowed('POST', '/api/permissions/resolve'), false);
  assert.equal(generalRouteAllowed('POST', '/api/previews'), true);
  assert.equal(generalRouteAllowed('POST', '/api/previews/'), false);
  assert.equal(generalFormRefusal({ form: { kind: 'series_plan' } }) !== null, true);
  assert.equal(generalFormRefusal({ form: { kind: 'anything' } }) !== null, true);
  assert.equal(generalFormRefusal({ questions: [{ question: 'ok?' }] }), null);
  assert.equal(generalFormRefusal(null), null);
});
