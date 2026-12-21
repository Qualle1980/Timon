/**
 * Atomic guard contract and tolerant guard-status read for the end-of-workday run.
 * Paths: `<TIMON_HOME>/tmp/workday-end.json` and `workday-end-guard.json`.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { TIMON_HOME } from './paths.js';
import type { WorkdayEndContract, WorkdayGuardState, WorkdayStepId } from './workday-end-types.js';
import { WORKDAY_END_STEPS } from './workday-end-types.js';

export function workdayEndContractPath(home: string = TIMON_HOME): string {
  return join(home, 'tmp', 'workday-end.json');
}

export function workdayEndGuardPath(home: string = TIMON_HOME): string {
  return join(home, 'tmp', 'workday-end-guard.json');
}

const ContractSchema = z.object({
  runId: z.string().min(1),
  state: z.enum(['running', 'ready', 'cancelled']),
  probe: z.boolean(),
  step: z.string().nullable(),
  updatedAt: z.string().min(1),
  deadlineAt: z.string().min(1),
});

const GuardSchema = z.object({
  runId: z.string().min(1),
  state: z.enum(['watching', 'countdown', 'cancelled', 'off']),
  shutdownAt: z.string().nullable().optional(),
  reason: z.string().optional(),
  at: z.string().optional(),
});

const LOCKED = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_WAITS_MS = [10, 20, 40, 80, 150, 300];

function waitSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Temp file + rename so the guard never reads a half-written contract.
 * Windows refuses the rename while anyone has the target open, and the guard reads it every 3 seconds:
 * a refused rename is tried again for a moment before it counts as an error.
 */
export function writeWorkdayEndContract(
  contract: WorkdayEndContract,
  home: string = TIMON_HOME,
  io: { rename: (from: string, to: string) => void; wait: (ms: number) => void } = { rename: renameSync, wait: waitSync },
): void {
  const dir = join(home, 'tmp');
  mkdirSync(dir, { recursive: true });
  const target = workdayEndContractPath(home);
  const aside = `${target}.${process.pid}.tmp`;
  writeFileSync(aside, JSON.stringify(contract));
  for (let attempt = 0; ; attempt += 1) {
    try {
      io.rename(aside, target);
      return;
    } catch (err) {
      const wait = RENAME_WAITS_MS[attempt];
      if (wait === undefined || !LOCKED.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
      io.wait(wait);
    }
  }
}

export function readWorkdayEndContract(home: string = TIMON_HOME): WorkdayEndContract | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(workdayEndContractPath(home), 'utf8'));
    const result = ContractSchema.safeParse(parsed);
    if (!result.success) return null;
    const step = result.data.step;
    const okStep = step === null || (WORKDAY_END_STEPS as readonly string[]).includes(step);
    if (!okStep) return null;
    return {
      runId: result.data.runId,
      state: result.data.state,
      probe: result.data.probe,
      step: step as WorkdayStepId | null,
      updatedAt: result.data.updatedAt,
      deadlineAt: result.data.deadlineAt,
    };
  } catch {
    return null;
  }
}

/** Tolerant read of the guard's status file; missing or invalid → null. */
export function readWorkdayGuardState(home: string = TIMON_HOME): WorkdayGuardState | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(workdayEndGuardPath(home), 'utf8'));
    const result = GuardSchema.safeParse(parsed);
    if (!result.success) return null;
    return {
      runId: result.data.runId,
      state: result.data.state,
      shutdownAt: result.data.shutdownAt ?? null,
      reason: result.data.reason ?? '',
      at: result.data.at ?? new Date().toISOString(),
    };
  } catch {
    return null;
  }
}
