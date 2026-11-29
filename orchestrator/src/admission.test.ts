/**
 * L1 adaptive admission: the pure decision (`decideAdmission`) with
 * hysteresis per signal, capacity from the measured need, unknown commit,
 * and the sources P16 registers later. Every sample is a fake; nothing here
 * reads the machine.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ADMISSION_LIMITS,
  admissionLimits,
  admissionRefusal,
  createCpuSampler,
  decideAdmission,
  initialAdmissionState,
  registerAdmissionSource,
  sourceAdmission,
  type AdmissionLimits,
  type AdmissionSample,
  type AdmissionState,
} from './admission.js';
import { parseCommitCharge, createCommitSampler, COMMIT_CHARGE_ARGS } from './host/commit-charge.js';

const L: AdmissionLimits = { ...DEFAULT_ADMISSION_LIMITS };
const BASE: AdmissionSample = { at: 0, freeRamMb: 8000, totalRamMb: 15_000, cpuPct: 10, commitPct: 50, running: 0 };

/** Runs a series of samples through the decision, threading the state. */
function run(samples: Array<Partial<AdmissionSample>>, limits: AdmissionLimits = L, state: AdmissionState = initialAdmissionState()) {
  const out: Array<ReturnType<typeof decideAdmission>> = [];
  let st = state;
  for (const s of samples) {
    const d = decideAdmission({ ...BASE, ...s }, limits, st);
    out.push(d);
    st = d.state;
  }
  return out;
}

const codeOf = (d: ReturnType<typeof decideAdmission>) => (d.result.ok ? 'ok' : d.result.code);

test('defaults match the owner measurement of the 15 GiB laptop (2026-11-29) (wrong: a guessed or zero floor)', () => {
  assert.deepEqual(
    { ...DEFAULT_ADMISSION_LIMITS, cpuWindowMs: undefined },
    {
      minFreeRamMb: 1000, hysteresisMb: 400, maxCommitPct: 88, resumeCommitPct: 82,
      maxCpuPct: 90, resumeCpuPct: 75, minHoldMs: 20_000, reserveMb: 1000,
      minHeadroomAfterStartMb: 500, perWorkerMbDefault: 700, maxParallel: 3, cpuWindowMs: undefined,
    },
  );
  // null in the config means "the default", not "off".
  assert.equal(admissionLimits({ minFreeRamMb: null }).minFreeRamMb, 1000);
  assert.equal(admissionLimits({ minFreeRamMb: 3000 }).minFreeRamMb, 3000);
  assert.equal(admissionLimits(undefined).maxParallel, 3);
});

test('RAM: blocks under the floor and does not flip back at the floor itself (wrong: one threshold, flapping)', () => {
  const d = run([
    { at: 0, freeRamMb: 900 },
    { at: 30_000, freeRamMb: 1100 }, // above the floor, below floor + hysteresis
    { at: 60_000, freeRamMb: 1350 }, // still below 1000 + 400
    { at: 90_000, freeRamMb: 1400 }, // resume point reached, hold long over
  ]);
  assert.deepEqual(d.map(codeOf), ['low_memory', 'low_memory', 'low_memory', 'ok']);
  assert.match(d[0]!.result.ok ? '' : d[0]!.result.reason ?? '', /low memory/i);
  assert.match(d[0]!.result.ok ? '' : d[0]!.result.reason ?? '', /900 MB/);
});

test('RAM: the hold time keeps a fresh block even when memory comes back at once (wrong: no minimum hold)', () => {
  const d = run([
    { at: 0, freeRamMb: 800 },
    { at: 5_000, freeRamMb: 9000 },
    { at: 19_999, freeRamMb: 9000 },
    { at: 20_000, freeRamMb: 9000 },
  ]);
  assert.deepEqual(d.map(codeOf), ['low_memory', 'low_memory', 'low_memory', 'ok']);
});

test('commit share: block at maxCommitPct, resume only at resumeCommitPct (wrong: resume at the block line)', () => {
  const d = run([
    { at: 0, commitPct: 89 },
    { at: 30_000, commitPct: 85 },
    { at: 60_000, commitPct: 82 },
  ]);
  assert.deepEqual(d.map(codeOf), ['low_commit', 'low_commit', 'ok']);
});

test('unknown commit blocks nothing but stays visible (wrong: unknown read as 0 % or as full)', () => {
  const [d] = run([{ commitPct: null }]);
  assert.equal(d!.result.ok, true);
  assert.equal(d!.info.commitPct, null);
  assert.equal(d!.info.commit, 'unknown');
  // A block that was in place is not lifted by an unknown reading, and does not block either.
  const blocked = run([{ at: 0, commitPct: 95 }])[0]!.state;
  const [u] = run([{ at: 60_000, commitPct: null }], L, blocked);
  assert.equal(u!.result.ok, true);
  const [back] = run([{ at: 61_000, commitPct: 86 }], L, u!.state);
  assert.equal(codeOf(back!), 'low_commit', 'still above the resume line once known again');
});

test('CPU: smoothed over the window, one spike does not block, a sustained load does (wrong: raw instantaneous value)', () => {
  const spike = run([
    { at: 0, cpuPct: 20 }, { at: 10_000, cpuPct: 20 }, { at: 20_000, cpuPct: 100 },
  ]);
  assert.equal(codeOf(spike[2]!), 'ok');
  const sustained = run([
    { at: 0, cpuPct: 95 }, { at: 10_000, cpuPct: 96 }, { at: 20_000, cpuPct: 97 },
  ]);
  assert.equal(codeOf(sustained[2]!), 'slot_busy');
  assert.match(sustained[2]!.result.ok ? '' : sustained[2]!.result.reason ?? '', /CPU/);
  // Resumes only once the smoothed value is at resumeCpuPct and the hold has passed.
  const after = run([
    { at: 30_000, cpuPct: 80 }, { at: 40_000, cpuPct: 80 }, { at: 50_000, cpuPct: 80 }, { at: 60_000, cpuPct: 80 },
    { at: 70_000, cpuPct: 70 }, { at: 80_000, cpuPct: 70 }, { at: 90_000, cpuPct: 70 }, { at: 100_000, cpuPct: 70 }, { at: 110_000, cpuPct: 70 },
  ], L, sustained[2]!.state);
  assert.equal(codeOf(after[3]!), 'slot_busy', '80 % is under the block line but above the resume line');
  assert.equal(codeOf(after[8]!), 'ok');
});

test('CPU unknown (first sample, no delta yet) never blocks (wrong: null read as 100 %)', () => {
  const [d] = run([{ cpuPct: null }]);
  assert.equal(d!.result.ok, true);
});

test('capacity uses the default need until something is measured (wrong: fixed slot count)', () => {
  // (5000 - 1000) / 700 = 5 -> clamp to maxParallel 3.
  const [a] = run([{ freeRamMb: 5000, running: 2 }]);
  assert.equal(a!.info.allowedParallel, 3);
  assert.equal(a!.info.perWorkerMb, 700);
  assert.equal(a!.result.ok, true);
  const [b] = run([{ freeRamMb: 5000, running: 3 }]);
  assert.equal(codeOf(b!), 'slot_busy');
  // Never below one: an idle machine with little headroom still starts one.
  const [c] = run([{ freeRamMb: 1500, running: 0 }]);
  assert.equal(c!.info.allowedParallel, 1);
  assert.equal(c!.result.ok, true);
});

test('capacity follows the MEASURED need of the running workers (wrong: the default forever)', () => {
  // Baseline with no worker: used = 15000 - 9000 = 6000. Two workers later use 3000 more: 1500 each.
  const d = run([
    { at: 0, freeRamMb: 9000, running: 0 },
    { at: 30_000, freeRamMb: 6000, running: 2 },
  ]);
  assert.ok(d[1]!.info.perWorkerMb > 1000, `measured need ${d[1]!.info.perWorkerMb}`);
  // (6000 - 1000) / ~1500 = 3 slots, not the 7 the default would give.
  assert.equal(d[1]!.info.allowedParallel, 3);
  // A sample can also carry the measured value itself (a source that knows it).
  const [m] = run([{ freeRamMb: 6000, running: 1, workerMb: 2250 }]);
  assert.equal(m!.info.perWorkerMb, 2250);
  assert.equal(m!.info.allowedParallel, 2);
});

test('running work is never aborted: a block only concerns new starts (wrong: a stop list or a negative capacity)', () => {
  const [d] = run([{ freeRamMb: 900, running: 4 }]);
  assert.equal(codeOf(d!), 'low_memory');
  assert.ok(d!.info.allowedParallel >= 1);
  assert.deepEqual(Object.keys(d!).sort(), ['info', 'result', 'state']);
  assert.match(d!.result.ok ? '' : d!.result.nextStep ?? '', /running work continues/i);
});

test('a refusal reads like precedence row 6 with the readable reason (wrong: a bare code)', () => {
  const r = admissionRefusal({ ok: false, code: 'low_memory', reason: 'Low memory: 900 MB free.', nextStep: 'Wait.' });
  assert.deepEqual(r, { code: 'low_memory', reason: 'Low memory: 900 MB free.', nextStep: 'Wait.' });
  const d = admissionRefusal({ ok: false, code: 'low_commit' });
  assert.equal(d.code, 'low_commit');
  assert.match(d.reason, /commit/i);
});

test('registerAdmissionSource: a source can hold back new starts, a failing source blocks nothing (wrong: a throw stops every start)', () => {
  assert.equal(sourceAdmission().ok, true);
  const off = registerAdmissionSource('windows-slots', () => ({ ok: false, code: 'slot_busy', reason: 'All Windows worker slots are in use.' }));
  const r = sourceAdmission();
  assert.equal(r.ok, false);
  assert.equal(r.ok ? '' : r.code, 'slot_busy');
  off();
  assert.equal(sourceAdmission().ok, true);
  const offBroken = registerAdmissionSource('broken', () => { throw new Error('no numbers'); });
  assert.equal(sourceAdmission().ok, true);
  offBroken();
});

test('CPU sampler works from os.cpus() deltas, no child process (wrong: loadavg, 0 on Windows)', () => {
  let t = { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 };
  const cpu = () => [{ model: 'x', speed: 1, times: t }];
  const sample = createCpuSampler(cpu);
  assert.equal(sample(), null, 'no delta yet');
  t = { user: 300, nice: 0, sys: 100, idle: 600, irq: 0 };
  assert.equal(sample(), 40);
  t = { user: 300, nice: 0, sys: 100, idle: 1600, irq: 0 };
  assert.equal(sample(), 0);
});

test('commit charge parsing: KB values to a share, garbage to unknown (wrong: 0 % on failure)', () => {
  assert.equal(parseCommitCharge('{"TotalVirtualMemorySize": 20000000, "FreeVirtualMemory": 5000000}'), 75);
  assert.equal(parseCommitCharge('not json'), null);
  assert.equal(parseCommitCharge('{"TotalVirtualMemorySize": 0, "FreeVirtualMemory": 0}'), null);
  assert.equal(parseCommitCharge(''), null);
});

test('commit sampler: one fixed command, cached, low frequency, unknown on failure (wrong: a call per admission)', async () => {
  const calls: Array<{ name: string; args: string[]; opts: Record<string, unknown> }> = [];
  let answer: { code: number; stdout: string; stderr: string; timedOut?: boolean } = { code: 0, stdout: '{"TotalVirtualMemorySize": 100, "FreeVirtualMemory": 10}', stderr: '' };
  let now = 0;
  const sampler = createCommitSampler({
    platform: 'win32',
    now: () => now,
    intervalMs: 30_000,
    exec: async (name, args, opts) => { calls.push({ name, args, opts: opts as Record<string, unknown> }); return answer; },
  });
  assert.equal(sampler.read(), null, 'unknown until the first answer');
  await sampler.refreshing();
  assert.equal(sampler.read(), 90);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.name, 'powershell');
  assert.deepEqual(calls[0]!.args, [...COMMIT_CHARGE_ARGS]);
  assert.deepEqual(COMMIT_CHARGE_ARGS, ['-NoProfile', '-Command', 'Get-CimInstance Win32_OperatingSystem | Select TotalVirtualMemorySize,FreeVirtualMemory | ConvertTo-Json']);
  assert.equal(calls[0]!.opts.windowsHide, true);
  assert.ok(Number(calls[0]!.opts.timeout) > 0);
  now = 10_000; sampler.read(); await sampler.refreshing();
  assert.equal(calls.length, 1, 'cached inside the interval');
  answer = { code: 1, stdout: '', stderr: 'denied' };
  now = 40_000; sampler.read(); await sampler.refreshing();
  assert.equal(calls.length, 2);
  assert.equal(sampler.read(), null, 'a failed read is unknown, never 0 %');
  const linux = createCommitSampler({ platform: 'linux', now: () => 0, intervalMs: 30_000, exec: async () => { throw new Error('never'); } });
  assert.equal(linux.read(), null);
});

test('commit parsing: a null, missing or non-numeric field is unknown, never 100 % (wrong: Number(null) = 0 free)', () => {
  assert.equal(parseCommitCharge('{"TotalVirtualMemorySize": 20000000, "FreeVirtualMemory": null}'), null);
  assert.equal(parseCommitCharge('{"TotalVirtualMemorySize": 20000000}'), null);
  assert.equal(parseCommitCharge('{"TotalVirtualMemorySize": null, "FreeVirtualMemory": 5}'), null);
  assert.equal(parseCommitCharge('{"TotalVirtualMemorySize": "20000000", "FreeVirtualMemory": ""}'), null);
  assert.equal(parseCommitCharge('{"TotalVirtualMemorySize": 20000000, "FreeVirtualMemory": true}'), null);
});

test('maxParallel 0 never refuses an idle machine (wrong: allowedParallel 0)', () => {
  const [d] = run([{ running: 0 }], { ...L, maxParallel: 0 });
  assert.equal(d!.info.allowedParallel, 1);
  assert.equal(d!.result.ok, true);
});

test('reservations: a start counts from the admission decision until it is released (wrong: two parallel starts both see the last slot)', async () => {
  const { reserveStart, pendingStartCount, currentAdmission } = await import('./admission.js');
  const deps = { platform: 'win32' as const, freemem: () => 2200 * 1024 * 1024, totalmem: () => 15_000 * 1024 * 1024, cpuPct: () => 5, commitPct: () => 40 };
  // (2200 - 1000) / 700 = 1 slot.
  const base = pendingStartCount();
  const check = () => currentAdmission(deps, 0, { reserved: pendingStartCount() - base });
  assert.equal(check().ok, true);
  const first = reserveStart();
  assert.equal(pendingStartCount() - base, 1);
  const held = check();
  assert.equal(held.ok, false);
  assert.equal(!held.ok && held.code, 'slot_busy');
  first(); first(); // idempotent: a second release does not free a slot that is not its own
  assert.equal(pendingStartCount() - base, 0);
  assert.equal(check().ok, true);
});

test('a reservation takes a slot but is no measured worker (wrong: 1 worker + 1 reservation read as two workers at half the need)', () => {
  // Baseline 5000 MB used; one live worker uses 2000 MB. A reservation has launched nothing.
  const [, alone, reserved] = run([
    { running: 0, freeRamMb: 10_000 },
    { running: 1, freeRamMb: 8000 },
    { running: 1, reserved: 1, freeRamMb: 8000 },
  ]);
  assert.equal(alone!.info.perWorkerMb, 2000);
  assert.equal(reserved!.info.perWorkerMb, 2000, 'the need is per LIVE worker');
  // floor((8000 - 1000) / 2000) = 3 slots: 1 running + 1 reserved leaves one.
  assert.equal(reserved!.info.allowedParallel, 3);
  assert.equal(reserved!.result.ok, true);
  const [full] = run([{ running: 1, reserved: 2, freeRamMb: 8000 }], L, reserved!.state);
  assert.equal(codeOf(full!), 'slot_busy', 'reservations do fill the slots');
  // Only reservations, nothing live: the idle baseline is still taken.
  const [idle] = run([{ running: 0, reserved: 1, freeRamMb: 10_000 }]);
  assert.equal(idle!.state.baselineUsedMb, 5000);
  assert.equal(idle!.state.perWorkerMb, null);
});

test('a slot-exempt start (the workflow pilot) is held by memory, never by the slots (wrong: the pilot waits for the slot its own nodes need)', () => {
  const [busy] = run([{ running: 4, slotExempt: true }]);
  assert.equal(busy!.result.ok, true);
  const [low] = run([{ running: 0, slotExempt: true, freeRamMb: 900 }]);
  assert.equal(codeOf(low!), 'low_memory');
});

test('AdmissionDeferredError carries the refusal a caller records or retries on (wrong: a bare Error that reads as a failure)', async () => {
  const { AdmissionDeferredError } = await import('./admission.js');
  const { LaunchRefusedError } = await import('./launch-boundary.js');
  const err = new AdmissionDeferredError('run:node', { code: 'low_memory', reason: 'Low memory.', nextStep: 'Wait.' });
  assert.ok(err instanceof LaunchRefusedError, 'still a launch refusal for callers that only know those');
  assert.equal(err.code, 'low_memory');
  assert.equal(err.subjectId, 'run:node');
  assert.deepEqual(err.refusal, { code: 'low_memory', reason: 'Low memory.', nextStep: 'Wait.' });
});

test('schema: resume below block, maxParallel at least 1, otherwise a clear refusal (wrong: settings that block forever or flap)', async () => {
  const { HostResourcesSchema } = await import('./config/schema.js');
  const bad = (v: object, re: RegExp) => {
    const r = HostResourcesSchema.safeParse(v);
    assert.equal(r.success, false, JSON.stringify(v));
    assert.match(JSON.stringify(r.error!.issues), re);
  };
  bad({ maxCommitPct: 88, resumeCommitPct: 95 }, /resumeCommitPct must be below maxCommitPct/);
  bad({ resumeCommitPct: 90 }, /resumeCommitPct must be below maxCommitPct \(88\)/);
  bad({ maxCpuPct: 70 }, /resumeCpuPct must be below maxCpuPct/);
  bad({ maxParallel: 0 }, /maxParallel/);
  bad({ maxParallel: 1.5 }, /maxParallel/);
  bad({ hysteresisMb: -1 }, /hysteresisMb/);
  bad({ maxCommitPct: 120 }, /maxCommitPct/);
  assert.equal(HostResourcesSchema.safeParse({ maxCpuPct: 95, resumeCpuPct: 80, maxParallel: 1 }).success, true);
  assert.equal(HostResourcesSchema.safeParse({}).success, true);
});
