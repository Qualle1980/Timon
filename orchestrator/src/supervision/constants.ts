/**
 * Named thresholds for GA-1 detectors (observe only). Tunable later via settings.
 */

/** S2: distinct delivered wakes in this window without progress of that cause. */
export const S2_WAKE_THRESHOLD = 20;
export const S2_WINDOW_MS = 10 * 60_000;

/** S3: consecutive failed_terminal outcomes per agent (completed breaks the streak). */
export const S3_FAILURE_THRESHOLD = 3;

/** S4: tokens (in+out) per agent per UTC hour. */
export const S4_TOKENS_PER_AGENT_HOUR = 500_000;

/** S5: distinct agent refusal keys in this window, per agent+code. */
export const S5_REFUSAL_THRESHOLD = 5;
export const S5_WINDOW_MS = 30 * 60_000;

/**
 * How far past a closed quiet window a late-arriving row may still be attributed
 * to that historic window (then counted late, never reopening a resolved episode).
 */
export const SUPERVISION_ALLOWED_LATENESS_MS = S5_WINDOW_MS;

/** Quiet must be observed for one full signal window before resolve (Prometheus-like). */
export const QUIET_WINDOWS_REQUIRED = 1;

export type OutcomeKind =
  | 'completed'
  | 'failed_terminal'
  | 'retry_recovered'
  | 'quota'
  | 'planned_stop'
  | 'restart_interrupted'
  | 'unknown';

export type WakeClass = 'delivered' | 'error' | 'backlog' | 'retry';

export type ExposureMode = 'fresh' | 'inherited';
