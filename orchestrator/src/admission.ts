/**
 * L1 adaptive admission (P16a-3): how many NEW missions this machine takes
 * now, from free RAM, the commit share, a smoothed CPU value and the measured
 * need of the workers already running, with hysteresis so the answer does not
 * flip between allow and block at a threshold.
 *
 * Two halves:
 *   - `decideAdmission(sample, limits, state)` is pure: every input is passed in.
 *   - `currentAdmission(deps, running, slots)` samples this machine (os.freemem,
 *     os.cpus deltas, the cached commit share) and keeps the state between calls.
 *
 * The result fills the frozen seam `AdmissionResult` (`launch-boundary.ts`):
 * `canSpawnMission` hands it to `decideLaunchHere` (precedence row 6), so a
 * held-back start gets a `launch_deferrals` row with the reason.
 *
 * Running work is NEVER stopped here: a block only holds back new starts.
 */
import { cpus as osCpus, freemem as osFreemem, totalmem as osTotalmem } from 'node:os';
import { config } from './config/load.js';
import { LaunchRefusedError, decideLaunch, type AdmissionResult, type LaunchRefusal } from './launch-boundary.js';
import { commitChargePct } from './host/commit-charge.js';
import { DEFAULT_ADMISSION_LIMITS, type AdmissionLimits } from './admission-defaults.js';
import { programHint, topProgramsByRam, type ProgramRam } from './host/top-programs.js';

const MB = 1024 * 1024;

export type AdmissionSample = {
  /** Epoch ms of the sample. */
  at: number;
  freeRamMb: number;
  totalRamMb: number;
  /** Busy share of all cores since the previous sample; null = unknown (first sample). */
  cpuPct: number | null;
  /** Used share of the commit limit; null = unknown (never read as 0 %). */
  commitPct: number | null;
  /** Live worker missions now (a workflow pilot is none); the measured need is taken per one of these. */
  running: number;
  /** Starts admitted but not live yet: they fill slots, but have launched nothing to measure. */
  reserved?: number;
  /** A start that takes no slot (the workflow pilot): memory, commit and CPU still hold it back. */
  slotExempt?: boolean;
  /** Measured average need of one running worker, when a source knows it. */
  workerMb?: number | null;
};

export { DEFAULT_ADMISSION_LIMITS, type AdmissionLimits } from './admission-defaults.js';

type ConfiguredResources = Partial<{ [K in keyof AdmissionLimits]: AdmissionLimits[K] | null }> | undefined;

/** `host.resources.*` with the defaults filled in; a null value means "the default". */
export function admissionLimits(cfg: ConfiguredResources): AdmissionLimits {
  const out = { ...DEFAULT_ADMISSION_LIMITS };
  for (const key of Object.keys(out) as Array<keyof AdmissionLimits>) {
    const v = cfg?.[key];
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
  }
  return out;
}

type SignalState = { blocked: boolean; since: number };

export type AdmissionState = {
  ram: SignalState;
  commit: SignalState;
  cpu: SignalState;
  cpuWindow: Array<{ at: number; pct: number }>;
  /** Used RAM with no worker running: the base the measured need is taken from. */
  baselineUsedMb: number | null;
  /** Smoothed measured need of one worker; null until measured. */
  perWorkerMb: number | null;
};

export function initialAdmissionState(): AdmissionState {
  const open = { blocked: false, since: Number.NEGATIVE_INFINITY };
  return { ram: { ...open }, commit: { ...open }, cpu: { ...open }, cpuWindow: [], baselineUsedMb: null, perWorkerMb: null };
}

export type AdmissionInfo = {
  freeRamMb: number;
  cpuPct: number | null;
  commitPct: number | null;
  commit: 'known' | 'unknown';
  perWorkerMb: number;
  allowedParallel: number;
  running: number;
  /** The start is held back for memory: the RAM floor, or slots the free RAM limits below maxParallel. */
  heldForMemory: boolean;
};

/** One signal with hysteresis: block at once, release only past `resume` AND after the hold. */
function step(sig: SignalState, over: boolean, under: boolean, at: number, holdMs: number): SignalState {
  if (!sig.blocked) return over ? { blocked: true, since: at } : sig;
  if (under && at - sig.since >= holdMs) return { blocked: false, since: at };
  return sig;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

const RUNNING_CONTINUES = 'Running work continues; new starts wait';
/** A worker's estimated need never exceeds this multiple of the default need. */
const PER_WORKER_ESTIMATE_CAP = 3;
const round = (n: number): string => n.toFixed(0);

/**
 * The next step of a start held back for memory. With `programs` (the biggest
 * running programs, "chrome 2.2 GB, Code 2.1 GB") the owner knows what he
 * could close; without, the sentence stays the same minus the list.
 */
function memoryNextStep(kind: 'floor' | 'slots', programs: string | null): string {
  const close = programs ? `Close a program you do not need: ${programs}.` : 'Close a program you do not need, or lower host.resources.minFreeRamMb.';
  return kind === 'floor'
    ? `${RUNNING_CONTINUES} until memory frees up. ${close}`
    : `${RUNNING_CONTINUES} until a running mission ends or memory frees up. ${programs ? `To make room, close a program you do not need: ${programs}.` : 'To make room, close a program you do not need.'}`;
}

export function decideAdmission(
  sample: AdmissionSample,
  limits: AdmissionLimits,
  state: AdmissionState,
): { result: AdmissionResult; state: AdmissionState; info: AdmissionInfo } {
  const at = sample.at;

  // RAM.
  const ramOn = limits.minFreeRamMb != null;
  const floor = limits.minFreeRamMb ?? 0;
  const ram = ramOn
    ? step(state.ram, sample.freeRamMb < floor, sample.freeRamMb >= floor + limits.hysteresisMb, at, limits.minHoldMs)
    : { blocked: false, since: state.ram.since };

  // Commit: an unknown reading neither blocks nor lifts a block.
  const commitKnown = sample.commitPct != null;
  const commit = commitKnown
    ? step(state.commit, sample.commitPct! >= limits.maxCommitPct, sample.commitPct! <= limits.resumeCommitPct, at, limits.minHoldMs)
    : state.commit;

  // CPU: median of the window, so one spike does not decide.
  const cpuWindow = [...state.cpuWindow, ...(sample.cpuPct != null ? [{ at, pct: sample.cpuPct }] : [])]
    .filter((p) => at - p.at <= limits.cpuWindowMs);
  const cpuSmoothed = cpuWindow.length ? median(cpuWindow.map((p) => p.pct)) : null;
  const cpu = cpuSmoothed != null
    ? step(state.cpu, cpuSmoothed >= limits.maxCpuPct, cpuSmoothed <= limits.resumeCpuPct, at, limits.minHoldMs)
    : state.cpu;

  // Measured need: used RAM over the idle baseline, per running worker.
  const usedMb = sample.totalRamMb - sample.freeRamMb;
  let baselineUsedMb = state.baselineUsedMb;
  let perWorkerMb = state.perWorkerMb;
  if (sample.workerMb != null && sample.workerMb > 0) {
    perWorkerMb = sample.workerMb;
  } else if (sample.running === 0) {
    baselineUsedMb = usedMb;
  } else if (baselineUsedMb != null) {
    // Capped: RAM other programs take while a worker runs (a browser, an
    // editor) lands in this difference too, and must not make one worker look
    // so big that no start ever fits again.
    const estimate = Math.min(PER_WORKER_ESTIMATE_CAP * limits.perWorkerMbDefault,
      Math.max(100, (usedMb - baselineUsedMb) / sample.running));
    perWorkerMb = perWorkerMb == null ? estimate : perWorkerMb * 0.7 + estimate * 0.3;
  }
  const need = perWorkerMb ?? limits.perWorkerMbDefault;
  const fit = Math.floor((sample.freeRamMb - limits.reserveMb) / need);
  // Never below one: an idle machine always takes one start (and a zero bound never blocks for good).
  const allowedParallel = Math.max(1, Math.min(limits.maxParallel, Number.isFinite(fit) ? fit : limits.maxParallel));

  const next: AdmissionState = { ram, commit, cpu, cpuWindow, baselineUsedMb, perWorkerMb };
  const info: AdmissionInfo = {
    freeRamMb: sample.freeRamMb, cpuPct: cpuSmoothed, commitPct: sample.commitPct,
    commit: commitKnown ? 'known' : 'unknown', perWorkerMb: Math.round(need), allowedParallel, running: sample.running,
    heldForMemory: false,
  };

  const reserved = Math.max(0, sample.reserved ?? 0);
  // "Never below one" has a limit: an idle machine takes its one worker only
  // while some RAM stays free after its need. Decided per sample, no hold
  // state: once memory frees up, the next tick lets the start go ahead.
  // The idle check uses the default need: with nothing running, an estimate
  // carried over from an earlier worker (other programs' growth included) says
  // nothing about the next one.
  const idleNeed = limits.perWorkerMbDefault;
  const noHeadroom = ramOn && sample.running === 0 && reserved === 0
    && sample.freeRamMb - idleNeed < limits.minHeadroomAfterStartMb;
  let result: AdmissionResult = { ok: true };
  if (ram.blocked) {
    result = {
      ok: false, code: 'low_memory',
      reason: sample.freeRamMb < floor
        ? `Low memory: ${round(sample.freeRamMb)} MB of RAM free, below the ${floor} MB floor (new starts resume from ${floor + limits.hysteresisMb} MB).`
        // Hysteresis: back above the floor, but not yet recovered far enough.
        : `Low memory: ${round(sample.freeRamMb)} MB of RAM free, recovering after a drop below the ${floor} MB floor (new starts resume from ${floor + limits.hysteresisMb} MB).`,
      nextStep: memoryNextStep('floor', null),
    };
    info.heldForMemory = true;
  } else if (noHeadroom) {
    result = {
      ok: false, code: 'low_memory',
      reason: `Low memory: ${round(sample.freeRamMb)} MB of RAM free; a worker needs about ${round(idleNeed)} MB, which would leave less than ${limits.minHeadroomAfterStartMb} MB free (new starts go ahead from ${round(idleNeed + limits.minHeadroomAfterStartMb)} MB).`,
      nextStep: memoryNextStep('floor', null),
    };
    info.heldForMemory = true;
  } else if (commitKnown && commit.blocked) {
    result = {
      ok: false, code: 'low_commit',
      reason: `Commit charge is high: ${sample.commitPct!.toFixed(1)} % of the commit limit in use, ${sample.commitPct! >= limits.maxCommitPct ? `at or above ${limits.maxCommitPct} %` : `recovering after reaching ${limits.maxCommitPct} %`} (new starts resume at ${limits.resumeCommitPct} %).`,
      nextStep: `${RUNNING_CONTINUES} until other work finishes; close other programs or enlarge the page file.`,
    };
  } else if (cpuSmoothed != null && cpu.blocked) {
    result = {
      ok: false, code: 'slot_busy',
      reason: `CPU is busy: ${round(cpuSmoothed)} % averaged over the last ${round(limits.cpuWindowMs / 1000)} s, ${cpuSmoothed >= limits.maxCpuPct ? `at or above ${limits.maxCpuPct} %` : `recovering after reaching ${limits.maxCpuPct} %`} (new starts resume at ${limits.resumeCpuPct} %).`,
      nextStep: `${RUNNING_CONTINUES} until the CPU calms down.`,
    };
  } else if (!sample.slotExempt && sample.running + reserved >= allowedParallel) {
    // Below maxParallel only because the free RAM allows no more: closing a program helps.
    const byMemory = allowedParallel < limits.maxParallel;
    const busy = `${sample.running} running${reserved ? `, ${reserved} starting` : ''}`;
    result = {
      ok: false, code: 'slot_busy',
      reason: byMemory
        ? `All ${allowedParallel} worker slot(s) the free memory allows are in use (${busy}, about ${round(need)} MB each, ${round(sample.freeRamMb)} MB free, ${limits.reserveMb} MB kept free).`
        : `All ${allowedParallel} worker slot(s) are in use, the most host.resources.maxParallel allows (${busy}).`,
      nextStep: byMemory ? memoryNextStep('slots', null) : `${RUNNING_CONTINUES} until a running mission ends.`,
    };
    info.heldForMemory = byMemory;
  }
  return { result, state: next, info };
}

// ── sources (P16 slice 10 registers `windows-slots`) ──────────────────────

export type AdmissionSignal = AdmissionResult;

const sources = new Map<string, () => AdmissionSignal>();

/** Adds a signal that can hold back new starts; returns its removal. */
export function registerAdmissionSource(name: string, read: () => AdmissionSignal): () => void {
  sources.set(name, read);
  return () => { if (sources.get(name) === read) sources.delete(name); };
}

/** The first source that holds back; a source that throws blocks nothing. */
export function sourceAdmission(): AdmissionResult {
  for (const [name, read] of sources) {
    try {
      const r = read();
      if (!r.ok) return r;
    } catch (err) {
      console.warn(`[admission] source ${name} failed: ${(err as Error).message}`);
    }
  }
  return { ok: true };
}

/** Precedence row 6 of `decideLaunch`, for a result that is not ok: the code with its readable reason. */
export function admissionRefusal(result: Extract<AdmissionResult, { ok: false }>): { code: Extract<AdmissionResult, { ok: false }>['code']; reason: string; nextStep: string } {
  const d = decideLaunch({
    provenance: { attended: false, cause: 'dispatcher' },
    fence: { state: 'ready', binary: '', abi: 0, seccomp: false },
    filesystem: 'auto', admission: result, apiAuth: { required: true, users: 1 }, remote: true,
  });
  if (d.ok) return { code: result.code, reason: result.reason ?? result.code, nextStep: result.nextStep ?? 'Retry later.' };
  return { code: result.code, reason: d.reason, nextStep: d.nextStep };
}

// ── this machine ──────────────────────────────────────────────────────────

type CpuInfo = { times: { user: number; nice: number; sys: number; idle: number; irq: number } };

/** Busy share of all cores between two calls, from `os.cpus()` times (no child process; works on Windows). */
export function createCpuSampler(read: () => CpuInfo[] = osCpus): () => number | null {
  let prev: { busy: number; total: number } | null = null;
  return () => {
    let busy = 0;
    let total = 0;
    for (const c of read()) {
      const t = c.times;
      const all = t.user + t.nice + t.sys + t.idle + t.irq;
      total += all;
      busy += all - t.idle;
    }
    const last = prev;
    prev = { busy, total };
    if (!last || total <= last.total) return null;
    return Math.round(((busy - last.busy) / (total - last.total)) * 1000) / 10;
  };
}

export type AdmissionDeps = {
  platform?: NodeJS.Platform;
  freemem?: () => number;
  totalmem?: () => number;
  cpuPct?: () => number | null;
  commitPct?: () => number | null;
  now?: () => number;
  /** Overrides config host.resources.minFreeRamMb; null = the RAM signal off. */
  minFreeRamMb?: number | null;
  /** Overrides other `host.resources.*` limits. */
  resources?: Partial<AdmissionLimits>;
  /** A state of the caller's own; injected samples never touch the daemon's. */
  admissionState?: { current: AdmissionState };
  /**
   * The biggest running programs by RAM, read only while a start is held back
   * for memory (default: this machine's cached listing; none with injected
   * samples). A throw or null leaves the message without the list.
   */
  topPrograms?: () => readonly ProgramRam[] | null;
};

/**
 * Test suites only: the test preload sets this, so a suite about something
 * else than admission is not deferred by the real load of the machine that
 * runs it (the full suite on a Windows laptop). Read once at module load, like
 * the transition flag in `launch-gate.ts`; a suite that injects samples always
 * gets the real rule.
 */
const TEST_NEUTRAL_ADMISSION = (globalThis as Record<symbol, unknown>)[Symbol.for('timon.test.neutralAdmission')] === true;

const machineState = { current: initialAdmissionState() };
const machineCpu = createCpuSampler();

function injected(d: AdmissionDeps): boolean {
  return d.freemem !== undefined || d.totalmem !== undefined || d.cpuPct !== undefined || d.commitPct !== undefined
    || d.minFreeRamMb !== undefined || d.resources !== undefined || d.admissionState !== undefined
    || d.topPrograms !== undefined;
}

/** A memory hold with the programs the owner could close; any failure of the listing keeps the plain message. */
function withProgramHint(result: Extract<AdmissionResult, { ok: false }>, list: (() => readonly ProgramRam[] | null) | undefined): AdmissionResult {
  let programs: string | null = null;
  try {
    programs = list ? programHint(list()) : null;
  } catch {
    programs = null;
  }
  if (!programs) return result;
  return { ...result, nextStep: memoryNextStep(result.code === 'low_memory' ? 'floor' : 'slots', programs) };
}

/**
 * The admission for a new start on this machine now. The adaptive signals
 * apply on Windows (loadavg is always 0 there); other systems keep their
 * loadavg gate. Registered sources apply everywhere.
 */
export function currentAdmission(d: AdmissionDeps, running: number, slots: { reserved?: number; slotExempt?: boolean } = {}): AdmissionResult {
  const platform = d.platform ?? process.platform;
  const own = injected(d);
  if (platform === 'win32' && (own || !TEST_NEUTRAL_ADMISSION)) {
    const configured = (config().host.resources ?? undefined) as ConfiguredResources;
    const limits = { ...admissionLimits(configured), ...(d.resources ?? {}) };
    if (d.minFreeRamMb !== undefined) limits.minFreeRamMb = d.minFreeRamMb;
    const sample: AdmissionSample = {
      at: (d.now ?? Date.now)(),
      freeRamMb: (d.freemem ?? osFreemem)() / MB,
      totalRamMb: (d.totalmem ?? osTotalmem)() / MB,
      cpuPct: d.cpuPct ? d.cpuPct() : own ? null : machineCpu(),
      commitPct: d.commitPct ? d.commitPct() : own ? null : commitChargePct(),
      running,
      reserved: slots.reserved ?? 0,
      slotExempt: slots.slotExempt === true,
    };
    const holder = d.admissionState ?? (own ? { current: initialAdmissionState() } : machineState);
    const decided = decideAdmission(sample, limits, holder.current);
    holder.current = decided.state;
    if (!decided.result.ok) {
      return decided.info.heldForMemory
        ? withProgramHint(decided.result, d.topPrograms ?? (own ? undefined : topProgramsByRam))
        : decided.result;
    }
  }
  return sourceAdmission();
}

// ── starts under way ──────────────────────────────────────────────────────

/**
 * Starts admitted but not yet registered as live missions: they fill slots
 * (`reserved` of the sample), so two starts that are both preparing (worktree,
 * provider checks, process launch) cannot take the same last slot. A
 * reservation is not a worker: it never enters the measured need. It is
 * released once: when its mission is live (`agent.ts`, where the mission
 * joins the live set), or by the caller when the start failed.
 */
let pendingStarts = 0;

export function pendingStartCount(): number {
  return pendingStarts;
}

/** Takes one slot now; the returned release is idempotent. */
export function reserveStart(): () => void {
  pendingStarts += 1;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    pendingStarts = Math.max(0, pendingStarts - 1);
  };
}

/**
 * The admission holds this start back now. Thrown by `spawnAgent` for a
 * workflow start (D7) after the `launch_deferrals` row is written and before
 * any launch preparation: nothing waits, nothing launched. The caller keeps
 * its work queued and asks again on a later tick; it is not a failure.
 */
export class AdmissionDeferredError extends LaunchRefusedError {
  readonly refusal: { code: LaunchRefusal; reason: string; nextStep: string };
  constructor(readonly subjectId: string, refusal: { code: LaunchRefusal; reason: string; nextStep: string }) {
    super(refusal.code, refusal.reason, refusal.nextStep);
    this.name = 'AdmissionDeferredError';
    this.refusal = { code: refusal.code, reason: refusal.reason, nextStep: refusal.nextStep };
  }
}
