/**
 * Bounded log of event-loop stalls: when the main thread is busy (synchronous
 * file or SQLite work, spawnSync, a long CPU stretch) the interval fires late
 * and one line names the step the boot marked. Threshold and interval stay
 * small so a healthy loop stays quiet; the log is a courtesy for diagnosis,
 * never a gate.
 *
 * After the listen port is open the monitor keeps a few minutes of full
 * coverage, then goes on with long stalls only: a page that hung ten minutes
 * after the start left no trace (2026-12-21). Both phases cap their lines, the
 * second one per hour, so a sleep/wake gap or a busy day cannot fill the log.
 */

export interface EventLoopStallMonitor {
  /** What is running now; null once the named stretch is over. */
  mark(step: string | null): void;
  /** Start the post-listen window; after `listenWindowMs` only long stalls are logged. */
  listening(): void;
  stop(): void;
}

/** Default: every stall for a few minutes after listen, then only the long ones. */
export const STALL_LISTEN_WINDOW_MS = 3 * 60_000;
/** Cap so a computer sleep does not dump hundreds of lines. */
export const STALL_MAX_LINES = 40;
/** After the window: what a person notices as a page that hangs. */
export const STALL_LONG_MS = 2_000;
/** Lines per hour after the window. */
export const STALL_LONG_LINES_PER_HOUR = 20;
const HOUR_MS = 3_600_000;

export function startEventLoopStallLog(opts: {
  thresholdMs?: number;
  intervalMs?: number;
  log?: (line: string) => void;
  /** Fallback when nothing was marked (a stretch outside the boot marks). */
  step?: () => string | null;
  /** How long after `listening()` to keep watching. */
  listenWindowMs?: number;
  /** Hard cap on logged lines until the window ends. */
  maxLines?: number;
  /** Threshold once the window is over. */
  longThresholdMs?: number;
  /** Lines per hour once the window is over. */
  longLinesPerHour?: number;
} = {}): EventLoopStallMonitor {
  let current: string | null = null;
  // Every step marked since the last tick. A synchronous stretch marks, works and clears before the
  // late tick can run: `current` alone would be null for exactly the stalls worth naming.
  let sinceTick = new Set<string>();
  let last = Date.now();
  let lines = 0;
  let stopTimer: ReturnType<typeof setTimeout> | null = null;
  let threshold = opts.thresholdMs ?? 250;
  let maxLines = opts.maxLines ?? STALL_MAX_LINES;
  /** Start of the running hour once the window is over; null before. */
  let hourFrom: number | null = null;
  const listenWindowMs = opts.listenWindowMs ?? STALL_LISTEN_WINDOW_MS;
  const log = opts.log ?? ((line: string) => console.warn(line));
  const timer = setInterval(() => {
    const now = Date.now();
    const gap = now - last;
    last = now;
    const marked = [...sinceTick];
    sinceTick = new Set(current ? [current] : []);
    if (gap < threshold) return;
    if (hourFrom !== null && now - hourFrom >= HOUR_MS) { hourFrom = now; lines = 0; }
    if (lines >= maxLines) return;
    lines += 1;
    const step = marked.slice(0, 5).join(',') || opts.step?.() || null;
    log(`[timon] event-loop stall ms=${gap}${step ? ` step=${step}` : ''}`);
    if (lines >= maxLines) {
      log(`[timon] event-loop stall log capped at ${maxLines} lines${hourFrom === null ? '' : ' for this hour'}`);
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
        threshold = opts.longThresholdMs ?? STALL_LONG_MS;
        maxLines = opts.longLinesPerHour ?? STALL_LONG_LINES_PER_HOUR;
        lines = 0;
        hourFrom = Date.now();
      }, listenWindowMs);
      stopTimer.unref?.();
    },
    stop,
  };
}
