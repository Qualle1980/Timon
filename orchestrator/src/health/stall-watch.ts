/**
 * Watches the event loop all day, for a few wake-ups a minute's worth of work: the boot log
 * (`event-loop-stall.ts`) stops three minutes after the start, and the freezes a person meets come later.
 *
 * A timer that fires late says that time passed, not why: a computer that slept shows the same gap as a frozen
 * loop. CPU time does not tell them apart either, since a loop waiting on a slow disk burns none. So a second
 * thread keeps its own count. It goes on counting while the main thread is stuck, and stands still with it while
 * the computer sleeps: only the time that thread saw is a stall.
 */
import { Worker } from 'node:worker_threads';

export const STALL_BEAT_MS = 1_000;
/** Shorter ones are ordinary work and are not written down. */
export const STALL_NOTE_MS = 2_000;

/** How long the loop stood still between two beats, from the clock and from what the second thread counted meanwhile. */
export function stallBetween(gapMs: number, counted: number, beatMs = STALL_BEAT_MS): number {
  // One more than counted: the count may be a whole beat behind.
  const awake = (counted + 1) * beatMs;
  return Math.max(0, Math.min(gapMs, awake) - beatMs);
}

const COUNTER = `
const { workerData } = require('node:worker_threads');
const count = new Int32Array(workerData.shared);
setInterval(() => { Atomics.add(count, 0, 1); }, workerData.beat);
`;

export type StallWatch = {
  /** Since when the loop is watched; null while it is not (the second thread could not start, or has ended). */
  since(): number | null;
  stop(): void;
};

export function startStallWatch(opts: {
  /** Called once per stall of at least `noteMs`, after it. */
  onStall: (ms: number) => void;
  beatMs?: number;
  noteMs?: number;
}): StallWatch {
  const beat = opts.beatMs ?? STALL_BEAT_MS;
  const note = opts.noteMs ?? STALL_NOTE_MS;
  const shared = new SharedArrayBuffer(4);
  const count = new Int32Array(shared);
  let since: number | null = null;
  let last = performance.now();
  let seen = 0;
  let worker: Worker | null = null;
  try {
    worker = new Worker(COUNTER, {
      eval: true,
      workerData: { shared, beat },
      // It only counts: without its own limits it would reserve the daemon's heap size.
      resourceLimits: { maxOldGenerationSizeMb: 8, maxYoungGenerationSizeMb: 2, stackSizeMb: 1 },
      execArgv: [],
    });
    worker.unref();
    worker.on('error', (err) => { since = null; console.warn(`[health] the event loop is not watched: ${err.message}`); });
    worker.on('exit', () => { since = null; });
  } catch (err) {
    console.warn(`[health] the event loop is not watched: ${(err as Error).message}`);
  }
  const timer = setInterval(() => {
    const now = performance.now();
    const counted = Atomics.load(count, 0);
    const gap = now - last;
    const ticks = counted - seen;
    last = now;
    seen = counted;
    if (since === null) {
      // Trusted from its first sign of life on.
      if (worker && counted > 0) since = Date.now();
      return;
    }
    const ms = stallBetween(gap, ticks, beat);
    if (ms >= note) opts.onStall(ms);
  }, beat);
  timer.unref();
  return {
    since: () => since,
    stop() {
      clearInterval(timer);
      since = null;
      const ending = worker;
      worker = null;
      void ending?.terminate();
    },
  };
}
