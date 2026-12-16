/**
 * Work the first cockpit view does not need (reconcile boot pass, vault
 * warm-ups, agent-trash purge) waits here until the first-view flag is set, or
 * until a short limit so a stuck prime cannot leave them forever.
 */

type Waiter = () => void;

let released = false;
const waiters: Waiter[] = [];
let limitTimer: ReturnType<typeof setTimeout> | null = null;

/** Run `fn` once the first view is ready, or when the deferral limit fires. */
export function whenBootWorkAllowed(fn: Waiter): () => void {
  if (released) {
    try { fn(); } catch (err) {
      console.error(`[timon] deferred boot work failed: ${(err as Error).message}`);
    }
    return () => {};
  }
  waiters.push(fn);
  return () => {
    const i = waiters.indexOf(fn);
    if (i >= 0) waiters.splice(i, 1);
  };
}

/** Called when the first-view flag is set, or when the deferral limit fires. */
export function releaseBootWork(): void {
  if (released) return;
  released = true;
  if (limitTimer) {
    clearTimeout(limitTimer);
    limitTimer = null;
  }
  const batch = waiters.splice(0, waiters.length);
  for (const fn of batch) {
    try { fn(); } catch (err) {
      console.error(`[timon] deferred boot work failed: ${(err as Error).message}`);
    }
  }
}

/**
 * If the first-view flag never arrives, release the deferred work anyway so
 * reconcile and vault warm-ups still run. The desktop 90 s gate stays separate.
 */
export function armBootWorkLimit(ms: number): void {
  if (released || limitTimer) return;
  limitTimer = setTimeout(() => {
    limitTimer = null;
    if (!released) {
      console.log(`[timon] first-view ready still pending after ${ms}ms; starting deferred boot work`);
      releaseBootWork();
    }
  }, ms);
  limitTimer.unref?.();
}

/** Tests only. */
export function resetBootWorkForTests(): void {
  released = false;
  waiters.length = 0;
  if (limitTimer) {
    clearTimeout(limitTimer);
    limitTimer = null;
  }
}
