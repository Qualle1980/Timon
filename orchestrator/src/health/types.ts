/** The shapes of the health list. The app keeps a copy of the parts it reads (`app/src/lib/health.ts`). */
import type { DaemonMessage } from '../daemon-message.js';

export const HEALTH_CHECKS = ['restarts', 'stall', 'disk', 'memory', 'backup', 'workday', 'signin', 'dot'] as const;
export type HealthCheckId = (typeof HEALTH_CHECKS)[number];

/**
 * `unknown`: it applies here and could not be measured, so it is never shown as fine.
 * `off`: it does not apply here (no backup wanted, no order open): nothing to measure.
 */
export type HealthStatus = 'green' | 'yellow' | 'red' | 'unknown' | 'off';

/** One sentence: English for the CLI, the agents and old clients, and its code for the reader's language. */
export type HealthSentence = { text: string; message: DaemonMessage };

export type HealthResult = HealthSentence & {
  status: HealthStatus;
  /** What the person has to do, or what happens by itself. */
  action?: HealthSentence;
};

export type HealthCheck = HealthResult & { id: HealthCheckId };

export type HealthReport = {
  at: number;
  /** The colour of the whole: a check that could not be measured keeps it from being green. */
  worst: Exclude<HealthStatus, 'off'>;
  checks: HealthCheck[];
};

export function worstOf(checks: readonly { status: HealthStatus }[]): HealthReport['worst'] {
  for (const status of ['red', 'yellow', 'unknown'] as const) if (checks.some((c) => c.status === status)) return status;
  return 'green';
}
