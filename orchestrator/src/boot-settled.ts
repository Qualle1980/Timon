/**
 * Whether the start is over for good: the first view is primed (`boot-workspace.ts`), every
 * announced background warm-up (the vault's search, graph and disc) has ended, and the event loop
 * has answered on time for a while. The desktop keeps its waiting page until then
 * (`/api/health.settled`): the window used to open while the warm-ups were at full work, and the
 * first clicks then waited on them (17/12/2026).
 *
 * The flag only ever goes up. A warm-up that hangs holds it down; the desktop opens on its own
 * budget, so nobody is locked out.
 */
import { waitForEventLoopTicks } from './boot-workspace.js';

/** Ticks on time in a row that count as calm: 40 of 50 ms, two seconds. */
export const CALM_TICKS = 40;

const open = new Set<symbol>();
let waiters: (() => void)[] = [];
let settled = false;

/** Announces a warm-up of the boot; the returned function ends it (safe to call twice). */
export function announceWarmup(name: string): () => void {
  const key = Symbol(name);
  open.add(key);
  return () => {
    if (!open.delete(key) || open.size > 0) return;
    const batch = waiters;
    waiters = [];
    for (const fn of batch) fn();
  };
}

function warmupsDone(): Promise<void> {
  return open.size === 0 ? Promise.resolve() : new Promise((resolve) => { waiters.push(resolve); });
}

export function isBootSettled(): boolean {
  return settled;
}

/** Waits for the warm-ups, then for a calm event loop, then raises the flag. */
export async function settleBoot(opts: { ticks?: number } = {}): Promise<void> {
  await warmupsDone();
  await waitForEventLoopTicks({ needed: opts.ticks ?? CALM_TICKS });
  settled = true;
}

/** Tests only. */
export function resetBootSettledForTests(): void {
  settled = false;
  open.clear();
  waiters = [];
}
