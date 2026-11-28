/**
 * P14 S0: the content-free store of per-request measurements and the mode switch.
 * Each test names the wrong variant it catches.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createContextMeasureStore, type ContextMeasureInput } from './measure-store.js';
import { contextMode, CONTEXT_MODE_SETTING } from './mode.js';
import { setSetting, invalidateSettingsCache } from '../settings.js';

function freshDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE missions (id TEXT PRIMARY KEY); INSERT INTO missions (id) VALUES ('m1'), ('m2');`);
  db.pragma('foreign_keys = ON');
  return db;
}

const base = (over: Partial<ContextMeasureInput> = {}): ContextMeasureInput => ({
  missionId: 'm1', backend: 'chatgpt-plan', turnKey: 'm1:turn:1', ts: 1000,
  sessionId: '5c7a0b8e-1111-4222-8333-944455556666', turn: 1, round: 0, outcome: 'ok',
  requestBytes: 500, instructionsBytes: 200, toolsBytes: 150, toolCount: 3,
  historyBytes: 0, historyItems: 0, inputBytes: 40, turnItemsBytes: 0, turnItems: 0,
  prefixHash: '0123456789abcdef', sharedPrefixBytes: null, sharedPrefixItems: null,
  usage: { inputTokens: 120, cachedInputTokens: 0, outputTokens: 9, reasoningTokens: null },
  ...over,
});

test('records one row per request with usage status (wrong: zeros for unknown, one row per turn)', () => {
  const store = createContextMeasureStore(freshDb());
  store.record(base());
  store.record(base({ round: 1, usage: null, outcome: 'error' }));
  store.record(base({ round: 2, usage: { inputTokens: null, cachedInputTokens: null, outputTokens: null, reasoningTokens: null } }));
  const rows = store.list('m1');
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.usage_status), ['partial', 'missing', 'missing']);
  assert.equal(rows[0]!.input_tokens, 120);
  assert.equal(rows[0]!.reasoning_tokens, null);
  assert.equal(rows[1]!.input_tokens, null);
  assert.equal(rows[0]!.shared_prefix_bytes, null);
  const full = base({ round: 3, usage: { inputTokens: 1, cachedInputTokens: 1, outputTokens: 1, reasoningTokens: 0 } });
  store.record(full);
  assert.equal(store.list('m1').at(-1)!.usage_status, 'reported');
});

test('attempt: a new driver turn under the same turn key is the next attempt; rounds of one turn share it (wrong: attempt per round or per session)', () => {
  const store = createContextMeasureStore(freshDb());
  store.record(base({ round: 0 }));
  store.record(base({ round: 1 }));
  // Timon replays the turn in a fresh session (respawn): same key, new session.
  store.record(base({ sessionId: 'aaaaaaaa-1111-4222-8333-944455556666', turn: 1, round: 0 }));
  // A new logical turn starts again at 1.
  store.record(base({ turnKey: 'm1:turn:2', turn: 2, round: 0 }));
  assert.deepEqual(store.list('m1').map((r) => [r.turn_key, r.attempt, r.round]), [
    ['m1:turn:1', 1, 0], ['m1:turn:1', 1, 1], ['m1:turn:1', 2, 0], ['m1:turn:2', 1, 0],
  ]);
});

test('refuses anything that could carry content (wrong: store free text in an id or hash)', () => {
  const store = createContextMeasureStore(freshDb());
  const bad: Array<Partial<ContextMeasureInput>> = [
    { prefixHash: 'the door code is 4711' },
    { sessionId: 'hello world, private text' },
    { turnKey: 'secret text with spaces' },
    { requestBytes: -1 },
    { toolsBytes: 1.5 },
    { historyItems: Number.NaN },
    { outcome: 'weird' as never },
    { usage: { inputTokens: -3, cachedInputTokens: null, outputTokens: null, reasoningTokens: null } },
  ];
  for (const over of bad) assert.equal(store.record(base(over)), false, JSON.stringify(over));
  assert.equal(store.list('m1').length, 0);
});

test('a measurement without a turn key is kept with key null (wrong: dropped or made up)', () => {
  const store = createContextMeasureStore(freshDb());
  assert.equal(store.record(base({ turnKey: null })), true);
  assert.equal(store.list('m1')[0]!.turn_key, null);
  assert.equal(store.list('m1')[0]!.attempt, 1);
});

test('deleting a mission deletes its measurements (wrong: orphan rows)', () => {
  const db = freshDb();
  const store = createContextMeasureStore(db);
  store.record(base());
  store.record(base({ missionId: 'm2', turnKey: 'm2:turn:1' }));
  db.prepare(`DELETE FROM missions WHERE id = 'm1'`).run();
  assert.equal(store.list('m1').length, 0);
  assert.equal(store.list('m2').length, 1);
});

test('the table holds no text column besides ids, hash and enums (wrong: a content column)', () => {
  const db = freshDb();
  createContextMeasureStore(db).record(base());
  const cols = db.prepare(`PRAGMA table_info(context_request_measures)`).all() as Array<{ name: string; type: string }>;
  const text = cols.filter((c) => c.type === 'TEXT').map((c) => c.name).sort();
  assert.deepEqual(text, ['backend', 'mission_id', 'outcome', 'prefix_hash', 'session_id', 'turn_key', 'usage_status']);
});

test('mode: off by default, shadow when set, anything else off (wrong: default on, or "on" accepted in S0)', () => {
  delete process.env[CONTEXT_MODE_SETTING];
  setSetting(CONTEXT_MODE_SETTING, null);
  invalidateSettingsCache();
  assert.equal(contextMode(), 'off');
  setSetting(CONTEXT_MODE_SETTING, 'shadow');
  assert.equal(contextMode(), 'shadow');
  setSetting(CONTEXT_MODE_SETTING, 'on');
  assert.equal(contextMode(), 'off');
  setSetting(CONTEXT_MODE_SETTING, 'SHADOW ');
  assert.equal(contextMode(), 'shadow');
  setSetting(CONTEXT_MODE_SETTING, null);
  assert.equal(contextMode(), 'off');
});
