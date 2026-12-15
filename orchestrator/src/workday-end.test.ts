/**
 * End-of-workday orchestrator: order, failure/timeout continue, run limit,
 * cancel, second start refused, restart recovery, hold, probe, backup next_run,
 * not configured, contract file.
 *
 * `npm test -- src/workday-end.test.ts`
 */
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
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
  isWorkdayEndDispatchHeld,
  latestWorkdayRun,
  recoverWorkdayEndOnBoot,
  resetWorkdayEndForTest,
  setWorkdayEndDepsForTest,
  startWorkdayEnd,
  workdayEndAllowsDispatch,
  workdayEndContractPath,
  WORKDAY_END_STEPS,
} = await import('./workday-end.js');
const { dbApi } = await import('./db.js');
const { BACKUP_ROUTINE_ID, enableBackupRoutine } = await import('./routines.js');

let clock = 1_700_000_000_000;
const sleepers: Array<{ at: number; resolve: () => void }> = [];

function advance(ms: number): void {
  clock += ms;
  const due = sleepers.splice(0, sleepers.length).filter((s) => {
    if (s.at <= clock) { s.resolve(); return false; }
    return true;
  });
  void due;
  for (const s of sleepers.splice(0, sleepers.length)) {
    if (s.at > clock) sleepers.push(s);
  }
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

beforeEach(() => {
  resetWorkdayEndForTest();
  clock = 1_700_000_000_000;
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
  assert.deepEqual(order, ['judge', 'cleanup', 'cli-update', 'backup']);
  const run = latestWorkdayRun()!;
  assert.equal(run.probe, true);
  assert.deepEqual(run.steps.map((s) => s.id), [...WORKDAY_END_STEPS]);
  assert.ok(run.steps.every((s) => s.state === 'done' || s.state === 'skipped'));
  const ready = JSON.parse(readFileSync(workdayEndContractPath(), 'utf8')) as { state: string; probe: boolean };
  assert.equal(ready.state, 'ready');
  assert.equal(ready.probe, true);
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
  assert.deepEqual(order, ['judge', 'cleanup', 'cli-update', 'backup']);
  const steps = Object.fromEntries(latestWorkdayRun()!.steps.map((s) => [s.id, s.state]));
  assert.equal(steps.judge, 'failed');
  assert.equal(steps.cleanup, 'done');
  assert.equal(steps['cli-update'], 'timeout');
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

test('contract file is written under TIMON_HOME/tmp', async () => {
  assert.equal((await startWorkdayEnd({ probe: false })).ok, true);
  assert.equal(existsSync(workdayEndContractPath()), true);
  await waitUntil(() => latestWorkdayRun()?.state === 'ready', 'ready');
});
