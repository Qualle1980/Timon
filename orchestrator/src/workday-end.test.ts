/**
 * End-of-workday orchestrator: order, failure/timeout continue, run limit,
 * cancel, second start refused, restart recovery, hold, probe, backup next_run,
 * not configured, contract file.
 *
 * `npm test -- src/workday-end.test.ts`
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, renameSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-workday-end-'));
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
process.env.TIMON_WORKDAY_END_TASK = 'TimonWorkdayEndGuard';
process.env.TIMON_WORKDAY_CLI_UPDATE_TASK = 'TimonCliUpdate';

const { invalidateSettingsCache } = await import('./settings.js');
invalidateSettingsCache();

const {
  cancelWorkdayEnd,
  defaultAdvanceBackupNextRun,
  emptyJudgeDetail,
  getWorkdayRun,
  isWorkdayEndDispatchHeld,
  latestWorkdayRun,
  recoverWorkdayEndOnBoot,
  resetWorkdayEndForTest,
  setWorkdayEndDepsForTest: setDepsRaw,
  startWorkdayEnd,
  workdayEndAllowsDispatch,
  workdayEndContractPath,
  workdayEndGuardPath,
  workdayEndStatus,
  WORKDAY_END_STEPS,
  STEP_LIMIT_MS,
  RUN_LIMIT_MS,
} = await import('./workday-end.js');
const { writeWorkdayEndContract } = await import('./workday-end-contract.js');
const { runScheduledTaskAndWait } = await import('./workday-end-tasks.js');
const { db, dbApi } = await import('./db.js');
const { BACKUP_ROUTINE_ID, enableBackupRoutine } = await import('./routines.js');

type DepsArg = Parameters<typeof setDepsRaw>[0];
/** Every test names its own steps; the archive check never runs on a stub file unless a test asks for it. */
function setWorkdayEndDepsForTest(deps: DepsArg): void {
  setDepsRaw(deps === null ? null : { runBackupCheck: async () => ({ state: 'done', detail: 'checked' }), ...deps });
}

let clock = 1_700_000_000_000;
const sleepers: Array<{ at: number; resolve: () => void }> = [];

function advance(ms: number): void {
  clock += ms;
  const remaining: typeof sleepers = [];
  for (const s of sleepers.splice(0, sleepers.length)) {
    if (s.at <= clock) s.resolve();
    else remaining.push(s);
  }
  sleepers.push(...remaining);
}

async function flush(): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    await Promise.resolve();
    advance(200);
    await new Promise((r) => setImmediate(r));
  }
}

async function waitUntil(pred: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (pred()) return;
    advance(250);
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(label);
}

function setEnv(key: string, value: string | null): void {
  if (value === null) delete process.env[key];
  else process.env[key] = value;
  invalidateSettingsCache();
}

before(() => {
  enableBackupRoutine();
});

let sequence = 0;

beforeEach(() => {
  resetWorkdayEndForTest();
  // Each test starts a day later: runs are ordered by start time, so "the latest run" is this test's.
  sequence += 1;
  clock = 1_700_000_000_000 + sequence * 86_400_000;
  sleepers.length = 0;
  setEnv('TIMON_WORKDAY_END_TASK', 'TimonWorkdayEndGuard');
  setEnv('TIMON_WORKDAY_CLI_UPDATE_TASK', 'TimonCliUpdate');
  setWorkdayEndDepsForTest({
    now: () => clock,
    sleep: (ms) => new Promise((resolve) => {
      sleepers.push({ at: clock + ms, resolve });
    }),
    listRunningMissions: () => [],
    startGuardTask: async () => ({ ok: true, detail: 'started' }),
    runJudge: async () => ({ detail: 'judged', done: 1, total: 1 }),
    runCleanup: async () => ({ detail: 'cleaned' }),
    runCliUpdateTask: async () => ({ ok: true, detail: 'cli ok', timedOut: false }),
    runBackup: async () => {
      const dir = join(process.env.TIMON_HOME!, 'backups');
      mkdirSync(dir, { recursive: true });
      const out = join(dir, 'timon-test.tar.gz');
      writeFileSync(out, 'archive-bytes');
      return { out, bytes: 13 };
    },
    evaluationOn: () => true,
    judgeOn: () => true,
    advanceBackupNextRun: () => {
      dbApi.markRoutineRun(BACKUP_ROUTINE_ID, clock, clock + 36 * 60 * 60_000);
    },
  });
});

after(() => {
  resetWorkdayEndForTest();
});

test('not configured: clear error, no hold, no run', async () => {
  setEnv('TIMON_WORKDAY_END_TASK', '');
  const started = await startWorkdayEnd({ probe: false });
  assert.equal(started.ok, false);
  if (started.ok) return;
  assert.equal(started.code, 'workday_end_not_configured');
  assert.equal(isWorkdayEndDispatchHeld(), false);
  assert.equal(workdayEndAllowsDispatch(), true);
});

test('guard start failure: no hold and contract cancelled', async () => {
  setWorkdayEndDepsForTest({
    now: () => clock,
    sleep: async () => undefined,
    startGuardTask: async () => ({ ok: false, detail: 'access denied' }),
    listRunningMissions: () => [],
  });
  const started = await startWorkdayEnd({ probe: false });
  assert.equal(started.ok, false);
  if (started.ok) return;
  assert.equal(started.code, 'workday_end_guard_failed');
  assert.equal(isWorkdayEndDispatchHeld(), false);
  const contract = JSON.parse(readFileSync(workdayEndContractPath(), 'utf8')) as { state: string };
  assert.equal(contract.state, 'cancelled');
});

test('steps run in order; probe flag reaches the contract; hold blocks dispatch', async () => {
  const order: string[] = [];
  setWorkdayEndDepsForTest({
    now: () => clock,
    sleep: (ms) => new Promise((resolve) => { sleepers.push({ at: clock + ms, resolve }); }),
    listRunningMissions: () => [],
    startGuardTask: async () => ({ ok: true, detail: 'started' }),
    runJudge: async () => { order.push('judge'); return { detail: 'ok', done: 0, total: 0 }; },
    runCleanup: async () => { order.push('cleanup'); return { detail: 'ok' }; },
    runCliUpdateTask: async () => { order.push('cli-update'); return { ok: true, detail: 'ok', timedOut: false }; },
    runNoteLinks: async () => {
      order.push('note-links');
      return { preview: true, linked: 0, leftWithoutReason: 0, skipped: 0, items: [], detail: 'preview: linked 0, left without a reason 0, skipped 0' };
    },
    runMemory: async () => { order.push('memory'); return { state: 'done', detail: '1 proposal(s) for 1 project(s)', done: 1, total: 1 }; },
    runDream: async () => { order.push('dream'); return { state: 'skipped', detail: 'improve: no recent work', done: null, total: null }; },
    runBackup: async () => {
      order.push('backup');
      const out = join(process.env.TIMON_HOME!, 'backups', 'a.tar.gz');
      mkdirSync(join(process.env.TIMON_HOME!, 'backups'), { recursive: true });
      writeFileSync(out, 'x');
      return { out, bytes: 1 };
    },
    evaluationOn: () => true,
    judgeOn: () => true,
    advanceBackupNextRun: () => undefined,
  });

  const started = await startWorkdayEnd({ probe: true });
  assert.equal(started.ok, true);
  assert.equal(isWorkdayEndDispatchHeld(), true);
  assert.equal(workdayEndAllowsDispatch(), false);

  const contract = JSON.parse(readFileSync(workdayEndContractPath(), 'utf8')) as {
    probe: boolean; state: string; runId: string; deadlineAt: string; updatedAt: string;
  };
  assert.equal(contract.probe, true);
  assert.equal(contract.state, 'running');
  assert.ok(contract.runId);
  assert.ok(contract.deadlineAt);
  assert.ok(contract.updatedAt);

  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'run becomes ready');
  assert.deepEqual(order, ['judge', 'cleanup', 'cli-update', 'note-links', 'memory', 'dream', 'backup']);
  const run = latestWorkdayRun()!;
  assert.equal(run.probe, true);
  assert.deepEqual(run.steps.map((s) => s.id), [...WORKDAY_END_STEPS]);
  assert.ok(run.steps.every((s) => s.state === 'done' || s.state === 'skipped'));
  const ready = JSON.parse(readFileSync(workdayEndContractPath(), 'utf8')) as { state: string; probe: boolean };
  assert.equal(ready.state, 'ready');
  assert.equal(ready.probe, true);
});

test('cleanup stores leftover entries in the step result and never deletes them', async () => {
  const leftoverPath = join(process.env.TIMON_HOME!, 'scratch-keep');
  mkdirSync(leftoverPath, { recursive: true });
  writeFileSync(join(leftoverPath, 'a'), 'x');
  setWorkdayEndDepsForTest({
    now: () => clock,
    sleep: (ms) => new Promise((resolve) => { sleepers.push({ at: clock + ms, resolve }); }),
    listRunningMissions: () => [],
    startGuardTask: async () => ({ ok: true, detail: 'started' }),
    runJudge: async () => ({ detail: 'ok', done: 0, total: 0 }),
    runCleanup: async () => ({
      detail: 'mission purge done; 1 leftover, 1 KB',
      leftovers: {
        workDir: process.env.TIMON_HOME!,
        listedAt: Date.now(),
        entries: [{
          path: leftoverPath, name: 'scratch-keep', kind: 'directory' as const, files: 1, dirs: 0, bytes: 1,
          empty: false, mtimeMs: 0, age: 'forgotten' as const, under: 'scratch',
        }],
        forgotten: [{
          path: leftoverPath, name: 'scratch-keep', kind: 'directory' as const, files: 1, dirs: 0, bytes: 1,
          empty: false, mtimeMs: 0, age: 'forgotten' as const, under: 'scratch',
        }],
        forgottenCount: 1,
        forgottenBytes: 1,
        recentCount: 0,
        truncated: false,
      },
    }),
    runCliUpdateTask: async () => ({ ok: true, detail: 'ok', timedOut: false }),
    runBackup: async () => {
      const out = join(process.env.TIMON_HOME!, 'backups', 'leftover.tar.gz');
      mkdirSync(join(process.env.TIMON_HOME!, 'backups'), { recursive: true });
      writeFileSync(out, 'x');
      return { out, bytes: 1 };
    },
    evaluationOn: () => false,
    judgeOn: () => false,
    advanceBackupNextRun: () => undefined,
  });
  const started = await startWorkdayEnd({ probe: true });
  assert.equal(started.ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'run becomes ready');
  const cleanup = latestWorkdayRun()!.steps.find((s) => s.id === 'cleanup')!;
  assert.equal(cleanup.state, 'done');
  assert.equal(cleanup.result?.leftovers?.forgottenCount, 1);
  assert.ok(existsSync(join(leftoverPath, 'a')), 'cleanup listed only; files stay');
});

test('a failed or timed-out step does not stop the run', async () => {
  const order: string[] = [];
  setWorkdayEndDepsForTest({
    now: () => clock,
    sleep: (ms) => new Promise((resolve) => { sleepers.push({ at: clock + ms, resolve }); }),
    listRunningMissions: () => [],
    startGuardTask: async () => ({ ok: true, detail: 'started' }),
    runJudge: async () => { order.push('judge'); throw new Error('judge boom'); },
    runCleanup: async () => { order.push('cleanup'); return { detail: 'ok' }; },
    runCliUpdateTask: async () => {
      order.push('cli-update');
      return { ok: false, detail: 'still running', timedOut: true };
    },
    runNoteLinks: async () => {
      order.push('note-links');
      return { preview: true, linked: 0, leftWithoutReason: 0, skipped: 0, items: [], detail: 'preview ok' };
    },
    runBackup: async () => {
      order.push('backup');
      const out = join(process.env.TIMON_HOME!, 'backups', 'b.tar.gz');
      mkdirSync(join(process.env.TIMON_HOME!, 'backups'), { recursive: true });
      writeFileSync(out, 'x');
      return { out, bytes: 1 };
    },
    evaluationOn: () => true,
    judgeOn: () => true,
    advanceBackupNextRun: () => undefined,
  });

  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready after failures');
  assert.deepEqual(order, ['judge', 'cleanup', 'cli-update', 'note-links', 'backup']);
  const steps = Object.fromEntries(latestWorkdayRun()!.steps.map((s) => [s.id, s.state]));
  assert.equal(steps.judge, 'failed');
  assert.equal(steps.cleanup, 'done');
  assert.equal(steps['cli-update'], 'timeout');
  assert.equal(steps['note-links'], 'done');
  assert.equal(steps.backup, 'done');
});

test('second start is refused while a run is active', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  setWorkdayEndDepsForTest({
    now: () => clock,
    sleep: (ms) => new Promise((resolve) => { sleepers.push({ at: clock + ms, resolve }); }),
    listRunningMissions: () => [],
    startGuardTask: async () => ({ ok: true, detail: 'started' }),
    runJudge: async () => { await gate; return { detail: 'ok', done: 0, total: 0 }; },
    runCleanup: async () => ({ detail: 'ok' }),
    runCliUpdateTask: async () => ({ ok: true, detail: 'ok', timedOut: false }),
    runBackup: async () => {
      const out = join(process.env.TIMON_HOME!, 'backups', 'c.tar.gz');
      mkdirSync(join(process.env.TIMON_HOME!, 'backups'), { recursive: true });
      writeFileSync(out, 'x');
      return { out, bytes: 1 };
    },
    evaluationOn: () => true,
    judgeOn: () => true,
    advanceBackupNextRun: () => undefined,
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  const second = await startWorkdayEnd({ probe: false });
  assert.equal(second.ok, false);
  if (!second.ok) assert.equal(second.code, 'workday_end_busy');
  release();
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'finish for cleanup');
});

test('cancel lifts the hold and writes cancelled', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  setWorkdayEndDepsForTest({
    now: () => clock,
    sleep: (ms) => new Promise((resolve) => { sleepers.push({ at: clock + ms, resolve }); }),
    listRunningMissions: () => [],
    startGuardTask: async () => ({ ok: true, detail: 'started' }),
    runJudge: async () => { await gate; return { detail: 'ok', done: 0, total: 0 }; },
    runCleanup: async () => ({ detail: 'ok' }),
    runCliUpdateTask: async () => ({ ok: true, detail: 'ok', timedOut: false }),
    runBackup: async () => {
      const out = join(process.env.TIMON_HOME!, 'backups', 'd.tar.gz');
      mkdirSync(join(process.env.TIMON_HOME!, 'backups'), { recursive: true });
      writeFileSync(out, 'x');
      return { out, bytes: 1 };
    },
    evaluationOn: () => true,
    judgeOn: () => true,
    advanceBackupNextRun: () => undefined,
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  assert.equal(isWorkdayEndDispatchHeld(), true);
  const cancelled = cancelWorkdayEnd();
  assert.equal(cancelled.ok, true);
  assert.equal(isWorkdayEndDispatchHeld(), false);
  assert.equal(latestWorkdayRun()?.state, 'cancelled');
  const contract = JSON.parse(readFileSync(workdayEndContractPath(), 'utf8')) as { state: string };
  assert.equal(contract.state, 'cancelled');
  release();
  await flush();
});

test('restart marks unfinished runs interrupted and never restores the hold', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  setWorkdayEndDepsForTest({
    now: () => clock,
    sleep: (ms) => new Promise((resolve) => { sleepers.push({ at: clock + ms, resolve }); }),
    listRunningMissions: () => [],
    startGuardTask: async () => ({ ok: true, detail: 'started' }),
    runJudge: async () => { await gate; return { detail: 'ok', done: 0, total: 0 }; },
    runCleanup: async () => ({ detail: 'ok' }),
    runCliUpdateTask: async () => ({ ok: true, detail: 'ok', timedOut: false }),
    runBackup: async () => {
      const out = join(process.env.TIMON_HOME!, 'backups', 'e.tar.gz');
      mkdirSync(join(process.env.TIMON_HOME!, 'backups'), { recursive: true });
      writeFileSync(out, 'x');
      return { out, bytes: 1 };
    },
    evaluationOn: () => true,
    judgeOn: () => true,
    advanceBackupNextRun: () => undefined,
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  assert.equal(isWorkdayEndDispatchHeld(), true);
  // Simulate a process restart: clear memory, then recover from DB.
  resetWorkdayEndForTest();
  assert.equal(isWorkdayEndDispatchHeld(), false);
  const recovered = recoverWorkdayEndOnBoot();
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0]!.state, 'interrupted');
  assert.equal(isWorkdayEndDispatchHeld(), false);
  assert.equal(workdayEndAllowsDispatch(), true);
  release();
  await flush();
});

test('the 2-hour run limit ends remaining waiting steps', async () => {
  setWorkdayEndDepsForTest({
    now: () => clock,
    sleep: (ms) => new Promise((resolve) => { sleepers.push({ at: clock + ms, resolve }); }),
    listRunningMissions: () => [],
    startGuardTask: async () => ({ ok: true, detail: 'started' }),
    runJudge: async () => {
      clock += 2 * 60 * 60_000 + 1;
      return { detail: 'late', done: 0, total: 0 };
    },
    runCleanup: async () => ({ detail: 'should not run' }),
    runCliUpdateTask: async () => ({ ok: true, detail: 'should not run', timedOut: false }),
    runBackup: async () => ({ out: 'nope', bytes: 1 }),
    evaluationOn: () => true,
    judgeOn: () => true,
    advanceBackupNextRun: () => undefined,
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready at run limit');
  const byId = Object.fromEntries(latestWorkdayRun()!.steps.map((s) => [s.id, s.state]));
  assert.ok(byId.judge === 'done' || byId.judge === 'timeout' || byId.judge === 'failed');
  assert.ok(['timeout', 'skipped', 'waiting'].includes(byId.cleanup));
});

test('successful backup moves next_run_at past the coming night', async () => {
  const before = dbApi.getRoutine(BACKUP_ROUTINE_ID)?.next_run_at ?? 0;
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready after backup');
  const after = dbApi.getRoutine(BACKUP_ROUTINE_ID)?.next_run_at ?? 0;
  assert.ok(after > before || after > clock + 12 * 60 * 60_000);
  assert.equal(latestWorkdayRun()!.steps.find((s) => s.id === 'backup')?.state, 'done');
});

test('dispatcher source respects the workday-end hold gate', () => {
  const dispatcher = readFileSync(new URL('./dispatcher.ts', import.meta.url), 'utf8');
  assert.match(dispatcher, /workdayEndAllowsDispatch/);
  assert.match(dispatcher, /workday-end hold/);
});

test('missions step skips an idle General conversation and still waits on busy work', async () => {
  let running: Array<{ id: string }> = [{ id: 'idle-general' }, { id: 'busy-worker' }];
  const seen: string[] = [];
  setWorkdayEndDepsForTest({
    now: () => clock,
    sleep: (ms) => new Promise((resolve) => { sleepers.push({ at: clock + ms, resolve }); }),
    listRunningMissions: () => running,
    missionNeedsWait: (id) => {
      seen.push(id);
      return id !== 'idle-general';
    },
    startGuardTask: async () => ({ ok: true, detail: 'started' }),
    runJudge: async () => ({ detail: 'ok', done: 0, total: 0 }),
    runCleanup: async () => ({ detail: 'ok' }),
    runCliUpdateTask: async () => ({ ok: true, detail: 'ok', timedOut: false }),
    runBackup: async () => {
      const out = join(process.env.TIMON_HOME!, 'backups', 'idle-g.tar.gz');
      mkdirSync(join(process.env.TIMON_HOME!, 'backups'), { recursive: true });
      writeFileSync(out, 'x');
      return { out, bytes: 1 };
    },
    evaluationOn: () => true,
    judgeOn: () => true,
    advanceBackupNextRun: () => undefined,
  });

  assert.equal((await startWorkdayEnd({ probe: true })).ok, true);
  // Without the skip, the missions step would wait the full 30 minutes on idle-general.
  let polls = 0;
  await waitUntil(() => {
    polls += 1;
    if (polls > 2) running = [{ id: 'idle-general' }];
    return latestWorkdayRun()?.steps.find((s) => s.id === 'missions')?.state === 'done';
  }, 'missions finishes without waiting on the idle General');
  const missions = latestWorkdayRun()!.steps.find((s) => s.id === 'missions')!;
  assert.equal(missions.total, 1, 'only the busy mission was counted');
  assert.equal(missions.done, 1);
  assert.ok(seen.includes('idle-general'));
  assert.ok(seen.includes('busy-worker'));
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'finish the run');
});

test('missions step with only an idle General finishes at once', async () => {
  setWorkdayEndDepsForTest({
    now: () => clock,
    sleep: (ms) => new Promise((resolve) => { sleepers.push({ at: clock + ms, resolve }); }),
    listRunningMissions: () => [{ id: 'only-idle-general' }],
    missionNeedsWait: () => false,
    startGuardTask: async () => ({ ok: true, detail: 'started' }),
    runJudge: async () => ({ detail: 'ok', done: 0, total: 0 }),
    runCleanup: async () => ({ detail: 'ok' }),
    runCliUpdateTask: async () => ({ ok: true, detail: 'ok', timedOut: false }),
    runBackup: async () => {
      const out = join(process.env.TIMON_HOME!, 'backups', 'only-idle.tar.gz');
      mkdirSync(join(process.env.TIMON_HOME!, 'backups'), { recursive: true });
      writeFileSync(out, 'x');
      return { out, bytes: 1 };
    },
    evaluationOn: () => true,
    judgeOn: () => true,
    advanceBackupNextRun: () => undefined,
  });
  assert.equal((await startWorkdayEnd({ probe: true })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.steps.find((s) => s.id === 'missions')?.state === 'done', 'missions done at once');
  const missions = latestWorkdayRun()!.steps.find((s) => s.id === 'missions')!;
  assert.equal(missions.total, 0);
  assert.match(missions.detail, /no running missions/);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'finish');
});

function studioDeps(studioUploading: () => boolean): void {
  setWorkdayEndDepsForTest({
    now: () => clock,
    sleep: (ms) => new Promise((resolve) => { sleepers.push({ at: clock + ms, resolve }); }),
    listRunningMissions: () => [],
    missionNeedsWait: () => false,
    studioUploading,
    startGuardTask: async () => ({ ok: true, detail: 'started' }),
    runJudge: async () => ({ detail: 'ok', done: 0, total: 0 }),
    runCleanup: async () => ({ detail: 'ok' }),
    runCliUpdateTask: async () => ({ ok: true, detail: 'ok', timedOut: false }),
    runBackup: async () => {
      const out = join(process.env.TIMON_HOME!, 'backups', 'studio-g.tar.gz');
      mkdirSync(join(process.env.TIMON_HOME!, 'backups'), { recursive: true });
      writeFileSync(out, 'x');
      return { out, bytes: 1 };
    },
    evaluationOn: () => true,
    judgeOn: () => true,
    advanceBackupNextRun: () => undefined,
  });
}

test('missions step lets a running studio upload finish first', async () => {
  let uploading = true;
  studioDeps(() => uploading);
  assert.equal((await startWorkdayEnd({ probe: true })).ok, true);
  let polls = 0;
  await waitUntil(() => {
    polls += 1;
    if (polls > 3) uploading = false;
    return latestWorkdayRun()?.steps.find((s) => s.id === 'missions')?.state === 'done';
  }, 'the missions step ends once the upload is over');
  assert.ok(polls > 3, 'it waited while the upload ran');
  const missions = latestWorkdayRun()!.steps.find((s) => s.id === 'missions')!;
  assert.deepEqual([missions.done, missions.total], [1, 1]);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'finish the run');
});

test('missions step waits for a studio upload that a running mission starts after the step began', async () => {
  let missionRuns = true;
  let uploading = false;
  withDeps({
    listRunningMissions: () => (missionRuns ? [{ id: 'general-1' }] : []),
    missionNeedsWait: () => true,
    studioUploading: () => uploading,
  });
  assert.equal((await startWorkdayEnd({ probe: true })).ok, true);
  const missions = () => latestWorkdayRun()!.steps.find((s) => s.id === 'missions')!;
  // The General hands the job in and ends its turn while the upload is still on.
  uploading = true;
  missionRuns = false;
  let polls = 0;
  let endedDuringUpload = false;
  await waitUntil(() => {
    polls += 1;
    if (uploading && missions().state === 'done') endedDuringUpload = true;
    if (polls > 6) uploading = false;
    return missions().state === 'done';
  }, 'the missions step ends once the late upload is over');
  assert.equal(endedDuringUpload, false, 'the step must not end while the upload runs');
  assert.deepEqual([missions().done, missions().total], [2, 2]);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'finish the run');
});

/** Moves the fake clock in steps until the check holds (a minute of the step is 12 steps). */
async function stepUntil(pred: () => boolean, label: string, maxMs = 40 * 60_000): Promise<void> {
  for (let spent = 0; spent <= maxMs; spent += 5_000) {
    if (pred()) return;
    advance(5_000);
    await new Promise((r) => setImmediate(r));
  }
  assert.fail(label);
}

test('missions step waits for an open picture order at the Dot, collects every minute, and ends when the pictures are there', async () => {
  let polls = 0;
  let uploading = false;
  let open = true;
  withDeps({
    studioUploading: () => uploading,
    studioDot: {
      pending: () => open,
      // The third collection brings the last picture: the studio moves the job on, so its upload starts at once.
      poll: async () => { polls += 1; if (polls === 3) { open = false; uploading = true; } },
    },
  });
  const started = clock;
  assert.equal((await startWorkdayEnd({ probe: true })).ok, true);
  const missions = () => latestWorkdayRun()!.steps.find((s) => s.id === 'missions')!;
  await stepUntil(() => polls === 3 && uploading, 'three collections');
  assert.ok(clock - started >= 120_000, 'one collection a minute, not faster');
  assert.notEqual(missions().state, 'done', 'the step holds while the upload that follows runs');
  uploading = false;
  await stepUntil(() => missions().state === 'done', 'the step ends after the upload');
  assert.equal(missions().state, 'done');
  await stepUntil(() => latestWorkdayRun()?.state === 'ready', 'finish the run');
});

test('missions step does not wait longer than its limit for a picture order that stays open', async () => {
  let polls = 0;
  withDeps({
    studioUploading: () => false,
    studioDot: { pending: () => true, poll: async () => { polls += 1; } },
  });
  const started = clock;
  assert.equal((await startWorkdayEnd({ probe: true })).ok, true);
  const missions = () => latestWorkdayRun()!.steps.find((s) => s.id === 'missions')!;
  await stepUntil(() => missions().state !== 'running', 'the step gives up at its limit');
  assert.equal(missions().state, 'timeout');
  assert.ok(clock - started <= 31 * 60_000, `limit not raised: ${(clock - started) / 60_000} minutes`);
  assert.ok(polls >= 28 && polls <= 32, `about one collection a minute (${polls})`);
  await stepUntil(() => latestWorkdayRun()?.state === 'ready', 'then the PC is shut down as usual');
});

test('missions step with no open picture order asks nothing and ends at once', async () => {
  let polls = 0;
  withDeps({ studioUploading: () => false, studioDot: { pending: () => false, poll: async () => { polls += 1; } } });
  assert.equal((await startWorkdayEnd({ probe: true })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.steps.find((s) => s.id === 'missions')?.state === 'done', 'missions done at once');
  assert.equal(polls, 0);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'finish');
});

test('missions step does not wait for a studio job that computes at Kaggle (no upload running)', async () => {
  studioDeps(() => false);
  assert.equal((await startWorkdayEnd({ probe: true })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.steps.find((s) => s.id === 'missions')?.state === 'done', 'missions done at once');
  assert.equal(latestWorkdayRun()!.steps.find((s) => s.id === 'missions')!.total, 0);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'finish');
});

test('contract file is written under TIMON_HOME/tmp', async () => {
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  assert.equal(existsSync(workdayEndContractPath()), true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
});

type Deps = NonNullable<Parameters<typeof setWorkdayEndDepsForTest>[0]>;

/** The default test deps with some parts replaced. */
function withDeps(over: Partial<Deps>): void {
  setWorkdayEndDepsForTest({
    now: () => clock,
    sleep: (ms) => new Promise((resolve) => { sleepers.push({ at: clock + ms, resolve }); }),
    listRunningMissions: () => [],
    startGuardTask: async () => ({ ok: true, detail: 'started' }),
    runJudge: async () => ({ detail: 'judged', done: 1, total: 1 }),
    runCleanup: async () => ({ detail: 'cleaned' }),
    runCliUpdateTask: async () => ({ ok: true, detail: 'cli ok', timedOut: false }),
    runBackup: async () => {
      const dir = join(process.env.TIMON_HOME!, 'backups');
      mkdirSync(dir, { recursive: true });
      const out = join(dir, 'timon-extra.tar.gz');
      writeFileSync(out, 'archive-bytes');
      return { out, bytes: 13 };
    },
    evaluationOn: () => true,
    judgeOn: () => true,
    advanceBackupNextRun: () => undefined,
    releaseAfterMs: () => 5_000,
    ...over,
  });
}

function contractState(): string {
  return (JSON.parse(readFileSync(workdayEndContractPath(), 'utf8')) as { state: string }).state;
}

const realWait = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

test('1: a cancelled run stays cancelled when a quick new start follows and the old loop wakes up', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let calls = 0;
  let cleanups = 0;
  withDeps({
    runJudge: async () => { calls += 1; if (calls === 1) await gate; return { detail: 'ok', done: 0, total: 0 }; },
    runCleanup: async () => { cleanups += 1; return { detail: 'ok' }; },
  });
  const first = await startWorkdayEnd({ probe: false });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  await flush();
  cancelWorkdayEnd();
  const second = await startWorkdayEnd({ probe: false });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  await waitUntil(() => getWorkdayRun(second.run.id)?.state === 'ready', 'second run ready');
  assert.equal(cleanups, 1);
  release();
  await flush();
  assert.equal(getWorkdayRun(first.run.id)?.state, 'cancelled', 'the old loop left its row alone');
  assert.equal(cleanups, 1, 'the old loop went no further');
  assert.equal(getWorkdayRun(second.run.id)?.state, 'ready');
  assert.equal(contractState(), 'ready', 'and the contract belongs to the new run');
  assert.equal(isWorkdayEndDispatchHeld(), true, 'and so does the hold');
});

test('2: a cancel while the guard task starts is not lost', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let judged = 0;
  withDeps({
    startGuardTask: async () => { await gate; return { ok: true, detail: 'started' }; },
    runJudge: async () => { judged += 1; return { detail: 'ok', done: 0, total: 0 }; },
  });
  const pending = startWorkdayEnd({ probe: false });
  const id = latestWorkdayRun()!.id;
  assert.equal(cancelWorkdayEnd().ok, true);
  release();
  await pending;
  await flush();
  assert.equal(getWorkdayRun(id)?.state, 'cancelled');
  assert.equal(judged, 0, 'no step started');
  assert.equal(isWorkdayEndDispatchHeld(), false, 'no hold set');
  assert.equal(contractState(), 'cancelled');
});

test('3: the hold and the active run are released after ready, so a new start works', async () => {
  withDeps({ releaseAfterMs: (probe) => (probe ? 30 : 60_000) });
  assert.equal((await startWorkdayEnd({ probe: true })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.equal(isWorkdayEndDispatchHeld(), true, 'held during the countdown');
  assert.equal((await startWorkdayEnd({ probe: true })).ok, false);
  await realWait(120);
  assert.equal(isWorkdayEndDispatchHeld(), false);
  assert.equal(workdayEndStatus().current, null);
  const again = await startWorkdayEnd({ probe: true });
  assert.equal(again.ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready again');
});

test('3: the default release is 3 minutes for a trial and 10 for a real run', async () => {
  const seen: Array<[boolean, number | undefined]> = [];
  // Without the injection the timer would be real and long: only the defaults are read through a stub.
  withDeps({ releaseAfterMs: undefined });
  const timers: number[] = [];
  const original = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    if (ms === 3 * 60_000 || ms === 10 * 60_000) { timers.push(ms); return { unref() {} } as unknown as NodeJS.Timeout; }
    return original(fn, ms);
  }) as typeof setTimeout;
  try {
    for (const probe of [true, false]) {
      assert.equal((await startWorkdayEnd({ probe })).ok, true);
      await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
      cancelWorkdayEnd();
      resetWorkdayEndForTest();
      withDeps({ releaseAfterMs: undefined });
    }
  } finally {
    globalThis.setTimeout = original;
  }
  void seen;
  assert.deepEqual(timers, [3 * 60_000, 10 * 60_000]);
});

test('4: a restart leaves the contract alone; a cancel afterwards still stops the guard', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  withDeps({ runJudge: async () => { await gate; return { detail: 'ok', done: 0, total: 0 }; } });
  const started = await startWorkdayEnd({ probe: false });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  resetWorkdayEndForTest();
  withDeps({});
  const recovered = recoverWorkdayEndOnBoot();
  assert.equal(recovered[0]?.state, 'interrupted');
  assert.equal(contractState(), 'running', 'the guard sees it go stale and powers off');
  assert.equal(cancelWorkdayEnd().ok, true);
  assert.equal(contractState(), 'cancelled', 'the person can still stop it');
  assert.equal(getWorkdayRun(started.run.id)?.state, 'interrupted', 'the row tells what happened');
  release();
  await flush();
});

test('4: cancel on a cancelled run is a no-op; on an old ready run only the contract changes', async () => {
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  const id = latestWorkdayRun()!.id;
  resetWorkdayEndForTest(); // a later process: the run is no longer ours
  withDeps({});
  assert.equal(cancelWorkdayEnd().ok, true);
  assert.equal(getWorkdayRun(id)?.state, 'ready', 'a successful old run is no false report');
  assert.equal(contractState(), 'cancelled');
  const before = getWorkdayRun(id);
  assert.equal(cancelWorkdayEnd().ok, true);
  assert.deepEqual(getWorkdayRun(id), before);
});

test('5: after a restart a ready run is not current; a live guard keeps cancel on offer', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  withDeps({ runJudge: async () => { await gate; return { detail: 'ok', done: 0, total: 0 }; } });
  const started = await startWorkdayEnd({ probe: false });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  assert.equal(workdayEndStatus().current?.id, started.run.id);
  assert.equal(workdayEndStatus().cancellable, true);
  resetWorkdayEndForTest();
  withDeps({});
  recoverWorkdayEndOnBoot();
  assert.equal(workdayEndStatus().current, null);
  assert.equal(workdayEndStatus().cancellable, false, 'no guard, nothing to stop');
  const guard = (state: string, at: string): void => writeFileSync(workdayEndGuardPath(), JSON.stringify({
    runId: started.run.id, state, shutdownAt: null, reason: '', at,
  }));
  guard('countdown', new Date(clock + 1_000).toISOString());
  assert.equal(workdayEndStatus().cancellable, true);
  guard('off', new Date(clock + 1_000).toISOString());
  assert.equal(workdayEndStatus().cancellable, false);
  guard('watching', new Date(clock - 86_400_000).toISOString());
  clock += 3 * 60 * 60_000; // past the run's deadline, and the file is older than this boot
  assert.equal(workdayEndStatus().cancellable, false, 'a guard file left from long ago');
  release();
  await flush();
});

test('6: the steps before the backup leave it its time', async () => {
  const ran: string[] = [];
  withDeps({
    runJudge: async () => { clock += 105 * 60_000; return { detail: 'slow', done: 0, total: 0 }; },
    runCleanup: async () => { ran.push('cleanup'); return { detail: 'ok' }; },
    runCliUpdateTask: async () => { ran.push('cli'); return { ok: true, detail: 'ok', timedOut: false }; },
    runBackup: async () => {
      ran.push('backup');
      const out = join(process.env.TIMON_HOME!, 'backups', 'late.tar.gz');
      mkdirSync(join(process.env.TIMON_HOME!, 'backups'), { recursive: true });
      writeFileSync(out, 'x');
      return { out, bytes: 1 };
    },
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.deepEqual(ran, ['backup']);
  const steps = Object.fromEntries(latestWorkdayRun()!.steps.map((x) => [x.id, x.state]));
  assert.equal(steps.cleanup, 'timeout');
  assert.equal(steps['cli-update'], 'timeout');
  assert.equal(steps.backup, 'done');
});

test('7: a backup advance made in the afternoon skips the next night', () => {
  const afternoon = new Date(2026, 11, 15, 14, 0, 0).getTime();
  clock = afternoon;
  withDeps({});
  defaultAdvanceBackupNextRun();
  const next = dbApi.getRoutine(BACKUP_ROUTINE_ID)!.next_run_at!;
  assert.ok(next >= afternoon + 24 * 60 * 60_000, 'the 03:30 of tomorrow is 13.5 h away and would run again');
  assert.equal(new Date(next).getHours(), 3);
});

test('8: a finished task with a result other than 0 is a failure', async () => {
  const run = async (result: number | null) => {
    let t = 0;
    return runScheduledTaskAndWait('Task', {
      deadlineAt: 1_000_000,
      now: () => t,
      sleep: async (ms) => { t += ms; },
      start: async () => ({ ok: true, detail: 'started' }),
      query: async () => ({
        ok: true,
        detail: 'ok',
        snap: { state: 3, lastRunTime: t === 0 ? 'before' : 'after', lastTaskResult: result },
      }),
    });
  };
  const failed = await run(1);
  assert.equal(failed.ok, false);
  assert.match(failed.detail, /result 1/);
  assert.equal((await run(0)).ok, true);
});

test('9: the judge step shows its progress and is told to stop on cancel and on the time limit', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let hooksSeen: { stopped: () => boolean } | null = null;
  withDeps({
    runJudge: async (hooks) => {
      hooksSeen = hooks;
      hooks.onProgress(5, 12);
      await gate;
      return { detail: 'ok', done: 5, total: 12 };
    },
  });
  const started = await startWorkdayEnd({ probe: false });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  await waitUntil(() => getWorkdayRun(started.run.id)?.steps.find((x) => x.id === 'judge')?.done === 5, 'progress shown');
  const judge = getWorkdayRun(started.run.id)!.steps.find((x) => x.id === 'judge')!;
  assert.deepEqual([judge.done, judge.total], [5, 12]);
  assert.equal(hooksSeen!.stopped(), false);
  cancelWorkdayEnd();
  assert.equal(hooksSeen!.stopped(), true);
  release();
  await flush();
});

test('9: the judge is told to stop at the step time limit', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let hooksSeen: { stopped: () => boolean } | null = null;
  withDeps({ runJudge: async (hooks) => { hooksSeen = hooks; await gate; return { detail: 'ok', done: 0, total: 0 }; } });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => hooksSeen !== null, 'judge running');
  assert.equal(hooksSeen!.stopped(), false);
  clock += 46 * 60_000;
  assert.equal(hooksSeen!.stopped(), true);
  release();
  await flush();
});

test('9: an unasked judge step names the daily limit and does not claim that nothing waited', () => {
  assert.match(emptyJudgeDetail({ today: 10, cap: 10 }), /^daily limit of model opinions reached/);
  assert.match(emptyJudgeDetail({ today: 3, cap: 10 }), /^nothing to judge/);
});

// ── memory and dream steps ────────────────────────────────────────────────────────────────

function backupStub(name: string): NonNullable<Deps['runBackup']> {
  return async () => {
    const dir = join(process.env.TIMON_HOME!, 'backups');
    mkdirSync(dir, { recursive: true });
    const out = join(dir, name);
    writeFileSync(out, 'x');
    return { out, bytes: 1 };
  };
}

const stateOf = (id: string): string => latestWorkdayRun()!.steps.find((s) => s.id === id)!.state;
const stepOf = (id: string) => latestWorkdayRun()!.steps.find((s) => s.id === id)!;

test('thinking steps: memory then dream run after note-links and before the backup, with their own limits', () => {
  assert.deepEqual([...WORKDAY_END_STEPS].slice(-6), ['memory', 'dream', 'adviser', 'night', 'backup', 'backup-check']);
  assert.equal(STEP_LIMIT_MS.memory, 20 * 60_000);
  assert.equal(STEP_LIMIT_MS.dream, 30 * 60_000);
  assert.equal(STEP_LIMIT_MS.adviser, 15 * 60_000);
  assert.equal(RUN_LIMIT_MS, 2 * 60 * 60_000);
});

test('thinking steps: what the pass says is stored, and a throw fails only that step', async () => {
  withDeps({
    runMemory: async () => ({ state: 'done', detail: '3 proposal(s) for 2 project(s)', done: 2, total: 2 }),
    runDream: async () => { throw new Error('dream boom'); },
    runBackup: backupStub('think-1.tar.gz'),
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.deepEqual([stepOf('memory').state, stepOf('memory').detail, stepOf('memory').done, stepOf('memory').total],
    ['done', '3 proposal(s) for 2 project(s)', 2, 2]);
  assert.deepEqual([stateOf('dream'), stepOf('dream').detail], ['failed', 'dream boom']);
  assert.equal(stateOf('backup'), 'done');
});

test('thinking steps: the backup runs also when memory and dream hang', async () => {
  const t0 = clock;
  const ran: string[] = [];
  withDeps({
    // Leaves 50 ms before the time kept for the backup: the two hanging steps are cut by their real timers.
    runCleanup: async () => { clock = t0 + 95 * 60_000 - 50; return { detail: 'cleaned' }; },
    runMemory: () => new Promise(() => { ran.push('memory'); }),
    runDream: () => new Promise(() => { ran.push('dream'); }),
    runBackup: async () => { ran.push('backup'); return backupStub('think-2.tar.gz')(); },
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  // The step limits are real timers (50 ms left), so wait in real time.
  for (let i = 0; i < 150 && latestWorkdayRun()?.state !== 'ready'; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(latestWorkdayRun()?.state, 'ready', 'ready although both hang');
  assert.deepEqual(ran, ['memory', 'dream', 'backup']);
  assert.deepEqual([stateOf('memory'), stepOf('memory').detail], ['timeout', 'time limit reached']);
  assert.equal(stateOf('dream'), 'timeout');
  assert.equal(stateOf('backup'), 'done');
});

test('thinking steps: when time is short only memory and dream are cut, and the backup keeps its time', async () => {
  const ran: string[] = [];
  withDeps({
    runJudge: async () => { clock += 101 * 60_000; return { detail: 'slow', done: 0, total: 0 }; },
    runCleanup: async () => { ran.push('cleanup'); return { detail: 'ok' }; },
    runMemory: async () => { ran.push('memory'); return { state: 'done', detail: 'x', done: null, total: null }; },
    runDream: async () => { ran.push('dream'); return { state: 'done', detail: 'x', done: null, total: null }; },
    runBackup: async () => { ran.push('backup'); return backupStub('think-3.tar.gz')(); },
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.deepEqual(ran, ['backup']);
  assert.equal(stateOf('memory'), 'timeout');
  assert.equal(stepOf('dream').detail, 'left out: the time is kept for the backup');
  assert.equal(stateOf('backup'), 'done');
});

const adviserSummary = {
  rules: { adopted: 12, dropped: 9, asked: 1, waiting: 0 },
  leftovers: { trashed: 99, left: 0, asked: 0, unchecked: 0 },
  ideas: { dropped: 0, kept: 0 },
  asked: 1,
  waitingRules: 0,
  entries: [{ kind: 'rule' as const, decision: 'adopt', label: 'Run the formatter.', reason: 'general' }],
};

test('adviser step: runs after dreaming and before the backup, and its decisions are stored for the report', async () => {
  const order: string[] = [];
  withDeps({
    runDream: async () => { order.push('dream'); return { state: 'skipped', detail: 'improve: no recent work', done: null, total: null }; },
    runAdviser: async () => { order.push('adviser'); return { state: 'done', detail: 'adviser: 12 rule(s) adopted, 9 dropped, 1 asked', done: null, total: null, result: adviserSummary }; },
    runBackup: async () => { order.push('backup'); return backupStub('adviser-1.tar.gz')(); },
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.deepEqual(order, ['dream', 'adviser', 'backup']);
  assert.equal(stateOf('adviser'), 'done');
  // Read back from the stored row, as the morning report does after a restart.
  assert.deepEqual(getWorkdayRun(latestWorkdayRun()!.id)!.steps.find((x) => x.id === 'adviser')!.result?.adviser, adviserSummary);
});

test('adviser step: a failure never stops the backup', async () => {
  withDeps({
    runAdviser: async () => { throw new Error('adviser boom'); },
    runBackup: backupStub('adviser-2.tar.gz'),
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.deepEqual([stateOf('adviser'), stepOf('adviser').detail], ['failed', 'adviser boom']);
  assert.equal(stateOf('backup'), 'done');
});

test('adviser step: a hang is cut by its limit, and what was decided before stays in the report', async () => {
  const t0 = clock;
  withDeps({
    runCleanup: async () => { clock = t0 + 95 * 60_000 - 50; return { detail: 'cleaned' }; },
    runAdviser: (hooks) => new Promise(() => { hooks.onPartial?.({ ...adviserSummary, rules: { ...adviserSummary.rules, adopted: 3 } }); }),
    runBackup: backupStub('adviser-3.tar.gz'),
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  for (let i = 0; i < 150 && latestWorkdayRun()?.state !== 'ready'; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(latestWorkdayRun()?.state, 'ready');
  assert.equal(stateOf('adviser'), 'timeout');
  assert.equal(stepOf('adviser').result?.adviser?.rules.adopted, 3, 'applied before the limit: reported');
  assert.equal(stateOf('backup'), 'done');
});

test('adviser step: when time is short it is cut and the backup keeps its time', async () => {
  const ran: string[] = [];
  withDeps({
    runJudge: async () => { clock += 101 * 60_000; return { detail: 'slow', done: 0, total: 0 }; },
    runAdviser: async () => { ran.push('adviser'); return { state: 'done', detail: 'x', done: null, total: null }; },
    runBackup: async () => { ran.push('backup'); return backupStub('adviser-4.tar.gz')(); },
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.deepEqual(ran, ['backup']);
  assert.equal(stepOf('adviser').detail, 'left out: the time is kept for the backup');
});

test('thinking steps: a cancel or the step time limit tells the pass to stop before its next call', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let seen: { stopped: () => boolean } | null = null;
  withDeps({
    runMemory: async (hooks) => {
      seen = hooks;
      hooks.onProgress?.(1, 4);
      await gate;
      return { state: 'done', detail: 'x', done: null, total: null };
    },
  });
  const started = await startWorkdayEnd({ probe: false });
  assert.equal(started.ok, true);
  if (!started.ok) return;
  await waitUntil(() => getWorkdayRun(started.run.id)?.steps.find((x) => x.id === 'memory')?.done === 1, 'progress shown');
  const shown = getWorkdayRun(started.run.id)!.steps.find((x) => x.id === 'memory')!;
  assert.deepEqual([shown.done, shown.total], [1, 4]);
  assert.equal(seen!.stopped(), false);
  clock += 21 * 60_000;
  assert.equal(seen!.stopped(), true, 'past the 20 minutes of the step');
  clock -= 21 * 60_000;
  assert.equal(seen!.stopped(), false);
  cancelWorkdayEnd();
  assert.equal(seen!.stopped(), true, 'cancelled');
  release();
  await flush();
});

test('thinking steps: left alone, the real passes report why they asked nothing', async () => {
  withDeps({ runBackup: backupStub('think-4.tar.gz') });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.deepEqual([stateOf('memory'), stepOf('memory').detail], ['skipped', 'no new facts']);
  assert.equal(stateOf('dream'), 'skipped');
  assert.match(stepOf('dream').detail, /^improve: no recent work/);
  assert.equal(stepOf('dream').done, null);
});

test('a run stored before the thinking steps existed still loads and shows its own steps, also after a restart', async () => {
  const id = `old-${sequence}`;
  const old = ['missions', 'judge', 'cleanup', 'cli-update', 'note-links', 'backup'].map((sid) => ({
    id: sid, state: 'done', startedAt: null, endedAt: null, detail: `${sid} ok`, done: null, total: null,
  }));
  db.prepare(
    `INSERT INTO workday_end_runs (id, state, probe, started_at, ended_at, deadline_at, steps_json, report_dismissed)
     VALUES (?, 'ready', 0, ?, ?, ?, ?, 0)`,
  ).run(id, new Date(clock).toISOString(), new Date(clock + 60_000).toISOString(), new Date(clock + 7_200_000).toISOString(), JSON.stringify(old));
  const loaded = getWorkdayRun(id)!;
  assert.deepEqual(loaded.steps.map((s) => s.id), ['missions', 'judge', 'cleanup', 'cli-update', 'note-links', 'backup']);
  assert.ok(loaded.steps.every((s) => s.state === 'done'), 'no step that waits for ever');
  recoverWorkdayEndOnBoot();
  assert.equal(getWorkdayRun(id)!.state, 'ready');
  assert.equal(latestWorkdayRun()!.id, id);
  // An old run that was still running at the restart ends as interrupted and keeps its own steps.
  const running = `old-running-${sequence}`;
  db.prepare(
    `INSERT INTO workday_end_runs (id, state, probe, started_at, ended_at, deadline_at, steps_json, report_dismissed)
     VALUES (?, 'running', 0, ?, NULL, ?, ?, 0)`,
  ).run(running, new Date(clock + 1000).toISOString(), new Date(clock + 7_200_000).toISOString(),
    JSON.stringify(old.map((s, i) => (i < 2 ? s : { ...s, state: i === 2 ? 'running' : 'waiting' }))));
  recoverWorkdayEndOnBoot();
  const after = getWorkdayRun(running)!;
  assert.equal(after.state, 'interrupted');
  assert.equal(after.steps.length, 6);
  assert.deepEqual(after.steps.map((s) => s.state), ['done', 'done', 'failed', 'skipped', 'skipped', 'skipped']);
});

test('unsaved step: runs after note-links and before the memory, stores its result, a throw fails only that step', async () => {
  const order: string[] = [];
  const result = { checked: 2, clean: 1, unreadable: 0, noRemote: 0, projects: [{ slug: 'p', state: 'unsaved' as const, uncommitted: 2, unpushed: 1, noRemote: false }] };
  withDeps({
    runNoteLinks: async () => { order.push('note-links'); return { preview: true, linked: 0, leftWithoutReason: 0, skipped: 0, items: [], detail: 'x' }; },
    runUnsaved: async (hooks) => {
      order.push('unsaved');
      hooks.onProgress?.(1, 2);
      return { state: 'done', detail: '1 of 2 project(s) with unsaved work', done: 2, total: 2, result };
    },
    runMemory: async () => { order.push('memory'); return { state: 'done', detail: 'x', done: null, total: null }; },
    runBackup: backupStub('unsaved-1.tar.gz'),
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.deepEqual(order, ['note-links', 'unsaved', 'memory']);
  assert.deepEqual([stateOf('unsaved'), stepOf('unsaved').detail, stepOf('unsaved').done], ['done', '1 of 2 project(s) with unsaved work', 2]);
  assert.deepEqual(stepOf('unsaved').result?.unsaved, result);
  // Still there after a restart.
  recoverWorkdayEndOnBoot();
  assert.deepEqual(latestWorkdayRun()!.steps.find((s) => s.id === 'unsaved')!.result?.unsaved, result);

  resetWorkdayEndForTest();
  clock += 3_600_000;
  withDeps({ runUnsaved: async () => { throw new Error('git boom'); }, runBackup: backupStub('unsaved-2.tar.gz') });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready again');
  assert.deepEqual([stateOf('unsaved'), stepOf('unsaved').detail], ['failed', 'git boom']);
  assert.equal(stateOf('backup'), 'done');
});

test('news step: runs after unsaved and before the memory, stores its proposals, can be cut first when time is short', async () => {
  const order: string[] = [];
  const result = { repos: 1, releases: 2, proposals: [{ repo: 'o/r', tag: 'v3', title: 'Use the flag', why: 'It helps.', effort: 'small' as const, url: 'https://github.com/o/r/releases/tag/v3' }] };
  withDeps({
    runUnsaved: async () => { order.push('unsaved'); return { state: 'skipped', detail: 'no project is a git repository', done: null, total: null, result: null }; },
    runNews: async (hooks) => {
      order.push('news');
      assert.equal(hooks.stopped(), false);
      return { state: 'done', detail: '1 proposal(s) from 2 new release(s)', done: null, total: null, result };
    },
    runMemory: async () => { order.push('memory'); return { state: 'done', detail: 'x', done: null, total: null }; },
    runBackup: backupStub('news-1.tar.gz'),
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.deepEqual(order, ['unsaved', 'news', 'memory']);
  assert.deepEqual(stepOf('news').result?.news, result);
  assert.deepEqual(WORKDAY_END_STEPS.slice(5, 9), ['unsaved', 'finish', 'news', 'memory']);

  resetWorkdayEndForTest();
  clock += 3_600_000;
  const ran: string[] = [];
  withDeps({
    runJudge: async () => { clock += 101 * 60_000; return { detail: 'slow', done: 0, total: 0 }; },
    runNews: async () => { ran.push('news'); return { state: 'done', detail: 'x', done: null, total: null, result: null }; },
    runBackup: async () => { ran.push('backup'); return backupStub('news-2.tar.gz')(); },
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready again');
  assert.deepEqual(ran, ['backup']);
  assert.equal(stateOf('news'), 'timeout');
  assert.equal(stateOf('backup'), 'done');
});

test('news step: a throw fails only that step; the real step with nothing watched says so', async () => {
  withDeps({ runNews: async () => { throw new Error('news boom'); }, runBackup: backupStub('news-3.tar.gz') });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.deepEqual([stateOf('news'), stepOf('news').detail], ['failed', 'news boom']);
  assert.equal(stateOf('backup'), 'done');

  resetWorkdayEndForTest();
  clock += 3_600_000;
  withDeps({ runBackup: backupStub('news-4.tar.gz') });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready again');
  assert.deepEqual([stateOf('news'), stepOf('news').detail], ['skipped', 'no repositories are watched (TIMON_BRIEFING_WATCH is empty)']);
});

test('backup check: runs right after the backup on that archive, with the counts read before and after it', async () => {
  const order: string[] = [];
  let asked: { archive: string; bytes: number; counts: Record<string, { min: number; max: number }>; timeoutMs: number } | null = null;
  let reading = 0;
  withDeps({
    rowCounts: () => { reading += 1; return { missions: reading === 1 ? 4 : 6, tasks: 2 }; },
    runBackup: async () => { order.push('backup'); return backupStub('check-1.tar.gz')(); },
    runBackupCheck: async (opts) => { order.push('check'); asked = opts; return { state: 'done', detail: 'archive read to its end' }; },
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.deepEqual(order, ['backup', 'check']);
  assert.deepEqual(asked!.counts, { missions: { min: 4, max: 6 }, tasks: { min: 2, max: 2 } });
  assert.ok(asked!.archive.endsWith('check-1.tar.gz'));
  assert.equal(stateOf('backup-check'), 'done');
  assert.deepEqual(latestWorkdayRun()!.steps.map((s) => s.id).slice(-2), ['backup', 'backup-check']);
});

test('backup check: a failed backup means nothing to check, said plainly', async () => {
  let ran = false;
  withDeps({
    runBackup: async () => { throw new Error('disk full'); },
    runBackupCheck: async () => { ran = true; return { state: 'done', detail: 'x' }; },
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.equal(ran, false);
  assert.deepEqual([stateOf('backup'), stateOf('backup-check')], ['failed', 'skipped']);
  assert.equal(stepOf('backup-check').detail, 'no new archive to check: the backup did not finish');
});

test('backup check: a failed check is a failed step and one visible alert; older backups are not touched', async () => {
  withDeps({
    runBackup: backupStub('check-3.tar.gz'),
    runBackupCheck: async () => ({ state: 'failed', detail: 'archive could not be read to its end (unexpected end); not a full restore test' }),
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.equal(stateOf('backup-check'), 'failed');
  assert.equal(stateOf('backup'), 'done');
  const alerts = dbApi.listActiveNotificationsByAnchorPrefix('backup:check', 'alert');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]!.title, 'Backup check failed');
  assert.equal(existsSync(join(process.env.TIMON_HOME!, 'backups', 'check-3.tar.gz')), true);
  // A check that throws is also a failed step.
  resetWorkdayEndForTest();
  clock += 3_600_000;
  withDeps({ runBackup: backupStub('check-4.tar.gz'), runBackupCheck: async () => { throw new Error('boom'); } });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready again');
  assert.equal(stateOf('backup-check'), 'failed');
  assert.match(stepOf('backup-check').detail, /^the check could not run \(boom\)/);
});

test('backup check: a skipped check raises no alert', async () => {
  const before = dbApi.listActiveNotificationsByAnchorPrefix('backup:check', 'alert').length;
  withDeps({
    runBackup: backupStub('check-5.tar.gz'),
    runBackupCheck: async () => ({ state: 'skipped', detail: 'not enough free space for the check (1 MiB free, about 90 MiB needed); not a full restore test' }),
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.equal(stateOf('backup-check'), 'skipped');
  assert.equal(dbApi.listActiveNotificationsByAnchorPrefix('backup:check', 'alert').length, before);
});

test('backup check: the backup stops early enough that the check keeps its own time', async () => {
  let asked = -1;
  withDeps({
    // The judge uses up the time up to the last moment the backup may still start.
    runJudge: async () => { clock += 114 * 60_000; return { detail: 'slow', done: 0, total: 0 }; },
    runBackup: async () => { clock += 2 * 60_000; return backupStub('check-6.tar.gz')(); },
    runBackupCheck: async (opts) => { asked = opts.timeoutMs; return { state: 'done', detail: 'x' }; },
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.equal(stateOf('backup'), 'done');
  assert.equal(stateOf('backup-check'), 'done');
  assert.ok(asked > 0 && asked <= 4 * 60_000, `the check was given ${asked} ms, at most what is left of the run`);
  assert.equal(STEP_LIMIT_MS['backup-check'], 5 * 60_000);
});

test('an old run stored before the check existed loads with its own steps', () => {
  const id = `old-check-${sequence}`;
  const old = ['missions', 'judge', 'cleanup', 'cli-update', 'note-links', 'memory', 'dream', 'backup'].map((sid) => ({
    id: sid, state: 'done', startedAt: null, endedAt: null, detail: `${sid} ok`, done: null, total: null,
  }));
  db.prepare(
    `INSERT INTO workday_end_runs (id, state, probe, started_at, ended_at, deadline_at, steps_json, report_dismissed)
     VALUES (?, 'ready', 0, ?, ?, ?, ?, 0)`,
  ).run(id, new Date(clock).toISOString(), new Date(clock + 60_000).toISOString(), new Date(clock + 7_200_000).toISOString(), JSON.stringify(old));
  assert.equal(getWorkdayRun(id)!.steps.length, 8);
  assert.equal(getWorkdayRun(id)!.steps.some((s) => s.id === 'backup-check'), false);
});

test('unsaved step: a hang is cut by the time limit, and the reader is told to stop', async () => {
  let seen: { stopped: () => boolean } | null = null;
  withDeps({
    runUnsaved: (hooks) => { seen = hooks; return new Promise(() => undefined); },
    runBackup: backupStub('unsaved-3.tar.gz'),
  });
  const t0 = clock;
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => seen !== null, 'started');
  assert.equal(seen!.stopped(), false);
  clock = t0 + 6 * 60_000;
  assert.equal(seen!.stopped(), true, 'past the 5 minutes of the step');
  assert.equal(STEP_LIMIT_MS.unsaved, 5 * 60_000);
  cancelWorkdayEnd();
  await flush();
});

function lockedError(): NodeJS.ErrnoException {
  return Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' });
}

const sampleContract = {
  runId: 'locked', state: 'running' as const, probe: false, step: null,
  updatedAt: new Date(0).toISOString(), deadlineAt: new Date(0).toISOString(),
};

test('locked status file: the rename is tried again, another error or a lasting lock is thrown', () => {
  let calls = 0;
  const waits: number[] = [];
  const wait = (ms: number): void => { waits.push(ms); };
  writeWorkdayEndContract(sampleContract, process.env.TIMON_HOME, {
    rename: (from, to) => { calls += 1; if (calls < 4) throw lockedError(); renameSync(from, to); }, wait,
  });
  assert.equal(calls, 4);
  assert.equal(waits.length, 3);
  assert.equal(JSON.parse(readFileSync(workdayEndContractPath(), 'utf8')).runId, 'locked');

  calls = 0;
  const lasting = { rename: () => { calls += 1; throw lockedError(); }, wait };
  assert.throws(() => writeWorkdayEndContract(sampleContract, process.env.TIMON_HOME, lasting), /EPERM/);
  assert.ok(calls > 1);

  calls = 0;
  const other = { rename: () => { calls += 1; throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); }, wait };
  assert.throws(() => writeWorkdayEndContract(sampleContract, process.env.TIMON_HOME, other), /ENOSPC/);
  assert.equal(calls, 1);
});

test('a status file really held open by another process does not lose the status', { skip: process.platform !== 'win32' }, async () => {
  writeWorkdayEndContract(sampleContract);
  const holder = spawn(process.execPath, ['-e', `
    const fs = require('fs'); const fd = fs.openSync(process.argv[1], 'r'); console.log('open');
    setTimeout(() => fs.closeSync(fd), 150);`, workdayEndContractPath()]);
  await once(holder.stdout, 'data');
  assert.throws(() => renameProbe(), /EPERM|EBUSY|EACCES/, 'the file is locked right now');
  writeWorkdayEndContract({ ...sampleContract, runId: 'after-lock' });
  assert.equal(JSON.parse(readFileSync(workdayEndContractPath(), 'utf8')).runId, 'after-lock');
  if (holder.exitCode === null) await once(holder, 'exit');
});

function renameProbe(): void {
  const aside = `${workdayEndContractPath()}.probe`;
  writeFileSync(aside, '{}');
  renameSync(aside, workdayEndContractPath());
}

test('a status that cannot be written does not end the evening: every step runs, the backup too', async () => {
  let writes = 0;
  withDeps({ writeContract: () => { writes += 1; if (writes > 1) throw lockedError(); } });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.ok(writes > 2);
  assert.equal(latestWorkdayRun()!.steps.find((s) => s.id === 'backup')!.state, 'done');
  assert.equal(latestWorkdayRun()!.steps.some((s) => s.state === 'waiting'), false);
});

test('a run that breaks reports the steps it never reached as failed', async () => {
  withDeps({ listRunningMissions: () => { throw new Error('boom'); } });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  const backup = latestWorkdayRun()!.steps.find((s) => s.id === 'backup')!;
  assert.equal(backup.state, 'failed');
  assert.match(backup.detail, /not run/);
});

test('a cancel that does not reach the guard stays an error', async () => {
  let locked = false;
  withDeps({
    listRunningMissions: () => [{ id: 'busy' }],
    missionNeedsWait: () => true,
    writeContract: () => { if (locked) throw lockedError(); },
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  locked = true;
  assert.throws(() => cancelWorkdayEnd(), /EPERM/);
});

/* ---- the night shift step ---- */

const nightStore = await import('./night-shift-store.js');
const { runNightShift } = await import('./night-shift.js');
type NightDeps = NonNullable<Parameters<typeof runNightShift>[1]>;

/** A conversation stand-in that never ends by itself; `stopped` names what was ended. */
function nightStandIn(stopped: string[], started: string[]): NightDeps {
  return {
    conversation: {
      start: async (input) => { started.push(input.missionId); },
      send: async () => {},
      busy: () => true,
      stop: (id) => { stopped.push(id); },
      answer: () => '',
      trouble: () => null,
    },
    mode: () => 'on',
    now: () => clock,
    sleep: (ms) => new Promise((resolve) => { sleepers.push({ at: clock + ms, resolve }); }),
    root: () => join(process.env.TIMON_HOME!, 'night-test'),
    workspace: () => null,
    channelBook: () => '',
    projects: () => [],
    mainLines: async () => ({}),
    paused: () => new Set<string>(),
  };
}

const hoursToDeadline = (): number => (Date.parse(latestWorkdayRun()!.deadlineAt) - Date.parse(latestWorkdayRun()!.startedAt)) / 3_600_000;

test('night step: switched off it does nothing, and the run keeps its two hours', async () => {
  setEnv('TIMON_NIGHT_SHIFT', null);
  withDeps({ runBackup: backupStub('night-off.tar.gz') });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.deepEqual([stateOf('night'), stepOf('night').detail], ['skipped', 'night shift is off (TIMON_NIGHT_SHIFT)']);
  assert.equal(hoursToDeadline(), 2);
});

test('night step: on, the run gets two hours more, the earlier steps keep their time, and dispatch stays held', async () => {
  setEnv('TIMON_NIGHT_SHIFT', 'on');
  const order: string[] = [];
  withDeps({
    // Past the time of the earlier steps: they are cut as before, the night still gets its turn.
    runJudge: async () => { clock += 101 * 60_000; return { detail: 'slow', done: 0, total: 0 }; },
    runMemory: async () => { order.push('memory'); return { state: 'done', detail: 'x', done: null, total: null }; },
    runNight: async (hooks) => {
      order.push('night');
      assert.equal(workdayEndAllowsDispatch(), false, 'no new task starts beside the night');
      assert.ok(hooks.deadline - clock > 100 * 60_000 && hooks.deadline - clock <= 120 * 60_000);
      return { state: 'done', detail: 'finished', done: null, total: null };
    },
    runBackup: async () => { order.push('backup'); return backupStub('night-on.tar.gz')(); },
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  assert.equal(hoursToDeadline(), 4);
  assert.deepEqual(order, ['night', 'backup']);
  assert.equal(stateOf('memory'), 'timeout');
  setEnv('TIMON_NIGHT_SHIFT', null);
});

test('night step: its time runs out, the conversation is stopped, backup and ready still follow', async () => {
  setEnv('TIMON_NIGHT_SHIFT', 'on');
  nightStore.resetNightShiftForTest();
  const stopped: string[] = [];
  const started: string[] = [];
  withDeps({
    runNight: (hooks) => runNightShift(hooks, nightStandIn(stopped, started)),
    runBackup: backupStub('night-limit.tar.gz'),
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  for (let i = 0; i < 400 && latestWorkdayRun()?.state !== 'ready'; i += 1) {
    advance(60_000);
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(latestWorkdayRun()?.state, 'ready');
  assert.equal(stateOf('night'), 'timeout');
  assert.deepEqual(stopped, started);
  assert.equal(stateOf('backup'), 'done');
  setEnv('TIMON_NIGHT_SHIFT', null);
});

test('night step: a step that hangs is cut by the run, the night stopped, and the backup runs', async () => {
  setEnv('TIMON_NIGHT_SHIFT', 'on');
  const aborted: string[] = [];
  withDeps({
    runNight: () => new Promise(() => {}),
    abortNight: (reason) => { aborted.push(reason); },
    nightLimitMs: 50,
    runBackup: backupStub('night-hang.tar.gz'),
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  for (let i = 0; i < 200 && latestWorkdayRun()?.state !== 'ready'; i += 1) await new Promise((r) => setTimeout(r, 20));
  assert.equal(latestWorkdayRun()?.state, 'ready');
  assert.equal(stateOf('night'), 'timeout');
  assert.equal(aborted.length, 1);
  assert.equal(stateOf('backup'), 'done');
  setEnv('TIMON_NIGHT_SHIFT', null);
});

test('night step: a cancel by the person stops the conversation at once', async () => {
  setEnv('TIMON_NIGHT_SHIFT', 'on');
  nightStore.resetNightShiftForTest();
  const stopped: string[] = [];
  const started: string[] = [];
  withDeps({
    runNight: (hooks) => runNightShift(hooks, nightStandIn(stopped, started)),
    runBackup: backupStub('night-cancel.tar.gz'),
  });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => started.length === 1, 'the night started');
  assert.equal(cancelWorkdayEnd().ok, true);
  assert.deepEqual(stopped, started, 'stopped within the cancel itself');
  assert.equal(nightStore.morningNight(clock)!.state, 'missing');
  await flush();
  setEnv('TIMON_NIGHT_SHIFT', null);
});

test('night step: a restart of the daemon in the night closes the night as not finished', async () => {
  nightStore.resetNightShiftForTest();
  const row = nightStore.createNightRun({ runId: 'r', missionId: 'gone', kind: 'video_idea', mode: 'on', folder: '', continuedFrom: null, startedAt: clock });
  recoverWorkdayEndOnBoot();
  assert.equal(nightStore.getNightRun(row.id)!.state, 'missing');
});

test('night step: a run stored before the step existed still opens', async () => {
  const id = `old-${clock}`;
  db.prepare(`INSERT INTO workday_end_runs (id, state, probe, started_at, ended_at, deadline_at, steps_json, report_dismissed)
    VALUES (?, 'ready', 0, ?, ?, ?, ?, 0)`).run(id, new Date(clock).toISOString(), new Date(clock).toISOString(), new Date(clock).toISOString(),
    JSON.stringify([{ id: 'adviser', state: 'done' }, { id: 'backup', state: 'done' }]));
  assert.deepEqual(getWorkdayRun(id)!.steps.map((s) => s.id), ['adviser', 'backup']);
});

test('a finished evening dismisses the older reports and alerts, not open questions or what is new', async () => {
  const card = (id: string, type: 'report' | 'alert' | 'action_required', createdAt: number, anchor?: string): void => {
    dbApi.createNotification({ id, type, title: id, anchor });
    db.prepare('UPDATE notifications SET created_at = ? WHERE id = ?').run(createdAt, id);
  };
  card('old-report', 'report', clock - 1_000);
  card('old-alert', 'alert', clock - 1_000);
  card('old-question', 'action_required', clock - 1_000);
  const lasting = ['health:event-loop', '/license', 'backup:nightly', 'backend-binary:claude'];
  for (const anchor of lasting) card(anchor, 'alert', clock - 1_000, anchor);
  card('of-this-run', 'report', clock + 1_000);
  withDeps({});
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
  const open = dbApi.listActiveNotifications().map((n) => n.id);
  assert.ok(!open.includes('old-report') && !open.includes('old-alert'), 'older news is cleared');
  assert.ok(open.includes('old-question'), 'an open question stays');
  assert.ok(open.includes('of-this-run'));
  for (const anchor of lasting) assert.ok(open.includes(anchor), `${anchor} lasts until its source closes it`);
});

test('a cancelled evening clears nothing', async () => {
  dbApi.createNotification({ id: 'kept-report', type: 'report', title: 'kept' });
  db.prepare('UPDATE notifications SET created_at = ? WHERE id = ?').run(clock - 1_000, 'kept-report');
  withDeps({ runJudge: () => new Promise(() => {}) });
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  await waitUntil(() => latestWorkdayRun()?.steps.some((s) => s.id === 'judge' && s.state === 'running') === true, 'judge');
  assert.equal(cancelWorkdayEnd().ok, true);
  assert.ok(dbApi.listActiveNotifications().some((n) => n.id === 'kept-report'));
});
