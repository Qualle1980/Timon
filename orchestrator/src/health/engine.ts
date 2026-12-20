/**
 * Runs the eight checks every five minutes and keeps the last answer. A check that throws or does not answer in
 * time is "could not be measured"; it never holds up the others, and it is not asked again while it still hangs.
 */
import type { JournalEntry } from '../start-journal.js';
import type { StudioDotHealth } from '../studio-hold.js';
import type { WorkdayRun } from '../workday-end-types.js';
import {
  checkBackup, checkDisk, checkDot, checkMemory, checkRestarts, checkSignIns, checkStall, checkWorkday, MEMORY_LOOKS, unreadable,
  type BackupFacts, type RestartBrake, type SignInFact,
} from './checks.js';
import { HEALTH_CHECKS, worstOf, type HealthCheckId, type HealthReport, type HealthResult } from './types.js';

export const HEALTH_EVERY_MS = 5 * 60_000;
/** After the start: the boot's own work is over, and the event loop has been watched for a minute. */
export const HEALTH_FIRST_MS = 2 * 60_000;
export const CHECK_LIMIT_MS = 10_000;

export type HealthDeps = {
  now: () => number;
  pid: number;
  /** Notes that this daemon is alive, before the record is read. */
  beat: () => void;
  journal: () => Promise<JournalEntry[]>;
  brake: () => Promise<RestartBrake | null>;
  watchedSince: () => number | null;
  disk: () => Promise<{ free: number; total: number } | null>;
  /** Null: the figure means nothing on this system. */
  freeMemory: () => number | null;
  backup: () => Promise<BackupFacts>;
  workday: () => { configured: boolean; runs: WorkdayRun[] };
  signIns: () => Array<Omit<SignInFact, 'lasting'> & { id: string }>;
  dot: () => StudioDotHealth | null;
  /** The end-of-day run goes on: the mailbox rests on purpose. */
  held: () => boolean;
  limitMs?: number;
};

export type HealthEngine = {
  latest: () => HealthReport | null;
  /** One look at everything; a second call meanwhile gets the same answer. */
  run: () => Promise<HealthReport>;
};

export function createHealthEngine(deps: HealthDeps, onReport: (report: HealthReport, before: HealthReport | null) => void = () => undefined): HealthEngine {
  let latest: HealthReport | null = null;
  let running: Promise<HealthReport> | null = null;
  const hanging = new Set<HealthCheckId>();
  let memory: number[] = [];
  /** Looks in a row at which a program was signed out. */
  const signedOut = new Map<string, number>();
  let dotOkAt: number | null = null;
  let dotLooks = 0;

  async function guarded(id: HealthCheckId, check: () => Promise<HealthResult> | HealthResult): Promise<HealthResult> {
    if (hanging.has(id)) return unreadable();
    hanging.add(id);
    let timer: NodeJS.Timeout | undefined;
    const answer = (async () => check())()
      .catch((err: unknown) => {
        console.warn(`[health] ${id} could not be measured: ${(err as Error).message}`);
        return unreadable();
      })
      .finally(() => { hanging.delete(id); });
    const limit = new Promise<HealthResult>((resolve) => {
      timer = setTimeout(() => resolve(unreadable()), deps.limitMs ?? CHECK_LIMIT_MS);
      timer.unref?.();
    });
    try { return await Promise.race([answer, limit]); } finally { clearTimeout(timer); }
  }

  function memoryLook(): HealthResult {
    const free = deps.freeMemory();
    if (free === null) return checkMemory(null);
    memory = [...memory, free].slice(-MEMORY_LOOKS);
    return checkMemory(memory);
  }

  function signInLook(): HealthResult {
    const facts = deps.signIns();
    const out = new Set(facts.filter((f) => f.signedIn === false).map((f) => f.id));
    for (const id of signedOut.keys()) if (!out.has(id)) signedOut.delete(id);
    for (const id of out) signedOut.set(id, (signedOut.get(id) ?? 0) + 1);
    return checkSignIns(facts.map((f) => ({ ...f, lasting: (signedOut.get(f.id) ?? 0) >= 2 })));
  }

  function dotLook(now: number): HealthResult {
    const health = deps.dot();
    const okAt = health?.lastOkAt ?? null;
    if (okAt === null || okAt !== dotOkAt) { dotOkAt = okAt; dotLooks = 0; }
    else if (!deps.held()) dotLooks += 1;
    return checkDot({ health, looksWithout: dotLooks, now });
  }

  async function look(): Promise<HealthReport> {
    const now = deps.now();
    deps.beat();
    const journal = deps.journal();
    // Three checks read it; each reports a failure for itself.
    journal.catch(() => undefined);
    const checks: Record<HealthCheckId, () => Promise<HealthResult> | HealthResult> = {
      restarts: async () => checkRestarts({ journal: await journal, brake: await deps.brake(), pid: deps.pid, now }),
      stall: async () => checkStall({ journal: await journal, watchedSince: deps.watchedSince(), now }),
      disk: async () => checkDisk(await deps.disk()),
      memory: memoryLook,
      backup: async () => checkBackup({ ...(await deps.backup()), journal: await journal, now }),
      workday: () => checkWorkday({ ...deps.workday(), now }),
      signin: signInLook,
      dot: () => dotLook(now),
    };
    const results = await Promise.all(HEALTH_CHECKS.map(async (id) => ({ id, ...(await guarded(id, checks[id])) })));
    const report: HealthReport = { at: now, worst: worstOf(results), checks: results };
    const before = latest;
    latest = report;
    onReport(report, before);
    return report;
  }

  return {
    latest: () => latest,
    run: () => (running ??= look().finally(() => { running = null; })),
  };
}
