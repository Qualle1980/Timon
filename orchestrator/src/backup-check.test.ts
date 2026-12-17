/**
 * The check after the evening backup: a real archive from the real backup worker passes through the real check
 * worker; damaged, cut-off and wrong archives fail; too little space skips; the temporary copy is always removed.
 *
 * `npm test -- src/backup-check.test.ts`
 */
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-backup-check-test-'));
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

const { checkBackupArchive, spaceNeeded, verifyBackup, BACKUP_CHECK_TABLES } = await import('./backup-check.js');
const { tar } = await import('./export.js');
const { runNightlyBackup } = await import('./routines.js');
const { db } = await import('./db.js');

const work = mkdtempSync(join(tmpdir(), 'timon-backup-check-work-'));
let sequence = 0;
const fresh = (): string => { sequence += 1; const d = join(work, `case-${sequence}`); mkdirSync(d); return d; };

const live = (): Record<string, { min: number; max: number }> => {
  const out: Record<string, { min: number; max: number }> = {};
  for (const t of BACKUP_CHECK_TABLES) {
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
    out[t] = { min: n, max: n };
  }
  return out;
};

/** An archive laid out like `timon export`: `./manifest.json` and, when asked, `./timon.db`. */
function archiveWith(files: { db?: 'sqlite' | 'garbage'; tables?: number }): string {
  const dir = fresh();
  const src = join(dir, 'src');
  mkdirSync(src);
  writeFileSync(join(src, 'manifest.json'), '{"version":1}\n');
  if (files.db === 'sqlite') {
    const d = new Database(join(src, 'timon.db'));
    d.exec('CREATE TABLE missions (id TEXT)');
    d.close();
  } else if (files.db === 'garbage') {
    writeFileSync(join(src, 'timon.db'), Buffer.alloc(8192, 7));
  }
  const out = join(dir, 'a.tar.gz');
  tar(['-czf', out, '-C', src, '.']);
  return out;
}

const inProcess = async (req: Parameters<typeof checkBackupArchive>[0]) => checkBackupArchive(req);

let real: { archive: string; bytes: number } | null = null;
async function realArchive(): Promise<{ archive: string; bytes: number }> {
  if (real) return real;
  const made = await runNightlyBackup(new Date(), { replace: true });
  real = { archive: made.out, bytes: made.bytes };
  return real;
}

test('a real backup passes the real check worker and leaves no temporary copy', async () => {
  const { archive, bytes } = await realArchive();
  const root = fresh();
  const out = await verifyBackup({ archive, bytes, counts: live(), dbBytes: null, timeoutMs: 120_000, tarPin: null, tmpRoot: root });
  assert.equal(out.state, 'done', out.detail);
  assert.match(out.detail, /^archive read to its end; database copy passes the quick check; row counts match in \d+ table\(s\); not a full restore test$/);
  assert.deepEqual(readdirSync(root), [], 'the folder of the copy is gone');
});

test('row counts that do not lie between the two readings fail the step and name the table', async () => {
  const { archive, bytes } = await realArchive();
  const counts = { ...live(), missions: { min: 500, max: 600 } };
  const out = await verifyBackup({ archive, bytes, counts, dbBytes: null, timeoutMs: 120_000, tarPin: null, tmpRoot: fresh(), run: inProcess });
  assert.equal(out.state, 'failed');
  assert.match(out.detail, /^row counts differ from the snapshot \(missions: \d+ in the archive, 500 to 600 now\)/);
});

test('a table the archive lacks counts as a difference', async () => {
  const archive = archiveWith({ db: 'sqlite' });
  const out = await verifyBackup({ archive, bytes: 1, counts: { projects: { min: 0, max: 3 } }, dbBytes: null, timeoutMs: 1000, tarPin: null, tmpRoot: fresh(), run: inProcess });
  assert.equal(out.state, 'failed');
  assert.match(out.detail, /projects: missing in the archive/);
});

test('a cut-off archive is damaged: not read to its end', async () => {
  const { archive } = await realArchive();
  const cut = join(fresh(), 'cut.tar.gz');
  copyFileSync(archive, cut);
  truncateSync(cut, Math.floor(readFileSync(cut).length * 0.6));
  const out = await verifyBackup({ archive: cut, bytes: 1, counts: {}, dbBytes: null, timeoutMs: 1000, tarPin: null, tmpRoot: fresh(), run: inProcess });
  assert.equal(out.state, 'failed');
  assert.match(out.detail, /^archive could not be read to its end/);
});

test('a file that is no archive at all is damaged', async () => {
  const bad = join(fresh(), 'bad.tar.gz');
  writeFileSync(bad, 'this is not gzip at all');
  const out = await verifyBackup({ archive: bad, bytes: 1, counts: {}, dbBytes: null, timeoutMs: 1000, tarPin: null, tmpRoot: fresh(), run: inProcess });
  assert.equal(out.state, 'failed');
  assert.match(out.detail, /^archive could not be read to its end/);
});

test('an archive without the database copy fails with that reason', async () => {
  const out = await verifyBackup({ archive: archiveWith({}), bytes: 1, counts: {}, dbBytes: null, timeoutMs: 1000, tarPin: null, tmpRoot: fresh(), run: inProcess });
  assert.equal(out.state, 'failed');
  assert.match(out.detail, /^archive holds no database copy/);
});

test('a database copy that is no database fails the quick check', async () => {
  const out = await verifyBackup({ archive: archiveWith({ db: 'garbage' }), bytes: 1, counts: {}, dbBytes: null, timeoutMs: 1000, tarPin: null, tmpRoot: fresh(), run: inProcess });
  assert.equal(out.state, 'failed');
  assert.match(out.detail, /^database copy failed the quick check/);
});

test('too little free space skips the check, says why and creates nothing', async () => {
  const { archive, bytes } = await realArchive();
  const root = fresh();
  let ran = false;
  const out = await verifyBackup({
    archive, bytes, counts: {}, dbBytes: 10_000_000, timeoutMs: 1000, tarPin: null, tmpRoot: root,
    freeBytes: () => 1024, run: async () => { ran = true; return { ok: true, tables: 0 }; },
  });
  assert.equal(out.state, 'skipped');
  assert.match(out.detail, /^not enough free space for the check \(.* free, about .* needed\); not a full restore test$/);
  assert.equal(ran, false);
  assert.deepEqual(readdirSync(root), []);
  // Unknown free space does not block the check.
  const unknown = await verifyBackup({ archive, bytes, counts: {}, dbBytes: null, timeoutMs: 1000, tarPin: null, tmpRoot: root, freeBytes: () => null, run: async () => ({ ok: true, tables: 0 }) });
  assert.equal(unknown.state, 'done');
});

test('the space asked for follows the live database, else the archive', () => {
  assert.equal(spaceNeeded(100, 1_000_000_000), Math.ceil(1_100_000_000) + 64 * 1024 * 1024);
  assert.equal(spaceNeeded(1000, null), 5000 + 64 * 1024 * 1024);
});

test('a timeout, a throwing worker and a missing archive each leave no temporary copy', async () => {
  const { archive, bytes } = await realArchive();
  const root = fresh();
  const timeout = await verifyBackup({ archive, bytes, counts: {}, dbBytes: null, timeoutMs: 1, tarPin: null, tmpRoot: root, run: async () => 'timeout' });
  assert.deepEqual([timeout.state, timeout.detail], ['timeout', 'time limit reached']);
  await assert.rejects(verifyBackup({
    archive, bytes, counts: {}, dbBytes: null, timeoutMs: 1, tarPin: null, tmpRoot: root,
    run: async (req) => { writeFileSync(join(req.tmp, 'timon.db'), 'x'); throw new Error('worker died'); },
  }), /worker died/);
  assert.deepEqual(readdirSync(root), [], 'removed after the error');
  const missing = await verifyBackup({ archive: join(root, 'nope.tar.gz'), bytes: 1, counts: {}, dbBytes: null, timeoutMs: 1, tarPin: null, tmpRoot: root });
  assert.deepEqual([missing.state, missing.detail], ['failed', 'archive missing or empty']);
});

test('a worker that ends without an answer is a failure, not a pass', async () => {
  const out = await verifyBackup({
    archive: archiveWith({ db: 'sqlite' }), bytes: 1, counts: {}, dbBytes: null, timeoutMs: 1, tarPin: null, tmpRoot: fresh(),
    run: async () => ({ ok: false, code: 'error', message: 'the check process ended without an answer (1)' }),
  });
  assert.equal(out.state, 'failed');
  assert.match(out.detail, /^the check could not run/);
});

test('cleanup of the test folders', () => {
  rmSync(work, { recursive: true, force: true });
});
