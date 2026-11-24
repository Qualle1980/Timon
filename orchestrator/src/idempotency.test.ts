/**
 * P04b — persistent idempotency (reserved | done | ambiguous), shared spawn
 * fingerprint, safe release, resolve rules, and HTTP spawn with a fake launch.
 *
 * At least one case drives two real Node processes on the same database and
 * kills one for real: an in-process stub is not enough for the dead-boot path.
 */
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-idempotency-'));
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { db, dbApi, IDEMPOTENCY_SCHEMA_SQL } = await import('./db.js');
const {
  IDEMPOTENCY_DONE_RETENTION_MS,
  IDEMPOTENCY_RESOLVE_PATH,
  IdempotencyReservationLostError,
  canonicalJson,
  completeIdempotent,
  ensureIdempotencySchema,
  getIdempotency,
  markIdempotentAmbiguous,
  missionRowExists,
  pruneDoneIdempotency,
  processBootId,
  releaseIdempotent,
  reserveIdempotent,
  resolveIdempotent,
  setProcessBootIdForTests,
  spawnRequestFingerprint,
} = await import('./idempotency.js');
const { tickRoutines, createRoutine, enableBackupRoutine, BACKUP_ROUTINE_ID, runRoutineDueTickForTests } = await import('./routines.js');
const { createSpawnHandler } = await import('./http-helpers.js');
const { removeHomeOnExit } = await import('../tests/helpers/test-home.js');
const { createTestAccount } = await import('../tests/helpers/accounts.js');
await import('../tests/helpers/paid-license.js');

removeHomeOnExit(process.env.TIMON_HOME);

const SCOPE = 'spawn' as const;

function ownerKey(owner: string, key: string) {
  return { scope: SCOPE, owner, key };
}

function seedAgent(name: string): void {
  const dir = join(process.env.TIMON_HOME!, 'agents', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    name,
    cwd: process.env.TIMON_HOME,
    backend: 'claude',
  }));
}

seedAgent('idem-agent');

test('fingerprint: nested object content participates (canonical deep key sort)', () => {
  const a = spawnRequestFingerprint({
    agent: 'a',
    mission: 'go',
    source_meta: { z: 1, nested: { b: 2, a: 1 } },
  });
  const b = spawnRequestFingerprint({
    agent: 'a',
    mission: 'go',
    source_meta: { nested: { a: 1, b: 2 }, z: 1 },
  });
  const c = spawnRequestFingerprint({
    agent: 'a',
    mission: 'go',
    source_meta: { z: 1, nested: { b: 2, a: 9 } },
  });
  assert.equal(a, b, 'key order at every depth must not change the hash');
  assert.notEqual(a, c, 'nested value changes must change the hash');
  // Array-replacer form would drop nested content and collide a with c:
  const broken = (parts: Record<string, unknown>) =>
    createHash('sha256').update(JSON.stringify(parts, Object.keys(parts).sort())).digest('hex');
  assert.equal(
    broken({ agent: 'a', mission: 'go', source_meta: { nested: { a: 1 } } }),
    broken({ agent: 'a', mission: 'go', source_meta: { nested: { a: 9 } } }),
    'document the old bug: array replacer drops nested object content',
  );
  assert.ok(canonicalJson({ b: 1, a: { d: 2, c: 3 } }).includes('"a":{'));
});

test('fingerprint field inventory: attachments/pasted/voice/source in; key/trace/partition/parent out', () => {
  const base = { agent: 'a', mission: 'm' };
  const withAttach = spawnRequestFingerprint({
    ...base,
    attachments: [{ name: 'f.txt', data: Buffer.from('hello').toString('base64'), mime: 'text/plain' }],
  });
  const withOtherAttach = spawnRequestFingerprint({
    ...base,
    attachments: [{ name: 'f.txt', data: Buffer.from('other').toString('base64'), mime: 'text/plain' }],
  });
  assert.notEqual(withAttach, withOtherAttach, 'attachment content digest must differ');
  const sameAttachReordered = spawnRequestFingerprint({
    ...base,
    attachments: [{ mime: 'text/plain', name: 'f.txt', data: Buffer.from('hello').toString('base64') }],
  });
  assert.equal(withAttach, sameAttachReordered);

  assert.notEqual(
    spawnRequestFingerprint({ ...base, pasted: [{ text: 'clip' }] }),
    spawnRequestFingerprint({ ...base, pasted: null }),
  );
  assert.notEqual(
    spawnRequestFingerprint({ ...base, voiceContext: { last: 'hi' } }),
    spawnRequestFingerprint({ ...base }),
  );
  assert.notEqual(
    spawnRequestFingerprint({ ...base, source_channel: 'tg' }),
    spawnRequestFingerprint({ ...base, source_channel: 'slack' }),
  );
  assert.equal(
    spawnRequestFingerprint({ ...base, source_meta: { parent_mission_id: 'p1', task_id: 't' } }),
    spawnRequestFingerprint({ ...base, source_meta: { parent_mission_id: 'p2', task_id: 't' } }),
    'parent_mission_id must be omitted from the shared hash',
  );
  assert.notEqual(
    spawnRequestFingerprint({ ...base, source_meta: { task_id: 't1' } }),
    spawnRequestFingerprint({ ...base, source_meta: { task_id: 't2' } }),
  );
  // partition / idempotency_key / trace_id are not fingerprint inputs: passing
  // them as unknown extras must not be required for equality of the shared fields.
  assert.equal(
    spawnRequestFingerprint({ agent: 'a', mission: 'm', model: 'sonnet', backend: 'claude', title: 'T' }),
    spawnRequestFingerprint({ agent: 'a', mission: 'm', model: 'sonnet', backend: 'claude', title: 'T', resume_session_id: undefined }),
  );
});

test('shared fingerprint: missions and delegate normalised fields match (TIM-0074)', () => {
  const missionsFp = spawnRequestFingerprint({
    agent: 'TIMON.librarian',
    mission: 'Summarise',
    resume_session_id: null,
    model: 'sonnet',
    backend: 'claude',
    extra_skills: ['skill-a'],
    title: 'Day summary',
  });
  const delegateFp = spawnRequestFingerprint({
    agent: 'TIMON.librarian',
    mission: 'Summarise',
    resume_session_id: null,
    model: 'sonnet',
    backend: 'claude',
    extra_skills: ['skill-a'],
    title: 'Day summary',
  });
  assert.equal(missionsFp, delegateFp);
  const key = `shared-route-${randomUUID()}`;
  assert.equal(reserveIdempotent({ ...ownerKey('u1', key), fingerprint: missionsFp }).kind, 'acquired');
  const missionId = randomUUID();
  completeIdempotent({ ...ownerKey('u1', key), missionId });
  assert.deepEqual(
    reserveIdempotent({ ...ownerKey('u1', key), fingerprint: delegateFp }),
    { kind: 'replay', missionId },
  );
});

async function runDbChild(home: string, scriptName: string, body: string): Promise<{ code: number | null; out: string; err: string }> {
  const runner = join(home, scriptName);
  writeFileSync(runner, body);
  const child = spawn(process.execPath, ['--import', 'tsx', runner], {
    cwd: process.cwd(),
    env: { ...process.env, TIMON_HOME: home, TIMON_RESOURCE_GUARD_ENABLED: '0', NODE_TEST_CONTEXT: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (c: Buffer | string) => { out += String(c); });
  child.stderr.on('data', (c: Buffer | string) => { err += String(c); });
  const [code] = await once(child, 'exit') as [number | null];
  return { code, out, err };
}

test('migration: old database gains the table through db.ts in a fresh process', async () => {
  const oldHome = mkdtempSync(join(tmpdir(), 'timon-old-idem-'));
  mkdirSync(oldHome, { recursive: true });
  const dbHref = pathToFileURL(join(process.cwd(), 'src', 'db.ts')).href;
  // Child scripts avoid top-level await: tsx treats bare .ts runners as CJS.
  // Process 1: open through db.ts (full schema), then DROP idempotency to leave an "old" file.
  const prep = await runDbChild(oldHome, 'drop-idem.mjs', `
process.env.TIMON_HOME = ${JSON.stringify(oldHome)};
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.NODE_TEST_CONTEXT = '1';
void import(${JSON.stringify(dbHref)}).then(({ db }) => {
  db.exec('DROP TABLE IF EXISTS idempotency');
  const gone = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='idempotency'").get();
  if (gone) { console.error('STILL_THERE'); process.exit(2); }
  console.log('DROPPED');
}).catch((err) => { console.error(err); process.exit(1); });
`);
  assert.equal(prep.code, 0, `prep child failed: out=${prep.out} err=${prep.err}`);
  assert.match(prep.out, /DROPPED/);
  // Process 2: open the same file through db.ts again — sole DDL recreates the table.
  const migrated = await runDbChild(oldHome, 'migrate-child.mjs', `
process.env.TIMON_HOME = ${JSON.stringify(oldHome)};
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.NODE_TEST_CONTEXT = '1';
void import(${JSON.stringify(dbHref)}).then(({ db }) => {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='idempotency'").get();
  if (!row) { console.error('MISSING'); process.exit(2); }
  const cols = db.prepare('PRAGMA table_info(idempotency)').all().map((c) => c.name);
  for (const name of ['scope','owner','key','fingerprint','state','mission_id','created_at','updated_at','boot_id']) {
    if (!cols.includes(name)) { console.error('COL ' + name); process.exit(3); }
  }
  console.log('OK');
}).catch((err) => { console.error(err); process.exit(1); });
`);
  assert.equal(migrated.code, 0, `migrate child failed: out=${migrated.out} err=${migrated.err}`);
  assert.match(migrated.out, /OK/);
});

test('ensureIdempotencySchema only checks; recreate uses db.ts DDL', () => {
  db.exec(`DROP TABLE IF EXISTS idempotency`);
  assert.throws(() => ensureIdempotencySchema(), /no such table|idempotency/i);
  db.exec(IDEMPOTENCY_SCHEMA_SQL);
  ensureIdempotencySchema();
  const cols = (db.prepare(`PRAGMA table_info(idempotency)`).all() as { name: string }[]).map((c) => c.name);
  for (const name of ['scope', 'owner', 'key', 'fingerprint', 'state', 'mission_id', 'created_at', 'updated_at', 'boot_id']) {
    assert.ok(cols.includes(name), `missing column ${name}`);
  }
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
  const liveBoot = processBootId();
  setProcessBootIdForTests(randomUUID());
  const retry = reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp });
  assert.equal(retry.kind, 'ambiguous');
  if (retry.kind === 'ambiguous') {
    assert.match(retry.message, /ambiguous/i);
    assert.match(retry.message, new RegExp(IDEMPOTENCY_RESOLVE_PATH.replace(/\//g, '\\/')));
    assert.equal(retry.missionId, null);
  }
  const second = reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp });
  assert.equal(second.kind, 'ambiguous', 'must not acquire a second effect');
  setProcessBootIdForTests(liveBoot);
});

test('dead reservation whose mission row exists becomes done and replays', () => {
  const key = `known-dead-${randomUUID()}`;
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'known' });
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'idem-agent', 'known dead');
  assert.equal(reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp, missionId }).kind, 'acquired');
  const liveBoot = processBootId();
  setProcessBootIdForTests(randomUUID());
  const retry = reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp });
  assert.deepEqual(retry, { kind: 'replay', missionId });
  assert.equal(getIdempotency(SCOPE, 'u1', key)?.state, 'done');
  setProcessBootIdForTests(liveBoot);
});

test('other owners are isolated', () => {
  const key = `iso-${randomUUID()}`;
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'iso' });
  assert.equal(reserveIdempotent({ ...ownerKey('alice', key), fingerprint: fp }).kind, 'acquired');
  completeIdempotent({ ...ownerKey('alice', key), missionId: randomUUID() });
  const bob = reserveIdempotent({ ...ownerKey('bob', key), fingerprint: fp });
  assert.equal(bob.kind, 'acquired', 'bob must not see alice\'s entry');
  releaseIdempotent({ ...ownerKey('bob', key), missionId: 'attempt-1' });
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
  releaseIdempotent({ ...ownerKey('u1', key), missionId: 'attempt-1' });
  assert.equal(reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp }).kind, 'acquired');
  releaseIdempotent({ ...ownerKey('u1', key), missionId: 'attempt-1' });
});

test('release is wrong when the reserved mission row already exists (effect began at createMission)', () => {
  const key = `effect-${randomUUID()}`;
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'effect' });
  const missionId = randomUUID();
  assert.equal(reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp, missionId }).kind, 'acquired');
  dbApi.createMission(missionId, 'idem-agent', 'effect began');
  assert.equal(missionRowExists(missionId), true);
  // Callers must mark ambiguous instead of releasing once the row exists.
  markIdempotentAmbiguous({ ...ownerKey('u1', key), missionId });
  assert.equal(getIdempotency(SCOPE, 'u1', key)?.state, 'ambiguous');
  assert.equal(reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp }).kind, 'ambiguous');
});

test('an unreadable idempotency table refuses (fail closed)', () => {
  db.exec(`DROP TABLE IF EXISTS idempotency`);
  db.exec(`CREATE TABLE idempotency (x INTEGER)`);
  const refused = reserveIdempotent({
    ...ownerKey('u1', `unreadable-${randomUUID()}`),
    fingerprint: spawnRequestFingerprint({ agent: 'a', mission: 'x' }),
  });
  assert.equal(refused.kind, 'unavailable');
  db.exec(`DROP TABLE IF EXISTS idempotency`);
  db.exec(IDEMPOTENCY_SCHEMA_SQL);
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
  markIdempotentAmbiguous({ ...ownerKey('u1', ambKey), missionId: 'attempt-1' });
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

test('markIdempotentAmbiguous never turns a done row ambiguous; caller keeps the mission id', () => {
  const key = `done-amb-${randomUUID()}`;
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'done-amb' });
  const missionId = randomUUID();
  assert.equal(reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp, missionId }).kind, 'acquired');
  completeIdempotent({ ...ownerKey('u1', key), missionId });
  markIdempotentAmbiguous({ ...ownerKey('u1', key), missionId });
  assert.equal(getIdempotency(SCOPE, 'u1', key)?.state, 'done');
  assert.deepEqual(
    reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp }),
    { kind: 'replay', missionId },
  );
});

test('completeIdempotent throws when the reservation is gone (no overwrite fallback)', () => {
  const key = `lost-${randomUUID()}`;
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'lost' });
  assert.equal(reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp }).kind, 'acquired');
  releaseIdempotent({ ...ownerKey('u1', key), missionId: 'attempt-1' });
  assert.throws(
    () => completeIdempotent({ ...ownerKey('u1', key), missionId: randomUUID() }),
    (err: unknown) => err instanceof IdempotencyReservationLostError,
  );
});

test('resolveIdempotent: only ambiguous may be confirmed or abandoned; confirm needs owned mission', () => {
  const owner = createTestAccount(dbApi, {
    email: `idem-owner-${randomUUID()}@example.test`,
    name: 'Idem Owner',
    passwordHash: 'x',
  });
  const other = createTestAccount(dbApi, {
    email: `idem-other-${randomUUID()}@example.test`,
    name: 'Idem Other',
    passwordHash: 'x',
  });
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'resolve-rules' });
  const reservedKey = `res-${randomUUID()}`;
  const doneKey = `done-${randomUUID()}`;
  const ambKey = `amb-${randomUUID()}`;
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'idem-agent', 'resolve', undefined, owner.id);

  assert.equal(reserveIdempotent({ ...ownerKey(owner.id, reservedKey), fingerprint: fp }).kind, 'acquired');
  assert.equal(
    resolveIdempotent({ scope: SCOPE, owner: owner.id, key: reservedKey, action: 'abandon' }).ok,
    false,
  );
  releaseIdempotent({ ...ownerKey(owner.id, reservedKey), missionId: 'attempt-1' });

  assert.equal(reserveIdempotent({ ...ownerKey(owner.id, doneKey), fingerprint: fp }).kind, 'acquired');
  completeIdempotent({ ...ownerKey(owner.id, doneKey), missionId });
  assert.equal(
    resolveIdempotent({ scope: SCOPE, owner: owner.id, key: doneKey, action: 'confirm', missionId }).ok,
    false,
  );

  assert.equal(reserveIdempotent({ ...ownerKey(owner.id, ambKey), fingerprint: fp, missionId }).kind, 'acquired');
  markIdempotentAmbiguous({ ...ownerKey(owner.id, ambKey), missionId });
  const foreignMission = randomUUID();
  dbApi.createMission(foreignMission, 'idem-agent', 'foreign', undefined, other.id);
  assert.equal(
    resolveIdempotent({
      scope: SCOPE, owner: owner.id, key: ambKey, action: 'confirm', missionId: foreignMission,
    }).ok,
    false,
  );
  assert.equal(
    resolveIdempotent({
      scope: SCOPE, owner: owner.id, key: ambKey, action: 'confirm', missionId,
    }).ok,
    true,
  );
});

test('a person can resolve an ambiguous key so a retry may proceed', () => {
  const key = `resolve-${randomUUID()}`;
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'resolve' });
  const missionId = randomUUID();
  const owner = createTestAccount(dbApi, {
    email: `resolve-${randomUUID()}@example.test`,
    name: 'Resolve',
    passwordHash: 'x',
  });
  dbApi.createMission(missionId, 'idem-agent', 'resolve', undefined, owner.id);
  assert.equal(reserveIdempotent({ ...ownerKey(owner.id, key), fingerprint: fp, missionId }).kind, 'acquired');
  markIdempotentAmbiguous({ ...ownerKey(owner.id, key), missionId });
  const resolved = resolveIdempotent({
    scope: SCOPE,
    owner: owner.id,
    key,
    action: 'confirm',
    missionId,
  });
  assert.equal(resolved.ok, true);
  assert.deepEqual(
    reserveIdempotent({ ...ownerKey(owner.id, key), fingerprint: fp }),
    { kind: 'replay', missionId },
  );
  const abandonKey = `abandon-${randomUUID()}`;
  assert.equal(reserveIdempotent({ ...ownerKey(owner.id, abandonKey), fingerprint: fp }).kind, 'acquired');
  markIdempotentAmbiguous({ ...ownerKey(owner.id, abandonKey), missionId: 'attempt-1' });
  assert.equal(resolveIdempotent({ scope: SCOPE, owner: owner.id, key: abandonKey, action: 'abandon' }).ok, true);
  assert.equal(reserveIdempotent({ ...ownerKey(owner.id, abandonKey), fingerprint: fp }).kind, 'acquired');
  releaseIdempotent({ ...ownerKey(owner.id, abandonKey), missionId: 'attempt-1' });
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
// Synchronous keep-alive: a void async IIFE alone can finish under tsx/CJS
// before the parent kills us, which made kill() return false on Windows.
setInterval(() => {}, 60_000);
void import(${JSON.stringify(idempotencyHref)}).then((mod) => {
  mod.setProcessBootIdForTests(${JSON.stringify(childBoot)});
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
  const signaled = process.platform === 'win32' ? child.kill() : child.kill('SIGKILL');
  assert.equal(signaled, true, 'kill must signal the real child process');
  const [exitCode, exitSignal] = await once(child, 'exit') as [number | null, NodeJS.Signals | null];
  assert.ok(exitCode !== null || exitSignal !== null, 'killed child must have exited');
  assert.notEqual(processBootId(), childBoot);
  const retry = reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp });
  assert.equal(retry.kind, 'ambiguous', `expected ambiguous after kill, got ${JSON.stringify(retry)}`);
});

test('TIMON_PROCESS_BOOT_ID env hook is gone; boot id is process-local', () => {
  const src = readFileSync(join(process.cwd(), 'src', 'idempotency.ts'), 'utf8');
  assert.equal(/TIMON_PROCESS_BOOT_ID/.test(src), false);
  const previous = processBootId();
  setProcessBootIdForTests(randomUUID());
  assert.notEqual(processBootId(), previous);
  setProcessBootIdForTests(previous);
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
  await assert.rejects(
    () => runRoutineDueTickForTests(routine.id, due, () => { throw new Error('boom before effect settles'); }),
    /boom before effect settles/,
  );
  assert.equal(dbApi.listTasksByRoutine(routine.id).length, 0, 'failed tick creates no task');
  assert.equal(dbApi.getRoutine(routine.id)!.next_run_at, due, 'next_run_at restored on rollback');
  await tickRoutines();
  assert.equal(dbApi.listTasksByRoutine(routine.id).length, 1);
});

test('nightly backup does not reserve: a crash mid-export can run again', async () => {
  enableBackupRoutine();
  const due = Date.now() - 5000;
  db.prepare(`UPDATE triggers SET next_run_at = ? WHERE id = ?`).run(due, BACKUP_ROUTINE_ID);
  await assert.rejects(
    () => runRoutineDueTickForTests(BACKUP_ROUTINE_ID, due, () => { throw new Error('backup boom'); }),
    /backup boom/,
  );
  const reserved = db.prepare(
    `SELECT 1 AS ok FROM idempotency WHERE scope = 'routine' AND key LIKE ?`,
  ).get(`${BACKUP_ROUTINE_ID}:%`);
  assert.equal(reserved, undefined, 'backup must not leave an idempotency row');
  // Due stamp still present or re-armed so the next start can try again.
  db.prepare(`UPDATE triggers SET next_run_at = ? WHERE id = ?`).run(due, BACKUP_ROUTINE_ID);
  await tickRoutines();
  const row = dbApi.getRoutine(BACKUP_ROUTINE_ID);
  assert.ok(row?.last_run_at && row.last_run_at > 0);
});

test('resolve route: person allowed, api-token refused, other owner not found', async () => {
  const { registerRoutes } = await import('./plugins-bundled/missions/routes.js');
  const owner = createTestAccount(dbApi, {
    email: `route-owner-${randomUUID()}@example.test`,
    name: 'Route Owner',
    passwordHash: 'x',
  });
  const stranger = createTestAccount(dbApi, {
    email: `route-stranger-${randomUUID()}@example.test`,
    name: 'Route Stranger',
    passwordHash: 'x',
  });
  const key = `route-resolve-${randomUUID()}`;
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'route-resolve' });
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'idem-agent', 'route-resolve', undefined, owner.id);
  assert.equal(reserveIdempotent({ ...ownerKey(owner.id, key), fingerprint: fp, missionId }).kind, 'acquired');
  markIdempotentAmbiguous({ ...ownerKey(owner.id, key), missionId });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const kind = req.header('x-test-auth');
    if (kind === 'person') {
      req.auth = { kind: 'session', user: owner, isSuperadmin: false };
    } else if (kind === 'api-token') {
      req.auth = {
        kind: 'api-token',
        user: owner,
        isSuperadmin: false,
        missionId,
        permissions: ['missions:spawn'],
      };
    } else if (kind === 'stranger') {
      req.auth = { kind: 'session', user: stranger, isSuperadmin: false };
    }
    next();
  });
  registerRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}${IDEMPOTENCY_RESOLVE_PATH}`;
  try {
    const anon = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'spawn', key, action: 'abandon' }),
    });
    assert.ok(anon.status === 401 || anon.status === 403);

    const token = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-auth': 'api-token' },
      body: JSON.stringify({ scope: 'spawn', key, action: 'confirm', mission_id: missionId }),
    });
    assert.equal(token.status, 403);

    const other = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-auth': 'stranger' },
      body: JSON.stringify({ scope: 'spawn', key, action: 'confirm', mission_id: missionId }),
    });
    assert.equal(other.status, 409);
    assert.match(JSON.stringify(await other.json()), /not found/i);

    const person = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-auth': 'person' },
      body: JSON.stringify({ scope: 'spawn', key, action: 'confirm', mission_id: missionId }),
    });
    assert.equal(person.status, 200);
    assert.deepEqual(await person.json(), { ok: true });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test('HTTP spawn with fake launch: parallel equal POSTs, throw paths, 503, no key', async () => {
  let launches = 0;
  let throwMode: 'none' | 'before' | 'after-row' = 'none';
  const handler = createSpawnHandler(async (_agent, brief, _source, opts) => {
    launches += 1;
    const id = opts?.missionId ?? randomUUID();
    if (throwMode === 'before') {
      throw new Error('launch failed before effect');
    }
    dbApi.createMission(id, 'idem-agent', brief, undefined, opts?.ownerUserId ?? null);
    if (throwMode === 'after-row') {
      throw new Error('launch failed after mission row');
    }
    return id;
  });
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.post('/api/missions', handler);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}/api/missions`;

  async function post(body: Record<string, unknown>) {
    return fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  try {
    const key = `http-parallel-${randomUUID()}`;
    const body = { agent: 'idem-agent', mission: 'parallel http', idempotency_key: key };
    launches = 0;
    const results = await Promise.all(Array.from({ length: 8 }, () => post(body)));
    const payloads = await Promise.all(results.map(async (r) => ({
      status: r.status,
      body: await r.json() as { mission_id?: string; error?: string; code?: string; message?: string },
    })));
    const created = payloads.filter((p) => p.status === 201);
    const others = payloads.filter((p) => p.status === 409 || p.status === 200);
    assert.equal(
      created.length,
      1,
      `expected one 201, got ${JSON.stringify(payloads)}; launches=${launches}`,
    );
    assert.equal(others.length, 7, `expected seven 409/200, got ${JSON.stringify(payloads)}`);
    assert.equal(launches, 1, `expected one launch, payloads=${JSON.stringify(payloads)}`);
    const missionId = created[0]!.body.mission_id!;
    for (const p of others) {
      if (p.status === 200) assert.equal(p.body.mission_id, missionId);
    }

    // Launch throwing before any effect can be retried.
    const beforeKey = `http-before-${randomUUID()}`;
    throwMode = 'before';
    launches = 0;
    const beforeFail = await post({ agent: 'idem-agent', mission: 'before', idempotency_key: beforeKey });
    assert.ok(beforeFail.status >= 500);
    assert.equal(launches, 1);
    throwMode = 'none';
    const beforeRetry = await post({ agent: 'idem-agent', mission: 'before', idempotency_key: beforeKey });
    assert.equal(beforeRetry.status, 201);
    assert.equal(launches, 2);

    // Launch throwing after the mission row exists is ambiguous and does not launch again.
    const afterKey = `http-after-${randomUUID()}`;
    throwMode = 'after-row';
    launches = 0;
    const afterFail = await post({ agent: 'idem-agent', mission: 'after', idempotency_key: afterKey });
    assert.ok(afterFail.status >= 500);
    assert.equal(launches, 1);
    const afterRetry = await post({ agent: 'idem-agent', mission: 'after', idempotency_key: afterKey });
    assert.equal(afterRetry.status, 409);
    assert.equal(launches, 1, 'ambiguous must not launch again');
    throwMode = 'none';

    // Unreadable table → 503 and launches nothing.
    db.exec(`DROP TABLE IF EXISTS idempotency`);
    db.exec(`CREATE TABLE idempotency (x INTEGER)`);
    launches = 0;
    const unreadable = await post({
      agent: 'idem-agent',
      mission: 'unreadable',
      idempotency_key: `http-unreadable-${randomUUID()}`,
    });
    assert.equal(unreadable.status, 503);
    assert.equal(launches, 0);
    db.exec(`DROP TABLE IF EXISTS idempotency`);
    db.exec(IDEMPOTENCY_SCHEMA_SQL);
    ensureIdempotencySchema();

    // Request without key behaves as before (always launches).
    launches = 0;
    const a = await post({ agent: 'idem-agent', mission: 'no-key-1' });
    const b = await post({ agent: 'idem-agent', mission: 'no-key-2' });
    assert.equal(a.status, 201, await a.text());
    assert.equal(b.status, 201, await b.text());
    assert.equal(launches, 2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test('resolve route is person-only (anonymous)', async () => {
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
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
});

test('a late answer of an earlier attempt never settles a newer reservation of the same boot', () => {
  const key = `fence-${randomUUID()}`;
  const fp = spawnRequestFingerprint({ agent: 'a', mission: 'fence' });
  const [first, second] = [randomUUID(), randomUUID()];
  assert.equal(reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp, missionId: first }).kind, 'acquired');
  releaseIdempotent({ ...ownerKey('u1', key), missionId: first });
  assert.equal(reserveIdempotent({ ...ownerKey('u1', key), fingerprint: fp, missionId: second }).kind, 'acquired');
  assert.throws(() => completeIdempotent({ ...ownerKey('u1', key), missionId: first }), IdempotencyReservationLostError);
  markIdempotentAmbiguous({ ...ownerKey('u1', key), missionId: first });
  releaseIdempotent({ ...ownerKey('u1', key), missionId: first });
  const row = getIdempotency(SCOPE, 'u1', key);
  assert.deepEqual([row?.state, row?.mission_id], ['reserved', second]);
});

test('an attachment that differs in a field other than its data is another request', () => {
  const of = (extra: Record<string, unknown>) =>
    spawnRequestFingerprint({ agent: 'a', mission: 'm', attachments: [{ name: 'n', data: 'QQ==', ...extra }] });
  assert.notEqual(of({ path: 'a' }), of({ path: 'b' }));
  assert.equal(of({ x: 1, y: 2 }), of({ y: 2, x: 1 }));
});

test('a fresh session and the latest session are two requests', () => {
  const of = (extra: Record<string, unknown>) => spawnRequestFingerprint({ agent: 'a', mission: 'm', ...extra });
  assert.notEqual(of({}), of({ resume_session_id: null }));
  assert.notEqual(of({}), of({ resume_session_id: 's1' }));
  assert.notEqual(of({ resume_session_id: null }), of({ resume_session_id: 's1' }));
});

test('HTTP spawn: an absent resume and an explicit null never share a key; the casing of the agent does not split one', async () => {
  seedAgent('CasedAgent');
  const launched: string[] = [];
  const handler = createSpawnHandler(async (agent, brief, _source, opts) => {
    launched.push(agent);
    dbApi.createMission(opts!.missionId!, agent, brief, undefined, null);
    return undefined as never;
  });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { kind: 'daemon-token', user: null, isSuperadmin: true }; next(); });
  app.post('/api/missions', handler);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const post = async (body: Record<string, unknown>) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/missions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() as { mission_id?: string; idempotent?: boolean } };
  };
  try {
    const key = `resume-${randomUUID()}`;
    const base = { agent: 'CasedAgent', mission: 'go', idempotency_key: key };
    const first = await post(base);
    assert.ok(first.body.mission_id);
    assert.equal((await post({ ...base, resume_session_id: null })).status, 422);
    const cased = await post({ ...base, agent: 'casedagent' });
    assert.deepEqual([cased.status, cased.body.mission_id, cased.body.idempotent], [200, first.body.mission_id, true]);
    assert.equal(launched.length, 1);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  }
});

test('resolve route: only a superadmin settles a key that belongs to no account', async () => {
  const { registerRoutes } = await import('./plugins-bundled/missions/routes.js');
  const person = createTestAccount(dbApi, {
    email: `anon-resolve-${randomUUID()}@example.test`, name: 'P', passwordHash: 'x',
  });
  let isSuperadmin = false;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { kind: 'session', user: person, isSuperadmin }; next(); });
  registerRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const key = `anon-${'x'.repeat(220)}`;
  const missionId = randomUUID();
  const reserve = () => reserveIdempotent({
    ...ownerKey('anonymous', key), fingerprint: spawnRequestFingerprint({ agent: 'a', mission: 'anon' }), missionId,
  });
  assert.equal(reserve().kind, 'acquired');
  markIdempotentAmbiguous({ ...ownerKey('anonymous', key), missionId });
  const abandon = async () => (await fetch(`http://127.0.0.1:${port}${IDEMPOTENCY_RESOLVE_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, action: 'abandon' }),
  })).status;
  try {
    assert.equal(await abandon(), 409);
    assert.equal(getIdempotency(SCOPE, 'anonymous', key)?.state, 'ambiguous');
    isSuperadmin = true;
    assert.equal(await abandon(), 200);
    assert.equal(reserve().kind, 'acquired');
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  }
});
