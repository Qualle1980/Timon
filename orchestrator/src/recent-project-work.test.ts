/**
 * Recent work: the General's chat is one long mission that is never `completed`, so it counts by its last
 * finished turn. `npm test -- src/recent-project-work.test.ts`
 */
import './test-home.js';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const { dbApi, db } = await import('./db.js');
const { recentlyWorkedProjects, LAST_RESULTS_SQL } = await import('./recent-project-work.js');

const DAY = 86_400_000;
const NOW = Date.now();
const MAIN = 'chat.main';

beforeEach(() => {
  for (const table of ['project_conversations', 'events', 'missions', 'projects']) db.prepare(`DELETE FROM ${table}`).run();
});

function project(slug: string): void {
  dbApi.upsertProject(slug, { kind: 'product', status: 'active', speech: 'ship it' });
}

/** A General chat linked to `slug`; `turns` are results with their age in days and payload. */
function chat(slug: string, status: 'running' | 'failed' | 'terminated', turns: Array<{ daysAgo: number; payload?: object }>): string {
  const id = randomUUID();
  dbApi.createMission(id, MAIN, 'chat');
  dbApi.markMissionUserEngaged(id);
  if (status !== 'running') dbApi.finishMission(id, status, 0);
  db.prepare('UPDATE missions SET ended_at = NULL WHERE id = ?').run(id);
  dbApi.linkProjectConversation(slug, id);
  for (const t of turns) {
    dbApi.insertEvent(id, 'assistant', { text: 'working' });
    const row = dbApi.insertEvent(id, 'result', t.payload ?? { subtype: 'success', is_error: false });
    db.prepare('UPDATE events SET timestamp = ? WHERE id = ?').run(NOW - t.daysAgo * DAY, row.id);
  }
  return id;
}

for (const status of ['running', 'failed', 'terminated'] as const) {
  test(`a ${status} chat with a recent turn counts by that turn`, () => {
    project('alpha');
    chat('alpha', status, [{ daysAgo: 3 }, { daysAgo: 1 }]);
    const work = recentlyWorkedProjects(NOW, 7, MAIN);
    assert.deepEqual(work.map((w) => w.slug), ['alpha']);
    assert.equal(work[0]!.at, NOW - DAY, 'the newest finished turn');
  });
}

test('a turn older than the window does not count', () => {
  project('alpha');
  chat('alpha', 'running', [{ daysAgo: 9 }]);
  assert.deepEqual(recentlyWorkedProjects(NOW, 7, MAIN), []);
});

test('a chat with only an error turn does not count, and an earlier good turn still does', () => {
  project('alpha'); project('beta');
  chat('alpha', 'running', [{ daysAgo: 1, payload: { subtype: 'error', is_error: true, error: 'boom' } }]);
  chat('beta', 'running', [{ daysAgo: 2 }, { daysAgo: 1, payload: { subtype: 'error', is_error: true } }]);
  const work = recentlyWorkedProjects(NOW, 7, MAIN);
  assert.deepEqual(work.map((w) => [w.slug, w.at]), [['beta', NOW - 2 * DAY]]);
});

test('a turn a steer cut, an archived project and a chat with no turn do not count', () => {
  project('alpha'); project('gone'); project('empty');
  chat('alpha', 'running', [{ daysAgo: 1, payload: { subtype: 'success', timon_steered: true } }]);
  chat('gone', 'running', [{ daysAgo: 1 }]);
  db.prepare(`UPDATE projects SET status = 'archived' WHERE slug = 'gone'`).run();
  chat('empty', 'running', []);
  assert.deepEqual(recentlyWorkedProjects(NOW, 7, MAIN), []);
});

test('the other sources stay: a completed chat counts by its end, the newest signal wins, newest first', () => {
  project('alpha'); project('beta');
  const done = randomUUID();
  dbApi.createMission(done, MAIN, 'chat');
  dbApi.finishMission(done, 'completed', 0);
  db.prepare('UPDATE missions SET ended_at = ? WHERE id = ?').run(NOW - 4 * DAY, done);
  dbApi.linkProjectConversation('beta', done);
  chat('alpha', 'running', [{ daysAgo: 1 }]);
  chat('beta', 'running', [{ daysAgo: 6 }]);
  assert.deepEqual(recentlyWorkedProjects(NOW, 7, MAIN).map((w) => [w.slug, w.at]),
    [['alpha', NOW - DAY], ['beta', NOW - 4 * DAY]]);
});

test('the turn lookup is an index search on the mission, never a scan of all events', () => {
  const plan = (db.prepare(`EXPLAIN QUERY PLAN ${LAST_RESULTS_SQL}`).all('x') as Array<{ detail: string }>)
    .map((r) => r.detail).join(' | ');
  assert.match(plan, /SEARCH events USING (COVERING )?INDEX idx_events_mission[a-z_]* \(mission_id=\?/);
  assert.doesNotMatch(plan, /SCAN events/);
});
