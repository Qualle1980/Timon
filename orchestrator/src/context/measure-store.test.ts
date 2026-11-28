/**
 * P14 S0: the content-free store of per-request measurements and the mode switch.
 * Each test names the wrong variant it catches.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyRequestMeasure, createContextMeasureQueue, createContextMeasureStore, type ContextMeasureInput, type ContextMeasureStore } from './measure-store.js';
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

test('refuses non-string ids and non-number figures (wrong: RegExp.test coerces a Buffer, object or array to a matching string)', () => {
  const db = freshDb();
  const store = createContextMeasureStore(db);
  const bad: Array<Record<string, unknown>> = [
    { sessionId: Buffer.from('vault-notes.md') },
    { sessionId: { toString: () => 'abc' } },
    { sessionId: ['abc'] },
    { missionId: Buffer.from('m1') },
    { backend: ['chatgpt-plan'] },
    { turnKey: Buffer.from('m1:turn:1') },
    { prefixHash: Buffer.from('0123456789abcdef') },
    { prefixHash: ['0123456789abcdef'] },
    { outcome: Buffer.from('ok') },
    { requestBytes: 10n },
    { requestBytes: '10' },
    { sharedPrefixBytes: 5n },
    { usage: [1, 2, 3, 4] },
    { usage: { inputTokens: 10n, cachedInputTokens: null, outputTokens: null, reasoningTokens: null } },
    { usage: { inputTokens: '10', cachedInputTokens: null, outputTokens: null, reasoningTokens: null } },
  ];
  for (const over of bad) {
    assert.equal(store.record(base(over as Partial<ContextMeasureInput>)), false, Object.keys(over).join());
  }
  assert.equal(store.list('m1').length, 0);
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM context_request_measures`).get() as { n: number }).n, 0);
});

test('the table itself refuses a BLOB or text where an id or number belongs (wrong: non-STRICT table stores whatever is bound)', () => {
  const db = freshDb();
  createContextMeasureStore(db).record(base());
  const insert = (session: unknown, bytes: unknown) => db.prepare(`
INSERT INTO context_request_measures (mission_id, backend, session_id, turn_key, attempt, turn, round, ts, outcome,
  request_bytes, instructions_bytes, tools_bytes, tool_count, history_bytes, history_items, input_bytes, turn_items_bytes,
  turn_items, prefix_hash, usage_status) VALUES ('m1', 'b', ?, NULL, 1, 1, 0, 1, 'ok', ?, 0, 0, 0, 0, 0, 0, 0, 0, 'abcdef01', 'missing')`).run(session, bytes);
  assert.throws(() => insert(Buffer.from('vault-notes.md'), 1));
  assert.throws(() => insert('s', 'many'));
  assert.equal((db.prepare(`SELECT COUNT(*) AS n FROM context_request_measures`).get() as { n: number }).n, 1);
});

const tick = () => new Promise<void>((r) => setImmediate(r));

test('queue: push returns at once and writes later in one batch (wrong: a synchronous write in the turn)', async () => {
  const db = freshDb();
  const store = createContextMeasureStore(db);
  const queue = createContextMeasureQueue(store);
  assert.equal(queue.push(base({ round: 0 })), true);
  assert.equal(queue.push(base({ round: 1 })), true);
  assert.equal(store.list('m1').length, 0, 'nothing written inside the caller');
  await tick();
  assert.deepEqual(store.list('m1').map((r) => r.round), [0, 1]);
});

test('queue: a throwing store never reaches the caller, and the batch is dropped (wrong: the turn sees a store error)', async () => {
  let calls = 0;
  const broken: ContextMeasureStore = {
    record: () => { throw new Error('store down'); },
    recordBatch: () => { calls += 1; throw new Error('store down'); },
    list: () => [],
  };
  const queue = createContextMeasureQueue(broken, { warn: () => {} });
  assert.equal(queue.push(base()), true);
  await tick();
  assert.equal(calls, 1);
  assert.equal(queue.pending(), 0);
});

test('queue: bounded, drops beyond its limit instead of growing (wrong: unbounded memory while the store lags)', async () => {
  const db = freshDb();
  const queue = createContextMeasureQueue(createContextMeasureStore(db), { maxQueued: 2 });
  assert.equal(queue.push(base({ round: 0 })), true);
  assert.equal(queue.push(base({ round: 1 })), true);
  assert.equal(queue.push(base({ round: 2 })), false);
  await tick();
  assert.equal(createContextMeasureStore(db).list('m1').length, 2);
});

test('queue: a busy database drops the batch at once instead of waiting for the busy timeout (wrong: the event loop stalls)', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'timon-measure-busy-')), 'db.sqlite');
  const a = new Database(file, { timeout: 5000 });
  a.exec(`CREATE TABLE missions (id TEXT PRIMARY KEY); INSERT INTO missions (id) VALUES ('m1');`);
  const store = createContextMeasureStore(a);
  store.list('m1'); // table exists
  const b = new Database(file, { timeout: 5000 });
  b.exec('BEGIN IMMEDIATE');
  try {
    const queue = createContextMeasureQueue(store, { warn: () => {} });
    queue.push(base());
    const started = Date.now();
    await tick();
    assert.ok(Date.now() - started < 1000, `waited ${Date.now() - started} ms`);
    assert.equal(queue.pending(), 0);
  } finally {
    b.exec('ROLLBACK');
  }
  assert.equal(store.list('m1').length, 0, 'the busy batch was dropped');
  assert.equal(a.pragma('busy_timeout', { simple: true }), 5000, 'the connection keeps its busy timeout');
  b.close();
  a.close();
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

test('mode: off by default, shadow or on (S2) when set, anything else off (wrong: default on, or an unknown value accepted)', () => {
  delete process.env[CONTEXT_MODE_SETTING];
  setSetting(CONTEXT_MODE_SETTING, null);
  invalidateSettingsCache();
  assert.equal(contextMode(), 'off');
  setSetting(CONTEXT_MODE_SETTING, 'shadow');
  assert.equal(contextMode(), 'shadow');
  setSetting(CONTEXT_MODE_SETTING, 'on');
  assert.equal(contextMode(), 'on');
  setSetting(CONTEXT_MODE_SETTING, 'budget');
  assert.equal(contextMode(), 'off');
  setSetting(CONTEXT_MODE_SETTING, 'SHADOW ');
  assert.equal(contextMode(), 'shadow');
  setSetting(CONTEXT_MODE_SETTING, null);
  assert.equal(contextMode(), 'off');
});

test('a table from an older build without STRICT is rebuilt on open (wrong: CREATE IF NOT EXISTS keeps the loose schema)', () => {
  const db = freshDb();
  db.exec(`CREATE TABLE context_request_measures (id INTEGER PRIMARY KEY AUTOINCREMENT, mission_id TEXT NOT NULL, session_id TEXT NOT NULL);
    INSERT INTO context_request_measures (mission_id, session_id) VALUES ('m1', x'00ff');`);
  const store = createContextMeasureStore(db);
  assert.equal(store.record(base()), true);
  const sql = (db.prepare(`SELECT sql FROM sqlite_master WHERE name = 'context_request_measures'`).get() as { sql: string }).sql;
  assert.match(sql, /\)\s*STRICT$/);
  assert.equal(store.list('m1').length, 1, 'the old rows were disposable and are gone');
  assert.throws(() => db.prepare(`INSERT INTO context_request_measures (mission_id, backend, session_id, attempt, turn, round, ts, outcome,
    request_bytes, instructions_bytes, tools_bytes, tool_count, history_bytes, history_items, input_bytes, turn_items_bytes, turn_items,
    prefix_hash, usage_status) VALUES ('m1', 'b', x'00', 1, 1, 0, 1, 'ok', 0, 0, 0, 0, 0, 0, 0, 0, 0, 'ab12cd34', 'missing')`).run());
  // A second store over the now strict table keeps its rows.
  assert.equal(createContextMeasureStore(db).list('m1').length, 1);
});

test('the store writes a copy: each getter is read once, before the write (wrong: provider getters run again inside the transaction)', () => {
  for (const batch of [false, true]) {
    const db = freshDb();
    const store = createContextMeasureStore(db);
    let reads = 0;
    const usage = { cachedInputTokens: 0, outputTokens: 9, reasoningTokens: null } as Record<string, unknown>;
    Object.defineProperty(usage, 'inputTokens', {
      enumerable: true,
      get() { reads += 1; if (reads > 1) throw new Error('second read'); return 120; },
    });
    let sessionReads = 0;
    const m = { ...base(), usage } as Record<string, unknown>;
    Object.defineProperty(m, 'sessionId', { enumerable: true, get() { sessionReads += 1; return '5c7a0b8e-1111-4222-8333-944455556666'; } });
    if (batch) assert.equal(store.recordBatch([m as unknown as ContextMeasureInput]), 1);
    else assert.equal(store.record(m as unknown as ContextMeasureInput), true);
    assert.deepEqual([reads, sessionReads], [1, 1], batch ? 'recordBatch' : 'record');
    assert.equal(store.list('m1')[0]!.input_tokens, 120);
  }
  // Extra fields and non-primitives never survive the copy.
  const copy = copyRequestMeasure({ ...base(), text: 'secret', usage: { inputTokens: 1, cachedInputTokens: 1, outputTokens: 1, reasoningTokens: 1, extra: 'x' } });
  assert.equal(JSON.stringify(copy).includes('secret') || JSON.stringify(copy).includes('extra'), false);
  assert.equal(Number.isNaN(copyRequestMeasure({ ...base(), turn: { valueOf: () => 1 } })!.turn), true);
  const throwing = Object.defineProperty({ ...base() }, 'round', { get() { throw new Error('boom'); } });
  assert.equal(copyRequestMeasure(throwing), null);
});
