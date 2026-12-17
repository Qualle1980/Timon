/**
 * Reads the step the daemon's boot has reached (`orchestrator/src/boot-progress.ts` writes it),
 * for the waiting page. Null when there is nothing worth showing: no file, a broken one, a boot
 * that already listens, or one whose process is gone (a file left by an earlier daemon).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type BootPhase = 'core' | 'modules' | 'plugins' | 'providers' | 'recovery' | 'workspace' | 'warmup';

export interface BootStep {
  phase: BootPhase;
  done?: number;
  total?: number;
}

const PHASES: readonly string[] = ['core', 'modules', 'plugins', 'providers', 'recovery', 'workspace', 'warmup'];

export interface BootProgressDeps {
  read: (path: string) => string;
  /** True while a process with this id runs. */
  alive: (pid: number) => boolean;
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs, under an account this one may not signal.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const defaults: BootProgressDeps = { read: (path) => readFileSync(path, 'utf8'), alive: processAlive };

export function readBootProgress(home: string, deps: BootProgressDeps = defaults): BootStep | null {
  let raw: unknown;
  try { raw = JSON.parse(deps.read(join(home, 'tmp', 'boot-progress.json'))); } catch { return null; }
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.phase !== 'string' || !PHASES.includes(record.phase)) return null;
  if (typeof record.pid !== 'number' || !deps.alive(record.pid)) return null;
  const step: BootStep = { phase: record.phase as BootPhase };
  if (record.phase === 'modules' && typeof record.done === 'number' && typeof record.total === 'number' && record.total > 0) {
    step.done = Math.max(0, Math.min(record.done, record.total));
    step.total = record.total;
  }
  return step;
}

/** How far the boot is, 0 to 1, for the bar: the modules are most of it. */
export function bootFraction(step: BootStep): number {
  switch (step.phase) {
    case 'core': return 0.03;
    case 'modules': return step.total ? 0.05 + 0.8 * ((step.done ?? 0) / step.total) : 0.05;
    case 'plugins': return 0.87;
    case 'providers': return 0.92;
    case 'recovery': return 0.96;
    case 'workspace': return 0.97;
    case 'warmup': return 0.98;
  }
}

/** Equal steps paint the same page: no repaint for them. */
export function sameStep(a: BootStep | null, b: BootStep | null): boolean {
  return a?.phase === b?.phase && a?.done === b?.done && a?.total === b?.total;
}
