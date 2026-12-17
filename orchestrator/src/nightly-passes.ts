/**
 * What the two thinking jobs (memory synthesis, dreaming) share, whoever starts them: their own
 * timer, the catch-up of that timer, or the end-of-workday run.
 *
 *  - one pass of a job at a time (a timer pass and an evening pass never overlap),
 *  - when the last pass did its work, kept in the settings table so a restart does not forget it,
 *  - when a timer may start a pass outside its night window (catch-up).
 *
 * Nothing here calls a model: the passes do, under `TIMON_BACKGROUND_MODEL_CALLS`.
 */
import { db, dbApi } from './db.js';
import { missionNeedsWorkdayWait } from './agent.js';
import { isWorkdayEndDispatchHeld } from './workday-end-hold.js';

export type NightlyJob = 'memory' | 'dream';

/** A job whose last good pass is older than this is late: the PC may simply have been off at night. */
export const CATCH_UP_AFTER_MS = 36 * 60 * 60_000;
/** Nobody wrote to the General for this long: a pass may start in the middle of the day. */
export const CATCH_UP_QUIET_MS = 30 * 60_000;

const held = new Set<NightlyJob>();

/** Takes the job for one pass. `null` while another pass of the same job runs; call the result when done. */
export function holdNightlyJob(job: NightlyJob): (() => void) | null {
  if (held.has(job)) return null;
  held.add(job);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held.delete(job);
  };
}

export function nightlyJobBusy(job: NightlyJob): boolean {
  return held.has(job);
}

const successKey = (job: NightlyJob): string => `nightly_pass.${job}.last_success`;
const attemptKey = (job: NightlyJob): string => `nightly_pass.${job}.last_attempt_day`;

function storedNumber(key: string): number | null {
  const raw = dbApi.getAllSettings()[key];
  const n = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** When a pass of this job last did its work (epoch ms), or null when none ever did. */
export function lastSuccessfulPass(job: NightlyJob): number | null {
  return storedNumber(successKey(job));
}

export function markPassSucceeded(job: NightlyJob, at: number = Date.now()): void {
  dbApi.setSetting(successKey(job), String(at));
}

/** The UTC day (YYYY-MM-DD) a timer last started a pass of this job, or null. */
export function lastAttemptDay(job: NightlyJob): string | null {
  return dbApi.getAllSettings()[attemptKey(job)] ?? null;
}

export function markPassAttempt(job: NightlyJob, day: string): void {
  dbApi.setSetting(attemptKey(job), day);
}

/** Newest moment a person wrote to the General or to a conversation they took part in, or null. */
export function lastPersonWriteAt(since: number): number | null {
  const general = db.prepare(`SELECT MAX(set_at) AS at FROM current_main_conversation`).get() as { at: number | null } | undefined;
  // A mission the person took part in: its newest `user` event. Only open ones or ones that ended lately.
  const engaged = db.prepare(
    `SELECT MAX(e.timestamp) AS at
       FROM missions m JOIN events e ON e.mission_id = m.id AND e.type = 'user'
      WHERE m.user_engaged = 1 AND (m.status = 'running' OR m.ended_at >= ?)`,
  ).get(since) as { at: number | null } | undefined;
  const values = [general?.at ?? null, engaged?.at ?? null].filter((v): v is number => typeof v === 'number');
  return values.length ? Math.max(...values) : null;
}

/** What the catch-up reads from the machine; tests replace each one. */
export type CatchUpProbes = {
  missionRuns?: () => boolean;
  lastPersonWrite?: (since: number) => number | null;
  eveningRunActive?: () => boolean;
};

/**
 * Whether a timer tick outside the night window may start a pass: the last good pass is more than
 * 36 hours ago (or none ever), no mission works, nobody wrote for 30 minutes, no evening run is on,
 * and this job was not tried today already (any start by a timer counts, whatever it did).
 */
export function catchUpDue(
  job: NightlyJob,
  nowMs: number,
  day: string,
  probes: CatchUpProbes = {},
): boolean {
  if (lastAttemptDay(job) === day) return false;
  const last = lastSuccessfulPass(job);
  if (last !== null && nowMs - last <= CATCH_UP_AFTER_MS) return false;
  if ((probes.eveningRunActive ?? isWorkdayEndDispatchHeld)()) return false;
  const missionRuns = probes.missionRuns
    ?? (() => dbApi.listRunningMissions().some((m) => missionNeedsWorkdayWait(m.id)));
  if (missionRuns()) return false;
  const wrote = (probes.lastPersonWrite ?? lastPersonWriteAt)(nowMs - CATCH_UP_QUIET_MS - 1);
  if (wrote !== null && nowMs - wrote < CATCH_UP_QUIET_MS) return false;
  return true;
}

/** Test-only. */
export function resetNightlyPassesForTest(): void {
  held.clear();
}
