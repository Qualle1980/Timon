/**
 * P04 — persistent idempotency (reserved | done | ambiguous) and routine ticks
 * that write next_run_at with their task in one transaction.
 *
 * At least one case drives two real Node processes on the same database and
 * kills one for real: an in-process stub is not enough for the dead-boot path.
 */
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-idempotency-'));
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { db, dbApi } = await import('./db.js');
const {
  IDEMPOTENCY_DONE_RETENTION_MS,
  IDEMPOTENCY_RESOLVE_PATH,
  completeIdempotent,
  ensureIdempotencySchema,
  markIdempotentAmbiguous,
  pruneDoneIdempotency,
  processBootId,
  releaseIdempotent,
  reserveIdempotent,
  resolveIdempotent,
  setProcessBootIdForTests,
  spawnRequestFingerprint,
} = await import('./idempotency.js');
const { tickRoutines, createRoutine } = await import('./routines.js');
const { removeHomeOnExit } = await import('../tests/helpers/test-home.js');

removeHomeOnExit(process.env.TIMON_HOME);

const SCOPE = 'spawn' as const;

function ownerKey(owner: string, key: string) {
  return { scope: SCOPE, owner, key };
}

test('migration: an old database without the table gains it additively', () => {
  db.exec(`DROP TABLE IF EXISTS idempotency`);
  const before = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='idempotency'`).get();
  assert.equal(before, undefined);
  ensureIdempotencySchema();
  const cols = (db.prepare(`PRAGMA table_info(idempotency)`).all() as { name: string }[]).map((c) => c.name);
  for (const name of ['scope', 'owner', 'key', 'fingerprint', 'state', 'mission_id', 'created_at', 'updated_at', 'boot_id']) {
    assert.ok(cols.includes(name), `missing column ${name}`);
  }
  const tableSql = (db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='idempotency'`).get() as { sql: string }).sql;
  assert.match(tableSql, /PRIMARY KEY\s*\(\s*scope\s*,\s*owner\s*,\s*key\s*\)/i, 'unique (scope, owner, key) required');
});

test('eight equal parallel reservations yield one acquired effect slot', async () => {
  const key = `parallel-${randomUUID()}`;
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'go' });
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      Promise.resolve(reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp })),
    ),
  );
  const acquired = results.filter((r) => r.kind === 'acquired');
  const blocked = results.filter((r) => r.kind === 'in_progress' || r.kind === 'replay');
  assert.equal(acquired.length, 1, `expected one acquired, got ${JSON.stringify(results)}`);
  assert.equal(acquired.length + blocked.length, 8);
  const missionId = randomUUID();
  completeIdempotent({ ...ownerKey('u1', key), missionId });
  const replay = reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp });
  assert.deepEqual(replay, { kind: 'replay', missionId });
});

test('restart on the same database returns the same mission (new boot id)', () => {
  const key = `restart-${randomUUID()}`;
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'restart' });
  const first = reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp });
  assert.equal(first.kind, 'acquired');
  const missionId = randomUUID();
  completeIdempotent({ ...ownerKey('u1', key), missionId });
  const previousBoot = processBootId();
  setProcessBootIdForTests(randomUUID());
  assert.notEqual(processBootId(), previousBoot);
  const again = reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp });
  assert.deepEqual(again, { kind: 'replay', missionId });
  setProcessBootIdForTests(previousBoot);
});

test('crash between reservation and spawn → ambiguous, no second spawn', () => {
  const key = `crash-${randomUUID()}`;
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'crash' });
  const reserved = reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp, missionId: randomUUID() });
  assert.equal(reserved.kind, 'acquired');
  // Simulate a new process: different boot id, reservation still "reserved".
  const liveBoot = processBootId();
  setProcessBootIdForTests(randomUUID());
  const retry = reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp });
  assert.equal(retry.kind, 'ambiguous');
  if (retry.kind === 'ambiguous') {
    assert.match(retry.message, /ambiguous/i);
    assert.match(retry.message, new RegExp(IDEMPOTENCY_RESOLVE_PATH.replace(/\//g, '\\/')));
  }
  const second = reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp });
  assert.equal(second.kind, 'ambiguous', 'must not acquire a second effect');
  setProcessBootIdForTests(liveBoot);
});

test('other owners are isolated', () => {
  const key = `iso-${randomUUID()}`;
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'iso' });
  assert.equal(reserveIdempotent({ ...ownerKey('alice', key), fingerprint: fp }).kind, 'acquired');
  completeIdempotent({ ...ownerKey('alice', key), missionId: randomUUID() });
  const bob = reserveIdempotent({ ...ownerKey('bob', key), fingerprint: fp });
  assert.equal(bob.kind, 'acquired', 'bob must not see alice\'s entry');
  releaseIdempotent({ ...ownerKey('bob', key) });
});

test('same key with a different fingerprint is refused', () => {
  const key = `fp-${randomUUID()}`;
  const fp1 = spawnRequestFingerprint({ agent: 'a', mission: 'one' });
  const fp2 = spawnRequestFingerprint({ agent: 'a', mission: 'two' });
  assert.notEqual(fp1, fp2);
  assert.equal(reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp1 }).kind, 'acquired');
  completeIdempotent({ ...ownerKey('u1', key), missionId: randomUUID() });
  const clash = reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp2 });
  assert.equal(clash.kind, 'fingerprint_conflict');
});

test('a pre-effect failure can release and be retried', () => {
  const key = `pre-${randomUUID()}`;
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'pre' });
  assert.equal(reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp }).kind, 'acquired');
  releaseIdempotent({ ...ownerKey('u1', key) });
  assert.equal(reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp }).kind, 'acquired');
  releaseIdempotent({ ...ownerKey('u1', key) });
});

test('an unreadable idempotency table refuses (fail closed)', () => {
  // Poison the schema: CREATE IF NOT EXISTS will not repair it, so reads/writes fail closed.
  db.exec(`DROP TABLE IF EXISTS idempotency`);
  db.exec(`CREATE TABLE idempotency (x INTEGER)`);
  const refused = reserveIdempotent({
    ...ownerKey('u1', `unreadable-${randomUUID()}`),
    fingerprint: spawnRequestFingerprint({ agent: 'a', mission: 'x' }),
  });
  assert.equal(refused.kind, 'unavailable');
  db.exec(`DROP TABLE IF EXISTS idempotency`);
  ensureIdempotencySchema();
});

test('done entries prune after the documented retention; ambiguous ones stay', () => {
  assert.ok(IDEMPOTENCY_DONE_RETENTION_MS >= 24 * 60 * 60 * 1000);
  ensureIdempotencySchema();
  const doneKey = `done-old-${randomUUID()}`;
  const ambKey = `amb-old-${randomUUID()}`;
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'ret' });
  assert.equal(reserveIdempotent({ ...ownerKey('u1', doneKey), fingerprint: fp }).kind, 'acquired');
  completeIdempotent({ ...ownerKey('u1', doneKey), missionId: randomUUID() });
  assert.equal(reserveIdempotent({ ...ownerKey('u1', ambKey), fingerprint: fp }).kind, 'acquired');
  markIdempotentAmbiguous({ ...ownerKey('u1', ambKey) });
  const old = Date.now() - IDEMPOTENCY_DONE_RETENTION_MS - 1000;
  db.prepare(`UPDATE idempotency SET created_at = ?, updated_at = ? WHERE key IN (?, ?)`).run(old, old, doneKey, ambKey);
  const removed = pruneDoneIdempotency(Date.now());
  assert.ok(removed >= 1);
  const doneGone = db.prepare(`SELECT 1 AS ok FROM idempotency WHERE scope=? AND owner=? AND key=?`)
    .get(SCOPE, 'u1', doneKey);
  const ambKept = db.prepare(`SELECT state AS state FROM idempotency WHERE scope=? AND owner=? AND key=?`)
    .get(SCOPE, 'u1', ambKey) as { state: string } | undefined;
  assert.equal(doneGone, undefined);
  assert.equal(ambKept?.state, 'ambiguous');
});

test('a person can resolve an ambiguous key so a retry may proceed', () => {
  const key = `resolve-${randomUUID()}`;
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'resolve' });
  const missionId = randomUUID();
  assert.equal(reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp, missionId }).kind, 'acquired');
  markIdempotentAmbiguous({ ...ownerKey('u1', key) });
  const resolved = resolveIdempotent({
    scope: SCOPE,
    owner: 'u1',
    key,
    action: 'confirm',
    missionId,
  });
  assert.equal(resolved.ok, true);
  assert.deepEqual(
    reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp }),
    { kind: 'replay', missionId },
  );
  const abandonKey = `abandon-${randomUUID()}`;
  assert.equal(reserveIdempotent({ ...ownerKey('u1', abandonKey), fingerprint: fp }).kind, 'acquired');
  markIdempotentAmbiguous({ ...ownerKey('u1', abandonKey) });
  assert.equal(resolveIdempotent({ scope: SCOPE, owner: 'u1', key: abandonKey, action: 'abandon' }).ok, true);
  assert.equal(reserveIdempotent({ ...ownerKey('u1', abandonKey), fingerprint: fp }).kind, 'acquired');
  releaseIdempotent({ ...ownerKey('u1', abandonKey) });
});

test('two real processes on one database: killed reservation becomes ambiguous', async () => {
  const home = process.env.TIMON_HOME!;
  const key = `realproc-${randomUUID()}`;
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'real' });
  const childBoot = randomUUID();
  const missionId = randomUUID();
  const runner = join(home, 'reserve-child.ts');
  const idempotencyHref = pathToFileURL(join(process.cwd(), 'src', 'idempotency.ts')).href;
  writeFileSync(runner, `
process.env.TIMON_HOME = ${JSON.stringify(home)};
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_PROCESS_BOOT_ID = ${JSON.stringify(childBoot)};
// Synchronous keep-alive: a void async IIFE alone can finish under tsx/CJS
// before the parent kills us, which made kill() return false on Windows.
setInterval(() => {}, 60_000);
void import(${JSON.stringify(idempotencyHref)}).then((mod) => {
  const r = mod.reserveIdempotent({
    scope: 'spawn',
    owner: 'u1',
    key: ${JSON.stringify(key)},
    fingerprint: ${JSON.stringify(fp)},
    missionId: ${JSON.stringify(missionId)},
  });
  if (r.kind !== 'acquired') {
    console.error('RESERVE_FAIL ' + JSON.stringify(r));
    process.exit(2);
  }
  console.log('READY');
});
`);
  const child = spawn(process.execPath, ['--import', 'tsx', runner], {
    cwd: process.cwd(),
    env: { ...process.env, TIMON_HOME: home, TIMON_RESOURCE_GUARD_ENABLED: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
    // Detached so Windows can signal this pid; the parent still owns the handle.
    windowsHide: true,
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (c: Buffer | string) => { out += String(c); });
  child.stderr.on('data', (c: Buffer | string) => { err += String(c); });
  const deadline = Date.now() + 20_000;
  while (!out.includes('READY') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    if (child.exitCode !== null) break;
  }
  assert.ok(out.includes('READY'), `child never reserved: out=${out} err=${err} code=${child.exitCode}`);
  assert.equal(child.exitCode, null, `child must still be alive before kill (out=${out} err=${err})`);
  assert.ok(child.pid, 'child must have a pid to kill for real');
  // SIGKILL is reliable on Unix; plain kill() maps to TerminateProcess on Windows.
  const signaled = process.platform === 'win32' ? child.kill() : child.kill('SIGKILL');
  assert.equal(signaled, true, 'kill must signal the real child process');
  const [exitCode, exitSignal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
  // Windows TerminateProcess often reports a signal and a null exit code.
  assert.ok(exitCode !== null || exitSignal !== null, 'killed child must have exited');
  assert.notEqual(processBootId(), childBoot);
  const retry = reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp });
  assert.equal(retry.kind, 'ambiguous', `expected ambiguous after kill, got ${JSON.stringify(retry)}`);
});

test('routine tick: next_run_at and task share one transaction; double tick does not double', async () => {
  mkdirSync(join(process.env.TIMON_HOME!, 'agents', 'tick-agent'), { recursive: true });
  writeFileSync(join(process.env.TIMON_HOME!, 'agents', 'tick-agent', 'config.json'), '{"name":"tick-agent"}\n');
  const due = Date.now() - 1000;
  const routine = createRoutine({
    name: 'idempotent-tick',
    agent_name: 'tick-agent',
    prompt: 'do the thing',
    cron_expr: '0 12 * * *',
    enabled: true,
    ownerUserId: 'owner-tick',
  });
  db.prepare(`UPDATE triggers SET next_run_at = ? WHERE id = ?`).run(due, routine.id);
  await tickRoutines();
  const tasks1 = dbApi.listTasksByRoutine(routine.id);
  assert.equal(tasks1.length, 1, 'first tick creates one task');
  const next1 = dbApi.getRoutine(routine.id)!.next_run_at;
  assert.ok(next1 !== null && next1! > due, 'next_run_at advanced');
  // Force due again with the SAME due stamp the first tick used — the key is routine+due.
  db.prepare(`UPDATE triggers SET next_run_at = ? WHERE id = ?`).run(due, routine.id);
  await tickRoutines();
  const tasks2 = dbApi.listTasksByRoutine(routine.id);
  assert.equal(tasks2.length, 1, 'replaying the same due must not create a second task');
});

test('routine crash mid-flight rolls back so a later tick can still run once', async () => {
  const due = Date.now() - 2000;
  const routine = createRoutine({
    name: 'crash-tick',
    agent_name: 'tick-agent',
    prompt: 'crash path',
    cron_expr: '0 13 * * *',
    enabled: true,
    ownerUserId: 'owner-crash',
  });
  db.prepare(`UPDATE triggers SET next_run_at = ? WHERE id = ?`).run(due, routine.id);
  // Inject a failure after reserve by breaking createTask once via a transaction witness:
  // open a write and force the tick's transaction to see a conflict by deleting the routine
  // mid-way is hard; instead verify the atomic helper rolls back when the inner work throws.
  const { runRoutineDueTickForTests } = await import('./routines.js');
  await assert.rejects(
    () => runRoutineDueTickForTests(routine.id, due, () => { throw new Error('boom before effect settles'); }),
    /boom before effect settles/,
  );
  assert.equal(dbApi.listTasksByRoutine(routine.id).length, 0, 'failed tick creates no task');
  assert.equal(dbApi.getRoutine(routine.id)!.next_run_at, due, 'next_run_at restored on rollback');
  await tickRoutines();
  assert.equal(dbApi.listTasksByRoutine(routine.id).length, 1);
});

test('resolve route is person-only', async () => {
  const { registerRoutes } = await import('./plugins-bundled/missions/routes.js');
  const app = express();
  app.use(express.json());
  registerRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    const anon = await fetch(`http://127.0.0.1:${port}${IDEMPOTENCY_RESOLVE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'spawn', key: 'k', action: 'abandon' }),
    });
    assert.ok(anon.status === 401 || anon.status === 403);
  } finally {
    server.close();
  }
});
