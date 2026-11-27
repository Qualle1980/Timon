/**
 * P11 S3 — host tool journal: schema, CAS transitions, one-time redemption, sweep.
 *
 * Each test names the wrong variant it catches. Temp db file per test via
 * createHostToolJournal (shared daemon db is unused here).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

// Isolate TIMON_HOME before journal.ts pulls in db.ts (egress pattern).
import '../test-home.js';

const {
  createHostToolJournal,
  RESULT_SUMMARY_MAX,
} = await import('./journal.js');
import type { HostToolJournal, RedeemResult } from './journal.js';

const temps: string[] = [];
after(() => {
  for (const dir of temps) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function openJournal(): { journal: HostToolJournal; db: Database.Database; path: string; close: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'timon-host-journal-'));
  temps.push(dir);
  const path = join(dir, 'journal.db');
  const db = new Database(path);
  const journal = createHostToolJournal(db);
  journal.ensureSchema();
  return {
    journal, db, path,
    close: () => { try { db.close(); } catch { /* ignore */ } },
  };
}

const META = { tool: 'file_read', version: 1, class: 'SAFE' as const, rule: 'registered' };

/** Record + approve; the approval digest is the envelope digest unless a test overrides it. */
function approve(j: HostToolJournal, missionId: string, callId: string, digest: string, approvalDigest = digest): void {
  const rec = j.record(missionId, callId, digest, META);
  assert.equal(rec.ok, true);
  assert.equal(j.transition(missionId, callId, 'received', 'approved', {
    approval_digest: approvalDigest,
    approved_by: 'user-1',
  }), true);
}

/**
 * Run redeem in a child process so two connections can race for real. Both
 * children wait for the same wall-clock start, then redeem every call in turn,
 * so their check and write steps overlap many times.
 */
function redeemInChild(dbPath: string, missionId: string, callIds: string[], goAt: number): Promise<RedeemResult[]> {
  const journalHref = pathToFileURL(join(import.meta.dirname, 'journal.ts')).href;
  const home = mkdtempSync(join(tmpdir(), 'timon-host-journal-child-'));
  temps.push(home);
  const code = `
    process.env.TIMON_HOME = ${JSON.stringify(home)};
    const Database = (await import('better-sqlite3')).default;
    const { createHostToolJournal } = await import(${JSON.stringify(journalHref)});
    const db = new Database(${JSON.stringify(dbPath)}, { timeout: 15_000 });
    const j = createHostToolJournal(db);
    const ids = ${JSON.stringify(callIds)};
    while (Date.now() < ${goAt}) { /* spin to the shared start */ }
    const results = ids.map((id) => j.redeem(${JSON.stringify(missionId)}, id, 'dig-' + id));
    process.stdout.write(JSON.stringify(results));
    db.close();
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', code], {
      cwd: join(import.meta.dirname, '../..'),
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`redeem child exited ${code}: ${err || out}`));
        return;
      }
      try { resolve(JSON.parse(out) as RedeemResult[]); }
      catch (e) { reject(new Error(`bad child output: ${out}\n${err}\n${e}`)); }
    });
  });
}

test('double redemption via two db connections yields exactly one true', async () => {
  // Wrong variant caught: check-then-update without BEGIN IMMEDIATE — both
  // connections read approved/unconsumed and both write running.
  const { journal, path, close } = openJournal();
  try {
    const missionId = 'm-race';
    const callIds = Array.from({ length: 200 }, (_, i) => `c-race-${i}`);
    for (const id of callIds) approve(journal, missionId, id, `dig-${id}`);
    close();

    // Children need ~1-2 s to boot tsx; start both well after that.
    const goAt = Date.now() + 4_000;
    const [a, b] = await Promise.all([
      redeemInChild(path, missionId, callIds, goAt),
      redeemInChild(path, missionId, callIds, goAt),
    ]);
    const check = new Database(path);
    const j = createHostToolJournal(check);
    try {
      callIds.forEach((id, i) => {
        const pair = [a[i]!, b[i]!];
        const wins = pair.filter((r) => r.ok).length;
        assert.equal(wins, 1, `${id}: expected exactly one redeem win, got ${JSON.stringify(pair)}`);
        const lose = pair.find((r) => !r.ok)!;
        if (!lose.ok) assert.equal(lose.code, 'already_consumed');
        const row = j.get(missionId, id);
        assert.equal(row?.state, 'running');
        assert.ok(row?.consumed_at != null);
      });
    } finally {
      check.close();
    }
  } finally {
    try { close(); } catch { /* already closed */ }
  }
});

test('redeem with changed digest returns false and leaves state unchanged', () => {
  // Wrong variant caught: redeem ignores approval_digest and consumes anyway.
  const { journal, close } = openJournal();
  try {
    approve(journal, 'm1', 'c1', 'env-1');
    const before = journal.get('m1', 'c1')!;
    const result = journal.redeem('m1', 'c1', 'env-OTHER');
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'digest_changed');
    const after = journal.get('m1', 'c1')!;
    assert.equal(after.state, 'approved');
    assert.equal(after.consumed_at, null);
    assert.equal(after.updated_at, before.updated_at);

    // Wrong variant caught: an approval stored for a different envelope (e.g.
    // from a changed updatedInput) is redeemed because caller and store agree.
    approve(journal, 'm1', 'c2', 'env-2', 'env-2-CHANGED');
    const swapped = journal.redeem('m1', 'c2', 'env-2-CHANGED');
    assert.equal(swapped.ok, false);
    if (!swapped.ok) assert.equal(swapped.code, 'digest_changed');
    assert.equal(journal.get('m1', 'c2')!.state, 'approved');
    assert.equal(journal.get('m1', 'c2')!.consumed_at, null);
  } finally {
    close();
  }
});

test('sweepRunning moves stranded running rows to unknown', () => {
  // Wrong variant caught: sweep no-ops or marks failed — a mid-effect crash
  // must become outcome_unknown, never a silent success on retry.
  const { journal, close } = openJournal();
  try {
    approve(journal, 'm1', 'c1', 'env-1');
    assert.equal(journal.redeem('m1', 'c1', 'env-1').ok, true);
    assert.equal(journal.get('m1', 'c1')!.state, 'running');
    assert.equal(journal.sweepRunning(), 1);
    const row = journal.get('m1', 'c1')!;
    assert.equal(row.state, 'unknown');
    assert.equal(row.error_code, 'outcome_unknown');
    assert.equal(journal.sweepRunning(), 0);
  } finally {
    close();
  }
});

test('same call_id same digest is idempotent; different digest is call_id_conflict', () => {
  // Wrong variant caught: second record overwrites, or same digest inserts twice.
  const { journal, close } = openJournal();
  try {
    const first = journal.record('m1', 'c1', 'dig-A', META);
    assert.equal(first.ok, true);
    if (!first.ok) return;
    const again = journal.record('m1', 'c1', 'dig-A', META);
    assert.equal(again.ok, true);
    if (!again.ok) return;
    assert.equal(again.row.created_at, first.row.created_at);
    assert.equal(again.row.state, 'received');

    const conflict = journal.record('m1', 'c1', 'dig-B', META);
    assert.equal(conflict.ok, false);
    if (!conflict.ok) assert.equal(conflict.code, 'call_id_conflict');
    assert.equal(journal.get('m1', 'c1')!.digest, 'dig-A');
  } finally {
    close();
  }
});

test('disallowed transition and wrong CAS from are not applied', () => {
  // Wrong variant caught: blind UPDATE to any state, or transition without
  // checking JOURNAL_TRANSITIONS / the expected from state.
  const { journal, close } = openJournal();
  try {
    assert.equal(journal.record('m1', 'c1', 'dig-A', META).ok, true);
    assert.equal(journal.transition('m1', 'c1', 'received', 'running'), false, 'received->running not allowed');
    assert.equal(journal.get('m1', 'c1')!.state, 'received');
    assert.equal(journal.transition('m1', 'c1', 'approved', 'awaiting_approval'), false);
    assert.equal(journal.transition('m1', 'c1', 'received', 'approved'), true);
    assert.equal(journal.transition('m1', 'c1', 'received', 'denied'), false, 'CAS from wrong state');
    assert.equal(journal.get('m1', 'c1')!.state, 'approved');
  } finally {
    close();
  }
});

test('other mission cannot read the row', () => {
  // Wrong variant caught: get/list keyed only by call_id, leaking across missions.
  const { journal, close } = openJournal();
  try {
    assert.equal(journal.record('m-owner', 'c1', 'dig-A', META).ok, true);
    assert.equal(journal.get('m-other', 'c1'), undefined);
    assert.deepEqual(journal.listForMission('m-other'), []);
    assert.equal(journal.listForMission('m-owner').length, 1);
  } finally {
    close();
  }
});

test('finish CAS to terminal states and truncates summary', () => {
  // Wrong variant caught: finish from any state, or storing an unbounded summary.
  const { journal, close } = openJournal();
  try {
    approve(journal, 'm1', 'c-run', 'env');
    assert.equal(journal.redeem('m1', 'c-run', 'env').ok, true);
    const long = 'x'.repeat(RESULT_SUMMARY_MAX + 50);
    assert.equal(journal.finish('m1', 'c-run', 'succeeded', 'res-1', long), true);
    const done = journal.get('m1', 'c-run')!;
    assert.equal(done.state, 'succeeded');
    assert.equal(done.result_digest, 'res-1');
    assert.equal(done.result_summary!.length, RESULT_SUMMARY_MAX);

    assert.equal(journal.record('m1', 'c-deny', 'env2', META).ok, true);
    assert.equal(journal.finish('m1', 'c-deny', 'denied', null, 'refused', 'denied'), true);
    assert.equal(journal.get('m1', 'c-deny')!.state, 'denied');
    assert.equal(journal.get('m1', 'c-deny')!.error_code, 'denied');
  } finally {
    close();
  }
});
