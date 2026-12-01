/**
 * The daemon's own record of the processes a worker slot's broker saw outside
 * its job (plan B.2/B3, S4).
 *
 * The broker runs as the slot account and keeps its out-of-job log in the
 * slot's state folder, which that same account can write; and a broker that is
 * reset or restarted answers `ready` again. So the daemon keeps a journal of
 * every sighting under `TIMON_HOME\winfence\`, which no slot account reaches,
 * and keeps the slot locked on its side until the operator unlocks it
 * (`timon doctor --unlock-slot <id>`), whatever the broker answers later.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The broker's out-of-job record in `client probe` (native `outside_log.rs`). */
export const OUTSIDE_LINE = /^outside at=(\S+) pid=(\d+) created=(\S+) parent=(\S+) session=(\d+) image=(.+?)\r?$/m;
/** The same record when the broker's look at the slot's processes failed. */
export const OUTSIDE_FAILED_LINE = /^outside at=(\S+) sweep-failed error=(.+?)\r?$/m;

const LOG_FILE = 'out-of-job.log';
const LOCKS_FILE = 'out-of-job-locks.json';
const MAX_LINE = 400;
const LOG_CAP_BYTES = 1024 * 1024;
const LOG_KEEP_BYTES = 512 * 1024;

export type OutsideLock = { readonly since: string; readonly line: string };

export interface OutsideJournal {
  /** Records the raw stdout of a probe whose status is `out_of_job`, and locks the slot. */
  note(slot: string, probeStdout: string): void;
  /** The daemon's lock of `slot`, or null. */
  locked(slot: string): OutsideLock | null;
  /** Removes the daemon's lock; whether there was one. */
  unlock(slot: string): boolean;
}

/** The broker's line as data: printable ASCII only, cut short (the slot account chose the image name). */
export function sanitizeOutsideLine(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, '?').slice(0, MAX_LINE);
}

/** The `outside ...` line of a probe's stdout, sanitized; `outside unknown` when the broker named none. */
export function outsideLineOf(probeStdout: string): string {
  const match = OUTSIDE_FAILED_LINE.exec(probeStdout) ?? OUTSIDE_LINE.exec(probeStdout);
  return sanitizeOutsideLine(match ? match[0].replace(/\r$/, '') : 'outside unknown');
}

const isLock = (value: unknown): value is OutsideLock =>
  typeof value === 'object' && value !== null
  && typeof (value as { since?: unknown }).since === 'string'
  && typeof (value as { line?: unknown }).line === 'string';

export function createOutsideJournal(opts: { dir: string; now?: () => number }): OutsideJournal {
  const now = opts.now ?? (() => Date.now());
  const logPath = join(opts.dir, LOG_FILE);
  const locksPath = join(opts.dir, LOCKS_FILE);
  const iso = (): string => new Date(now()).toISOString();

  // Another process (the CLI's unlock) may change the file: re-read when its stamp moves.
  let cache: { stamp: string; locks: Record<string, OutsideLock> } | null = null;

  const readLocks = (): Record<string, OutsideLock> => {
    let stamp: string;
    try {
      const st = statSync(locksPath);
      stamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      cache = null;
      return {};
    }
    if (cache && cache.stamp === stamp) return { ...cache.locks };
    const locks: Record<string, OutsideLock> = {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(locksPath, 'utf8'));
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        for (const [slot, value] of Object.entries(parsed)) if (isLock(value)) locks[slot] = value;
      }
    } catch { /* A corrupt file reads as no lock: the next sighting writes it again. */ }
    cache = { stamp, locks };
    return { ...locks };
  };

  const writeLocks = (locks: Record<string, OutsideLock>): void => {
    mkdirSync(opts.dir, { recursive: true });
    const temp = `${locksPath}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(locks, null, 2)}\n`);
    try {
      renameSync(temp, locksPath);
    } catch (e) {
      rmSync(temp, { force: true });
      throw e;
    }
    cache = null;
  };

  const appendLog = (line: string): void => {
    mkdirSync(opts.dir, { recursive: true });
    try {
      if (statSync(logPath).size > LOG_CAP_BYTES) {
        const bytes = readFileSync(logPath);
        let tail = bytes.subarray(bytes.length - LOG_KEEP_BYTES);
        const firstBreak = tail.indexOf(0x0a);
        tail = firstBreak >= 0 ? tail.subarray(firstBreak + 1) : tail;
        writeFileSync(logPath, tail);
      }
    } catch { /* No log yet. */ }
    appendFileSync(logPath, `${line}\n`);
  };

  return {
    note(slot, probeStdout) {
      // Never throw into the probe path: a journal that cannot be written loses one sighting, not the probe.
      try {
        const line = outsideLineOf(probeStdout);
        const locks = readLocks();
        const previous = locks[slot];
        // The probe repeats at every refresh: one line per new sighting.
        if (previous && previous.line === line) return;
        const at = iso();
        appendLog(`${at} slot=${slot} ${line}`);
        locks[slot] = { since: previous?.since ?? at, line };
        writeLocks(locks);
      } catch { /* See above. */ }
    },

    locked(slot) {
      try {
        return readLocks()[slot] ?? null;
      } catch {
        return null;
      }
    },

    unlock(slot) {
      const locks = readLocks();
      if (!locks[slot]) return false;
      delete locks[slot];
      writeLocks(locks);
      appendLog(`${iso()} slot=${slot} unlocked by the operator`);
      return true;
    },
  };
}
