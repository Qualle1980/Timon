/**
 * L1 adaptive admission: the limits and their defaults, without imports, so
 * the config schema can check a configured value against the default it
 * replaces (`config/schema.ts`) without loading the admission module.
 */
export type AdmissionLimits = {
  /** null = the RAM signal is off (a test's explicit override only; config null means the default). */
  minFreeRamMb: number | null;
  hysteresisMb: number;
  maxCommitPct: number;
  resumeCommitPct: number;
  maxCpuPct: number;
  resumeCpuPct: number;
  minHoldMs: number;
  reserveMb: number;
  perWorkerMbDefault: number;
  maxParallel: number;
  /** Window of the CPU median. */
  cpuWindowMs: number;
};

/**
 * Defaults for a 15 GiB laptop. PRELIMINARY: they are to be set from the L0
 * measurement (`tools/resmon`), not kept as guessed.
 */
export const DEFAULT_ADMISSION_LIMITS: AdmissionLimits = {
  minFreeRamMb: 1500,
  hysteresisMb: 700,
  maxCommitPct: 88,
  resumeCommitPct: 82,
  maxCpuPct: 90,
  resumeCpuPct: 75,
  minHoldMs: 20_000,
  reserveMb: 1500,
  perWorkerMbDefault: 700,
  maxParallel: 4,
  cpuWindowMs: 45_000,
};
