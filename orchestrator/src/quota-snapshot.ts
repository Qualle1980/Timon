/**
 * P22 S3 — pure quota readings for unattended-run limits.
 * Freshness and unknown/open/tight/… come from P13 `quotaState` / `QUOTA_MAX_AGE_MS`.
 */
import type { AccountUsage } from './backends/types.js';
import { QUOTA_MAX_AGE_MS, quotaState, type QuotaVerdict } from './general/worker-rules.js';

/** One account gauge sample for run-limit accounting. */
export type AccountQuotaReading = {
  provider: string;
  account: string;
  usedPercent: number | null;
  periodEnd: string | null;
  observedAt: number;
};

/** True when the sample is at most `QUOTA_MAX_AGE_MS` old (same rule as `quotaState`). */
export function isFresh(reading: AccountQuotaReading, now: number): boolean {
  return now - reading.observedAt <= QUOTA_MAX_AGE_MS;
}

/**
 * Map a snapshot reading into P13 `quotaState` (signed-in, not cooling down).
 * Missing percent or a stale `observedAt` → `state: 'unknown'`.
 */
export function readingState(reading: AccountQuotaReading, now: number): QuotaVerdict {
  const usage: AccountUsage | null =
    reading.usedPercent === null || reading.periodEnd === null
      ? null
      : {
          windows: {
            weekly: { utilization: reading.usedPercent, resets_at: reading.periodEnd },
          },
          extra: null,
        };
  return quotaState(usage, reading.observedAt, now, false, true);
}

/**
 * Percentage points used since run start within one window.
 * Same `periodEnd`: `max(0, now - start)`. Different window (reset mid-run): count
 * anew from 0 of the new window (`now.usedPercent`); never negative.
 * Unknown input (`usedPercent` null on either side) → `null`, never 0.
 */
export function spentSince(
  startReading: AccountQuotaReading,
  nowReading: AccountQuotaReading,
): number | null {
  if (startReading.usedPercent === null || nowReading.usedPercent === null) return null;
  // Readings of another gauge are not comparable; an unknown window end is no evidence of a reset.
  if (startReading.provider !== nowReading.provider || startReading.account !== nowReading.account) return null;
  if (startReading.periodEnd === null || nowReading.periodEnd === null) return null;
  if (startReading.periodEnd !== nowReading.periodEnd) {
    // Reset during the run: do not subtract across windows (that goes negative).
    return Math.max(0, nowReading.usedPercent);
  }
  return Math.max(0, nowReading.usedPercent - startReading.usedPercent);
}
