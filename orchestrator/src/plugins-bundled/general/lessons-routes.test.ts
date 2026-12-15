/**
 * GET /api/lessons/summary: anonymous is the middleware's 401, a token is 403,
 * and a signed-in person reads the rows that are actually stored.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const home = mkdtempSync(join(tmpdir(), 'timon-lessons-summary-'));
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
const { invalidateSettingsCache, setSetting } = await import('../../settings.js');
const { backgroundCallDay } = await import('../../background-model-calls.js');
const { registerLessonRoutes } = await import('./lessons-routes.js');

const TOKEN = 'witness-daemon-token';
const app = express();
app.use(createDaemonAuthMiddleware({ token: TOKEN, required: authIsRequired(config()) }));
app.use(express.json());
registerLessonRoutes(app);
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
test.after(() => { server.close(); });

type Body = Record<string, unknown>;

async function get(headers: Record<string, string> = {}): Promise<{ status: number; body: Body }> {
  const res = await fetch(`${base}/api/lessons/summary`, { headers });
  return { status: res.status, body: await res.json() as Body };
}

function clearRows(): void {
  db.exec(`DELETE FROM lesson_candidates; DELETE FROM lesson_patterns;`);
}

test('an anonymous caller is refused with the middleware body, before and after an account exists', async () => {
  assert.equal(dbApi.countUsers(), 0);
  const first = await get();
  assert.equal(first.status, 401);
  assert.deepEqual(first.body, { error: 'unauthorized' });

  createTestAccount(dbApi, { email: 'lessons-tile@example.test', name: 'Lessons', passwordHash: 'x', isSuperadmin: true, status: 'active' });
  const later = await get();
  assert.equal(later.status, 401);
  assert.deepEqual(later.body, { error: 'unauthorized' });
});

test('a daemon token and a mission token are refused', async () => {
  const daemon = await get({ authorization: `Bearer ${TOKEN}` });
  assert.equal(daemon.status, 403);
  assert.equal(daemon.body.code, 'lessons_not_person');

  const raw = 'mission-token-for-lessons-summary';
  dbApi.createApiToken({ tokenHash: hashSessionToken(raw), userId: dbApi.getActiveSuperadmin()!.id, scope: 'mission', label: 'test' });
  const mission = await get({ authorization: `Bearer ${raw}` });
  assert.equal(mission.status, 403);
  assert.equal(mission.body.code, 'lessons_not_person');
});

test('a signed-in person reads zeros from an empty database, then the stored rows', async () => {
  clearRows();
  const person = dbApi.getActiveSuperadmin()!;
  const cookie = issueSessionToken();
  dbApi.createSession({ tokenHash: hashSessionToken(cookie), userId: person.id, expiresAt: Date.now() + 600_000 });
  const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, 'sec-fetch-site': 'same-origin' };

  const empty = await get(headers);
  assert.equal(empty.status, 200);
  assert.equal(empty.body.enabled, false);
  assert.equal(empty.body.lessons, 0);
  assert.equal(empty.body.observed, 0);
  assert.equal(empty.body.verified, 0);
  assert.equal(empty.body.rules, 0);
  assert.deepEqual([empty.body.bookUsed, empty.body.bookMax], [0, 40]);
  assert.equal(empty.body.modelCallsToday, 0);
  assert.equal(empty.body.modelCallCap, 10);
  assert.equal(empty.body.failed, 0);
  assert.equal(empty.body.queued, 0);
  assert.deepEqual(empty.body.recentRules, []);
  assert.deepEqual(empty.body.awaitingWording, []);
  assert.deepEqual(empty.body.dormantRules, []);

  setSetting('TIMON_LESSONS_ENABLED', '1');
  setSetting('TIMON_LESSONS_DAILY_MODEL_CALLS', '7');
  invalidateSettingsCache();
  const day = backgroundCallDay();
  const at = Date.now();
  const insertLesson = db.prepare(
    `INSERT INTO lesson_candidates
       (key, event, task_id, facts, state, tier, model_calls, model_day, created_at, updated_at)
     VALUES (?, ?, 'task-1', '{}', ?, ?, ?, ?, ?, ?)`,
  );
  insertLesson.run('observed-written', 'failure', 'written', 'observed', 0, null, at, at);
  insertLesson.run('verified-written', 'review', 'written', 'verified', 1, day, at, at);
  insertLesson.run('observed-queued', 'correction', 'queued', 'observed', 0, null, at, at);
  insertLesson.run('observed-failed', 'failure', 'failed', 'observed', 0, null, at, at);
  // The rule's own note is not a lesson. Its model call still counts toward the day's cap.
  insertLesson.run('rule-note', 'rule', 'written', 'rule', 3, day, at, at);

  const insertPattern = db.prepare(
    `INSERT INTO lesson_patterns
       (id, label, advice, occurrences, state, rule_at, first_at, last_at)
     VALUES (?, 'label', ?, ?, ?, ?, ?, ?)`,
  );
  for (let i = 0; i < 6; i += 1) {
    insertPattern.run(`rule-${i}`, `Avoid mistake ${i}`, i + 1, 'rule', at, at, 1_000 + i);
  }
  insertPattern.run('only-seen', 'Not a rule yet', 1, 'seen', null, at, 9_000);

  const filled = await get(headers);
  assert.equal(filled.status, 200);
  assert.equal(filled.body.enabled, true);
  assert.equal(filled.body.lessons, 4);
  assert.equal(filled.body.observed, 3);
  assert.equal(filled.body.verified, 1);
  assert.equal(filled.body.rules, 6);
  assert.equal(filled.body.bookUsed, 6);
  assert.equal(filled.body.modelCallsToday, 4);
  assert.equal(filled.body.modelCallCap, 7);
  assert.equal(filled.body.failed, 1);
  assert.equal(filled.body.queued, 1);
  assert.deepEqual(filled.body.recentRules, [5, 4, 3, 2, 1, 0].map((i) => ({
    id: `rule-${i}`,
    advice: `Avoid mistake ${i}`,
    count: i + 1,
    lastSeen: 1_000 + i,
    helpful: 0,
    harmful: 0,
    shown: 0,
    misses: 0,
    pinned: false,
    adopted: null,
  })));
});

async function confirm(id: string, headers: Record<string, string> = {}): Promise<{ status: number; body: Body }> {
  const res = await fetch(`${base}/api/lessons/patterns/${encodeURIComponent(id)}/confirm-wording`, { method: 'POST', headers });
  return { status: res.status, body: await res.json() as Body };
}

test('a model\'s wording waits in the summary and only the signed-in person takes it over (wrong: a token approves what a model wrote from a page)', async () => {
  clearRows();
  const at = Date.now();
  db.prepare(
    `INSERT INTO lesson_patterns (id, label, advice, model_advice, occurrences, state, rule_at, first_at, last_at)
     VALUES ('waiting-rule', 'label', 'Recorded wording', 'Model wording', 2, 'rule', ?, ?, ?)`,
  ).run(at, at, at);

  const anonymous = await confirm('waiting-rule');
  assert.equal(anonymous.status, 401);
  assert.equal((await confirm('waiting-rule', { authorization: `Bearer ${TOKEN}` })).status, 403);
  const raw = 'mission-token-for-lessons-confirm';
  dbApi.createApiToken({ tokenHash: hashSessionToken(raw), userId: dbApi.getActiveSuperadmin()!.id, scope: 'mission', label: 'test' });
  const mission = await confirm('waiting-rule', { authorization: `Bearer ${raw}` });
  assert.equal(mission.status, 403);
  assert.equal(mission.body.code, 'lessons_not_person');
  const untouched = db.prepare(`SELECT advice, model_advice FROM lesson_patterns WHERE id = 'waiting-rule'`).get() as Body;
  assert.deepEqual(untouched, { advice: 'Recorded wording', model_advice: 'Model wording' });

  const person = dbApi.getActiveSuperadmin()!;
  const cookie = issueSessionToken();
  dbApi.createSession({ tokenHash: hashSessionToken(cookie), userId: person.id, expiresAt: Date.now() + 600_000 });
  const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, 'sec-fetch-site': 'same-origin' };
  const summary = await get(headers);
  assert.deepEqual(summary.body.awaitingWording, [
    { id: 'waiting-rule', current: 'Recorded wording', proposed: 'Model wording', count: 2, rule: true },
  ]);

  assert.equal((await confirm('not a valid id!', headers)).status, 400);
  assert.equal((await confirm('no-such-pattern', headers)).status, 404);
  const ok = await confirm('waiting-rule', headers);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { confirmed: true });
  const taken = db.prepare(`SELECT advice, model_advice FROM lesson_patterns WHERE id = 'waiting-rule'`).get() as Body;
  assert.deepEqual(taken, { advice: 'Model wording', model_advice: null });
  assert.deepEqual((await get(headers)).body.awaitingWording, []);
  assert.equal((await confirm('waiting-rule', headers)).status, 404, 'nothing waits any more');
});

test('what the evaluator took over is shown with the earlier wording, and only the signed-in person takes it back', async () => {
  clearRows();
  db.prepare(
    `INSERT INTO lesson_patterns (id, label, advice, advice_before, adopted_at, occurrences, state, rule_at, first_at, last_at)
     VALUES ('adopted-rule', 'label', 'Clear wording', 'Recorded wording', 77, 2, 'rule', 1, 1, 1)`,
  ).run();
  const undo = (headers: Record<string, string> = {}): Promise<Response> =>
    fetch(`${base}/api/lessons/patterns/adopted-rule/undo-adoption`, { method: 'POST', headers });
  assert.equal((await undo()).status, 401);
  assert.equal((await undo({ authorization: `Bearer ${TOKEN}` })).status, 403);

  const cookie = issueSessionToken();
  dbApi.createSession({ tokenHash: hashSessionToken(cookie), userId: dbApi.getActiveSuperadmin()!.id, expiresAt: Date.now() + 600_000 });
  const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, 'sec-fetch-site': 'same-origin' };
  const [line] = (await get(headers)).body.recentRules as Body[];
  assert.deepEqual(line!.adopted, { at: 77, before: 'Recorded wording' });
  assert.equal((await undo(headers)).status, 200);
  const [back] = (await get(headers)).body.recentRules as Body[];
  assert.equal(back!.advice, 'Recorded wording');
  assert.equal(back!.adopted, null);
  assert.equal((await undo(headers)).status, 404, 'nothing left to take back');
});

test('a quiet rule is listed, and only the signed-in person keeps it (wrong: an agent brings back a rule the person let go)', async () => {
  clearRows();
  const at = Date.now();
  db.prepare(
    `INSERT INTO lesson_patterns (id, label, advice, occurrences, state, rule_at, unhelped, dormant_at, first_at, last_at)
     VALUES ('quiet-rule', 'label', 'Quiet advice', 4, 'rule', ?, 2, ?, ?, ?)`,
  ).run(at, at, at, at);
  const keep = async (headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}/api/lessons/patterns/quiet-rule/keep`, { method: 'POST', headers });
    return { status: res.status, body: await res.json() as Body };
  };
  assert.equal((await keep()).status, 401);
  assert.equal((await keep({ authorization: `Bearer ${TOKEN}` })).status, 403);

  const person = dbApi.getActiveSuperadmin()!;
  const cookie = issueSessionToken();
  dbApi.createSession({ tokenHash: hashSessionToken(cookie), userId: person.id, expiresAt: Date.now() + 600_000 });
  const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, 'sec-fetch-site': 'same-origin' };
  assert.deepEqual((await get(headers)).body.dormantRules, [{ id: 'quiet-rule', advice: 'Quiet advice', misses: 2, since: at, reason: 'unhelped' }]);
  const ok = await keep(headers);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { kept: true });
  assert.deepEqual((await get(headers)).body.dormantRules, []);
  assert.equal((await keep(headers)).status, 404, 'it is not quiet any more');
});

test('only the signed-in person marks and pins a rule; "does harm" switches it off at once', async () => {
  clearRows();
  const at = Date.now();
  db.prepare(
    `INSERT INTO lesson_patterns (id, label, advice, occurrences, state, rule_at, first_at, last_at)
     VALUES ('marked-rule', 'label', 'Marked advice', 2, 'rule', ?, ?, ?)`,
  ).run(at, at, at);
  const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}/api/lessons/patterns/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as Body };
  };
  const raw = 'mission-token-for-lessons-mark';
  dbApi.createApiToken({ tokenHash: hashSessionToken(raw), userId: dbApi.getActiveSuperadmin()!.id, scope: 'mission', label: 'test' });
  for (const [path, body] of [['marked-rule/mark', { tag: 'harmful' }], ['marked-rule/pin', { pinned: true }]] as const) {
    assert.equal((await post(path, body)).status, 401, path);
    assert.equal((await post(path, body, { authorization: `Bearer ${TOKEN}` })).status, 403, path);
    assert.equal((await post(path, body, { authorization: `Bearer ${raw}` })).status, 403, path);
  }

  const cookie = issueSessionToken();
  dbApi.createSession({ tokenHash: hashSessionToken(cookie), userId: dbApi.getActiveSuperadmin()!.id, expiresAt: Date.now() + 600_000 });
  const headers = { cookie: `${SESSION_COOKIE}=${cookie}`, 'sec-fetch-site': 'same-origin' };
  assert.equal((await post('marked-rule/mark', { tag: 'great' }, headers)).status, 400);
  assert.equal((await post('no-such-rule/mark', { tag: 'helpful' }, headers)).status, 404);
  assert.deepEqual((await post('marked-rule/pin', { pinned: true }, headers)).body, { pinned: true });
  assert.deepEqual((await post('marked-rule/mark', { tag: 'helpful' }, headers)).body, { helpful: 1, harmful: 0, quiet: false });
  const listed = (await get(headers)).body.recentRules as Body[];
  assert.equal(listed[0]!.helpful, 1);
  assert.equal(listed[0]!.pinned, true);

  assert.deepEqual((await post('marked-rule/mark', { tag: 'harmful' }, headers)).body, { helpful: 0, harmful: 1, quiet: true });
  const after = (await get(headers)).body;
  assert.deepEqual(after.recentRules, []);
  assert.equal((after.dormantRules as Body[])[0]!.reason, 'person');
  assert.equal((await post('marked-rule/pin', { pinned: true }, headers)).status, 404, 'a quiet rule is kept first');
});

test('missing lesson tables answer with zeros, not an error', async () => {
  const person = dbApi.getActiveSuperadmin()!;
  const cookie = issueSessionToken();
  dbApi.createSession({ tokenHash: hashSessionToken(cookie), userId: person.id, expiresAt: Date.now() + 600_000 });
  db.exec(`
    DROP TABLE IF EXISTS lesson_pattern_events;
    DROP TABLE IF EXISTS lesson_pattern_marks;
    DROP TABLE IF EXISTS lesson_patterns;
    DROP TABLE IF EXISTS lesson_candidates;`);
  const res = await get({ cookie: `${SESSION_COOKIE}=${cookie}`, 'sec-fetch-site': 'same-origin' });
  assert.equal(res.status, 200);
  assert.equal(res.body.lessons, 0);
  assert.equal(res.body.rules, 0);
  assert.equal(res.body.failed, 0);
  assert.equal(res.body.queued, 0);
  assert.deepEqual(res.body.recentRules, []);
});
