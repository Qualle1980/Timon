/**
 * Pure helpers for person-only maintenance (argv settings, worktree shape,
 * live-update result parsing, job busy gate, timeouts, line buffering, env scrub).
 *
 * `npm test -- src/host/maintenance.test.ts`
 */
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-maintenance-'));

const {
  parseArgvSetting,
  readLiveUpdateResult,
  TIMON_WORKTREE_PATH,
  MAINTENANCE_CHECK_TIMEOUT_MS,
  publishCheckTimeoutMs,
  startPublishJob,
  startMergeJob,
  maintenanceJobBusy,
  latestMaintenanceJob,
  resetMaintenanceJobsForTest,
  setMaintenanceTimeoutsForTest,
  resetMaintenanceTimeoutsForTest,
  scrubMaintenanceEnv,
} = await import('./maintenance.js');
const { resolve } = await import('../settings.js');

async function waitJobIdle(ms = 8_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (maintenanceJobBusy() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 40));
  }
}

/** A real directory whose path matches TIMON_WORKTREE_PATH (this machine has D:\wt). */
function makeWorktree(): string {
  const dir = join('D:\\wt', `timon-mt${randomUUID().replace(/-/g, '').slice(0, 10)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('parseArgvSetting accepts a non-empty JSON string array', () => {
  assert.deepEqual(parseArgvSetting('["python","-I","C:/x.py"]'), ['python', '-I', 'C:/x.py']);
  assert.equal(parseArgvSetting(''), null);
  assert.equal(parseArgvSetting('[]'), null);
  assert.equal(parseArgvSetting('["", "x"]'), null);
  assert.equal(parseArgvSetting('not-json'), null);
  assert.equal(parseArgvSetting('{"a":1}'), null);
});

test('TIMON_PUBLISH_CHECK_TIMEOUT_MS defaults to 45 min and is what publishCheckTimeoutMs reads', () => {
  resetMaintenanceTimeoutsForTest();
  const def = resolve('TIMON_PUBLISH_CHECK_TIMEOUT_MS')?.def;
  assert.ok(def, 'setting registered');
  assert.equal(def.hidden, true);
  assert.equal(def.default, 2_700_000);
  assert.equal(def.min, 300_000);
  assert.equal(def.max, 7_200_000);
  assert.equal(MAINTENANCE_CHECK_TIMEOUT_MS, 2_700_000);
  assert.equal(publishCheckTimeoutMs(), 2_700_000);
  setMaintenanceTimeoutsForTest(200, 200);
  assert.equal(publishCheckTimeoutMs(), 200, 'test override wins');
  resetMaintenanceTimeoutsForTest();
  assert.equal(publishCheckTimeoutMs(), 2_700_000);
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

test('scrubMaintenanceEnv drops names that contain TOKEN or SECRET', () => {
  const scrubbed = scrubMaintenanceEnv({
    PATH: '/bin',
    TIMON_DAEMON_TOKEN: 'secret-value',
    MY_SECRET_KEY: 'x',
    SAFE: 'ok',
    github_token: 'no',
  });
  assert.equal(scrubbed.PATH, '/bin');
  assert.equal(scrubbed.SAFE, 'ok');
  assert.equal(scrubbed.TIMON_DAEMON_TOKEN, undefined);
  assert.equal(scrubbed.MY_SECRET_KEY, undefined);
  assert.equal(scrubbed.github_token, undefined);
});

test('only one maintenance job runs at a time', async () => {
  resetMaintenanceJobsForTest();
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
  await waitJobIdle();
  assert.equal(maintenanceJobBusy(), false);
  const job = latestMaintenanceJob();
  assert.ok(job);
  assert.equal(job!.kind, 'merge');
  assert.equal(job!.state, 'ok');
  resetMaintenanceJobsForTest();
});

// The path check only accepts <drive>:\wt\timon-…, which needs Windows and a D: drive to create.
test('publish runs check then push then pr-create; a failing check stops before push', { skip: (process.platform !== 'win32' || !existsSync('D:\\')) && 'needs Windows with a D: drive' }, async () => {
  resetMaintenanceJobsForTest();
  const worktree = makeWorktree();
  try {
    const logScript = [
      "const fs=require('fs');const p=require('path').join(process.cwd(),'steps.log');",
      "fs.appendFileSync(p, (process.argv[1]||'check')+'\\n');process.exit(0);",
    ].join('');
    assert.equal(startPublishJob({
      worktree,
      publishArgv: [process.execPath, '-e', logScript],
      checkArgv: [process.execPath, '-e', 'process.exit(0)'],
    }), true);
    await waitJobIdle();
    const job = latestMaintenanceJob();
    assert.ok(job);
    assert.equal(job!.state, 'ok');
    const steps = readFileSync(join(worktree, 'steps.log'), 'utf8').trim().split(/\r?\n/);
    assert.deepEqual(steps, ['push', 'pr-create']);
    assert.ok(job!.lines.some((l) => l.includes('check ok')));
    assert.ok(job!.lines.some((l) => l.includes('push ok')));
    assert.ok(job!.lines.some((l) => l.includes('pr-create ok')));

    resetMaintenanceJobsForTest();
    rmSync(join(worktree, 'steps.log'), { force: true });
    assert.equal(startPublishJob({
      worktree,
      publishArgv: [process.execPath, '-e', logScript],
      checkArgv: [process.execPath, '-e', 'process.exit(2)'],
    }), true);
    await waitJobIdle();
    const failed = latestMaintenanceJob();
    assert.ok(failed);
    assert.equal(failed!.state, 'failed');
    assert.equal(failed!.exitCode, 2);
    assert.equal(existsSafe(join(worktree, 'steps.log')), false, 'push must not run after a failed check');
  } finally {
    resetMaintenanceJobsForTest();
    rmSync(worktree, { recursive: true, force: true });
  }
});

function existsSafe(path: string): boolean {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}

test('a per-step timeout ends the process tree and fails the job', async () => {
  resetMaintenanceJobsForTest();
  setMaintenanceTimeoutsForTest(200, 200);
  try {
    assert.equal(startMergeJob({
      pr: 7,
      mergeArgv: [process.execPath, '-e', 'setTimeout(()=>{}, 60_000)'],
    }), true);
    await waitJobIdle(5_000);
    assert.equal(maintenanceJobBusy(), false);
    const job = latestMaintenanceJob();
    assert.ok(job);
    assert.equal(job!.state, 'failed');
    assert.ok(job!.lines.some((l) => /timed out/i.test(l)), JSON.stringify(job!.lines));
  } finally {
    resetMaintenanceTimeoutsForTest();
    resetMaintenanceJobsForTest();
  }
});

test('output is buffered until line ends (no split lines)', async () => {
  resetMaintenanceJobsForTest();
  assert.equal(startMergeJob({
    pr: 3,
    mergeArgv: [process.execPath, '-e',
      "process.stdout.write('hel'); setTimeout(()=>{ process.stdout.write('lo\\n'); process.exit(0); }, 60)"],
  }), true);
  await waitJobIdle();
  const job = latestMaintenanceJob();
  assert.ok(job);
  assert.equal(job!.state, 'ok');
  assert.ok(job!.lines.includes('hello'), `expected whole line, got ${JSON.stringify(job!.lines)}`);
  assert.equal(job!.lines.includes('hel'), false);
  assert.equal(job!.lines.includes('lo'), false);
  resetMaintenanceJobsForTest();
});

test('helpers run without TOKEN or SECRET variables in their environment', async () => {
  resetMaintenanceJobsForTest();
  process.env.MAINTENANCE_TEST_TOKEN = 'should-not-leak';
  process.env.MAINTENANCE_TEST_SECRET = 'should-not-leak';
  try {
    assert.equal(startMergeJob({
      pr: 4,
      mergeArgv: [process.execPath, '-e',
        "const bad=Object.keys(process.env).filter(k=>/TOKEN|SECRET/i.test(k));"
        + "console.log(bad.length?'LEAK:'+bad.join(','):'CLEAN');process.exit(0);"],
    }), true);
    await waitJobIdle();
    const job = latestMaintenanceJob();
    assert.ok(job);
    assert.ok(job!.lines.some((l) => l === 'CLEAN'), JSON.stringify(job!.lines));
    assert.equal(job!.lines.some((l) => l.startsWith('LEAK:')), false);
  } finally {
    delete process.env.MAINTENANCE_TEST_TOKEN;
    delete process.env.MAINTENANCE_TEST_SECRET;
    resetMaintenanceJobsForTest();
  }
});
