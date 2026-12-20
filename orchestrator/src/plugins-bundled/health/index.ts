/**
 * Module `@timon/health`: notices when something quietly stopped working and says so in plain words, in the
 * morning briefing, at the top of the cockpit and, when it is serious, in one notification. It reads figures Timon
 * already has, calls no model, and only reports: it repairs, deletes and restarts nothing.
 */
import type { Context } from '@deepseek-ai/cordis';
import { refreshBriefingSection } from '../../daily-briefing.js';
import { setHealthBriefingSource } from '../../health-briefing.js';
import { WORKDAY_EMPTY_RUNS } from '../../health/checks.js';
import { createHealthEngine, HEALTH_EVERY_MS, HEALTH_FIRST_MS } from '../../health/engine.js';
import { readBackup, readDisk, readFreeMemory, readRestartBrake, readSignIns } from '../../health/measure.js';
import { tellRed } from '../../health/notify.js';
import { startStallWatch } from '../../health/stall-watch.js';
import type { HealthReport } from '../../health/types.js';
import type { ModuleManifest } from '../../kernel/registry.js';
import { TIMON_HOME } from '../../paths.js';
import { readJournal, recordAlive, recordStall } from '../../start-journal.js';
import { studioDotHealth } from '../../studio-hold.js';
import { isWorkdayEndDispatchHeld } from '../../workday-end-hold.js';
import { listRecentWorkdayRuns } from '../../workday-end-store.js';
import { workdayEndConfigured } from '../../workday-end.js';
import { registerHealthRoutes } from './routes.js';

export const manifest: ModuleManifest = {
  name: '@timon/health',
  tier: 'std',
  inject: ['http', 'db'],
};

export const name = manifest.name;
export const inject = manifest.inject;

/** Trial, cancelled and running runs are left out later: read enough to still find the last real ones. */
const RUNS_READ = WORKDAY_EMPTY_RUNS * 5;

const picture = (report: HealthReport | null): string => JSON.stringify(report?.checks.map((c) => [c.id, c.status]) ?? null);

export function apply(ctx: Context): void {
  let watchedSince = (): number | null => null;
  const engine = createHealthEngine({
    now: () => Date.now(),
    pid: process.pid,
    beat: () => recordAlive(TIMON_HOME),
    journal: () => readJournal(TIMON_HOME),
    brake: () => readRestartBrake(TIMON_HOME, Date.now()),
    watchedSince: () => watchedSince(),
    disk: () => readDisk(),
    freeMemory: () => readFreeMemory(),
    backup: readBackup,
    workday: () => ({ configured: workdayEndConfigured(), runs: listRecentWorkdayRuns(RUNS_READ) }),
    signIns: () => readSignIns(Date.now()),
    dot: studioDotHealth,
    held: isWorkdayEndDispatchHeld,
  }, (report, before) => {
    try { tellRed(report); } catch (err) { console.warn(`[health] not told: ${(err as Error).message}`); }
    // The briefing is made at the start of the day, before everything could be measured.
    if (picture(report) === picture(before)) return;
    refreshBriefingSection('health').catch((err: unknown) => console.warn(`[health] briefing not updated: ${(err as Error).message}`));
  });
  registerHealthRoutes(ctx.http.router(), engine);
  ctx.effect(() => {
    // Only freezes that would show are written down; the record keeps the longest of a day.
    const watch = startStallWatch({ onStall: (ms) => recordStall(TIMON_HOME, ms) });
    watchedSince = watch.since;
    setHealthBriefingSource(async () => engine.latest() ?? engine.run());
    const look = (): void => { void engine.run().catch((err: unknown) => console.warn(`[health] ${(err as Error).message}`)); };
    const first = setTimeout(look, HEALTH_FIRST_MS);
    const timer = setInterval(look, HEALTH_EVERY_MS);
    first.unref();
    timer.unref();
    return () => {
      clearTimeout(first);
      clearInterval(timer);
      setHealthBriefingSource(null);
      watchedSince = () => null;
      watch.stop();
    };
  });
}
