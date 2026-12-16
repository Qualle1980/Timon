/**
 * Bounded log of event-loop stalls: when the main thread is busy (synchronous
 * file or SQLite work, spawnSync, a long CPU stretch) the interval fires late
 * and one line names the step the boot marked. Threshold and interval stay
 * small so a healthy loop stays quiet; the log is a courtesy for diagnosis,
 * never a gate.
 *
 * After the listen port is open the monitor keeps a few minutes of coverage,
 * then stops. A hard cap on lines stops a sleep/wake gap from filling the log.
 */

export interface EventLoopStallMonitor {
  /** What is running now; null once the named stretch is over. */
  mark(step: string | null): void;
  /** Start the post-listen window (auto-stop after `listenWindowMs`). */
  listening(): void;
  stop(): void;
}

/** Default: keep watching a few minutes after listen, then stop. */
export const STALL_LISTEN_WINDOW_MS = 3 * 60_000;
/** Cap so a computer sleep does not dump hundreds of lines. */
export const STALL_MAX_LINES = 40;

export function startEventLoopStallLog(opts: {
  thresholdMs?: number;
  intervalMs?: number;
  log?: (line: string) => void;
  /** Fallback when nothing was marked (a stretch outside the boot marks). */
  step?: () => string | null;
  /** How long after `listening()` to keep watching. */
  listenWindowMs?: number;
  /** Hard cap on logged lines for the whole monitor life. */
  maxLines?: number;
} = {}): EventLoopStallMonitor {
  let current: string | null = null;
  // Every step marked since the last tick. A synchronous stretch marks, works and clears before the
  // late tick can run: `current` alone would be null for exactly the stalls worth naming.
  let sinceTick = new Set<string>();
  let last = Date.now();
  let lines = 0;
  let stopTimer: ReturnType<typeof setTimeout> | null = null;
  const threshold = opts.thresholdMs ?? 250;
  const maxLines = opts.maxLines ?? STALL_MAX_LINES;
  const listenWindowMs = opts.listenWindowMs ?? STALL_LISTEN_WINDOW_MS;
  const log = opts.log ?? ((line: string) => console.warn(line));
  const timer = setInterval(() => {
    const now = Date.now();
    const gap = now - last;
    last = now;
    const marked = [...sinceTick];
    sinceTick = new Set(current ? [current] : []);
    if (gap < threshold) return;
    if (lines >= maxLines) return;
    lines += 1;
    const step = marked.slice(0, 5).join(',') || opts.step?.() || null;
    log(`[timon] event-loop stall ms=${gap}${step ? ` step=${step}` : ''}`);
    if (lines >= maxLines) {
      log(`[timon] event-loop stall log capped at ${maxLines} lines`);
      stop();
    }
  }, opts.intervalMs ?? 100);
  timer.unref();

  const stop = (): void => {
    clearInterval(timer);
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
    current = null;
  };

  return {
    mark(step) {
      current = step;
      if (step) sinceTick.add(step);
    },
    listening() {
      if (stopTimer) clearTimeout(stopTimer);
      stopTimer = setTimeout(() => {
        stopTimer = null;
        stop();
      }, listenWindowMs);
      stopTimer.unref?.();
    },
    stop,
  };
}
