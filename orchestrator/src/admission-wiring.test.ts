/**
 * L1 adaptive admission at the launch boundary: `canSpawnMission` hands the
 * admission result to `decideLaunchHere` (precedence row 6), the dispatcher
 * records a `launch_deferrals` row with the readable reason (D6) for every refusal
 * (also the global cap and high load). Samples are fakes.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const { canSpawnMission } = await import('./agent.js');
const { noteHeldBackTasks } = await import('./dispatcher.js');
const { launchDeferralOf, deferralSentence } = await import('./launch-deferrals.js');
const { initialAdmissionState } = await import('./admission.js');
const { dbApi } = await import('./db.js');

const idle = (): number[] => [0, 0, 0];
const ready = { state: 'ready' as const, binary: '/fake/fence', abi: 6, seccomp: true };
const none = { state: 'unsupported' as const, reason: 'no fence yet', abi: 0 };
const GiB = 1024 * 1024 * 1024;

test('win32 low RAM goes through precedence row 6 and the dispatcher records a launch_deferrals row (wrong: the low_memory short path without a row, D6)', () => {
  const adm = canSpawnMission({
    platform: 'win32', loadavg: idle, fence: ready, windowsUnattended: 'warn',
    freemem: () => 0.75 * GiB, totalmem: () => 15 * GiB, cpuPct: () => 5, commitPct: () => 40,
  });
  assert.equal(adm.ok, false);
  assert.equal(adm.code, 'low_memory');
  assert.ok(adm.refusal, 'a refusal the dispatcher can record');
  assert.equal(adm.refusal!.code, 'low_memory');
  assert.match(adm.refusal!.reason, /low memory/i);
  assert.match(adm.refusal!.reason, /768 MB/);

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
    freemem: () => 0.75 * GiB, totalmem: () => 15 * GiB, cpuPct: () => 5, commitPct: () => 40,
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
  assert.equal(at(900).code, 'low_memory');
  now += 60_000;
  assert.equal(at(1300).code, 'low_memory', 'above the floor, under floor + hysteresis');
  now += 60_000;
  assert.equal(at(1500).ok, true);
});

test('linux keeps its loadavg path: the Windows RAM rule does not apply (wrong: adaptive floor on every platform)', () => {
  const adm = canSpawnMission({ platform: 'linux', loadavg: idle, fence: ready, freemem: () => 1, totalmem: () => 15 * GiB });
  assert.equal(adm.ok, true);
});

test('a high-load refusal carries a refusal the dispatcher and wake record (wrong: only a log line, no row, M6)', async () => {
  const { noteWakeHold } = await import('./wake.js');
  const adm = canSpawnMission({ platform: 'linux', loadavg: () => [9999, 0, 0], fence: ready });
  assert.equal(adm.ok, false);
  assert.match(adm.reason ?? '', /^high load/);
  assert.equal(adm.code, 'slot_busy');
  assert.equal(adm.refusal?.code, 'slot_busy');
  assert.match(adm.refusal!.reason, /load/i);
  assert.ok(adm.refusal!.nextStep.length > 0);

  const taskId = randomUUID();
  dbApi.createTask(taskId, 'A routine on a busy machine', 'adm-agent', { type: 'chore' });
  noteHeldBackTasks(adm);
  assert.equal(launchDeferralOf('task', taskId)?.code, 'slot_busy');
  noteWakeHold('adm-load-agent', adm);
  assert.equal(launchDeferralOf('mission', 'wake:adm-load-agent')?.code, 'slot_busy');
  noteHeldBackTasks({ ok: true });
  noteWakeHold('adm-load-agent', { ok: true });
  assert.equal(launchDeferralOf('task', taskId), null);
  assert.equal(launchDeferralOf('mission', 'wake:adm-load-agent'), null);
  dbApi.updateTaskStatus(taskId, 'DONE');
});

test('every ready task held back has its row, also past the twentieth (wrong: the report stops after 20, M6)', () => {
  const ids = Array.from({ length: 25 }, () => randomUUID());
  for (const id of ids) dbApi.createTask(id, 'One of many held routines', 'adm-agent', { type: 'chore' });
  noteHeldBackTasks({ ok: false, code: 'low_memory', reason: 'Low memory.', refusal: { code: 'low_memory', reason: 'Low memory: 900 MB.', nextStep: 'Wait.' } });
  assert.equal(ids.filter((id) => launchDeferralOf('task', id)?.code === 'low_memory').length, 25);
  noteHeldBackTasks({ ok: true });
  assert.equal(ids.filter((id) => launchDeferralOf('task', id)).length, 0);
  for (const id of ids) dbApi.updateTaskStatus(id, 'DONE');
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
