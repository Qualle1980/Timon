/**
 * L1 adaptive admission from the owner's measurement (2026-11-29, `tools/resmon`):
 * chat + at most 3 workers, a further worker only while enough RAM stays free,
 * and a start held back for memory names the biggest programs he could close.
 * Every sample and every program listing is a fake; nothing here reads the machine.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  DEFAULT_ADMISSION_LIMITS,
  currentAdmission,
  decideAdmission,
  initialAdmissionState,
  type AdmissionSample,
} from './admission.js';
import {
  PS_ARGS,
  TASKLIST_ARGS,
  tasklistPath,
  createProgramLister,
  parsePs,
  parseTasklistCsv,
  programHint,
  type ProgramRam,
} from './host/top-programs.js';

const MiB = 1024 * 1024;
const BASE: AdmissionSample = { at: 0, freeRamMb: 8000, totalRamMb: 15_155, cpuPct: 10, commitPct: 50, running: 0 };
const decide = (s: Partial<AdmissionSample>) => decideAdmission({ ...BASE, ...s }, DEFAULT_ADMISSION_LIMITS, initialAdmissionState());

const LISTING: ProgramRam[] = [
  { name: 'chrome', mb: 2250 }, { name: 'Code', mb: 2150 }, { name: 'Discord', mb: 1126 }, { name: 'WhatsApp', mb: 600 },
];
const win = (freeMb: number, extra: object = {}) => ({
  platform: 'win32' as const, freemem: () => freeMb * MiB, totalmem: () => 15_155 * MiB, cpuPct: () => 5, commitPct: () => 40, ...extra,
});

test('defaults come from the owner measurement: 3 workers, 1000 MB floor, 400 MB hysteresis, 1000 MB reserve (wrong: the guessed 4 / 1500 / 700 / 1500)', () => {
  assert.equal(DEFAULT_ADMISSION_LIMITS.maxParallel, 3);
  assert.equal(DEFAULT_ADMISSION_LIMITS.minFreeRamMb, 1000);
  assert.equal(DEFAULT_ADMISSION_LIMITS.hysteresisMb, 400);
  assert.equal(DEFAULT_ADMISSION_LIMITS.reserveMb, 1000);
  assert.equal(DEFAULT_ADMISSION_LIMITS.perWorkerMbDefault, 700);
  assert.equal(DEFAULT_ADMISSION_LIMITS.maxCommitPct, 88);
  assert.equal(DEFAULT_ADMISSION_LIMITS.maxCpuPct, 90);
});

test('about 3.3 GB free with 700 MB per worker allows 3 workers, never a 4th (wrong: fewer from the old 1500 MB reserve, or 4)', () => {
  const d = decide({ freeRamMb: 3380, running: 2 });
  assert.equal(d.info.allowedParallel, 3);
  assert.equal(d.result.ok, true);
  const plenty = decide({ freeRamMb: 9000, running: 3 });
  assert.equal(plenty.info.allowedParallel, 3, 'at most 3 even with plenty of RAM');
  assert.equal(plenty.result.ok, false);
});

test('about 2 GB free allows only 1-2 workers (wrong: 3 slots that would leave too little RAM)', () => {
  assert.equal(decide({ freeRamMb: 2048 }).info.allowedParallel, 1);
  assert.equal(decide({ freeRamMb: 2450 }).info.allowedParallel, 2);
  const held = decide({ freeRamMb: 2048, running: 1 });
  assert.equal(held.result.ok ? 'ok' : held.result.code, 'slot_busy');
});

test('low memory names the biggest programs from the listing (wrong: a bare "close other programs")', () => {
  const r = currentAdmission(win(800, { topPrograms: () => LISTING }), 2);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.code, 'low_memory');
  assert.match(!r.ok ? r.nextStep ?? '' : '', /Close a program you do not need: chrome 2\.2 GB, Code 2\.1 GB, Discord 1\.1 GB\./);
  assert.doesNotMatch(!r.ok ? r.nextStep ?? '' : '', /WhatsApp/, 'only the top 3');
  assert.match(!r.ok ? r.nextStep ?? '' : '', /running work continues/i);
});

test('a start held by the slots the free RAM allows also names the programs; the 3-worker cap does not (wrong: a hint that closing apps would help when it cannot)', () => {
  const memoryBound = currentAdmission(win(2048, { topPrograms: () => LISTING }), 1);
  assert.equal(!memoryBound.ok && memoryBound.code, 'slot_busy');
  assert.match(!memoryBound.ok ? memoryBound.nextStep ?? '' : '', /chrome 2\.2 GB, Code 2\.1 GB, Discord 1\.1 GB/);
  let calls = 0;
  const cap = currentAdmission(win(9000, { topPrograms: () => { calls += 1; return LISTING; } }), 3);
  assert.equal(!cap.ok && cap.code, 'slot_busy');
  assert.doesNotMatch(!cap.ok ? cap.nextStep ?? '' : '', /chrome/);
  assert.equal(calls, 0);
});

test('a failing or empty listing leaves the message without a list and never throws (wrong: the admission fails with the helper)', () => {
  for (const topPrograms of [() => { throw new Error('tasklist missing'); }, () => null, () => []]) {
    const r = currentAdmission(win(800, { topPrograms }), 0);
    assert.equal(!r.ok && r.code, 'low_memory');
    const next = !r.ok ? r.nextStep ?? '' : '';
    assert.match(next, /close a program you do not need/i);
    assert.doesNotMatch(next, /GB|MB,/);
  }
});

test('the listing is not read when admission is ok, nor for a CPU or commit hold (wrong: a process listing per sample)', () => {
  let calls = 0;
  const topPrograms = () => { calls += 1; return LISTING; };
  assert.equal(currentAdmission(win(8000, { topPrograms }), 0).ok, true);
  assert.equal(currentAdmission(win(8000, { topPrograms, cpuPct: () => 99 }), 0).ok, false);
  assert.equal(currentAdmission(win(8000, { topPrograms, commitPct: () => 95 }), 0).ok, false);
  assert.equal(calls, 0);
});

test('the program list reaches the deferral row the UI shows (wrong: only in a log line)', async () => {
  const { canSpawnMission } = await import('./agent.js');
  const { noteHeldBackTasks } = await import('./dispatcher.js');
  const { launchDeferralOf, deferralSentence } = await import('./launch-deferrals.js');
  const { dbApi } = await import('./db.js');
  const adm = canSpawnMission({
    ...win(800, { topPrograms: () => LISTING }), loadavg: () => [0, 0, 0], fence: { state: 'ready', binary: '/f', abi: 6, seccomp: true },
  });
  assert.equal(adm.code, 'low_memory');
  const taskId = randomUUID();
  dbApi.createTask(taskId, 'A routine under memory pressure', 'adm-agent', { type: 'chore' });
  noteHeldBackTasks(adm);
  const row = launchDeferralOf('task', taskId);
  assert.ok(row);
  assert.match(deferralSentence(row!), /Next step: .*Close a program you do not need: chrome 2\.2 GB, Code 2\.1 GB, Discord 1\.1 GB/);
  noteHeldBackTasks({ ok: true });
  dbApi.updateTaskStatus(taskId, 'DONE');
});

test('tasklist CSV: grouped by image name, localized sizes, own pid and OS parts left out (wrong: one row per chrome process, or "Memory Compression")', () => {
  const csv = [
    '"System","4","Services","0","2.120 K"',
    '"Memory Compression","3000","Services","0","900.000 K"',
    '"chrome.exe","100","Console","1","1.200.000 K"',
    '"chrome.exe","101","Console","1","1,104,000 K"',
    '"Code.exe","200","Console","1","2.201.600 K"',
    '"Discord.exe","300","Console","1","1.153.024 K"',
    '"node.exe","42","Console","1","3.000.000 K"',
    'garbage line',
    '',
  ].join('\r\n');
  const list = parseTasklistCsv(csv, new Set([42]));
  assert.deepEqual(list.map((p) => p.name), ['chrome', 'Code', 'Discord']);
  assert.equal(programHint(list), 'chrome 2.2 GB, Code 2.1 GB, Discord 1.1 GB');
  assert.equal(programHint([{ name: 'WhatsApp', mb: 650.4 }]), 'WhatsApp 650 MB');
  assert.equal(programHint([]), null);
});

test('ps listing: rss in KB, full paths to names (wrong: "/Applications/.../Google Chrome" as a name)', () => {
  const out = '  10 2306867 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n  11 512000 /usr/bin/node\n 1 9999 launchd\n';
  const list = parsePs(out);
  assert.deepEqual(list.map((p) => p.name), ['Google Chrome', 'node']);
});

test('program lister: one fixed command, cached 30 s, short timeout, null on failure (wrong: a listing per call, or a throw)', async () => {
  const calls: Array<{ name: string; args: string[]; opts: Record<string, unknown> }> = [];
  let answer: { code: number; stdout: string; stderr: string; timedOut?: boolean } = { code: 0, stdout: '"chrome.exe","1","Console","1","2.306.867 K"', stderr: '' };
  let now = 0;
  const lister = createProgramLister({
    platform: 'win32', now: () => now,
    exec: async (name, args, opts) => { calls.push({ name, args, opts: opts as Record<string, unknown> }); return answer; },
  });
  assert.equal(lister.read(), null, 'unknown until the first answer');
  await lister.refreshing();
  assert.deepEqual(lister.read()?.map((p) => p.name), ['chrome']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.name, tasklistPath());
  assert.deepEqual(calls[0]!.args, [...TASKLIST_ARGS]);
  assert.equal(calls[0]!.opts.windowsHide, true);
  assert.ok(Number(calls[0]!.opts.timeout) > 0 && Number(calls[0]!.opts.timeout) <= 3000);
  now = 29_000; lister.read(); await lister.refreshing();
  assert.equal(calls.length, 1, 'cached inside 30 s');
  answer = { code: 0, stdout: '', stderr: '', timedOut: true };
  now = 31_000; lister.read(); await lister.refreshing();
  assert.equal(calls.length, 2);
  assert.equal(lister.read(), null, 'a timed-out listing is no list');
  const broken = createProgramLister({ platform: 'linux', now: () => 0, exec: () => { throw new Error('no ps'); } });
  assert.equal(broken.read(), null);
  const ps: string[][] = [];
  const unix = createProgramLister({ platform: 'darwin', now: () => 0, exec: async (_n, args) => { ps.push(args); return { code: 0, stdout: ' 5 2048000 /usr/bin/foo\n', stderr: '' }; } });
  unix.read(); await unix.refreshing();
  assert.deepEqual(ps[0], [...PS_ARGS]);
  assert.deepEqual(unix.read(), [{ name: 'foo', mb: 2000 }]);
});

test('an idle machine admits one worker only with 500 MB left after its need (wrong: "never below one" starts a worker into 400 MB)', () => {
  const held = decide({ freeRamMb: 1100, running: 0 });
  assert.equal(held.result.ok ? 'ok' : held.result.code, 'low_memory');
  const reason = held.result.ok ? '' : held.result.reason ?? '';
  assert.match(reason, /1100 MB/);
  assert.match(reason, /700 MB/);
  assert.equal(held.info.heldForMemory, true);
  assert.equal(decide({ freeRamMb: 1300, running: 0 }).result.ok, true);
  // Re-evaluated per sample, no hold state: memory back, the start goes ahead.
  const again = decideAdmission({ ...BASE, at: 1000, freeRamMb: 1300 }, DEFAULT_ADMISSION_LIMITS, held.state);
  assert.equal(again.result.ok, true);
  assert.equal(DEFAULT_ADMISSION_LIMITS.minHeadroomAfterStartMb, 500);
  // The RAM signal off (minFreeRamMb null) turns this rule off too.
  assert.equal(decideAdmission({ ...BASE, freeRamMb: 1 }, { ...DEFAULT_ADMISSION_LIMITS, minFreeRamMb: null }, initialAdmissionState()).result.ok, true);
});

test('the headroom hold names the programs to close (wrong: the bare rule)', () => {
  const r = currentAdmission(win(1100, { topPrograms: () => LISTING }), 0);
  assert.equal(!r.ok && r.code, 'low_memory');
  assert.match(!r.ok ? r.nextStep ?? '' : '', /Close a program you do not need: chrome 2\.2 GB, Code 2\.1 GB, Discord 1\.1 GB\./);
  assert.equal(currentAdmission(win(1300, { topPrograms: () => LISTING }), 0).ok, true);
});

test('the Windows listing runs tasklist by its absolute System32 path, never through the host adapter or a PATH lookup (wrong: a stale PATH share freezes the event loop)', async () => {
  const names: string[] = [];
  const lister = createProgramLister({
    platform: 'win32', now: () => 0, env: { SystemRoot: 'C:\\Win' },
    exec: async (name) => { names.push(name); return { code: 0, stdout: '', stderr: '' }; },
  });
  lister.read(); await lister.refreshing();
  assert.deepEqual(names, ['C:\\Win\\System32\\tasklist.exe']);
  const fallback: string[] = [];
  const noRoot = createProgramLister({ platform: 'win32', now: () => 0, env: {}, exec: async (name) => { fallback.push(name); return { code: 0, stdout: '', stderr: '' }; } });
  noRoot.read(); await noRoot.refreshing();
  assert.deepEqual(fallback, ['C:\\Windows\\System32\\tasklist.exe']);
  const unix: string[] = [];
  const ps = createProgramLister({ platform: 'linux', now: () => 0, exec: async (name) => { unix.push(name); return { code: 0, stdout: '', stderr: '' }; } });
  ps.read(); await ps.refreshing();
  assert.deepEqual(unix, ['/bin/ps']);
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./host/top-programs.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /from '\.\/index\.js'|getHost|binary-path|resolveBinary|execSync|spawnSync/);
  assert.match(src, /execFile\(/);
});

test('apps growing while a worker runs never block every later start (wrong: the worker estimate swallows the browser, nothing fits again)', () => {
  // Idle: 6500 MB free. A 700 MB worker runs while Chrome and VS Code take another 3300 MB.
  let state = initialAdmissionState();
  const total = BASE.totalRamMb;
  state = decideAdmission({ ...BASE, at: 0, running: 0, freeRamMb: 6500 }, DEFAULT_ADMISSION_LIMITS, state).state;
  for (let i = 1; i <= 20; i += 1) {
    state = decideAdmission({ ...BASE, at: i * 1000, running: 1, freeRamMb: 2500 }, DEFAULT_ADMISSION_LIMITS, state).state;
  }
  assert.ok((state.perWorkerMb ?? 0) <= 3 * DEFAULT_ADMISSION_LIMITS.perWorkerMbDefault, `estimate capped, got ${state.perWorkerMb}`);
  // The worker exits: 3200 MB free, nothing running.
  const after = decideAdmission({ ...BASE, at: 30_000, running: 0, freeRamMb: 3200 }, DEFAULT_ADMISSION_LIMITS, state);
  assert.equal(after.result.ok, true, 'the next start goes ahead');
  assert.ok(total > 0);
});
