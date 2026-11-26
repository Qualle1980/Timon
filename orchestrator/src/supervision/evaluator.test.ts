/**
 * Supervision cursor evaluator: chunked IMMEDIATE transactions, budget, rollback,
 * restart, concurrency, idle zero-writes, prune, off mode, static boundary (C01–C08).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const home = mkdtempSync(join(tmpdir(), 'timon-supervision-eval-'));
process.env.TIMON_HOME = home;
delete process.env.TIMON_SUPERVISION;

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof import('better-sqlite3');

const { db } = await import('../db.js');
const { recordEvidence } = await import('./evidence.js');
const {
  evaluateStep,
  evaluateStepWith,
  startSupervision,
  pruneSupervision,
  SUPERVISION_CURSOR_NAME,
  SUPERVISION_EVIDENCE_DAYS,
  SUPERVISION_INCIDENT_DAYS,
  makeIncidentId,
} = await import('./evaluator.js');
type DetectorTx = Parameters<Detector["apply"]>[1];

type Detector = {
  apply(
    row: { seq: number; owner_user_id: string; event_at: number },
    tx: { prepare: (sql: string) => {
      run: (...args: unknown[]) => unknown; get: (...args: unknown[]) => unknown; all: (...args: unknown[]) => unknown[];
    } },
  ): void;
};

const DAY_MS = 86_400_000;

function seed(n: number, owner = 'owner-a', kind: 'outcome' = 'outcome'): number[] {
  const seqs: number[] = [];
  for (let i = 0; i < n; i++) {
    recordEvidence({
      kind,
      logicalKey: `k-${owner}-${kind}-${i}-${Math.random().toString(36).slice(2)}`,
      ownerUserId: owner,
      eventAt: 1_000 + i,
      data: { i },
    });
  }
  const rows = db.prepare(
    `SELECT seq FROM supervision_inbox WHERE owner_user_id = ? ORDER BY seq`,
  ).all(owner) as { seq: number }[];
  // Return only the ones we just added is hard; callers use maxRows against total.
  for (const r of rows) seqs.push(r.seq);
  return seqs;
}

function cursor(): number {
  const row = db.prepare(
    `SELECT last_seq FROM supervision_cursor WHERE name = ?`,
  ).get(SUPERVISION_CURSOR_NAME) as { last_seq: number } | undefined;
  return row?.last_seq ?? 0;
}

function backlog(): number {
  return (db.prepare(
    `SELECT COUNT(*) AS n FROM supervision_inbox WHERE seq > ?`,
  ).get(cursor()) as { n: number }).n;
}

function totalChanges(): number {
  return (db.prepare(`SELECT total_changes() AS n`).get() as { n: number }).n;
}

function clearInbox(): void {
  db.exec(`DELETE FROM supervision_inbox`);
  db.exec(`DELETE FROM supervision_cursor`);
  db.exec(`DELETE FROM supervision_incidents`);
  db.exec(`DELETE FROM supervision_coverage`);
  db.exec(`DELETE FROM supervision_unassigned`);
}

test('C01: N+1 rows, maxRows N → cursor on N-th seq, backlog 1', () => {
  clearInbox();
  const N = 5;
  for (let i = 0; i < N + 1; i++) {
    recordEvidence({
      kind: 'outcome', logicalKey: `c01-${i}`, ownerUserId: 'u', eventAt: i, data: {},
    });
  }
  const seqs = (db.prepare(`SELECT seq FROM supervision_inbox ORDER BY seq`).all() as { seq: number }[])
    .map((r) => r.seq);
  assert.equal(seqs.length, N + 1);
  const result = evaluateStep({ maxRows: N, budgetMs: 60_000 });
  assert.equal(cursor(), seqs[N - 1]);
  assert.equal(result.backlog, 1);
  assert.equal(backlog(), 1);
  assert.equal(result.more, true);
  assert.equal(result.processed, N);
});

test('C02: budget expires after 2 of N rows; next step continues', () => {
  clearInbox();
  const N = 6;
  for (let i = 0; i < N; i++) {
    recordEvidence({
      kind: 'wake', logicalKey: `c02-${i}`, ownerUserId: 'u', eventAt: i, data: {},
    });
  }
  const seqs = (db.prepare(`SELECT seq FROM supervision_inbox ORDER BY seq`).all() as { seq: number }[])
    .map((r) => r.seq);
  let calls = 0;
  const clock = () => {
    // call 1: deadline = 0 + 10; row 0 always runs; call 2 before row 1 (ok);
    // call 3 before row 2 expires the budget.
    calls += 1;
    if (calls === 1) return 0;
    if (calls === 2) return 1;
    return 100;
  };
  const first = evaluateStep({ maxRows: N, budgetMs: 10, clock });
  assert.equal(first.processed, 2);
  assert.equal(cursor(), seqs[1]);
  const second = evaluateStep({ maxRows: N, budgetMs: 60_000 });
  assert.equal(second.processed, N - 2);
  assert.equal(cursor(), seqs[N - 1]);
  assert.equal(backlog(), 0);
});

test('C03: detector writes then throws → incident and cursor rolled back; next step retries', () => {
  clearInbox();
  for (let i = 0; i < 3; i++) {
    recordEvidence({
      kind: 'refusal', logicalKey: `c03-${i}`, ownerUserId: 'u', eventAt: i, data: {},
    });
  }
  const seqs = (db.prepare(`SELECT seq FROM supervision_inbox ORDER BY seq`).all() as { seq: number }[])
    .map((r) => r.seq);
  let throws = true;
  const detector: Detector = {
    apply(row, tx) {
      const group = `g-${row.seq}`;
      const id = makeIncidentId('S3', row.owner_user_id, group, row.seq);
      tx.prepare(
        `INSERT INTO supervision_incidents
           (id, signal, owner_user_id, group_key, state, started_at, updated_at)
         VALUES (?, 'S3', ?, ?, 'active', ?, ?)`,
      ).run(id, row.owner_user_id, group, row.event_at, row.event_at);
      if (throws) throw new Error('detector boom');
    },
  };
  assert.throws(() => evaluateStep({ maxRows: 10, budgetMs: 60_000, detector }));
  assert.equal(cursor(), 0);
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS n FROM supervision_incidents`).get() as { n: number }).n,
    0,
  );
  throws = false;
  const ok = evaluateStep({ maxRows: 10, budgetMs: 60_000, detector });
  assert.equal(ok.processed, 3);
  assert.equal(cursor(), seqs[2]);
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS n FROM supervision_incidents`).get() as { n: number }).n,
    3,
  );
});

test('C04: commit then restart (second connection) — no double process, incident once', () => {
  clearInbox();
  for (let i = 0; i < 4; i++) {
    recordEvidence({
      kind: 'exposure', logicalKey: `c04-${i}`, ownerUserId: 'u', eventAt: i, data: {},
    });
  }
  const detector: Detector = {
    apply(row, tx) {
      const group = `g-${row.seq}`;
      const id = makeIncidentId('S5', row.owner_user_id, group, row.seq);
      tx.prepare(
        `INSERT INTO supervision_incidents
           (id, signal, owner_user_id, group_key, state, started_at, updated_at)
         VALUES (?, 'S5', ?, ?, 'active', ?, ?)`,
      ).run(id, row.owner_user_id, group, row.event_at, row.event_at);
    },
  };
  evaluateStep({ maxRows: 2, budgetMs: 60_000, detector });
  const mid = cursor();
  assert.ok(mid > 0);

  const db2 = new Database(join(home, 'timon.db'));
  db2.pragma('busy_timeout = 5000');
  const incidents = db2.prepare(`SELECT COUNT(*) AS n FROM supervision_incidents`).get() as { n: number };
  assert.equal(incidents.n, 2);
  const cur2 = db2.prepare(`SELECT last_seq FROM supervision_cursor WHERE name = ?`)
    .get(SUPERVISION_CURSOR_NAME) as { last_seq: number };
  assert.equal(cur2.last_seq, mid);

  // Fresh evaluator path on the second connection continues without redoing.
  const cont = evaluateStepWith(db2, { maxRows: 10, budgetMs: 60_000, detector });
  assert.equal(cont.processed, 2);
  assert.equal(
    (db2.prepare(`SELECT COUNT(*) AS n FROM supervision_incidents`).get() as { n: number }).n,
    4,
  );
  // Re-run: zero more.
  const again = evaluateStepWith(db2, { maxRows: 10, budgetMs: 60_000, detector });
  assert.equal(again.processed, 0);
  assert.equal(
    (db2.prepare(`SELECT COUNT(*) AS n FROM supervision_incidents`).get() as { n: number }).n,
    4,
  );
  db2.close();
});

test('C05: two connections evaluating in turn — no double, none lost', async () => {
  clearInbox();
  db.exec(`CREATE TABLE IF NOT EXISTS test_c05_seen (seq INTEGER NOT NULL)`);
  db.exec(`DELETE FROM test_c05_seen`);
  const N = 40;
  for (let i = 0; i < N; i++) {
    recordEvidence({
      kind: 'outcome', logicalKey: `c05-${i}`, ownerUserId: 'u', eventAt: i, data: {},
    });
  }
  const dbPath = join(home, 'timon.db');
  const open = () => {
    const c = new Database(dbPath);
    c.pragma('busy_timeout = 200');
    return c;
  };
  const a = open();
  const b = open();
  // A plain INSERT (no OR IGNORE): a row processed twice shows up twice.
  const detector: Detector = {
    apply(row, tx) {
      tx.prepare(`INSERT INTO test_c05_seen (seq) VALUES (?)`).run(row.seq);
    },
  };
  const drain = async (conn: import('better-sqlite3').Database) => {
    let guard = 0;
    for (;;) {
      const r = evaluateStepWith(conn, { maxRows: 3, budgetMs: 60_000, detector });
      if (++guard > 200) throw new Error('C05 endless loop');
      if (!r.more && r.processed === 0) break;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };
  await Promise.all([drain(a), drain(b)]);
  const seen = db.prepare(
    `SELECT COUNT(*) AS n, COUNT(DISTINCT seq) AS d FROM test_c05_seen`,
  ).get() as { n: number; d: number };
  assert.deepEqual(seen, { n: N, d: N });
  assert.equal(backlog(), 0);
  a.close();
  b.close();
});

test('C05: two processes evaluating at the same time — no double, none lost', async () => {
  clearInbox();
  db.exec(`CREATE TABLE IF NOT EXISTS test_c05_seen (seq INTEGER NOT NULL)`);
  db.exec(`DELETE FROM test_c05_seen`);
  const N = 300;
  for (let i = 0; i < N; i++) {
    recordEvidence({
      kind: 'outcome', logicalKey: `c05p-${i}`, ownerUserId: 'u', eventAt: i, data: {},
    });
  }
  db.exec(`CREATE TABLE IF NOT EXISTS test_c05_ready (pid INTEGER NOT NULL)`);
  db.exec(`DELETE FROM test_c05_ready`);
  const evaluatorUrl = new URL('./evaluator.ts', import.meta.url).href;
  const dbUrl = new URL('../db.ts', import.meta.url).href;
  const runner = join(home, 'c05-runner.mts');
  writeFileSync(runner, `
const { evaluateStep } = await import(${JSON.stringify(evaluatorUrl)});
const { db } = await import(${JSON.stringify(dbUrl)});
// Barrier: both processes register, then wait for each other before evaluating.
db.prepare('INSERT INTO test_c05_ready (pid) VALUES (?)').run(process.pid);
for (let i = 0; db.prepare('SELECT COUNT(*) AS n FROM test_c05_ready').get().n < 2; i++) {
  if (i > 20000) throw new Error('barrier timeout');
  await new Promise((r) => setTimeout(r, 1));
}
let mine = 0;
const detector = { apply(row, tx) { tx.prepare('INSERT INTO test_c05_seen (seq) VALUES (?)').run(row.seq); mine += 1; } };
let guard = 0;
for (;;) {
  const r = evaluateStep({ maxRows: 2, budgetMs: 60000, detector });
  if (++guard > 20000) throw new Error('endless loop');
  if (!r.more && r.processed === 0) break;
  // Yield after every step, like the real scheduler does between ticks: without
  // it one process re-takes the lock in a tight loop and the other never gets a
  // turn (seen: work split 300/0), which proves nothing about concurrency.
  await new Promise((res) => setTimeout(res, r.busy ? 2 : 0));
}
process.stdout.write(String(mine));
`);
  const run = () => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', runner], {
      env: { ...process.env, TIMON_HOME: home },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { err += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}: ${err.slice(-800)}`))));
  });
  const outs = (await Promise.all([run(), run()])).map(Number);
  // The invariant is exactly-once, whatever the split: scheduling may let one process
  // drain everything. The busy path and its retry are proven by the held-lock tests.
  if (!outs.every((n) => n > 0)) console.log(`[c05] work split ${outs.join('/')}`);
  assert.equal(outs[0]! + outs[1]!, N);
  const seen = db.prepare(
    `SELECT COUNT(*) AS n, COUNT(DISTINCT seq) AS d FROM test_c05_seen`,
  ).get() as { n: number; d: number };
  assert.deepEqual(seen, { n: N, d: N });
  assert.equal(backlog(), 0);
});

test('incident ids of different (owner, group) pairs never collide', () => {
  assert.notEqual(makeIncidentId('S3', 'a|b', 'c', 1), makeIncidentId('S3', 'a', 'b|c', 1));
  assert.equal(makeIncidentId('S3', 'a', 'b', 1), makeIncidentId('S3', 'a', 'b', 1));
});

test('idle step takes no write lock: another writer holding the lock does not block it', () => {
  clearInbox();
  const other = new Database(join(home, 'timon.db'));
  const before = db.pragma('busy_timeout', { simple: true }) as number;
  db.pragma('busy_timeout = 50');
  try {
    other.exec('BEGIN IMMEDIATE');
    const t0 = performance.now();
    const r = evaluateStep({ maxRows: 10, budgetMs: 60_000 });
    const ms = performance.now() - t0;
    assert.deepEqual(r, { more: false, backlog: 0, processed: 0 });
    assert.ok(ms < 40, `idle step waited ${ms.toFixed(1)} ms for the write lock`);
  } finally {
    other.exec('ROLLBACK');
    other.close();
    db.pragma(`busy_timeout = ${before}`);
  }
});

test('C06 (evaluator): duplicate evidence is seen once by the detector', () => {
  clearInbox();
  recordEvidence({ kind: 'usage', logicalKey: 'dup-ev', ownerUserId: 'u', eventAt: 1, data: {} });
  recordEvidence({ kind: 'usage', logicalKey: 'dup-ev', ownerUserId: 'u', eventAt: 2, data: {} });
  let seen = 0;
  const detector: Detector = { apply() { seen += 1; } };
  evaluateStep({ maxRows: 10, budgetMs: 60_000, detector });
  assert.equal(seen, 1);
});

test('C07: empty inbox — repeated steps and ticks make zero writes; ticks do not overlap', async () => {
  clearInbox();
  const before = totalChanges();
  for (let i = 0; i < 5; i++) {
    const r = evaluateStep({ maxRows: 10, budgetMs: 60_000 });
    assert.equal(r.processed, 0);
    assert.equal(r.more, false);
    assert.equal(r.backlog, 0);
  }
  assert.equal(totalChanges(), before, 'idle evaluateStep must not write');
  assert.equal(cursor(), 0);

  let concurrent = 0;
  let maxConcurrent = 0;
  let ticks = 0;
  // Drive the scheduler with a slow evaluate that holds the tick flag.
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const stop = startSupervision('observe', {
    intervalMs: 5,
    evaluate: async () => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      ticks += 1;
      if (ticks === 1) await gate;
      concurrent -= 1;
      return { more: false, backlog: 0, processed: 0 };
    },
    setTimeoutFn: ((fn: () => void, ms: number) => setTimeout(fn, ms)) as typeof setTimeout,
    clearTimeoutFn: ((t) => clearTimeout(t)) as typeof clearTimeout,
  });
  // Wait until first tick is inside the gate.
  for (let i = 0; i < 100 && ticks < 1; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(ticks, 1);
  // While first tick is held, enough time passes that a naive scheduler would overlap.
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(ticks, 1, 'second tick must wait for the first to finish');
  release();
  for (let i = 0; i < 100 && ticks < 2; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(ticks >= 2);
  assert.equal(maxConcurrent, 1);
  stop();
});

test('C07: the default scheduled path on an empty inbox writes nothing', async () => {
  clearInbox();
  // startSupervision writes a one-time observation start marker; idle ticks must not.
  let ticks = 0;
  const stop = startSupervision('observe', {
    intervalMs: 2,
    setTimeoutFn: ((fn: () => void, ms: number) => setTimeout(() => { ticks += 1; fn(); }, ms)) as typeof setTimeout,
  });
  const afterStart = totalChanges();
  for (let i = 0; i < 200 && ticks < 5; i++) await new Promise((r) => setTimeout(r, 5));
  stop();
  assert.ok(ticks >= 5, `only ${ticks} ticks ran`);
  assert.equal(totalChanges(), afterStart, 'an idle scheduled tick must not write');
  assert.equal(cursor(), 0);
});

test('an async detector is refused: nothing commits and the row is not skipped', () => {
  clearInbox();
  recordEvidence({ kind: 'outcome', logicalKey: 'async-1', ownerUserId: 'u', eventAt: 1, data: {} });
  const detector = { apply: async () => { /* would run after the commit */ } };
  assert.throws(
    () => evaluateStep({ maxRows: 10, budgetMs: 60_000, detector: detector as never }),
    /synchronous/,
  );
  assert.equal(cursor(), 0);
  assert.equal(backlog(), 1);
});

test('an async detector cannot write after the rollback and its rejection is not unhandled', async () => {
  clearInbox();
  db.exec('CREATE TABLE IF NOT EXISTS test_late_write (n INTEGER)');
  db.exec('DELETE FROM test_late_write');
  recordEvidence({ kind: 'outcome', logicalKey: 'async-late', ownerUserId: 'u', eventAt: 1, data: {} });
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on('unhandledRejection', onUnhandled);
  let lateError: unknown = null;
  let kept: { run(...a: unknown[]): unknown } | null = null;
  try {
    const writer = {
      apply: async (_row: unknown, tx: DetectorTx) => {
        kept = tx.prepare('INSERT INTO test_late_write (n) VALUES (?)') as never;
        await new Promise((r) => setTimeout(r, 5));
        try { tx.prepare('INSERT INTO test_late_write (n) VALUES (1)').run(); } catch (e) { lateError = e; }
      },
    };
    assert.throws(() => evaluateStep({ maxRows: 10, budgetMs: 60_000, detector: writer as never }), /synchronous/);
    const rejecting = { apply: async () => { await null; throw new Error('detector boom'); } };
    assert.throws(() => evaluateStep({ maxRows: 10, budgetMs: 60_000, detector: rejecting as never }), /synchronous/);
    await new Promise((r) => setTimeout(r, 30));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.match(String(lateError), /after it ended/);
  assert.throws(() => kept!.run(2), /after it ended/);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM test_late_write').get() as { n: number }).n, 0);
  assert.deepEqual(unhandled, []);
  assert.equal(cursor(), 0);
});

test('the detector handle exposes no native statement, database, exec, bind or iterator', async () => {
  clearInbox();
  db.exec('CREATE TABLE IF NOT EXISTS test_late_write (n INTEGER)');
  db.exec('DELETE FROM test_late_write');
  recordEvidence({ kind: 'outcome', logicalKey: 'leak-1', ownerUserId: 'u', eventAt: 1, data: {} });
  let handle: Record<string, unknown> = {};
  let stmt: Record<string, unknown> = {};
  const r = evaluateStep({
    maxRows: 10, budgetMs: 60_000,
    detector: { apply(_row, tx) {
      handle = tx as never;
      stmt = tx.prepare('INSERT INTO test_late_write (n) VALUES (?)') as never;
    } },
  });
  assert.equal(r.processed, 1);
  for (const k of ['exec', 'transaction', 'pragma', 'close']) assert.equal(handle[k], undefined, k);
  for (const k of ['bind', 'database', 'iterate', 'pluck', 'raw', 'expand']) assert.equal(stmt[k], undefined, k);
  assert.deepEqual(Object.keys(stmt).sort(), ['all', 'get', 'run']);
  assert.ok(Object.isFrozen(handle) && Object.isFrozen(stmt));
  await new Promise((res) => setTimeout(res, 5));
  for (const call of ['run', 'get', 'all'] as const) {
    assert.throws(() => (stmt[call] as (...a: unknown[]) => unknown)(9), /after it ended/, call);
  }
  assert.throws(() => (handle.prepare as (sql: string) => unknown)('SELECT 1'), /after it ended/);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM test_late_write').get() as { n: number }).n, 0);
});

test('a detector cannot run transaction control or other non-data SQL', () => {
  db.exec('CREATE TABLE IF NOT EXISTS test_late_write (n INTEGER)');
  for (const sql of ['COMMIT', ' /* x */ commit', '-- c\nEND', 'ROLLBACK', 'SAVEPOINT s1', 'RELEASE s1',
    'BEGIN', 'PRAGMA busy_timeout = 1', `ATTACH DATABASE ':memory:' AS x`, 'DETACH x', 'VACUUM']) {
    clearInbox();
    db.exec('DELETE FROM test_late_write');
    recordEvidence({ kind: 'outcome', logicalKey: `ctl-${sql}`, ownerUserId: 'u', eventAt: 1, data: {} });
    const detector: Detector = { apply(_row, tx) {
      tx.prepare('INSERT INTO test_late_write (n) VALUES (?)').run(1);
      tx.prepare(sql).run();
    } };
    assert.throws(() => evaluateStep({ maxRows: 10, budgetMs: 60_000, detector }), /may only run/, sql);
    assert.equal(db.inTransaction, false, sql);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM test_late_write').get() as { n: number }).n, 0, sql);
    assert.equal(cursor(), 0, sql);
  }
  // Data statements, with leading comments too, still work.
  clearInbox();
  recordEvidence({ kind: 'outcome', logicalKey: 'ctl-ok', ownerUserId: 'u', eventAt: 1, data: {} });
  const ok = evaluateStep({ maxRows: 10, budgetMs: 60_000, detector: { apply(_row, tx) {
    tx.prepare('/* c */ WITH v(n) AS (SELECT 2) INSERT INTO test_late_write (n) SELECT n FROM v').run();
    tx.prepare('  select 1').get();
  } } });
  assert.equal(ok.processed, 1);
});

test('a conflict that rolls back the transaction stops every later detector write', () => {
  clearInbox();
  db.exec('CREATE TABLE IF NOT EXISTS test_uniq (k TEXT PRIMARY KEY)');
  db.exec('DELETE FROM test_uniq');
  db.exec(`INSERT INTO test_uniq (k) VALUES ('taken')`);
  db.exec('CREATE TABLE IF NOT EXISTS test_late_write (n INTEGER)');
  db.exec('DELETE FROM test_late_write');
  recordEvidence({ kind: 'outcome', logicalKey: 'or-rollback', ownerUserId: 'u', eventAt: 1, data: {} });
  let lateError: unknown = null;
  const detector: Detector = { apply(_row, tx) {
    try { tx.prepare(`INSERT OR ROLLBACK INTO test_uniq (k) VALUES ('taken')`).run(); } catch { /* swallowed */ }
    try { tx.prepare('INSERT INTO test_late_write (n) VALUES (1)').run(); } catch (e) { lateError = e; }
  } };
  assert.throws(() => evaluateStep({ maxRows: 10, budgetMs: 60_000, detector }), /ended the transaction/);
  assert.match(String(lateError), /after it ended/);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM test_late_write').get() as { n: number }).n, 0);
  assert.equal(cursor(), 0);
});

test('an async detector that ends the transaction before its first await: rejection is handled', async () => {
  clearInbox();
  db.exec('CREATE TABLE IF NOT EXISTS test_uniq (k TEXT PRIMARY KEY)');
  db.exec(`INSERT OR IGNORE INTO test_uniq (k) VALUES ('taken')`);
  recordEvidence({ kind: 'outcome', logicalKey: 'async-rollback', ownerUserId: 'u', eventAt: 1, data: {} });
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const detector = { apply: async (_row: unknown, tx: DetectorTx) => {
      tx.prepare(`INSERT OR ROLLBACK INTO test_uniq (k) VALUES ('taken')`).run();
    } };
    assert.throws(() => evaluateStep({ maxRows: 10, budgetMs: 60_000, detector: detector as never }), /synchronous/);
    await new Promise((r) => setTimeout(r, 30));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, []);
  assert.equal(cursor(), 0);
});

test('evaluate refuses to run inside a caller transaction', () => {
  clearInbox();
  recordEvidence({ kind: 'outcome', logicalKey: 'nested-1', ownerUserId: 'u', eventAt: 1, data: {} });
  assert.throws(() => db.transaction(() => evaluateStep({ maxRows: 10, budgetMs: 60_000 }))(), /inside another transaction/);
  assert.equal(cursor(), 0);
  assert.equal(backlog(), 1);
  assert.equal(evaluateStep({ maxRows: 10, budgetMs: 60_000 }).processed, 1);
});

test('a sync detector keeping a statement cannot use it after the commit', () => {
  clearInbox();
  db.exec('CREATE TABLE IF NOT EXISTS test_late_write (n INTEGER)');
  recordEvidence({ kind: 'outcome', logicalKey: 'keep-1', ownerUserId: 'u', eventAt: 1, data: {} });
  let kept: { run(...a: unknown[]): unknown } | null = null;
  const r = evaluateStep({
    maxRows: 10, budgetMs: 60_000,
    detector: { apply(_row, tx) {
      const st = tx.prepare('INSERT INTO test_late_write (n) VALUES (?)');
      kept = st;
      st.run(7);
    } },
  });
  assert.equal(r.processed, 1);
  assert.throws(() => kept!.run(8), /after it ended/);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM test_late_write WHERE n = 8').get() as { n: number }).n, 0);
});

test('rollback journal: an exclusive lock makes even the idle probe give up fast', () => {
  const file = join(home, 'rollback.db');
  const conn = new Database(file);
  conn.pragma('journal_mode = DELETE');
  for (const r of db.prepare(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name IN ('supervision_inbox', 'supervision_cursor')`,
  ).all() as { sql: string }[]) conn.exec(r.sql);
  conn.prepare(
    `INSERT INTO supervision_inbox (kind, logical_key, owner_user_id, event_at, arrived_at, data)
     VALUES ('outcome', 'rj-1', 'u', 1, 1, '{}')`,
  ).run();
  conn.pragma('busy_timeout = 5000');
  const other = new Database(file);
  try {
    other.exec('BEGIN EXCLUSIVE');
    other.prepare('DELETE FROM supervision_cursor').run();
    const t0 = performance.now();
    const r = evaluateStepWith(conn, { maxRows: 10, budgetMs: 60_000 });
    const ms = performance.now() - t0;
    assert.ok(ms < 1000, `step waited ${ms.toFixed(0)} ms`);
    assert.equal(r.busy, true);
    assert.equal(r.processed, 0);
    assert.equal(conn.pragma('busy_timeout', { simple: true }), 5000, 'busy timeout restored');
  } finally {
    other.exec('ROLLBACK');
    other.close();
  }
  // A fresh connection that has not read the schema yet: preparing must not wait either.
  const other2 = new Database(file);
  const fresh = new Database(file);
  fresh.pragma('busy_timeout = 5000');
  try {
    other2.exec('BEGIN EXCLUSIVE');
    other2.prepare('DELETE FROM supervision_cursor').run();
    const t1 = performance.now();
    const r2 = evaluateStepWith(fresh, { maxRows: 10, budgetMs: 60_000 });
    const ms2 = performance.now() - t1;
    assert.ok(ms2 < 1000, `fresh connection waited ${ms2.toFixed(0)} ms`);
    assert.equal(r2.busy, true);
    assert.equal(r2.processed, 0);
    assert.equal(fresh.pragma('busy_timeout', { simple: true }), 5000, 'busy timeout restored');
  } finally {
    other2.exec('ROLLBACK');
    other2.close();
    fresh.close();
  }
  const done = evaluateStepWith(conn, { maxRows: 10, budgetMs: 60_000 });
  assert.equal(done.processed, 1);
  assert.equal(done.more, done.backlog > 0);
  conn.close();
});

test('scheduler: a busy step is retried after the short busy delay, not the full interval', async () => {
  const delays: number[] = [];
  const pending: (() => void)[] = [];
  const results = [{ more: true, backlog: 1, processed: 0, busy: true }, { more: false, backlog: 0, processed: 1 }];
  let calls = 0;
  const stop = startSupervision('observe', {
    intervalMs: 60_000,
    evaluate: () => results[Math.min(calls++, results.length - 1)]!,
    setTimeoutFn: ((fn: () => void, ms: number) => { delays.push(ms); pending.push(fn); return 0 as never; }) as never,
    clearTimeoutFn: (() => {}) as never,
  });
  try {
    pending.shift()!();
    await new Promise((r) => setTimeout(r, 0));
    pending.shift()!();
    await new Promise((r) => setTimeout(r, 0));
  } finally {
    stop();
  }
  assert.equal(calls, 2);
  assert.deepEqual(delays, [60_000, 1_000, 60_000]);
});

test('a writer holding the lock does not freeze the event loop: the step gives up fast and retries later', () => {
  clearInbox();
  recordEvidence({ kind: 'outcome', logicalKey: 'busy-1', ownerUserId: 'u', eventAt: 1, data: {} });
  const other = new Database(join(home, 'timon.db'));
  const before = db.pragma('busy_timeout', { simple: true }) as number;
  try {
    other.exec('BEGIN IMMEDIATE');
    const t0 = performance.now();
    const r = evaluateStep({ maxRows: 10, budgetMs: 15 });
    const ms = performance.now() - t0;
    assert.ok(ms < 500, `step blocked the loop for ${ms.toFixed(0)} ms`);
    assert.equal(r.processed, 0);
    assert.equal(r.busy, true);
    assert.equal(r.more, true);
    assert.equal(db.pragma('busy_timeout', { simple: true }), before, 'busy timeout restored');
  } finally {
    other.exec('ROLLBACK');
    other.close();
  }
  assert.equal(evaluateStep({ maxRows: 10, budgetMs: 60_000 }).processed, 1);
});

test('C08: prune deletes only old rows at or below the cursor; rows above keep their seq', () => {
  clearInbox();
  const now = Date.now();
  const old = now - (SUPERVISION_EVIDENCE_DAYS + 2) * DAY_MS;
  const insert = db.prepare(
    `INSERT INTO supervision_inbox (kind, logical_key, owner_user_id, event_at, arrived_at, data)
     VALUES ('outcome', ?, 'u', ?, ?, '{}')`,
  );
  for (let i = 0; i < 4; i++) insert.run(`old-${i}`, old, old);
  // Processed but recent: the age rule, not the cursor alone, keeps it.
  insert.run('recent-processed', now, now);
  for (let i = 0; i < 3; i++) insert.run(`new-${i}`, now, now);
  // Expired but NOT processed yet: must survive the prune and reach the detector.
  insert.run('old-unprocessed', old, old);
  const seqs = (db.prepare(`SELECT seq FROM supervision_inbox ORDER BY seq`).all() as { seq: number }[])
    .map((r) => r.seq);
  // Process first 5 (the old ones).
  evaluateStep({ maxRows: 5, budgetMs: 60_000 });
  assert.equal(cursor(), seqs[4]);
  const aboveBefore = db.prepare(
    `SELECT seq FROM supervision_inbox WHERE seq > ? ORDER BY seq`,
  ).all(cursor()) as { seq: number }[];
  assert.equal(aboveBefore.length, 4);

  pruneSupervision(now);

  const left = db.prepare(`SELECT seq, logical_key FROM supervision_inbox ORDER BY seq`)
    .all() as { seq: number; logical_key: string }[];
  assert.deepEqual(left.map((r) => r.logical_key), ['recent-processed', 'new-0', 'new-1', 'new-2', 'old-unprocessed']);
  assert.equal(left[0]!.seq, seqs[4]);
  // seq values above the cursor are unchanged.
  assert.deepEqual(left.slice(1).map((r) => r.seq), aboveBefore.map((r) => r.seq));
  // Cursor unchanged; those rows are still processable, the expired one included.
  const keys: string[] = [];
  const cont = evaluateStep({
    maxRows: 10, budgetMs: 60_000,
    detector: { apply(row) { keys.push((row as { logical_key: string }).logical_key); } },
  });
  assert.equal(cont.processed, 4);
  assert.deepEqual(keys, ['new-0', 'new-1', 'new-2', 'old-unprocessed']);
  assert.equal(backlog(), 0);

  // Resolved incidents older than retention go; active stay.
  const oldInc = now - (SUPERVISION_INCIDENT_DAYS + 1) * DAY_MS;
  db.prepare(
    `INSERT INTO supervision_incidents
       (id, signal, owner_user_id, group_key, state, started_at, updated_at, resolved_reason)
     VALUES ('old-res', 'S3', 'u', 'g', 'resolved', ?, ?, 'done')`,
  ).run(oldInc, oldInc);
  db.prepare(
    `INSERT INTO supervision_incidents
       (id, signal, owner_user_id, group_key, state, started_at, updated_at)
     VALUES ('old-act', 'S3', 'u', 'g2', 'active', ?, ?)`,
  ).run(oldInc, oldInc);
  pruneSupervision(now);
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS n FROM supervision_incidents WHERE id = 'old-res'`).get() as { n: number }).n,
    0,
  );
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS n FROM supervision_incidents WHERE id = 'old-act'`).get() as { n: number }).n,
    1,
  );
});

test('Partial unique index: one open incident per (signal, owner, group); resolved frees the slot', () => {
  clearInbox();
  const ins = db.prepare(
    `INSERT INTO supervision_incidents
       (id, signal, owner_user_id, group_key, state, started_at, updated_at)
     VALUES (?, 'S2', 'u', 'agent-a', ?, 1, 1)`,
  );
  ins.run('ep-1', 'active');
  assert.throws(() => ins.run('ep-2', 'quiet'));
  db.prepare(`UPDATE supervision_incidents SET state = 'resolved', resolved_reason = 'x' WHERE id = 'ep-1'`).run();
  assert.doesNotThrow(() => ins.run('ep-3', 'active'));
});

test('off mode: startSupervision schedules no timer and runs no statement', () => {
  clearInbox();
  let scheduled = 0;
  let evaluated = 0;
  const before = totalChanges();
  const stop = startSupervision('off', {
    setTimeoutFn: ((fn: () => void, _ms: number) => {
      scheduled += 1;
      fn();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
    evaluate: () => {
      evaluated += 1;
      return { more: false, backlog: 0, processed: 0 };
    },
  });
  assert.equal(scheduled, 0);
  assert.equal(evaluated, 0);
  assert.equal(totalChanges(), before);
  stop();
});

test('unknown TIMON_SUPERVISION value is off with one warning', () => {
  let warned = 0;
  const orig = console.warn;
  console.warn = (...args: unknown[]) => {
    if (String(args[0] ?? '').includes('TIMON_SUPERVISION')) warned += 1;
  };
  try {
    const stop = startSupervision('act');
    stop();
    assert.equal(warned, 1);
  } finally {
    console.warn = orig;
  }
});

test('coverage covered_until never moves backwards', () => {
  clearInbox();
  db.prepare(
    `INSERT INTO supervision_coverage (signal, owner_user_id, covered_until) VALUES ('S4', 'u', 100)`,
  ).run();
  db.prepare(
    `INSERT INTO supervision_coverage (signal, owner_user_id, covered_until) VALUES ('S4', 'u', 50)
     ON CONFLICT(signal, owner_user_id) DO UPDATE SET
       covered_until = MAX(supervision_coverage.covered_until, excluded.covered_until)`,
  ).run();
  const row = db.prepare(
    `SELECT covered_until FROM supervision_coverage WHERE signal = 'S4' AND owner_user_id = 'u'`,
  ).get() as { covered_until: number };
  assert.equal(row.covered_until, 100);
});

test('static boundary: supervision modules import none of the forbidden writers', () => {
  const dir = dirname(fileURLToPath(import.meta.url));
  const forbidden = [
    '../agent.js',
    '../dispatcher.js',
    '../wake.js',
    '../merge-gate.js',
    '../notifications.js',
    '../mission-delegation.js',
    '../mission-compact.js',
    '../triggers/events.js',
    '../memory-rule-add.js',
    '../memory-promote.js',
    '../memory-capture.js',
    '../users/identity.js',
    '../users/accounts.js',
    '../users/permissions.js',
    '../daemon-message.js',
    '../api-tokens.js',
    '../workflows/engine.js',
    '../plugins-bundled/http/auth.js',
  ];
  // Any quoted mention counts: static `from`, `import()`, `require()`, re-export.
  const mentions = (src: string, mod: string) =>
    [`'${mod}'`, `"${mod}"`, `\`${mod}\``].some((q) => src.includes(q));
  assert.ok(mentions(`const n = await import('../notifications.js');`, '../notifications.js'));
  assert.ok(mentions(`export { x } from "../agent.js";`, '../agent.js'));
  const files: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) files.push(full);
    }
  };
  walk(dir);
  const hits: string[] = [];
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    for (const mod of forbidden) {
      if (mentions(src, mod)) {
        hits.push(`${relative(process.cwd(), file)} imports ${mod}`);
      }
    }
  }
  assert.deepEqual(hits, []);
});

// Silence unused helper kept for local experiments.
void seed;
