/**
 * L1 adaptive admission (P16a-3): how many NEW missions this machine takes
 * now, from free RAM, the commit share, a smoothed CPU value and the measured
 * need of the workers already running, with hysteresis so the answer does not
 * flip between allow and block at a threshold.
 *
 * Two halves:
 *   - `decideAdmission(sample, limits, state)` is pure: every input is passed in.
 *   - `currentAdmission(deps, running)` samples this machine (os.freemem,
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
import { LaunchRefusedError, decideLaunch, type AdmissionResult } from './launch-boundary.js';
import { clearLaunchDeferral, recordLaunchDeferral, type DeferralSubject } from './launch-deferrals.js';
import { commitChargePct } from './host/commit-charge.js';
import { DEFAULT_ADMISSION_LIMITS, type AdmissionLimits } from './admission-defaults.js';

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
  /** Live missions now. */
  running: number;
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
const round = (n: number): string => n.toFixed(0);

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
    const estimate = Math.max(100, (usedMb - baselineUsedMb) / sample.running);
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
  };

  let result: AdmissionResult = { ok: true };
  if (ram.blocked) {
    result = {
      ok: false, code: 'low_memory',
      reason: `Low memory: ${round(sample.freeRamMb)} MB of RAM free, below the ${floor} MB floor (new starts resume from ${floor + limits.hysteresisMb} MB).`,
      nextStep: `${RUNNING_CONTINUES} until memory frees up; close other programs or lower host.resources.minFreeRamMb.`,
    };
  } else if (commitKnown && commit.blocked) {
    result = {
      ok: false, code: 'low_commit',
      reason: `Commit charge is high: ${sample.commitPct!.toFixed(1)} % of the commit limit in use, at or above ${limits.maxCommitPct} % (new starts resume at ${limits.resumeCommitPct} %).`,
      nextStep: `${RUNNING_CONTINUES} until other work finishes; close other programs or enlarge the page file.`,
    };
  } else if (cpuSmoothed != null && cpu.blocked) {
    result = {
      ok: false, code: 'slot_busy',
      reason: `CPU is busy: ${round(cpuSmoothed)} % averaged over the last ${round(limits.cpuWindowMs / 1000)} s, at or above ${limits.maxCpuPct} % (new starts resume at ${limits.resumeCpuPct} %).`,
      nextStep: `${RUNNING_CONTINUES} until the CPU calms down.`,
    };
  } else if (sample.running >= allowedParallel) {
    result = {
      ok: false, code: 'slot_busy',
      reason: `All ${allowedParallel} worker slot(s) the free memory allows are in use (${sample.running} running, about ${round(need)} MB each, ${round(sample.freeRamMb)} MB free).`,
      nextStep: `${RUNNING_CONTINUES} until a running mission ends.`,
    };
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
    || d.minFreeRamMb !== undefined || d.resources !== undefined || d.admissionState !== undefined;
}

/**
 * The admission for a new start on this machine now. The adaptive signals
 * apply on Windows (loadavg is always 0 there); other systems keep their
 * loadavg gate. Registered sources apply everywhere.
 */
export function currentAdmission(d: AdmissionDeps, running: number): AdmissionResult {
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
    };
    const holder = d.admissionState ?? (own ? { current: initialAdmissionState() } : machineState);
    const decided = decideAdmission(sample, limits, holder.current);
    holder.current = decided.state;
    if (!decided.result.ok) return decided.result;
  }
  return sourceAdmission();
}

// ── starts under way ──────────────────────────────────────────────────────

/**
 * Starts admitted but not yet registered as live missions: the admission
 * counts them as running, so two starts that are both preparing (worktree,
 * provider checks, process launch) cannot take the same last slot. Each
 * reservation is released once, when its start is live or has failed.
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
 * Subjects (a workflow run's node) whose start is under way in this process:
 * waiting in admission or preparing its launch. The workflow reconciler leaves
 * such a node alone instead of reading "running, no mission" as interrupted.
 * In memory on purpose: after a restart the wait is gone, and the node is
 * then correctly interrupted.
 */
const inFlight = new Map<string, number>();

export function startInFlight(id: string): () => void {
  inFlight.set(id, (inFlight.get(id) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const n = (inFlight.get(id) ?? 1) - 1;
    if (n <= 0) inFlight.delete(id); else inFlight.set(id, n);
  };
}

export function isStartInFlight(id: string): boolean {
  return inFlight.has(id);
}

/** The subject of a wait no longer wants to start (run cancelled, node finished or retried). */
export class AdmissionWithdrawnError extends Error {
  constructor(readonly subjectId: string) {
    super(`start of ${subjectId} withdrawn while it waited for admission`);
    this.name = 'AdmissionWithdrawnError';
  }
}

/** Poll and limit of a workflow node's admission wait (tests shorten the poll). */
export const admissionTiming = { pollMs: 15_000, timeoutMs: 15 * 60_000 };

/**
 * Waits until a new start is admitted (a workflow node's mission, D7): while
 * held back, the subject has a `launch_deferrals` row with the reason; past
 * `timeoutMs` it fails with that reason and the row stays. With `reserve`, the
 * slot is taken in the same synchronous step as the admitting check, and the
 * returned function releases it. `stillWanted` is asked before every check: a
 * subject that is no longer wanted gives up BEFORE anything launches.
 */
export async function awaitAdmission(
  subject: { kind: DeferralSubject; id: string },
  check: () => AdmissionResult,
  opts: {
    pollMs?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number;
    reserve?: boolean; stillWanted?: () => boolean;
  } = {},
): Promise<() => void> {
  const pollMs = opts.pollMs ?? admissionTiming.pollMs;
  const timeoutMs = opts.timeoutMs ?? admissionTiming.timeoutMs;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.()));
  const started = now();
  let recorded = false;
  for (;;) {
    if (opts.stillWanted && !opts.stillWanted()) {
      if (recorded) clearLaunchDeferral(subject.kind, subject.id);
      throw new AdmissionWithdrawnError(subject.id);
    }
    const r = check();
    if (r.ok) {
      // Same synchronous step as the check: nobody else can take this slot in between.
      const release = opts.reserve ? reserveStart() : () => {};
      if (recorded) clearLaunchDeferral(subject.kind, subject.id);
      return release;
    }
    const refusal = admissionRefusal(r);
    recordLaunchDeferral({ subjectKind: subject.kind, subjectId: subject.id, ...refusal });
    recorded = true;
    if (now() - started >= timeoutMs) throw new LaunchRefusedError(refusal.code, refusal.reason, refusal.nextStep);
    await sleep(pollMs);
  }
}
