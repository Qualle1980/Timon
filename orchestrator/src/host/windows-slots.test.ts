/**
 * P16d-3: the two Windows worker slots (`host/windows-slots.ts`): assignment,
 * release only once the job is confirmed empty, the commitments the admission
 * reads, and the fence taking its slot from the allocator. Every number is
 * injected (slots, commitments, the job state the broker would report): no
 * account, no broker, no provider CLI, so these run the same on Linux CI.
 *
 * Each test names the wrong variant it catches.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerAdmissionSource, sourceAdmission } from '../admission.js';
import { TimonConfigSchema } from '../config/schema.js';
import { launchDeferralOf } from '../launch-deferrals.js';
import { decideLaunchHere, refuseLaunch } from '../launch-gate.js';
import { fencePolicyFile } from '../resources.js';
import { attachWindowsFence } from './index.js';
import type { Host } from './types.js';
import { buildReadinessBinding, type WindowsFenceManifest, type WorkerSlotId } from './windows-fence-manifest.js';
import { createWindowsAccountFence, type HullRun, type WindowsAccountSettings } from './windows-fence.js';
import { setSlotChoiceHook } from './windows-slot-launch.js';
import {
  createWindowsSlots, requiresClone, SLOT_DRAIN_LIMIT_MS, slotWorkspace, windowsSlotsSource,
  type JobEmptiness, type WindowsSlotsDeps, type WindowsSlotsSettings,
} from './windows-slots.js';

/** A clock, the job state per holder and the settings, all set by the test. */
function harness(over: Partial<WindowsSlotsSettings> = {}, deps: Partial<WindowsSlotsDeps> = {}) {
  let now = 1_000_000;
  const jobs = new Map<string, JobEmptiness>();
  const asked: string[] = [];
  let settings: WindowsSlotsSettings = { jobMemoryMb: 4096, ...over };
  const slots = createWindowsSlots({
    settings: () => settings,
    jobState: (slot, holder) => { asked.push(`${slot}:${holder}`); return jobs.get(holder) ?? 'running'; },
    now: () => now,
    ...deps,
  });
  return {
    slots, jobs, asked,
    tick: (ms: number) => { now += ms; },
    set: (next: Partial<WindowsSlotsSettings>) => { settings = { ...settings, ...next }; },
  };
}

const granted = (r: ReturnType<ReturnType<typeof createWindowsSlots>['acquire']>): WorkerSlotId => {
  assert.equal(r.ok, true, r.ok ? '' : `expected a slot, got ${r.code}: ${r.reason}`);
  return (r as { slot: WorkerSlotId }).slot;
};

test('both slots busy: a third start gets slot_busy with a deferral row, never a slot (wrong: the third mission shares a busy slot, or waits without a row)', () => {
  const h = harness();
  assert.deepEqual(h.slots.admission(), { ok: true }, 'two free slots admit');
  assert.equal(granted(h.slots.acquire('m-1')), 'w1');
  assert.equal(granted(h.slots.acquire('m-2')), 'w2');
  const third = h.slots.acquire('m-3');
  assert.equal(third.ok, false);
  assert.equal(!third.ok && third.code, 'slot_busy');
  assert.equal(h.slots.slotOf('m-3'), null, 'no slot was handed out');

  // Through the admission seam: the registered source holds the start back, and the
  // launch boundary records the deferral with the slot's own sentence.
  const remove = registerAdmissionSource('windows-slots', windowsSlotsSource(h.slots, { active: () => true }));
  try {
    const admission = sourceAdmission();
    assert.equal(admission.ok, false);
    assert.equal(!admission.ok && admission.code, 'slot_busy');
    assert.match(!admission.ok ? admission.reason ?? '' : '', /w1.*w2|2 Windows worker slot/);
    const decision = decideLaunchHere({ attended: false, cause: 'dispatcher' }, {
      fence: { state: 'ready', binary: '/f', abi: 6, seccomp: true }, filesystem: 'auto', admission, platform: 'linux',
      apiAuth: { required: true, users: 1 },
    });
    assert.equal(decision.ok, false);
    if (decision.ok) return;
    assert.equal(decision.code, 'slot_busy');
    refuseLaunch(decision, { kind: 'mission', id: 'slots-third-start' });
    const row = launchDeferralOf('mission', 'slots-third-start');
    assert.equal(row?.code, 'slot_busy', 'the held-back start has its deferral row');
    assert.match(row?.reason ?? '', /Windows worker slot/);
    assert.ok((row?.next_step ?? '').length > 0, 'the row says what happens next');
  } finally {
    remove();
  }
  assert.equal(sourceAdmission().ok, true, 'removed, the source holds nothing back');
});

test('release before the job is confirmed empty is refused; after 30 s still running the slot is failed (wrong: the hull\'s end frees a slot whose job still has processes)', () => {
  const h = harness({ slots: ['w1'] });
  const slot = granted(h.slots.acquire('m-1'));
  h.jobs.set('m-1', 'running');
  const early = h.slots.release(slot, 'm-1');
  assert.equal(early.ok, false, 'ActiveProcesses > 0: not released');
  assert.equal(h.slots.snapshot().slots.find((s) => s.id === 'w1')?.phase, 'draining');
  assert.equal(h.slots.acquire('m-2').ok, false, 'a draining slot is handed to nobody');
  // A release by someone who does not hold the slot frees nothing.
  assert.equal(h.slots.release(slot, 'm-other').ok, false);

  // Empty within the 30 s: free again.
  h.tick(10_000);
  h.jobs.set('m-1', 'empty');
  h.slots.settle();
  assert.equal(h.slots.snapshot().slots.find((s) => s.id === 'w1')?.phase, 'free');
  assert.equal(granted(h.slots.acquire('m-2')), 'w1');

  // Never empty: after SLOT_DRAIN_LIMIT_MS the slot is failed, not freed.
  h.jobs.set('m-2', 'running');
  assert.equal(h.slots.release('w1', 'm-2').ok, false);
  h.tick(SLOT_DRAIN_LIMIT_MS - 1);
  h.slots.settle();
  assert.equal(h.slots.snapshot().slots[0]?.phase, 'draining');
  h.tick(1);
  h.slots.settle();
  const failed = h.slots.snapshot().slots[0]!;
  assert.equal(failed.phase, 'failed');
  assert.match(failed.reason ?? '', /30 s|still/);
  // Failed stays failed even once the job empties: only the operator's reset lifts it.
  h.jobs.set('m-2', 'empty');
  h.slots.settle();
  assert.equal(h.slots.snapshot().slots[0]?.phase, 'failed');
  assert.equal(h.slots.acquire('m-3').ok, false);
  assert.equal(h.slots.reset('w1').ok, true, 'reset after the job is confirmed empty');
  assert.equal(granted(h.slots.acquire('m-3')), 'w1');
});

test('a start that keeps asking gets the slot once its last job ended, with no admission tick (wrong: only the dispatcher asks the broker, the end of the workday holds it, and the night shift waits its 30 min for a free slot)', () => {
  const h = harness({ slots: ['w1'] });
  const pool: WorkerSlotId[] = ['wg'];
  assert.equal(granted(h.slots.acquire('general-1', undefined, pool)), 'wg');
  h.jobs.set('general-1', 'running');
  assert.equal(h.slots.release('wg', 'general-1').ok, false);
  h.jobs.set('general-1', 'empty');
  // Tried every 2 s, as a waiting General conversation does; the broker is asked every 5 s at most.
  const before = h.asked.length;
  h.tick(2_000);
  assert.equal(h.slots.acquire('general-2', undefined, pool).ok, false);
  assert.equal(h.asked.length, before);
  h.tick(4_000);
  assert.equal(granted(h.slots.acquire('general-2', undefined, pool)), 'wg');
  assert.equal(h.asked.length, before + 1);

  // A job that never ends fails the slot for the waiting start too, instead of leaving it draining.
  h.jobs.set('general-2', 'running');
  h.slots.release('wg', 'general-2');
  h.tick(SLOT_DRAIN_LIMIT_MS);
  assert.equal(h.slots.acquire('general-3', undefined, pool).ok, false);
  assert.equal(h.slots.snapshot().slots.find((s) => s.id === 'wg')?.phase, 'failed');
});

test('the sum of job commitments over totalJobMemoryMb holds the next start back as low_commit (wrong: each job is checked alone, two 4 GB jobs on a 6 GB budget)', () => {
  const h = harness({ jobMemoryMb: 4096, totalJobMemoryMb: 6144 });
  assert.equal(granted(h.slots.acquire('m-1')), 'w1');
  const snap = h.slots.snapshot();
  assert.equal(snap.occupied, 1);
  assert.equal(snap.committedMb, 4096);
  const second = h.slots.acquire('m-2');
  assert.equal(second.ok, false, 'a free slot is not enough: 4096 + 4096 > 6144');
  assert.equal(!second.ok && second.code, 'low_commit');
  assert.match(!second.ok ? second.reason : '', /4096.*6144|6144.*4096/);
  const adm = h.slots.admission();
  assert.equal(!adm.ok && adm.code, 'low_commit');
  // Within the budget both slots are used.
  h.set({ totalJobMemoryMb: 8192 });
  assert.equal(granted(h.slots.acquire('m-2')), 'w2');
  assert.equal(h.slots.snapshot().committedMb, 8192);
  // The system commit from the launcher: too little left for one more job holds back too.
  const sys = harness({ jobMemoryMb: 4096 }, { systemCommit: () => ({ usedMb: 13_000, limitMb: 16_000 }) });
  const low = sys.slots.acquire('m-1');
  assert.equal(!low.ok && low.code, 'low_commit');
  assert.equal(sys.slots.snapshot().systemCommit?.limitMb, 16_000, 'the snapshot carries the system commit');
  // Unknown system commit and no budget: nothing held back for commit.
  assert.equal(harness({ jobMemoryMb: 4096 }, { systemCommit: () => null }).slots.acquire('m-1').ok, true);
});

test('a broker crash marks its slot failed and nothing is handed out twice (wrong: an unreachable broker reads as an empty job, and the slot goes to the next mission)', () => {
  const h = harness();
  assert.equal(granted(h.slots.acquire('m-1')), 'w1');
  assert.equal(granted(h.slots.acquire('m-1')), 'w1', 'the same holder asking again keeps its slot, it never takes a second');
  assert.equal(granted(h.slots.acquire('m-2')), 'w2');
  // The broker of w1 is gone: its job cannot be confirmed empty.
  h.jobs.set('m-1', 'unreachable');
  assert.equal(h.slots.release('w1', 'm-1').ok, false);
  assert.equal(h.slots.snapshot().slots.find((s) => s.id === 'w1')?.phase, 'failed');
  const next = h.slots.acquire('m-3');
  assert.equal(!next.ok && next.code, 'slot_busy', 'w1 failed, w2 busy: no slot');
  const adm = h.slots.admission();
  assert.match(!adm.ok ? `${adm.reason} ${adm.nextStep}` : '', /failed/);
  // w2 empties: m-3 gets w2, never the failed w1.
  h.jobs.set('m-2', 'empty');
  assert.equal(h.slots.release('w2', 'm-2').ok, true);
  assert.equal(granted(h.slots.acquire('m-3')), 'w2');
  assert.equal(h.slots.acquire('m-4').ok, false);
  // A crash reported directly (the hull lost its broker) fails a busy slot the same way.
  h.slots.brokerLost('w2', 'the broker of w2 stopped answering');
  assert.equal(h.slots.snapshot().slots.find((s) => s.id === 'w2')?.phase, 'failed');
  assert.equal(h.slots.acquire('m-5').ok, false);
  // A reset while the broker still cannot be asked is refused.
  h.jobs.set('m-1', 'unreachable');
  assert.equal(h.slots.reset('w1').ok, false);
  const holders = h.slots.snapshot().slots.map((s) => s.holder).filter(Boolean);
  assert.equal(new Set(holders).size, holders.length, 'no holder in two slots');
});

test('the admission source reads the slots only while the fence is on, and settles draining slots at most every few seconds (wrong: an off fence holds back starts, or every admission tick runs the hull)', () => {
  const h = harness({ slots: ['w1'] });
  granted(h.slots.acquire('m-1'));
  let on = false;
  const read = windowsSlotsSource(h.slots, { active: () => on, now: () => 0 });
  assert.deepEqual(read(), { ok: true }, 'off: nothing held back');
  on = true;
  assert.equal(read().ok, false);
  h.jobs.set('m-1', 'running');
  h.slots.release('w1', 'm-1');
  const before = h.asked.length;
  read(); read(); read();
  assert.ok(h.asked.length - before <= 1, 'one settle per interval, not one per read');
});

test('a required clone only for code and merge tasks (E2) (wrong: a research or chat mission gets the repository in its slot)', () => {
  assert.equal(requiresClone('code'), true);
  assert.equal(requiresClone('merge'), true);
  for (const t of ['doc', 'chore', 'research', 'review', null, undefined, 'CODE']) assert.equal(requiresClone(t), false, String(t));
  assert.deepEqual(slotWorkspace('code', 'D:\\TimonWorkers\\w1', 'abc-1'), { kind: 'clone', path: 'D:\\TimonWorkers\\w1\\missions\\abc-1\\work\\repo' });
  assert.deepEqual(slotWorkspace('merge', 'D:\\TimonWorkers\\w2', 'abc-1'), { kind: 'clone', path: 'D:\\TimonWorkers\\w2\\missions\\abc-1\\work\\repo' });
  assert.deepEqual(slotWorkspace('review', 'D:\\TimonWorkers\\w1', 'abc-1'), { kind: 'review-bundle', path: 'D:\\TimonWorkers\\w1\\missions\\abc-1\\review' });
  assert.deepEqual(slotWorkspace('research', 'D:\\TimonWorkers\\w1', 'abc-1'), { kind: 'scratch', path: 'D:\\TimonWorkers\\w1\\missions\\abc-1\\work' });
  assert.deepEqual(slotWorkspace(null, 'D:\\TimonWorkers\\w1', 'abc-1'), { kind: 'scratch', path: 'D:\\TimonWorkers\\w1\\missions\\abc-1\\work' });
  assert.throws(() => slotWorkspace('chore', 'D:\\TimonWorkers\\w1', '..\\..\\Users'), /mission id/);
});

// ── the fence takes its slot from the allocator ───────────────────────────

const TH = join(realpathSync.native(mkdtempSync(join(tmpdir(), 'winfence-slots-'))), '.timon');
mkdirSync(join(TH, 'run'), { recursive: true });
const HULL = 'C:\\Program Files\\Timon\\winfence\\timon-winfence.exe';
const PROTECTED = ['D:\\wt\\main', 'C:\\Users\\jdoe\\.timon'];
const slotOf = (id: WorkerSlotId, n: number) => ({
  id, account: `timon-${id}`, sid: `S-1-5-21-1-2-3-100${n}`, root: `D:\\TimonWorkers\\${id}`, profile: `C:\\Users\\timon-${id}`,
  task: { name: `TimonWinfence-${id}`, guid: `{1111111${n}-1111-1111-1111-111111111111}` }, capabilitySid: `S-1-5-21-10-20-30-4${n}`,
});
const MANIFEST: WindowsFenceManifest = {
  version: 1, windowsBuild: '26100', group: { name: 'timon-workers', sid: 'S-1-5-21-1-2-3-2000' },
  slots: [slotOf('w1', 1), slotOf('w2', 2)],
  launcher: { path: HULL, sha256: 'a'.repeat(64) },
  policy: { path: 'C:\\Program Files\\Timon\\winfence\\policy', sha256: 'b'.repeat(64) },
  protectedPaths: PROTECTED, acls: [], createdAt: '2026-11-30T00:00:00.000Z',
};

test('the fence launches each mission in the slot the allocator gives, and frees it only on the broker\'s word (wrong: every launch goes to the first configured slot)', () => {
  const settings: WindowsAccountSettings = { enabled: true, job: true, jobMemoryMb: 4096, maxProcesses: 64 };
  const ledger = new Map<string, string>();
  const hull = (args: readonly string[]): HullRun => {
    if (args.at(-2) === 'resolve') {
      const id = args.at(-1)!;
      return { status: 0, stdout: `job request=${id} state=${ledger.get(id) ?? 'unknown'} code= fresh=no\n`, stderr: '' };
    }
    return { status: 0, stdout: 'status state=ready running=0 known=0 write-guard=off\n', stderr: '' };
  };
  const binding = buildReadinessBinding({ manifest: MANIFEST, configProtectedPaths: PROTECTED, taskXmlSha256: {}, acceptancePassedAt: '2026-11-30T01:00:00.000Z' });
  let fence: ReturnType<typeof createWindowsAccountFence> | null = null;
  const slots = createWindowsSlots({ settings: () => settings, jobState: (slot, holder) => fence!.jobState(slot, holder) });
  fence = createWindowsAccountFence({
    settings: () => settings, timonHome: () => TH, readManifest: () => MANIFEST, readBinding: () => binding,
    sha256File: () => 'a'.repeat(64), runHull: (_f, args) => hull(args), env: () => ({ PATH: 'C:\\Windows' }),
    protectedPaths: () => PROTECTED, windowsBuild: () => '26100', slots,
  });
  const pipe = (args: readonly string[]) => args[args.indexOf('--pipe') + 1];
  const a = fencePolicyFile(TH, 'slots-a');
  const b = fencePolicyFile(TH, 'slots-b');
  const c = fencePolicyFile(TH, 'slots-c');
  assert.equal(pipe(fence.wrap({} as never, 'C:\\Tools\\node.exe', [], a).args), 'timon-winfence-w1');
  assert.equal(pipe(fence.wrap({} as never, 'C:\\Tools\\node.exe', [], b).args), 'timon-winfence-w2', 'the second mission runs in the second slot');
  assert.throws(() => fence!.wrap({} as never, 'C:\\Tools\\node.exe', [], c), /Windows worker slot/);
  assert.equal(existsSync(c), false, 'no request is written without a slot');

  // The first mission's hull ended, but the broker still runs its job: the slot stays taken.
  const [idA] = slots.snapshot().slots.filter((s) => s.id === 'w1').map((s) => s.holder!);
  ledger.set(idA!, 'running');
  fence.release!(a);
  assert.equal(slots.snapshot().slots.find((s) => s.id === 'w1')?.phase, 'draining');
  ledger.set(idA!, 'exited');
  slots.settle();
  assert.equal(slots.snapshot().slots.find((s) => s.id === 'w1')?.phase, 'free');
  assert.equal(pipe(fence.wrap({} as never, 'C:\\Tools\\node.exe', [], c).args), 'timon-winfence-w1');
});

test('the slot choice hook binds a mission to its slot and keeps new missions off bound slots (wrong: a later turn lands in another slot, or a new mission deletes a live clone)', () => {
  const settings: WindowsAccountSettings = { enabled: true, job: true, jobMemoryMb: 4096, maxProcesses: 64 };
  const binding = buildReadinessBinding({ manifest: MANIFEST, configProtectedPaths: PROTECTED, taskXmlSha256: {}, acceptancePassedAt: '2026-11-30T01:00:00.000Z' });
  let fence: ReturnType<typeof createWindowsAccountFence> | null = null;
  const slots = createWindowsSlots({ settings: () => settings, jobState: (slot, holder) => fence!.jobState(slot, holder) });
  fence = createWindowsAccountFence({
    settings: () => settings, timonHome: () => TH, readManifest: () => MANIFEST, readBinding: () => binding,
    sha256File: () => 'a'.repeat(64), runHull: () => ({ status: 0, stdout: 'status state=ready running=0 known=0 write-guard=off\n', stderr: '' }),
    env: () => ({ PATH: 'C:\\Windows' }), protectedPaths: () => PROTECTED, windowsBuild: () => '26100', slots,
  });
  const pipe = (args: readonly string[]) => args[args.indexOf('--pipe') + 1];
  const bound = fencePolicyFile(TH, 'choice-bound');
  const fresh = fencePolicyFile(TH, 'choice-fresh');
  const other = fencePolicyFile(TH, 'choice-other');
  setSlotChoiceHook((file) => file === bound ? { only: 'w2' } : file === fresh ? { avoid: ['w1'] } : {});
  try {
    assert.equal(pipe(fence.wrap({} as never, 'C:\\Tools\\node.exe', [], bound).args), 'timon-winfence-w2', 'the bound mission takes its own slot, not the first free one');
    assert.throws(() => fence!.wrap({} as never, 'C:\\Tools\\node.exe', [], fresh), /Windows worker slot/, 'w1 is bound elsewhere, w2 is taken: the new mission waits');
    assert.equal(existsSync(fresh), false);
    assert.equal(pipe(fence.wrap({} as never, 'C:\\Tools\\node.exe', [], other).args), 'timon-winfence-w1', 'an unbound launch may still use w1');
  } finally {
    setSlotChoiceHook(null);
  }
});

test('a bound mission whose slot is taken is refused, not moved (wrong: its turn starts without its clone)', () => {
  const settings: WindowsAccountSettings = { enabled: true, job: true, jobMemoryMb: 4096, maxProcesses: 64 };
  const binding = buildReadinessBinding({ manifest: MANIFEST, configProtectedPaths: PROTECTED, taskXmlSha256: {}, acceptancePassedAt: '2026-11-30T01:00:00.000Z' });
  let fence: ReturnType<typeof createWindowsAccountFence> | null = null;
  const slots = createWindowsSlots({ settings: () => settings, jobState: (slot, holder) => fence!.jobState(slot, holder) });
  fence = createWindowsAccountFence({
    settings: () => settings, timonHome: () => TH, readManifest: () => MANIFEST, readBinding: () => binding,
    sha256File: () => 'a'.repeat(64), runHull: () => ({ status: 0, stdout: 'status state=ready running=0 known=0 write-guard=off\n', stderr: '' }),
    env: () => ({ PATH: 'C:\\Windows' }), protectedPaths: () => PROTECTED, windowsBuild: () => '26100', slots,
  });
  const first = fencePolicyFile(TH, 'taken-first');
  const bound = fencePolicyFile(TH, 'taken-bound');
  setSlotChoiceHook((file) => file === bound ? { only: 'w1' } : {});
  try {
    fence.wrap({} as never, 'C:\\Tools\\node.exe', [], first);
    assert.throws(() => fence!.wrap({} as never, 'C:\\Tools\\node.exe', [], bound), /clone is in w1/);
    assert.equal(existsSync(bound), false);
  } finally {
    setSlotChoiceHook(null);
  }
});

test('default off: without host.isolation.windows.enabled the host gets no fence and no admission source (wrong: an install that never opted in has its starts held back by slots)', () => {
  const base = { platform: 'win32' } as unknown as Host;
  const off = TimonConfigSchema.parse({});
  assert.equal(attachWindowsFence(off, base), base, 'the host is exactly the one before P16d');
  assert.equal(TimonConfigSchema.parse({ host: { isolation: { windows: { enabled: false } } } }).host.isolation.windows.totalJobMemoryMb, undefined);
  assert.deepEqual(sourceAdmission(), { ok: true }, 'nothing registered');
  assert.deepEqual(off.host.isolation.windows, { job: true, jobMemoryMb: 6144, maxProcesses: 256 }, 'no new default key');
  assert.equal(TimonConfigSchema.safeParse({ host: { isolation: { windows: { totalJobMemoryMb: 8192 } } } }).success, true);
});

test('a slot its broker locked takes out that slot only, and a lock of any slot is seen (wrong: the probe asks w1 alone, so a locked w1 refuses every launch and a locked w2 is never noticed)', () => {
  const settings: WindowsAccountSettings = { enabled: true, job: true, jobMemoryMb: 4096, maxProcesses: 64 };
  const binding = buildReadinessBinding({ manifest: MANIFEST, configProtectedPaths: PROTECTED, taskXmlSha256: {}, acceptancePassedAt: '2026-11-30T01:00:00.000Z' });
  const pipe = (args: readonly string[]) => args[args.indexOf('--pipe') + 1];
  const locked = new Set<string>();
  const hull = (args: readonly string[]): HullRun => locked.has(pipe(args)!)
    ? { status: 0, stdout: 'status state=out_of_job running=0 known=1 write-guard=off\n', stderr: '' }
    : { status: 0, stdout: 'status state=ready running=0 known=0 write-guard=off\n', stderr: '' };
  const make = () => {
    let fence: ReturnType<typeof createWindowsAccountFence> | null = null;
    const slots = createWindowsSlots({ settings: () => settings, jobState: (slot, holder) => fence!.jobState(slot, holder) });
    fence = createWindowsAccountFence({
      settings: () => settings, timonHome: () => TH, readManifest: () => MANIFEST, readBinding: () => binding,
      sha256File: () => 'a'.repeat(64), runHull: (_f, args) => hull(args), env: () => ({ PATH: 'C:\\Windows' }),
      protectedPaths: () => PROTECTED, windowsBuild: () => '26100', slots,
    });
    return fence;
  };

  // w1 locked, w2 ready: the fence stays ready and an unbound mission runs in w2.
  locked.add('timon-winfence-w1');
  const fence = make();
  assert.equal(fence.probe().available, true, 'one locked slot does not turn the whole fence off');
  const free = fencePolicyFile(TH, 'locked-free');
  assert.equal(pipe(fence.wrap({} as never, 'C:\\Tools\\node.exe', [], free).args), 'timon-winfence-w2');

  // A mission bound to the locked slot is told so, with the broker reset command for that slot.
  const bound = fencePolicyFile(TH, 'locked-bound');
  setSlotChoiceHook((file) => file === bound ? { only: 'w1' } : {});
  try {
    assert.throws(() => fence.wrap({} as never, 'C:\\Tools\\node.exe', [], bound), (err: Error & { nextStep?: string }) => {
      assert.match(err.message, /worker slot w1 is locked/);
      assert.match(String(err.nextStep ?? err.message), /--pipe timon-winfence-w1 .*--slot S-1-5-21-1-2-3-1001 reset/);
      assert.doesNotMatch(String(err.nextStep ?? err.message), /reset-winfence-slot\.ps1/, 'no script that does not exist');
      return true;
    });
    assert.equal(existsSync(bound), false, 'no request is written for a locked slot');
  } finally {
    setSlotChoiceHook(null);
  }

  // The broker of w1 is reset and answers ready: the daemon keeps w1 locked (S4) until the operator unlocks it.
  locked.clear();
  const reset = make();
  const held = fencePolicyFile(TH, 'locked-held');
  setSlotChoiceHook((file) => file === held ? { only: 'w1' } : {});
  try {
    assert.throws(() => reset.wrap({} as never, 'C:\\Tools\\node.exe', [], held), (err: Error & { nextStep?: string }) => {
      assert.match(err.message, /worker slot w1 is locked: the daemon keeps this slot locked since /);
      assert.match(String(err.nextStep ?? err.message), /timon doctor --unlock-slot w1/);
      return true;
    });
  } finally {
    setSlotChoiceHook(null);
  }
  assert.equal(reset.unlockSlot('w1'), true);
  const unlocked = fencePolicyFile(TH, 'locked-unlocked');
  setSlotChoiceHook((file) => file === unlocked ? { only: 'w1' } : {});
  try {
    assert.equal(pipe(reset.wrap({} as never, 'C:\\Tools\\node.exe', [], unlocked).args), 'timon-winfence-w1');
  } finally {
    setSlotChoiceHook(null);
  }

  // Only w2 locked: before, the probe never asked w2. Now an unbound mission avoids it.
  locked.add('timon-winfence-w2');
  const second = make();
  assert.equal(second.probe().available, true);
  const a = fencePolicyFile(TH, 'locked2-a');
  const b = fencePolicyFile(TH, 'locked2-b');
  assert.equal(pipe(second.wrap({} as never, 'C:\\Tools\\node.exe', [], a).args), 'timon-winfence-w1');
  assert.throws(() => second.wrap({} as never, 'C:\\Tools\\node.exe', [], b), /Windows worker slot/, 'the locked w2 is not handed out');

  // Every slot locked: not ready, and the reason names each slot.
  locked.add('timon-winfence-w1');
  const none = make().probe();
  assert.equal(none.available, false);
  assert.match(none.reason ?? '', /w1: .*w2: /);
});

test('a locked slot is never handed out and never counts as free; the refusal names it with its reason and the unlock step (wrong: C5/C1a, App-Test 8, a locked w3 counted as free and read "w3 failed (unknown)")', () => {
  const locks = new Map<WorkerSlotId, string>([['w3', 'a process ran outside its job']]);
  const h = harness({ slots: ['w1', 'w2', 'w3'] }, { locked: (id) => locks.get(id) ?? null });
  assert.equal(granted(h.slots.acquire('m-1')), 'w1');
  assert.equal(granted(h.slots.acquire('m-2')), 'w2');
  // w3 is free, but locked: no start gets it, and the admission sees no free place.
  const third = h.slots.acquire('m-3');
  assert.equal(third.ok, false);
  assert.equal(h.slots.slotOf('m-3'), null);
  const admission = h.slots.admission();
  assert.equal(admission.ok, false);
  const reason = admission.ok ? '' : admission.reason;
  const nextStep = admission.ok ? '' : admission.nextStep;
  assert.match(reason, /w3 locked \(a process ran outside its job\)/);
  assert.doesNotMatch(reason, /failed \(unknown\)/);
  assert.match(reason, /w1 busy, w2 busy/);
  assert.match(nextStep, /timon doctor --unlock-slot w3/);

  // Through the admission seam too: a start is held back with that sentence, not tried.
  const remove = registerAdmissionSource('windows-slots', windowsSlotsSource(h.slots, { active: () => true }));
  try {
    const seen = sourceAdmission();
    assert.equal(seen.ok, false);
    assert.match(seen.ok ? '' : seen.reason, /w3 locked/);
  } finally {
    remove();
  }

  // Unlocked, it is a free place again and the next start takes it.
  locks.delete('w3');
  assert.deepEqual(h.slots.admission(), { ok: true });
  assert.equal(granted(h.slots.acquire('m-3')), 'w3');
});

test('a reader of the locks that throws locks nothing (wrong: one broken probe takes every slot out of use)', () => {
  const h = harness({}, { locked: () => { throw new Error('probe cache gone'); } });
  assert.equal(granted(h.slots.acquire('m-1')), 'w1');
});

test('among free slots the one with the lowest rank is taken, the configured order breaking ties (wrong: C2, always w1 then w2, and w3 never runs)', () => {
  const h = harness({ slots: ['w1', 'w2', 'w3'] });
  const foreign: Record<string, number> = { w1: 20, w2: 22, w3: 7 };
  assert.equal(granted(h.slots.acquire('m-1', undefined, undefined, (id) => foreign[id]!)), 'w3');
  assert.equal(granted(h.slots.acquire('m-2', undefined, undefined, (id) => foreign[id]!)), 'w1');
  assert.equal(granted(h.slots.acquire('m-3', undefined, undefined, (id) => foreign[id]!)), 'w2');
  const even = harness({ slots: ['w1', 'w2', 'w3'] });
  assert.equal(granted(even.slots.acquire('m-1', undefined, undefined, () => 1)), 'w1', 'equal ranks: the configured order');
  // A rank never makes a locked or excluded slot usable.
  const locked = harness({ slots: ['w1', 'w2', 'w3'] }, { locked: (id) => (id === 'w3' ? 'locked by its broker' : null) });
  assert.equal(granted(locked.slots.acquire('m-1', (id) => id !== 'w2', undefined, (id) => foreign[id]!)), 'w1');
});

test('the fence tells the allocator which slot its broker locked, so the admission holds a start back with that slot named (wrong: C5, the admission counted a locked slot as a free place and the start failed in the launch)', () => {
  const home = join(realpathSync.native(mkdtempSync(join(tmpdir(), 'winfence-locked-'))), '.timon');
  const settings: WindowsAccountSettings = { enabled: true, job: true, jobMemoryMb: 4096, maxProcesses: 64 };
  const binding = buildReadinessBinding({ manifest: MANIFEST, configProtectedPaths: PROTECTED, taskXmlSha256: {}, acceptancePassedAt: '2026-11-30T01:00:00.000Z' });
  const pipe = (args: readonly string[]) => args[args.indexOf('--pipe') + 1];
  const hull = (args: readonly string[]): HullRun => pipe(args) === 'timon-winfence-w2'
    ? { status: 0, stdout: 'status state=out_of_job running=0 known=1 write-guard=off\n', stderr: '' }
    : { status: 0, stdout: 'status state=ready running=0 known=0 write-guard=off\n', stderr: '' };
  let fence: ReturnType<typeof createWindowsAccountFence> | null = null;
  // Wired as `attachWindowsFence` wires it.
  const slots = createWindowsSlots({
    settings: () => settings, jobState: (slot, holder) => fence!.jobState(slot, holder), locked: (slot) => fence?.lockedReason(slot) ?? null,
  });
  fence = createWindowsAccountFence({
    settings: () => settings, timonHome: () => home, readManifest: () => MANIFEST, readBinding: () => binding,
    sha256File: () => 'a'.repeat(64), runHull: (_f, args) => hull(args), env: () => ({ PATH: 'C:\\Windows' }),
    protectedPaths: () => PROTECTED, windowsBuild: () => '26100', slots,
  });
  assert.equal(fence.lockedReason('w1'), null);
  assert.ok(fence.lockedReason('w2'));
  assert.deepEqual(slots.admission(), { ok: true }, 'w1 is free');
  const first = fencePolicyFile(home, 'locked-admission-a');
  assert.equal(pipe(fence.wrap({} as never, 'C:\\Tools\\node.exe', [], first).args), 'timon-winfence-w1');
  const held = slots.admission();
  assert.equal(held.ok, false, 'no free place left: w2 is locked');
  assert.match(held.ok ? '' : held.reason, /w1 busy, w2 locked \(/);
  assert.match(held.ok ? '' : held.nextStep, /timon doctor --unlock-slot w2/);
  fence.release(first);
});
