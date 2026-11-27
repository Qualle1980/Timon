/**
 * Observation continuity for quiet/resolve: process-start markers and hook-failure
 * gaps. A quiet window that overlaps a gap, or that started before the latest
 * start marker, does not resolve ("missing observation is not quiet").
 */
import type { DetectorTx } from './evaluator.js';
import { db } from '../db.js';

const OBS_SIGNAL = '__obs__';
const OBS_OWNER = '_';
const OBS_GROUP = 'global';

/** Bound stored gap timestamps so a noisy hook cannot grow state without limit. */
const MAX_GAPS = 64;

/**
 * The same facts in memory, for this process. A failed hook is often a failed
 * database: then the stored gap cannot be written, but this one always can.
 * And this process's own start needs no database write to be known.
 */
let processStartedAt: number | undefined;
const memoryGaps: number[] = [];

export type ObservationState = {
  /** Latest supervision process start (ms). Quiet may only resolve after this. */
  startedAt?: number;
  /** Best-effort timestamps of observation gaps (failed hooks, etc.). */
  gaps: number[];
};

type Stmt = {
  get: { get(...p: unknown[]): unknown };
  upsert: { run(...p: unknown[]): unknown };
};

function stmts(handle: { prepare(sql: string): Stmt['get'] | Stmt['upsert'] | unknown }): Stmt {
  return {
    get: handle.prepare(
      `SELECT state FROM supervision_detector_state
        WHERE signal = ? AND owner_user_id = ? AND group_key = ?`,
    ) as Stmt['get'],
    upsert: handle.prepare(
      `INSERT INTO supervision_detector_state (signal, owner_user_id, group_key, state)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(signal, owner_user_id, group_key) DO UPDATE SET state = excluded.state`,
    ) as Stmt['upsert'],
  };
}

function parseState(raw: string | undefined): ObservationState {
  if (!raw) return { gaps: [] };
  try {
    const v = JSON.parse(raw) as ObservationState;
    return {
      startedAt: typeof v.startedAt === 'number' ? v.startedAt : undefined,
      gaps: Array.isArray(v.gaps)
        ? v.gaps.filter((g): g is number => typeof g === 'number' && Number.isFinite(g))
        : [],
    };
  } catch {
    return { gaps: [] };
  }
}

function readFrom(handle: { prepare(sql: string): unknown }): ObservationState {
  const row = stmts(handle).get.get(OBS_SIGNAL, OBS_OWNER, OBS_GROUP) as { state: string } | undefined;
  return parseState(row?.state);
}

function writeTo(handle: { prepare(sql: string): unknown }, state: ObservationState): void {
  stmts(handle).upsert.run(OBS_SIGNAL, OBS_OWNER, OBS_GROUP, JSON.stringify(state));
}

/** Read observation continuity state inside a detector transaction. */
export function readObservation(tx: DetectorTx): ObservationState {
  return readFrom(tx);
}

/**
 * Record a supervision process start. Quiet time only counts after this mark.
 * Idempotent per call site: each start overwrites startedAt with `at`.
 */
export function markSupervisionStarted(at: number = Date.now()): void {
  processStartedAt = at;
  try {
    const cur = readFrom(db);
    cur.startedAt = at;
    writeTo(db, cur);
  } catch {
    /* the in-memory mark above still blocks quiet across this start */
  }
}

/**
 * Best-effort gap mark for a failed observe/hook. Must never throw into the caller.
 */
export function recordObservationGap(at: number = Date.now()): void {
  memoryGaps.push(at);
  if (memoryGaps.length > MAX_GAPS) memoryGaps.splice(0, memoryGaps.length - MAX_GAPS);
  try {
    const cur = readFrom(db);
    cur.gaps.push(at);
    if (cur.gaps.length > MAX_GAPS) cur.gaps = cur.gaps.slice(-MAX_GAPS);
    writeTo(db, cur);
  } catch {
    /* gap recording is best effort */
  }
}

/**
 * True when a quiet span [quietSince, throughAt] must not resolve: it started
 * before the latest process start, or a recorded gap falls anywhere before the
 * resolution tick (`throughAt`), not only inside quiet_since + windowMs.
 */
export function quietBlockedByObservation(
  tx: DetectorTx,
  quietSince: number,
  throughAt: number,
): boolean {
  return quietRestartAt(tx, quietSince, throughAt) !== null;
}

/**
 * When observation blocks resolve, the quiet window restarts just after the
 * latest blocking start marker or gap (never freezes forever). Null = clear.
 * `throughAt` is the resolution tick time: any gap in [quietSince, throughAt]
 * blocks that resolution (example: quiet 10:00, window 5m, gap 10:06, tick 10:07).
 */
export function quietRestartAt(
  tx: DetectorTx,
  quietSince: number,
  throughAt: number,
): number | null {
  const obs = readObservation(tx);
  const started = Math.max(obs.startedAt ?? -Infinity, processStartedAt ?? -Infinity);
  let blockAt = -Infinity;
  if (Number.isFinite(started) && quietSince < started) {
    blockAt = Math.max(blockAt, started);
  }
  for (const g of [...obs.gaps, ...memoryGaps]) {
    if (g >= quietSince && g <= throughAt) {
      blockAt = Math.max(blockAt, g);
    }
  }
  if (!Number.isFinite(blockAt) || blockAt === -Infinity) return null;
  // Start counting quiet strictly after the blocking mark.
  return blockAt + 1;
}

/** Test helper: forget the in-memory marks of this process. */
export function resetObservationMemory(): void {
  processStartedAt = undefined;
  memoryGaps.length = 0;
}
