import { settingInt } from './settings.js';

/** Highest number of worker places a person can allow: the machine this runs on was sized for three. */
export const WORKER_PLACES_MAX = 3;

/**
 * The person's ceiling on worker missions at once (04/12/2026: never more than three, for the
 * machine's RAM and CPU). Clamped to 1..3 so no setting can open a fourth place.
 */
export function workerPlaces(): number {
  const n = settingInt('TIMON_MAX_WORKER_PLACES');
  return Number.isFinite(n) ? Math.min(WORKER_PLACES_MAX, Math.max(1, Math.trunc(n))) : WORKER_PLACES_MAX;
}
