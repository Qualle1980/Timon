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
  /** An idle machine still takes one worker only when this much RAM stays free after its need. */
  minHeadroomAfterStartMb: number;
  perWorkerMbDefault: number;
  maxParallel: number;
  /** Window of the CPU median. */
  cpuWindowMs: number;
};

/**
 * Defaults for a 15 GiB laptop, from the owner's measurement on 2026-11-29
 * (`tools/resmon`, 14.8 GB RAM, Ryzen 3 7335U, Windows, everyday apps open:
 * VS Code, Chrome, Discord, WhatsApp). Three simulated workers of 700 MB left
 * 1.6 GB free (minimum 1.36 GB) and the machine never felt slow; a fourth
 * pushed free RAM below 0.8 GB. CPU stayed below 50 % throughout. Hence: chat
 * plus at most 3 workers (`maxParallel`), a further worker only while
 * `reserveMb` stays free after its need, new starts wait under `minFreeRamMb`
 * and resume `hysteresisMb` above it. With nothing running, one worker still
 * starts only while `minHeadroomAfterStartMb` stays free after its need.
 * Commit and CPU limits are unchanged.
 */
export const DEFAULT_ADMISSION_LIMITS: AdmissionLimits = {
  minFreeRamMb: 1000,
  hysteresisMb: 400,
  maxCommitPct: 88,
  resumeCommitPct: 82,
  maxCpuPct: 90,
  resumeCpuPct: 75,
  minHoldMs: 20_000,
  reserveMb: 1000,
  minHeadroomAfterStartMb: 500,
  perWorkerMbDefault: 700,
  maxParallel: 3,
  cpuWindowMs: 45_000,
};
