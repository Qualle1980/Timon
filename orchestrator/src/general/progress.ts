/**
 * Progress percent from the four phases only (Kap. 6 / §0.1).
 */

import type { ProgressPhase } from './types.js';

export const PHASE_PERCENT: Readonly<Record<ProgressPhase, number>> = {
  researched: 25,
  approved: 50,
  built: 75,
  verified: 100,
};

export type ProgressRow = {
  readonly planVersion: number;
  readonly phase: ProgressPhase;
};

const PHASE_RANK: Readonly<Record<ProgressPhase, number>> = {
  researched: 1,
  approved: 2,
  built: 3,
  verified: 4,
};

/**
 * Highest phase percent for the current version, or null when none (display "—").
 * Duplicate (version, phase) rows count once. Only 25/50/75/100.
 */
export function percentFor(
  rows: readonly ProgressRow[],
  currentVersion: number,
): number | null {
  let best: ProgressPhase | null = null;
  const seen = new Set<ProgressPhase>();

  for (const row of rows) {
    if (row.planVersion !== currentVersion) continue;
    if (seen.has(row.phase)) continue;
    seen.add(row.phase);
    if (best === null || PHASE_RANK[row.phase] > PHASE_RANK[best]) {
      best = row.phase;
    }
  }

  return best === null ? null : PHASE_PERCENT[best];
}

/**
 * True when (phase, version) is not already recorded — PRIMARY KEY idempotency (Kap. 6).
 */
export function isNewProgress(
  rows: readonly ProgressRow[],
  phase: ProgressPhase,
  version: number,
): boolean {
  return !rows.some((r) => r.planVersion === version && r.phase === phase);
}
