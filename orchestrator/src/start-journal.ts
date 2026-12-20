/**
 * The daemon's own record of when it started, how it ended and that it was alive: what the health list
 * (`health/`) counts unexpected restarts from, on every system and whoever starts the daemon.
 *
 * One JSON line per entry in `<home>/run/starts.jsonl`, appended. Two processes may write it: the daemon that
 * holds the home, and a second one refused by the home lock, which leaves one `refused` line and exits. A crash,
 * a kill or a power cut writes nothing, which is exactly what tells it from a stop that was asked for.
 *
 * Imported before the database is open, so nothing here may import `db.ts` or SQLite. Nothing here throws either:
 * a record that cannot be written must never keep the daemon from starting.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { dirname, join } from 'node:path';

export type JournalEntry =
  /** `boot`: when the computer itself started, so that a restarted computer is not read as a crash. */
  | { e: 'start'; t: number; pid: number; boot: number }
  | { e: 'alive'; t: number; pid: number }
  | { e: 'end'; t: number; pid: number; code: number }
  | { e: 'refused'; t: number; pid: number }
  /** The event loop stood still for `ms`, ending at `t`. */
  | { e: 'stall'; t: number; pid: number; ms: number };

export type DaemonRun = {
  pid: number;
  start: number;
  boot: number;
  /** Last sign of life: the end, a heartbeat, or the start itself. */
  last: number;
  /** Null: nothing was written at the end (a crash, a kill, a power cut), or the run still goes on. */
  code: number | null;
  /** Every moment the run left a trace, for the days it was on. */
  seen: number[];
};

const DAY_MS = 86_400_000;
export const JOURNAL_KEEP_DAYS = 14;
/** The daemon that holds the home rewrites the file above this. */
export const JOURNAL_COMPACT_BYTES = 256 * 1024;
/** A refused daemon stops adding lines above this: its supervisor may relaunch it for weeks. */
const REFUSED_MAX_BYTES = 512 * 1024;
const REFUSED_KEEP = 200;

export const startJournalFile = (home: string): string => join(home, 'run', 'starts.jsonl');

function fileSize(file: string): number {
  try { return statSync(file).size; } catch { return 0; }
}

function append(home: string, entry: JournalEntry): void {
  try {
    const file = startJournalFile(home);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch { /* A full or failing disk: the health list then says it could not read the starts. */ }
}

export function parseJournal(text: string): JournalEntry[] {
  const out: JournalEntry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line) as Partial<Record<string, unknown>> | null;
      if (!v || typeof v !== 'object' || !Number.isFinite(v.t) || !Number.isSafeInteger(v.pid)) continue;
      const base = { t: v.t as number, pid: v.pid as number };
      if (v.e === 'start' && Number.isFinite(v.boot)) out.push({ e: 'start', ...base, boot: v.boot as number });
      else if (v.e === 'alive' || v.e === 'refused') out.push({ e: v.e, ...base });
      else if (v.e === 'end' && Number.isFinite(v.code)) out.push({ e: 'end', ...base, code: v.code as number });
      else if (v.e === 'stall' && Number.isFinite(v.ms)) out.push({ e: 'stall', ...base, ms: v.ms as number });
    } catch { /* A line cut off by a power cut. */ }
  }
  return out;
}

/** Throws when the file exists and cannot be read; a missing file is an empty journal. */
export async function readJournal(home: string): Promise<JournalEntry[]> {
  try {
    return parseJournal(await readFile(startJournalFile(home), 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/** The runs in the journal, oldest first. */
export function daemonRuns(entries: readonly JournalEntry[]): DaemonRun[] {
  const runs: DaemonRun[] = [];
  for (const entry of entries) {
    if (entry.e === 'refused') continue;
    if (entry.e === 'start') {
      runs.push({ pid: entry.pid, start: entry.t, boot: entry.boot, last: entry.t, code: null, seen: [entry.t] });
      continue;
    }
    // Only one daemon holds the home, so a trace belongs to the newest run; the pid guards a torn file.
    const run = runs.at(-1);
    if (!run || run.pid !== entry.pid) continue;
    run.last = Math.max(run.last, entry.t);
    run.seen.push(entry.t);
    if (entry.e === 'end') run.code = entry.code;
  }
  return runs;
}

const day = (t: number): string => new Date(t).toDateString();

/** What is worth keeping: two weeks, one heartbeat per run and day (the last), the longest stall of a day. */
export function compactJournal(entries: readonly JournalEntry[], now: number): JournalEntry[] {
  const recent = entries.filter((x) => x.t >= now - JOURNAL_KEEP_DAYS * DAY_MS);
  // A run older than the window that still goes on keeps its start: without it the run would vanish.
  const first = recent.find((x) => x.e !== 'refused');
  if (first && first.e !== 'start') {
    const start = entries.filter((x) => x.e === 'start' && x.t <= first.t && x.pid === first.pid).at(-1);
    if (start && !recent.includes(start)) recent.unshift(start);
  }
  const lastAlive = new Map<string, JournalEntry>();
  const worstStall = new Map<string, Extract<JournalEntry, { e: 'stall' }>>();
  const runOf = new Map<JournalEntry, number>();
  let starts = 0;
  for (const x of recent) {
    if (x.e === 'start') starts += 1;
    runOf.set(x, starts);
    if (x.e === 'alive') lastAlive.set(`${starts}|${day(x.t)}`, x);
    if (x.e === 'stall') {
      const known = worstStall.get(day(x.t));
      if (!known || x.ms > known.ms) worstStall.set(day(x.t), x);
    }
  }
  const refused = new Set(recent.filter((x) => x.e === 'refused').slice(-REFUSED_KEEP));
  return recent.filter((x) => {
    if (x.e === 'alive') return lastAlive.get(`${runOf.get(x)}|${day(x.t)}`) === x;
    if (x.e === 'stall') return worstStall.get(day(x.t)) === x;
    if (x.e === 'refused') return refused.has(x);
    return true;
  });
}

function compactIfLarge(home: string, now: number, limit: number): void {
  const file = startJournalFile(home);
  try {
    if (fileSize(file) <= limit) return;
    const kept = compactJournal(parseJournal(readFileSync(file, 'utf8')), now);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, kept.map((x) => `${JSON.stringify(x)}\n`).join(''), { mode: 0o600 });
    renameSync(tmp, file);
  } catch { /* Tried again at the next heartbeat. */ }
}

/** This daemon holds the home and starts. */
export function recordStart(home: string, opts: { now?: number; pid?: number; uptimeSec?: number; compactAbove?: number } = {}): void {
  const now = opts.now ?? Date.now();
  compactIfLarge(home, now, opts.compactAbove ?? JOURNAL_COMPACT_BYTES);
  append(home, { e: 'start', t: now, pid: opts.pid ?? process.pid, boot: Math.round(now - (opts.uptimeSec ?? uptime()) * 1000) });
}

/** This daemon is sent away: another one serves the home. */
export function recordRefusedStart(home: string, now = Date.now(), pid = process.pid): void {
  if (fileSize(startJournalFile(home)) > REFUSED_MAX_BYTES) return;
  append(home, { e: 'refused', t: now, pid });
}

export function recordAlive(home: string, now = Date.now(), pid = process.pid): void {
  compactIfLarge(home, now, JOURNAL_COMPACT_BYTES);
  append(home, { e: 'alive', t: now, pid });
}

export function recordEnd(home: string, code: number, now = Date.now(), pid = process.pid): void {
  append(home, { e: 'end', t: now, pid, code });
}

export function recordStall(home: string, ms: number, now = Date.now(), pid = process.pid): void {
  append(home, { e: 'stall', t: now, pid, ms: Math.round(ms) });
}
