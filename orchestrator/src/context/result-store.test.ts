/**
 * P14 S1: the immutable result store behind `tool_result_get`.
 * Each test names the wrong variant it catches.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import {
  createContextResultStore, createResultSnapshotQueue, RESULT_PAGE_MAX, RESULT_SNAPSHOT_MAX_BYTES, RESULT_TTL_MS,
  type ResultSnapshotInput,
} from './result-store.js';

function freshDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE missions (id TEXT PRIMARY KEY); INSERT INTO missions (id) VALUES ('m1'), ('m2');`);
  db.pragma('foreign_keys = ON');
  return db;
}

const snap = (over: Partial<ResultSnapshotInput> = {}): ResultSnapshotInput => ({
  missionId: 'm1', ownerUserId: 'u1', callId: 'call-1', tool: 'file_read', toolClass: 'SAFE', isError: false,
  output: '{"ok":true,"output":{"content":"hello"}}', now: 1_000, ...over,
});

const ref = (r: ReturnType<ReturnType<typeof createContextResultStore>['snapshot']>): string => {
  assert.equal(r.ok, true);
  return (r as { ref: string }).ref;
};

test('a snapshot keeps exactly the string, with its own sha256 and utf-8 bytes (wrong: hash of the raw output, char count as bytes)', () => {
  const db = freshDb();
  const store = createContextResultStore(db);
  const output = '{"ok":true,"output":"Grüße – ✓ 😀"}'; // french-ok: UTF-8 multi-byte sample for byte vs char count
  const r = ref(store.snapshot(snap({ output })));
  assert.match(r, /^cr_[0-9a-f]{32}$/);
  const row = store.list('m1')[0]!;
  assert.equal(row.text, output);
  assert.equal(row.bytes, Buffer.byteLength(output, 'utf8'));
  assert.notEqual(row.bytes, output.length);
  assert.equal(row.sha256, createHash('sha256').update(output, 'utf8').digest('hex'));
  assert.equal(row.mission_id, 'm1');
  assert.equal(row.owner_user_id, 'u1');
  assert.equal(row.call_id, 'call-1');
  assert.equal(row.created_at, 1_000);
  assert.equal(row.expires_at, 1_000 + RESULT_TTL_MS);
  const page = store.page({ missionId: 'm1', ownerUserId: 'u1', ref: r, now: 2_000 });
  assert.equal(page.ok, true);
  if (page.ok) {
    assert.equal(page.text, output);
    assert.equal(page.total, output.length);
    assert.equal(page.next_offset, null);
    assert.equal(page.sha256, row.sha256);
  }
});

test('immutable: a second snapshot of the same call id never overwrites the first (wrong: INSERT OR REPLACE)', () => {
  const db = freshDb();
  const store = createContextResultStore(db);
  const first = store.snapshot(snap({ output: 'first' }));
  const again = store.snapshot(snap({ output: 'first', now: 5_000 }));
  assert.equal(ref(again), ref(first));
  assert.equal((again as { created: boolean }).created, false);
  const other = store.snapshot(snap({ output: 'second' }));
  assert.deepEqual(other, { ok: false, reason: 'conflict' });
  const rows = store.list('m1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.text, 'first');
  assert.equal(rows[0]!.created_at, 1_000);
  // Even a direct UPDATE is refused by the table itself.
  assert.throws(() => db.prepare(`UPDATE context_results SET text = 'x'`).run(), /immutable/);
  // The same call id under another mission is its own snapshot.
  assert.equal(store.snapshot(snap({ missionId: 'm2', output: 'second' })).ok, true);
});

test('private_read and error outputs are never stored (wrong: a snapshot of a vault read or of a refusal)', () => {
  const store = createContextResultStore(freshDb());
  assert.deepEqual(store.snapshot(snap({ toolClass: 'private_read' })), { ok: false, reason: 'private_read' });
  assert.deepEqual(store.snapshot(snap({ callId: 'c2', isError: true })), { ok: false, reason: 'error_output' });
  assert.equal(store.list('m1').length, 0);
});

test('a snapshot over the cap is refused, not truncated; malformed input is refused (wrong: storing a cut string as "exact")', () => {
  const store = createContextResultStore(freshDb());
  const big = 'x'.repeat(RESULT_SNAPSHOT_MAX_BYTES + 1);
  assert.deepEqual(store.snapshot(snap({ output: big })), { ok: false, reason: 'too_large' });
  assert.deepEqual(store.snapshot(snap({ output: 42 as unknown as string })), { ok: false, reason: 'invalid' });
  assert.deepEqual(store.snapshot(snap({ callId: '' })), { ok: false, reason: 'invalid' });
  assert.equal(store.list('m1').length, 0);
});

test('another owner or another mission gets not_found, the same as an unknown ref (wrong: mission-only check, or an existence oracle)', () => {
  const store = createContextResultStore(freshDb());
  const r = ref(store.snapshot(snap()));
  const unknown = store.page({ missionId: 'm1', ownerUserId: 'u1', ref: 'cr_' + '0'.repeat(32), now: 2_000 });
  const owner = store.page({ missionId: 'm1', ownerUserId: 'u2', ref: r, now: 2_000 });
  const noOwner = store.page({ missionId: 'm1', ownerUserId: null, ref: r, now: 2_000 });
  const mission = store.page({ missionId: 'm2', ownerUserId: 'u1', ref: r, now: 2_000 });
  const garbage = store.page({ missionId: 'm1', ownerUserId: 'u1', ref: "x' OR 1=1 --", now: 2_000 });
  for (const p of [unknown, owner, noOwner, mission, garbage]) {
    assert.equal(p.ok, false);
    if (!p.ok) assert.equal(p.error.code, 'not_found');
  }
  assert.deepEqual(owner, unknown);
  // A mission without owner reads its own snapshot (null matches null only).
  const n = ref(store.snapshot(snap({ ownerUserId: null, callId: 'c-null' })));
  assert.equal(store.page({ missionId: 'm1', ownerUserId: null, ref: n, now: 2_000 }).ok, true);
  assert.equal(store.page({ missionId: 'm1', ownerUserId: 'u1', ref: n, now: 2_000 }).ok, false);
});

test('an expired snapshot reads expired and is pruned (wrong: no expiry, or expiry only on delete)', () => {
  const store = createContextResultStore(freshDb(), { ttlMs: 100 });
  const r = ref(store.snapshot(snap({ now: 1_000 })));
  assert.equal(store.page({ missionId: 'm1', ownerUserId: 'u1', ref: r, now: 1_099 }).ok, true);
  const p = store.page({ missionId: 'm1', ownerUserId: 'u1', ref: r, now: 1_100 });
  assert.equal(p.ok, false);
  if (!p.ok) assert.equal(p.error.code, 'expired');
  assert.equal(store.pruneExpired(1_100), 1);
  assert.equal(store.list('m1').length, 0);
});

test('offset and length are capped: one page at most RESULT_PAGE_MAX, next_offset walks the rest (wrong: whole text on a huge length)', () => {
  const store = createContextResultStore(freshDb());
  const output = 'a'.repeat(RESULT_PAGE_MAX * 2 + 10);
  const r = ref(store.snapshot(snap({ output })));
  const q = { missionId: 'm1', ownerUserId: 'u1', ref: r, now: 2_000 };
  const p1 = store.page({ ...q, length: 10 * RESULT_PAGE_MAX });
  assert.equal(p1.ok, true);
  if (!p1.ok) return;
  assert.equal(p1.text.length, RESULT_PAGE_MAX);
  assert.equal(p1.length, RESULT_PAGE_MAX);
  assert.equal(p1.next_offset, RESULT_PAGE_MAX);
  const p2 = store.page({ ...q, offset: RESULT_PAGE_MAX * 2, length: 100 });
  assert.equal(p2.ok && p2.text.length, 10);
  assert.equal(p2.ok && p2.next_offset, null);
  const small = store.page({ ...q, offset: 5, length: 3 });
  assert.equal(small.ok && small.text, 'aaa');
  assert.equal(small.ok && small.next_offset, 8);
  const end = store.page({ ...q, offset: output.length });
  assert.equal(end.ok && end.text, '');
  for (const bad of [{ offset: output.length + 1 }, { offset: -1 }, { offset: 1.5 }, { length: 0 }, { length: -4 }]) {
    const p = store.page({ ...q, ...bad });
    assert.equal(p.ok, false, JSON.stringify(bad));
    if (!p.ok) assert.equal(p.error.code, 'invalid_range');
  }
});

test('a page never splits a surrogate pair at its end (wrong: half an emoji per page)', () => {
  const store = createContextResultStore(freshDb());
  const r = ref(store.snapshot(snap({ output: 'ab😀cd' })));
  const p = store.page({ missionId: 'm1', ownerUserId: 'u1', ref: r, offset: 0, length: 3, now: 2_000 });
  assert.equal(p.ok && p.text, 'ab');
  assert.equal(p.ok && p.next_offset, 2);
});

test('a one-unit page and a start inside a pair never split it either (wrong: a lone high or low surrogate)', () => {
  const store = createContextResultStore(freshDb());
  const r = ref(store.snapshot(snap({ output: 'ab😀cd' })));
  const q = { missionId: 'm1', ownerUserId: 'u1', ref: r, now: 2_000 };
  const one = store.page({ ...q, offset: 2, length: 1 });
  assert.equal(one.ok && one.text, '😀');
  assert.equal(one.ok && one.next_offset, 4);
  const inside = store.page({ ...q, offset: 3, length: 1 });
  assert.equal(inside.ok && inside.text, '😀');
  assert.equal(inside.ok && inside.offset, 2);
  for (const p of [one, inside]) {
    assert.ok(p.ok);
    if (p.ok) assert.equal(p.text.isWellFormed(), true);
  }
});

test('the store itself refuses a tool_result_get page (wrong: the exclusion only in the wiring)', () => {
  const store = createContextResultStore(freshDb());
  assert.deepEqual(store.snapshot(snap({ tool: 'tool_result_get' })), { ok: false, reason: 'retrieval_page' });
  assert.equal(store.list('m1').length, 0);
});

test('expired rows are deleted lazily: on store open and at most once per interval on snapshot (wrong: rows kept forever)', () => {
  const db = freshDb();
  const a = createContextResultStore(db, { ttlMs: 100, pruneIntervalMs: 1_000 });
  a.snapshot(snap({ callId: 'old', now: 1_000 }));
  a.snapshot(snap({ callId: 'mid', now: 1_500 }));
  assert.equal(a.list('m1').length, 2, 'inside the interval: no prune yet');
  a.snapshot(snap({ callId: 'late', now: 2_100 }));
  assert.deepEqual(a.list('m1').map((r) => r.call_id), ['late'], 'interval passed: expired rows deleted');
  // A store opened later prunes on open (real clock: the 'late' row expired long ago).
  const b = createContextResultStore(db, { ttlMs: 100 });
  assert.equal(b.list('m1').length, 0);
});

test('deleting the mission deletes its snapshots (wrong: no FK, orphaned outputs)', () => {
  const db = freshDb();
  const store = createContextResultStore(db);
  store.snapshot(snap());
  store.snapshot(snap({ missionId: 'm2' }));
  db.prepare(`DELETE FROM missions WHERE id = 'm1'`).run();
  assert.equal(store.list('m1').length, 0);
  assert.equal(store.list('m2').length, 1);
});

test('the queue writes off the turn path and swallows a failing store (wrong: a store error fails the turn)', async () => {
  const db = freshDb();
  const store = createContextResultStore(db);
  const warnings: string[] = [];
  const queue = createResultSnapshotQueue(store, { warn: (m) => warnings.push(m) });
  assert.equal(queue.push(snap()), true);
  assert.equal(store.list('m1').length, 0, 'nothing written synchronously');
  await new Promise((r) => setImmediate(r));
  assert.equal(store.list('m1').length, 1);
  const broken = createResultSnapshotQueue({ snapshot: () => { throw new Error('disk full'); } }, { warn: (m) => warnings.push(m) });
  assert.equal(broken.push(snap({ callId: 'c9' })), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0]!, /hello/, 'the warning carries no content');
  // Bounded by bytes: a flood is dropped, not buffered.
  const tiny = createResultSnapshotQueue(store, { maxQueuedBytes: 10 });
  assert.equal(tiny.push(snap({ callId: 'c10', output: 'x'.repeat(11) })), false);
});

test('the queue budget counts utf-8 bytes, not UTF-16 units (wrong: CJK output twice over budget)', () => {
  const store = createContextResultStore(freshDb());
  const q = createResultSnapshotQueue(store, { maxQueuedBytes: 10 });
  // 4 code units, 12 utf-8 bytes.
  assert.equal(q.push(snap({ callId: 'cjk', output: '漢字漢字' })), false);
  assert.equal(q.push(snap({ callId: 'ascii', output: 'abcd' })), true);
});

test('the queue drains one snapshot per tick (wrong: one tick hashes and writes the whole batch)', async () => {
  const store = createContextResultStore(freshDb());
  const q = createResultSnapshotQueue(store);
  for (const id of ['q1', 'q2', 'q3']) assert.equal(q.push(snap({ callId: id, output: `漢 ${id}` })), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(store.list('m1').length, 1);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(store.list('m1').map((r) => r.call_id), ['q1', 'q2', 'q3']);
});
