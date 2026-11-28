/**
 * Supervision evidence store: one indexed write, owner gate, idempotent key (C06).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'timon-supervision-evidence-'));
process.env.TIMON_HOME = home;

const { db } = await import('../db.js');
const { recordEvidence } = await import('./evidence.js');

const countInbox = () =>
  (db.prepare(`SELECT COUNT(*) AS n FROM supervision_inbox`).get() as { n: number }).n;
const countUnassigned = (kind: string, day: number) =>
  (db.prepare(`SELECT count AS n FROM supervision_unassigned WHERE kind = ? AND day = ?`)
    .get(kind, day) as { n: number } | undefined)?.n ?? 0;

test('Owner: missing or empty owner increments unassigned and writes no inbox row', () => {
  const before = countInbox();
  const day = Math.floor(Date.now() / 86_400_000);
  const u0 = countUnassigned('outcome', day);
  recordEvidence({ kind: 'outcome', logicalKey: 'miss-1', ownerUserId: '', eventAt: 1, data: {} });
  recordEvidence({ kind: 'outcome', logicalKey: 'miss-2', ownerUserId: null, eventAt: 2, data: {} });
  recordEvidence({ kind: 'outcome', logicalKey: 'miss-3', ownerUserId: undefined, eventAt: 3, data: {} });
  assert.equal(countInbox(), before);
  assert.equal(countUnassigned('outcome', day), u0 + 3);
});

test('Owner: CHECK refuses an empty owner on a direct insert', () => {
  assert.throws(
    () => db.prepare(
      `INSERT INTO supervision_inbox (kind, logical_key, owner_user_id, event_at, arrived_at, data)
       VALUES ('outcome', 'direct-empty', '', 1, 1, '{}')`,
    ).run(),
  );
});

test('C06: same (kind, logicalKey) recorded twice, arriving at different times, yields one row', () => {
  recordEvidence({
    kind: 'wake', logicalKey: 'wake-dup', ownerUserId: 'u1', eventAt: 10, data: { n: 1 },
  }, 5_000);
  recordEvidence({
    kind: 'wake', logicalKey: 'wake-dup', ownerUserId: 'u1', eventAt: 20, data: { n: 2 },
  }, 9_000);
  const rows = db.prepare(
    `SELECT seq, event_at, arrived_at, data FROM supervision_inbox WHERE kind = 'wake' AND logical_key = 'wake-dup'`,
  ).all() as { seq: number; event_at: number; arrived_at: number; data: string }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.event_at, 10);
  assert.equal(rows[0]!.arrived_at, 5_000);
  assert.equal(JSON.parse(rows[0]!.data).n, 1);
});

test('recordEvidence never throws, even when the failure is not an Error', () => {
  const hostile = { toJSON() { throw null; } };
  const nastier = { toJSON() { throw { toString() { throw new Error('no text'); } }; } };
  assert.doesNotThrow(() => {
    recordEvidence({ kind: 'usage', logicalKey: 'err-null', ownerUserId: 'u1', eventAt: 1, data: { hostile } });
    recordEvidence({ kind: 'usage', logicalKey: 'err-obj', ownerUserId: 'u1', eventAt: 1, data: { nastier } });
  });
});

test('recordEvidence never throws into the caller', () => {
  // Closed prepared path is hard; force a bad kind of failure via oversized
  // uniqueness after manually breaking nothing — instead call with a Symbol
  // that JSON.stringify rejects when nested... use a BigInt in data.
  assert.doesNotThrow(() => {
    recordEvidence({
      kind: 'usage',
      logicalKey: 'err-1',
      ownerUserId: 'u1',
      eventAt: 1,
      data: { bad: BigInt(1) as unknown as number },
    });
  });
});
