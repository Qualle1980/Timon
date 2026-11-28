/**
 * L1 adaptive admission at the launch boundary: `canSpawnMission` hands the
 * admission result to `decideLaunchHere` (precedence row 6), the dispatcher
 * records a `launch_deferrals` row with the readable reason (D6), and a
 * workflow node's spawn waits on the same decision (D7). Samples are fakes.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const { canSpawnMission } = await import('./agent.js');
const { noteHeldBackTasks } = await import('./dispatcher.js');
const { launchDeferralOf, deferralSentence } = await import('./launch-deferrals.js');
const { LaunchRefusedError } = await import('./launch-boundary.js');
const { awaitAdmission, initialAdmissionState } = await import('./admission.js');
const { dbApi } = await import('./db.js');

const idle = (): number[] => [0, 0, 0];
const ready = { state: 'ready' as const, binary: '/fake/fence', abi: 6, seccomp: true };
const none = { state: 'unsupported' as const, reason: 'no fence yet', abi: 0 };
const GiB = 1024 * 1024 * 1024;

test('win32 low RAM goes through precedence row 6 and the dispatcher records a launch_deferrals row (wrong: the low_memory short path without a row, D6)', () => {
  const adm = canSpawnMission({
    platform: 'win32', loadavg: idle, fence: ready, windowsUnattended: 'warn',
    freemem: () => 1 * GiB, totalmem: () => 15 * GiB, cpuPct: () => 5, commitPct: () => 40,
  });
  assert.equal(adm.ok, false);
  assert.equal(adm.code, 'low_memory');
  assert.ok(adm.refusal, 'a refusal the dispatcher can record');
  assert.equal(adm.refusal!.code, 'low_memory');
  assert.match(adm.refusal!.reason, /low memory/i);
  assert.match(adm.refusal!.reason, /1024 MB/);

  const taskId = randomUUID();
  dbApi.createTask(taskId, 'A routine under memory pressure', 'adm-agent', { type: 'chore' });
  noteHeldBackTasks(adm);
  const row = launchDeferralOf('task', taskId);
  assert.ok(row, 'the held-back task has a deferral row');
  assert.equal(row!.code, 'low_memory');
  assert.match(deferralSentence(row!), /waits because low memory: .*Next step: /i);
  noteHeldBackTasks({ ok: true });
  assert.equal(launchDeferralOf('task', taskId), null);
  dbApi.updateTaskStatus(taskId, 'DONE');
});

test('win32 without a fence under warn still defers on low RAM (wrong: the UNFENCED label skips the memory rule)', () => {
  const adm = canSpawnMission({
    platform: 'win32', loadavg: idle, fence: none, windowsUnattended: 'warn',
    freemem: () => 1 * GiB, totalmem: () => 15 * GiB, cpuPct: () => 5, commitPct: () => 40,
  });
  assert.equal(adm.ok, false);
  assert.equal(adm.code, 'low_memory');
  assert.ok(adm.refusal);
});

test('high commit and busy CPU defer with their own readable reason; unknown commit does not (wrong: commit unknown read as 0 or as full)', () => {
  const base = { platform: 'win32' as const, loadavg: idle, fence: ready, freemem: () => 9 * GiB, totalmem: () => 15 * GiB };
  const commit = canSpawnMission({ ...base, cpuPct: () => 5, commitPct: () => 93 });
  assert.equal(commit.code, 'low_commit');
  assert.match(commit.refusal!.reason, /commit/i);
  const cpu = canSpawnMission({ ...base, cpuPct: () => 99, commitPct: () => 40 });
  assert.equal(cpu.code, 'slot_busy');
  assert.match(cpu.refusal!.reason, /CPU/);
  const unknown = canSpawnMission({ ...base, cpuPct: () => null, commitPct: () => null });
  assert.equal(unknown.ok, true);
});

test('hysteresis state lives across calls: a block is not lifted at the floor (wrong: a fresh decision per call)', () => {
  let now = 1_000_000;
  const holder = { current: initialAdmissionState() };
  const at = (freeMb: number) => canSpawnMission({
    platform: 'win32', loadavg: idle, fence: ready, now: () => now, admissionState: holder,
    freemem: () => freeMb * 1024 * 1024, totalmem: () => 15 * GiB, cpuPct: () => 5, commitPct: () => 40,
  });
  assert.equal(at(1400).code, 'low_memory');
  now += 60_000;
  assert.equal(at(1700).code, 'low_memory', 'above the floor, under floor + hysteresis');
  now += 60_000;
  assert.equal(at(2300).ok, true);
});

test('linux keeps its loadavg path: the Windows RAM rule does not apply (wrong: adaptive floor on every platform)', () => {
  const adm = canSpawnMission({ platform: 'linux', loadavg: idle, fence: ready, freemem: () => 1, totalmem: () => 15 * GiB });
  assert.equal(adm.ok, true);
});

test('a workflow node spawn waits on the same decision, records its deferral, and goes once admitted (wrong: workflow nodes bypass admission, D7)', async () => {
  const subject = { kind: 'mission' as const, id: `wf-run-${randomUUID()}:node-a` };
  const answers = [
    { ok: false as const, code: 'low_memory' as const, reason: 'Low memory: 900 MB of RAM free.', nextStep: 'Running work continues; new starts wait.' },
    { ok: true as const },
  ];
  let sleeps = 0;
  let seenRow = false;
  await awaitAdmission(subject, () => answers.shift()!, {
    pollMs: 10, timeoutMs: 60_000,
    sleep: async () => { sleeps += 1; seenRow = launchDeferralOf('mission', subject.id)?.code === 'low_memory'; },
  });
  assert.equal(sleeps, 1);
  assert.ok(seenRow, 'the wait is visible as a deferral row');
  assert.equal(launchDeferralOf('mission', subject.id), null, 'admitted: the row goes');
});

test('a workflow node that waits past the limit fails with the reason, the row stays (wrong: silent endless wait)', async () => {
  const subject = { kind: 'mission' as const, id: `wf-run-${randomUUID()}:node-b` };
  let now = 0;
  await assert.rejects(
    awaitAdmission(subject, () => ({ ok: false, code: 'low_commit', reason: 'Commit charge is high.', nextStep: 'Wait.' }), {
      pollMs: 1000, timeoutMs: 3000, now: () => now, sleep: async (ms) => { now += ms; },
    }),
    (err: unknown) => err instanceof LaunchRefusedError && err.code === 'low_commit' && /Commit charge/.test(err.reason),
  );
  assert.equal(launchDeferralOf('mission', subject.id)?.code, 'low_commit');
});

test('a reserved start counts against the slots canSpawnMission sees (wrong: the dispatcher and a workflow node both take the last slot)', async () => {
  const { reserveStart } = await import('./admission.js');
  // (2200 - 1500) / 700 = 1 slot.
  const at = () => canSpawnMission({ platform: 'win32', loadavg: idle, fence: ready, freemem: () => 2200 * 1024 * 1024, totalmem: () => 15 * GiB, cpuPct: () => 5, commitPct: () => 40 });
  assert.equal(at().ok, true);
  const release = reserveStart();
  const held = at();
  assert.equal(held.code, 'slot_busy');
  assert.ok(held.refusal);
  release();
  assert.equal(at().ok, true);
});

test('a held-back wake has a deferral row with the reason, cleared once admitted (wrong: wake only logs, M3)', async () => {
  const { noteWakeHold } = await import('./wake.js');
  noteWakeHold('adm-wake-agent', { ok: false, code: 'low_memory', reason: 'Low memory.', refusal: { code: 'low_memory', reason: 'Low memory: 900 MB.', nextStep: 'Wait.' } });
  assert.equal(launchDeferralOf('mission', 'wake:adm-wake-agent')?.code, 'low_memory');
  noteWakeHold('adm-wake-agent', { ok: true });
  assert.equal(launchDeferralOf('mission', 'wake:adm-wake-agent'), null);
});
