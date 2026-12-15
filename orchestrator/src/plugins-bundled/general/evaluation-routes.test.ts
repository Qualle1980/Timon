/**
 * The evaluation routes: anonymous is the middleware's 401, a daemon or a
 * mission token is 403 on every route, and a signed-in person reads what the
 * store holds.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const home = mkdtempSync(join(tmpdir(), 'timon-evaluation-routes-'));
process.env.TIMON_HOME = home;
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
writeFileSync(join(home, 'timon.config.json'), JSON.stringify({
  daemon: { listen: { host: '127.0.0.1', port: 3100 }, auth: 'auto' },
  app: { enabled: true, listen: { host: '127.0.0.1', port: 3101 } },
}));

const { removeHomeOnExit } = await import('../../../tests/helpers/test-home.js');
removeHomeOnExit(home);

const { authIsRequired, createDaemonAuthMiddleware } = await import('../http/auth.js');
const { config } = await import('../../config/load.js');
const { db, dbApi } = await import('../../db.js');
const { createTestAccount } = await import('../../../tests/helpers/accounts.js');
const { hashSessionToken, issueSessionToken, SESSION_COOKIE } = await import('../../users/session.js');
const { evaluateChain, evaluatePlan } = await import('../../evaluation.js');
const { registerEvaluationRoutes } = await import('./evaluation-routes.js');

const TOKEN = 'witness-daemon-token';
const app = express();
app.use(createDaemonAuthMiddleware({ token: TOKEN, required: authIsRequired(config()) }));
app.use(express.json());
registerEvaluationRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); });

type Body = Record<string, unknown>;

const PATHS = [
  '/api/evaluations/summary', '/api/evaluations/ranking', '/api/evaluations/trend', '/api/evaluations',
  '/api/evaluations/chain/x-1', '/api/evaluations/plan/x-1', '/api/experience/summary',
];

async function get(path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: Body }> {
  const res = await fetch(`${base}${path}`, { headers });
  return { status: res.status, body: await res.json() as Body };
}

function personHeaders(): Record<string, string> {
  const person = dbApi.getActiveSuperadmin()!;
  const cookie = issueSessionToken();
  dbApi.createSession({ tokenHash: hashSessionToken(cookie), userId: person.id, expiresAt: Date.now() + 600_000 });
  return { cookie: `${SESSION_COOKIE}=${cookie}`, 'sec-fetch-site': 'same-origin' };
}

test('an anonymous caller is refused on every route, before and after an account exists', async () => {
  for (const path of PATHS) {
    const first = await get(path);
    assert.equal(first.status, 401, path);
    assert.deepEqual(first.body, { error: 'unauthorized' });
  }
  createTestAccount(dbApi, { email: 'evaluation@example.test', name: 'Eval', passwordHash: 'x', isSuperadmin: true, status: 'active' });
  for (const path of PATHS) assert.equal((await get(path)).status, 401, path);
});

test('a daemon token and a mission token are refused on every route', async () => {
  const raw = 'mission-token-for-evaluations';
  dbApi.createApiToken({ tokenHash: hashSessionToken(raw), userId: dbApi.getActiveSuperadmin()!.id, scope: 'mission', label: 'test' });
  for (const path of PATHS) {
    const daemon = await get(path, { authorization: `Bearer ${TOKEN}` });
    assert.equal(daemon.status, 403, path);
    assert.equal(daemon.body.code, 'evaluation_not_person');
    const mission = await get(path, { authorization: `Bearer ${raw}` });
    assert.equal(mission.status, 403, path);
    assert.equal(mission.body.code, 'evaluation_not_person');
  }
});

test('a signed-in person reads an empty summary, then a stored evaluation', async () => {
  const headers = personHeaders();
  const empty = await get('/api/evaluations/summary', headers);
  assert.equal(empty.status, 200);
  assert.equal(empty.body.evaluated, 0);
  assert.equal(empty.body.enabled, false);
  assert.equal(empty.body.chainIntact, true);
  assert.deepEqual(empty.body.recent, []);

  const owner = dbApi.getActiveSuperadmin()!;
  const root = randomUUID();
  dbApi.createTask(root, 'Add the export button', 'coder', { type: 'code', ownerUserId: owner.id });
  dbApi.updateTaskStatus(root, 'DONE', { doneComment: 'done' });
  assert.ok(evaluateChain(root, 'chain_end') >= 1);

  const summary = await get('/api/evaluations/summary', headers);
  assert.equal(summary.body.evaluated, 1);
  const detail = await get(`/api/evaluations/chain/${root}`, headers);
  assert.equal(detail.status, 200);
  assert.equal((detail.body.item as Body).subjectId, root);
  const list = await get('/api/evaluations?limit=5', headers);
  assert.equal((list.body.evaluations as unknown[]).length, 1);

  assert.equal((await get('/api/evaluations/chain/missing-1', headers)).status, 404);
  assert.equal((await get('/api/evaluations/plan/missing-1', headers)).status, 404);
  assert.equal((await get('/api/evaluations/other/x-1', headers)).status, 400);
  assert.equal((await get('/api/evaluations?limit=0', headers)).status, 400);
  const exp = await get('/api/experience/summary?sinceDays=7', headers);
  assert.equal(exp.status, 200);
  assert.ok(Array.isArray(exp.body.summary));
});

test('a signed-in person reads the ranking and the trend; a bad window is refused', async () => {
  const headers = personHeaders();
  const ranking = await get('/api/evaluations/ranking?sinceDays=7', headers);
  assert.equal(ranking.status, 200);
  assert.equal(ranking.body.windowDays, 7);
  const [builder] = ranking.body.roles as { role: string; groups: Body[] }[];
  assert.equal(builder!.role, 'builder');
  assert.equal(builder!.groups.length, 1);
  assert.equal(builder!.groups[0]!.tooLittleData, true);
  const trend = await get('/api/evaluations/trend?weeks=3', headers);
  assert.equal(trend.status, 200);
  assert.equal((trend.body.roles as { buckets: unknown[] }[])[0]!.buckets.length, 3);
  for (const bad of ['ranking?sinceDays=0', 'ranking?sinceDays=all', 'trend?weeks=0', 'trend?weeks=53']) {
    const res = await get(`/api/evaluations/${bad}`, headers);
    assert.equal(res.status, 400, bad);
    assert.equal(res.body.code, 'evaluation_bad_request');
  }
});

test('a person reads the evaluation of a work plan, which takes no vote', async () => {
  const owner = dbApi.getActiveSuperadmin()!;
  const general = randomUUID();
  dbApi.createMission(general, 'general-x', 'conversation', undefined, owner.id);
  const { plan, items } = dbApi.createPlanWithItems({
    project: 'demo', title: 'Ship it', createdByMission: general, ownerUserId: owner.id,
    items: [{ text: 'one', kind: 'code', acceptance: ['works'] }],
  });
  db.prepare(`UPDATE project_todo SET status = 'done', done_at = ? WHERE id = ?`).run(Date.now(), items[0]!.id);
  dbApi.setPlanReport(plan.id, 'report');
  assert.equal(evaluatePlan(plan.id, 'sweep'), 1);

  const headers = personHeaders();
  const detail = await get(`/api/evaluations/plan/${plan.id}`, headers);
  assert.equal(detail.status, 200);
  assert.equal((detail.body.item as Body).role, 'general');
  assert.equal('feedback' in detail.body, false);
  const res = await fetch(`${base}/api/evaluations/plan/${plan.id}/feedback`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ vote: 'agree' }),
  });
  assert.equal(res.status, 400);
});

test('only the signed-in person votes, and the vote comes back with the evaluation', async () => {
  const owner = dbApi.getActiveSuperadmin()!;
  const root = randomUUID();
  dbApi.createTask(root, 'Vote on me', 'coder', { type: 'code', ownerUserId: owner.id });
  dbApi.updateTaskStatus(root, 'DONE', { doneComment: 'done' });
  evaluateChain(root, 'chain_end');
  const vote = async (body: unknown, headers: Record<string, string> = {}, id = root) => {
    const res = await fetch(`${base}/api/evaluations/chain/${id}/feedback`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as Body };
  };
  const raw = 'mission-token-for-a-vote';
  dbApi.createApiToken({ tokenHash: hashSessionToken(raw), userId: owner.id, scope: 'mission', label: 'test' });
  assert.equal((await vote({ vote: 'agree' })).status, 401);
  assert.equal((await vote({ vote: 'agree' }, { authorization: `Bearer ${TOKEN}` })).status, 403);
  assert.equal((await vote({ vote: 'agree' }, { authorization: `Bearer ${raw}` })).status, 403);

  const headers = personHeaders();
  assert.equal((await get(`/api/evaluations/chain/${root}`, headers)).body.feedback, null, 'a refused vote stored nothing');
  assert.equal((await vote({ vote: 'disagree' }, headers)).status, 400, 'a disagreement needs its reason');
  assert.equal((await vote({ vote: 'agree', score: 100 }, headers)).status, 400, 'a vote names no score');
  assert.equal((await vote({ vote: 'agree' }, headers, 'missing-1')).status, 404);
  const ok = await vote({ vote: 'disagree', reasonCode: 'too_slow' }, headers);
  assert.equal(ok.status, 200);
  assert.equal((ok.body.feedback as Body).reasonCode, 'too_slow');
  const off = await vote({ vote: 'disagree', reasonCode: 'other', note: 'Ask before a new dependency', remember: true }, headers);
  assert.equal(off.status, 409, 'learning is off');
  assert.equal(off.body.code, 'evaluation_cannot_remember');
  assert.equal(((await get(`/api/evaluations/chain/${root}`, headers)).body.feedback as Body).reasonCode, 'too_slow');
});
