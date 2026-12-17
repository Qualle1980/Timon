/**
 * Where the daemon's start stands, for the desktop app's waiting page. Until the port opens (the
 * last step of the boot) nothing can be asked over HTTP, so the steps go to a small file in the
 * home's `tmp` folder: the desktop app reads it and says what is loading instead of an
 * unexplained spinner. On a slow machine the start took from 25 s to several minutes
 * (14/12/2026); the log also gets the modules that took long, to find where that time goes.
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The steps of the boot, in order. The desktop app words them; the file carries only the id. */
export type BootPhase = 'core' | 'modules' | 'plugins' | 'providers' | 'recovery' | 'listening' | 'workspace' | 'warmup';

export interface BootProgress {
  pid: number;
  phase: BootPhase;
  /** Modules activated so far and in all, during `modules`. */
  done?: number;
  total?: number;
  startedAt: number;
  at: number;
}

export const BOOT_PROGRESS_FILE = 'boot-progress.json';

/** A module slower than this is named in the log. */
export const SLOW_MODULE_MS = 1000;

export function bootProgressPath(home: string): string {
  return join(home, 'tmp', BOOT_PROGRESS_FILE);
}

export interface BootProgressWriter {
  phase(phase: BootPhase, counts?: { done: number; total: number }): void;
  /** Times one module's activation; logs it when slow. */
  module<T>(id: string, done: number, total: number, activate: () => Promise<T>): Promise<T>;
}

export function createBootProgress(
  home: string,
  deps: { now?: () => number; log?: (line: string) => void; pid?: number } = {},
): BootProgressWriter {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.log(line));
  const pid = deps.pid ?? process.pid;
  const startedAt = now();
  const file = bootProgressPath(home);
  let broken = false;

  const write = (phase: BootPhase, counts?: { done: number; total: number }): void => {
    if (broken) return;
    const record: BootProgress = { pid, phase, ...(counts ?? {}), startedAt, at: now() };
    try {
      mkdirSync(join(home, 'tmp'), { recursive: true });
      // Written aside, then renamed: the desktop app never reads half a file.
      const aside = `${file}.${pid}.tmp`;
      writeFileSync(aside, JSON.stringify(record));
      renameSync(aside, file);
    } catch (err) {
      // The waiting page is a courtesy: a read-only home must not stop the boot.
      broken = true;
      log(`[timon] boot progress not written: ${(err as Error).message}`);
    }
  };

  return {
    phase: write,
    async module(id, done, total, activate) {
      write('modules', { done, total });
      const began = now();
      try {
        return await activate();
      } finally {
        const ms = now() - began;
        if (ms >= SLOW_MODULE_MS) log(`[timon] slow module at boot: ${id} ms=${ms}`);
      }
    },
  };
}
