/**
 * Bounded log of event-loop stalls: when the main thread is busy (synchronous
 * file or SQLite work, spawnSync, a long CPU stretch) the interval fires late
 * and one line names the step the boot marked. Threshold and interval stay
 * small so a healthy loop stays quiet; the log is a courtesy for diagnosis,
 * never a gate.
 */

export interface EventLoopStallMonitor {
  /** What is running now; null once the named stretch is over. */
  mark(step: string | null): void;
  stop(): void;
}

export function startEventLoopStallLog(opts: {
  thresholdMs?: number;
  intervalMs?: number;
  log?: (line: string) => void;
  /** Fallback when nothing was marked (a stretch outside the boot marks). */
  step?: () => string | null;
} = {}): EventLoopStallMonitor {
  let current: string | null = null;
  let last = Date.now();
  const threshold = opts.thresholdMs ?? 250;
  const log = opts.log ?? ((line: string) => console.warn(line));
  const timer = setInterval(() => {
    const now = Date.now();
    const gap = now - last;
    last = now;
    if (gap < threshold) return;
    const step = current ?? opts.step?.() ?? null;
    log(`[timon] event-loop stall ms=${gap}${step ? ` step=${step}` : ''}`);
  }, opts.intervalMs ?? 100);
  timer.unref();
  return {
    mark(step) { current = step; },
    stop() { clearInterval(timer); current = null; },
  };
}
