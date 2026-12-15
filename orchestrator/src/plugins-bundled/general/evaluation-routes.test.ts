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
const { dbApi } = await import('../../db.js');
const { createTestAccount } = await import('../../../tests/helpers/accounts.js');
const { hashSessionToken, issueSessionToken, SESSION_COOKIE } = await import('../../users/session.js');
const { evaluateChain } = await import('../../evaluation.js');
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

const PATHS = ['/api/evaluations/summary', '/api/evaluations', '/api/evaluations/chain/x-1', '/api/experience/summary'];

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
  assert.equal((await get('/api/evaluations/plan/x-1', headers)).status, 400);
  assert.equal((await get('/api/evaluations?limit=0', headers)).status, 400);
  const exp = await get('/api/experience/summary?sinceDays=7', headers);
  assert.equal(exp.status, 200);
  assert.ok(Array.isArray(exp.body.summary));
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
