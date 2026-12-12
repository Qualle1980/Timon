/**
 * Pure helpers for person-only maintenance (argv settings, worktree shape,
 * live-update result parsing, job busy gate).
 *
 * `npm test -- src/host/maintenance.test.ts`
 */
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-maintenance-'));

const {
  parseArgvSetting,
  readLiveUpdateResult,
  TIMON_WORKTREE_PATH,
  startPublishJob,
  startMergeJob,
  maintenanceJobBusy,
  latestMaintenanceJob,
  resetMaintenanceJobsForTest,
} = await import('./maintenance.js');

test('parseArgvSetting accepts a non-empty JSON string array', () => {
  assert.deepEqual(parseArgvSetting('["python","-I","C:/x.py"]'), ['python', '-I', 'C:/x.py']);
  assert.equal(parseArgvSetting(''), null);
  assert.equal(parseArgvSetting('[]'), null);
  assert.equal(parseArgvSetting('["", "x"]'), null);
  assert.equal(parseArgvSetting('not-json'), null);
  assert.equal(parseArgvSetting('{"a":1}'), null);
});

test('TIMON_WORKTREE_PATH matches absolute wt/timon-* paths only', () => {
  assert.equal(TIMON_WORKTREE_PATH.test('D:\\wt\\timon-wartung'), true);
  assert.equal(TIMON_WORKTREE_PATH.test('D:/wt/timon-abc123'), true);
  assert.equal(TIMON_WORKTREE_PATH.test('C:\\wt\\timon-fix'), true);
  assert.equal(TIMON_WORKTREE_PATH.test('D:\\Projects\\Timon'), false);
  assert.equal(TIMON_WORKTREE_PATH.test('D:\\wt\\other-repo'), false);
  assert.equal(TIMON_WORKTREE_PATH.test('/wt/timon-x'), false);
});

test('readLiveUpdateResult validates with zod and returns null when unreadable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'timon-live-result-'));
  const ok = join(dir, 'ok.json');
  writeFileSync(ok, JSON.stringify({
    state: 'ok', detail: 'updated', from: 'a', to: 'b', at: '2026-01-01T00:00:00Z',
  }));
  assert.deepEqual(readLiveUpdateResult(ok), {
    state: 'ok', detail: 'updated', from: 'a', to: 'b', at: '2026-01-01T00:00:00Z',
  });
  assert.equal(readLiveUpdateResult(join(dir, 'missing.json')), null);
  writeFileSync(join(dir, 'bad.json'), '{"state":1}');
  assert.equal(readLiveUpdateResult(join(dir, 'bad.json')), null);
  assert.equal(readLiveUpdateResult(''), null);
});

test('only one maintenance job runs at a time', async () => {
  resetMaintenanceJobsForTest();
  const dir = mkdtempSync(join(tmpdir(), 'wt-'));
  // Shape the path like a real worktree name under …/wt/timon-* by using a
  // temp folder that already matches — on Windows the regex needs drive:\wt\…
  // so we skip the startPublish path match here and only exercise merge busy.
  assert.equal(startMergeJob({
    pr: 1,
    mergeArgv: [process.execPath, '-e', 'setTimeout(()=>process.exit(0), 80)'],
  }), true);
  assert.equal(maintenanceJobBusy(), true);
  assert.equal(startMergeJob({ pr: 2, mergeArgv: [process.execPath, '-e', 'process.exit(0)'] }), false);
  assert.equal(startPublishJob({
    worktree: 'D:\\wt\\timon-nope',
    publishArgv: [process.execPath, '-e', 'process.exit(0)'],
    checkArgv: null,
  }), false, 'busy blocks publish too');
  // Wait for the short job.
  for (let i = 0; i < 50 && maintenanceJobBusy(); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(maintenanceJobBusy(), false);
  const job = latestMaintenanceJob();
  assert.ok(job);
  assert.equal(job!.kind, 'merge');
  assert.equal(job!.state, 'ok');
  resetMaintenanceJobsForTest();
  void dir;
  void mkdirSync;
});
