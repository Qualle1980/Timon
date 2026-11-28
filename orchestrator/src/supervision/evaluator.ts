/**
 * Supervision cursor evaluator (GA-1 observe).
 *
 * Pattern from mission-stats.ts: one IMMEDIATE transaction per chunk, re-read
 * inside the transaction, time budget, recursive unref'd setTimeout, stop
 * function, error back-off. Idle (no new rows) = zero writes.
 */
import Database from 'better-sqlite3';
import { db } from '../db.js';
import { markSupervisionStarted } from './observation.js';

/** Evidence retention in days. Setting name when exposed: TIMON_SUPERVISION_EVIDENCE_DAYS. */
export const SUPERVISION_EVIDENCE_DAYS = 30;
/** Resolved-incident retention in days. Setting name when exposed: TIMON_SUPERVISION_INCIDENT_DAYS. */
export const SUPERVISION_INCIDENT_DAYS = 180;

export const SUPERVISION_CURSOR_NAME = 'inbox';

const DEFAULT_MAX_ROWS = 500;
const DEFAULT_BUDGET_MS = 15;
const TICK_MS = 60_000;
const ERROR_DELAY_MS = 30_000;
/** How long one step waits for another writer's lock before giving up. */
const BUSY_WAIT_MS = 25;
/** Next try after a busy step: soon, but not in a tight loop. */
const BUSY_DELAY_MS = 1_000;

export type InboxRow = {
  seq: number;
  kind: string;
  logical_key: string;
  owner_user_id: string;
  event_at: number;
  arrived_at: number;
  data: string;
};

/** A statement a detector may run: only these three calls, each refused once the transaction ended. */
export type DetectorStatement = {
  run(...params: unknown[]): Database.RunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
};

/**
 * Transaction handle passed to detectors: statements run in the evaluator's
 * IMMEDIATE txn. No native statement, database, exec, bind or iterator is
 * reachable through it, so nothing can be kept and used after the commit.
 */
export type DetectorTx = { prepare(sql: string): DetectorStatement };

export type Detector = {
  apply(row: InboxRow, tx: DetectorTx): void;
  /**
   * Bounded quiet/resolve pass for open incidents when the inbox is idle.
   * Omitted detectors skip the idle quiet path (zero writes when empty).
   */
  tickQuiet?(tx: DetectorTx, now: number): void;
};

export type Clock = () => number;

export type EvaluateResult = {
  more: boolean;
  backlog: number;
  processed: number;
  /** Another writer held the lock: nothing was done, try again later. */
  busy?: boolean;
};

export type EvaluateOptions = {
  maxRows?: number;
  budgetMs?: number;
  clock?: Clock;
  detector?: Detector;
  /** Wall-clock ms for idle quiet aging (Date.now by default). */
  now?: number | Clock;
};

const noopDetector: Detector = { apply() { /* GA-1-B registers the real detector at boot */ } };

let registeredDetector: Detector | undefined;

/**
 * Register the S1–S6 detector used when evaluateStep is called without one.
 * Kept out of this module's static imports so detectors ↔ evaluator stay acyclic.
 */
export function setSupervisionDetector(detector: Detector): void {
  registeredDetector = detector;
}

function defaultDetector(): Detector {
  return registeredDetector ?? noopDetector;
}

/**
 * Deterministic incident id from (signal, owner, group, startSeq). A JSON array,
 * not a joined string: an owner or a group holding the separator could
 * otherwise give two different incidents the same id.
 */
export function makeIncidentId(
  signal: string,
  ownerUserId: string,
  groupKey: string,
  startSeq: number,
): string {
  return JSON.stringify([signal, ownerUserId, groupKey, startSeq]);
}

/**
 * Advance coverage watermark; never moves backwards (MAX in the upsert).
 */
export function advanceCoverage(
  database: Database.Database | DetectorTx, // a detector passes its handle
  signal: string,
  ownerUserId: string,
  coveredUntil: number,
): void {
  database.prepare(
    `INSERT INTO supervision_coverage (signal, owner_user_id, covered_until)
     VALUES (?, ?, ?)
     ON CONFLICT(signal, owner_user_id) DO UPDATE SET
       covered_until = MAX(supervision_coverage.covered_until, excluded.covered_until)`,
  ).run(signal, ownerUserId, coveredUntil);
}

/** Every lock-contention code: SQLITE_BUSY, _RECOVERY, _SNAPSHOT, _TIMEOUT, SQLITE_LOCKED, _SHAREDCACHE... */
function isBusy(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED'));
}

/**
 * Runs `fn` with a short SQLite busy timeout on `database`, then restores the
 * previous one. The connection's own timeout (seconds) would hold the event
 * loop while another writer keeps the lock; supervision is never urgent, so it
 * gives up after BUSY_WAIT_MS and the next tick tries again. Synchronous, so
 * no other code runs while the short timeout is set.
 */
function withShortBusyTimeout<T>(database: Database.Database, fn: () => T): T {
  const previous = database.pragma('busy_timeout', { simple: true }) as number;
  database.pragma(`busy_timeout = ${BUSY_WAIT_MS}`);
  try {
    return fn();
  } finally {
    database.pragma(`busy_timeout = ${previous}`);
  }
}

/** A printable reason for any thrown value; never throws itself. */
export function describeError(err: unknown): string {
  try {
    return err instanceof Error ? err.message : String(err);
  } catch {
    return 'unprintable error';
  }
}

function isThenable(value: unknown): boolean {
  return typeof (value as { then?: unknown } | null)?.then === 'function';
}

type Stmts = {
  getCursor: Database.Statement;
  hasNew: Database.Statement;
  readRows: Database.Statement;
  setCursor: Database.Statement;
  backlog: Database.Statement;
};

function stmtsFor(database: Database.Database): Stmts {
  return {
    getCursor: database.prepare(
      `SELECT last_seq AS n FROM supervision_cursor WHERE name = ?`,
    ),
    hasNew: database.prepare(
      `SELECT 1 FROM supervision_inbox
        WHERE seq > COALESCE((SELECT last_seq FROM supervision_cursor WHERE name = ?), 0)
        LIMIT 1`,
    ),
    readRows: database.prepare(
      `SELECT seq, kind, logical_key, owner_user_id, event_at, arrived_at, data
         FROM supervision_inbox
        WHERE seq > ?
        ORDER BY seq
        LIMIT ?`,
    ),
    setCursor: database.prepare(
      `INSERT INTO supervision_cursor (name, last_seq) VALUES (?, ?)
       ON CONFLICT(name) DO UPDATE SET last_seq = excluded.last_seq`,
    ),
    // One statement = one snapshot: cursor and count can never describe different states.
    backlog: database.prepare(
      `SELECT COUNT(*) AS n FROM supervision_inbox
        WHERE seq > COALESCE((SELECT last_seq FROM supervision_cursor WHERE name = ?), 0)`,
    ),
  };
}

const mainStmts = stmtsFor(db);

/** Data statements only: transaction control, PRAGMA, ATTACH and the like would escape the evaluator's txn. */
const DETECTOR_SQL = /^(SELECT|INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i;

/** The SQL without leading blanks and comments; better-sqlite3 prepares exactly one statement. */
function leadingKeyword(sql: string): string {
  return sql.replace(/^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/, '');
}

/**
 * The transaction handle a detector gets: usable only while the evaluator's
 * transaction is open. A detector that keeps it (or a statement from it) past
 * that point, e.g. after an await, gets an error instead of writing outside
 * the transaction.
 */
function guardedTx(database: Database.Database, isOpen: () => boolean): DetectorTx {
  // Both: our own flag (the step is over) and SQLite's (a conflict clause such as
  // OR ROLLBACK, or anything else, ended the transaction: the next write would autocommit).
  const check = () => {
    if (!isOpen() || !database.inTransaction) {
      throw new Error('[supervision] detector used the transaction after it ended');
    }
  };
  return Object.freeze({
    prepare(sql: string): DetectorStatement {
      check();
      if (!DETECTOR_SQL.test(leadingKeyword(sql))) {
        throw new Error('[supervision] a detector may only run SELECT, INSERT, UPDATE, DELETE, REPLACE or WITH');
      }
      const stmt = database.prepare(sql); // stays in this closure, never handed out
      return Object.freeze({
        run: (...params: unknown[]) => { check(); return stmt.run(...params); },
        get: (...params: unknown[]) => { check(); return stmt.get(...params); },
        all: (...params: unknown[]) => { check(); return stmt.all(...params); },
      });
    },
  });
}

function hasOpenIncident(database: Database.Database): boolean {
  return !!database.prepare(
    `SELECT 1 AS ok FROM supervision_incidents WHERE state IN ('active', 'quiet') LIMIT 1`,
  ).get();
}

function wallNow(now: number | Clock | undefined): number {
  if (typeof now === 'number') return now;
  if (typeof now === 'function') return now();
  return Date.now();
}

function runChunk(
  database: Database.Database,
  stmtsOf: () => Stmts,
  opts: Required<Pick<EvaluateOptions, 'maxRows' | 'budgetMs' | 'clock' | 'detector'>> & {
    now?: number | Clock;
  },
): EvaluateResult {
  // Every statement of the step, the idle probe and the backlog count included,
  // runs under the short busy timeout: a lock never holds the event loop.
  return withShortBusyTimeout(database, () => {
    let stmts: Stmts | null = null;
    const backlogNow = (): number => (stmts!.backlog.get(SUPERVISION_CURSOR_NAME) as { n: number }).n;
    let processed = 0;
    let committed = false;
    try {
      // Preparing can read the schema, so it is under the short timeout too.
      const st = stmtsOf();
      stmts = st;
      // Idle check outside any transaction: under WAL a read never waits for a
      // writer, so an idle tick neither takes nor waits for the write lock. A row
      // committed right after this check is picked up by the next tick.
      if (!st.hasNew.get(SUPERVISION_CURSOR_NAME)) {
        // Empty inbox: quiet/resolve only when an open incident exists. No open
        // incident → zero writes (C07). The probe is a SELECT (no total_changes).
        if (typeof opts.detector.tickQuiet !== 'function' || !hasOpenIncident(database)) {
          return { more: false, backlog: 0, processed: 0 };
        }
        let open = false;
        const tx = guardedTx(database, () => open);
        try {
          database.transaction(() => {
            open = true;
            const result: unknown = opts.detector.tickQuiet!(tx, wallNow(opts.now));
            if (isThenable(result)) {
              (result as PromiseLike<unknown>).then(undefined, () => { /* reported below */ });
              throw new Error('[supervision] a detector must be synchronous');
            }
            if (!database.inTransaction) throw new Error('[supervision] a detector ended the transaction');
          }).immediate();
          committed = true;
        } finally {
          open = false;
        }
        return { more: false, backlog: 0, processed: 0 };
      }
      let open = false;
      const tx = guardedTx(database, () => open);
      try {
        database.transaction(() => {
          open = true;
          const cur = (st.getCursor.get(SUPERVISION_CURSOR_NAME) as { n: number } | undefined)?.n ?? 0;
          const batch = st.readRows.all(cur, opts.maxRows) as InboxRow[];
          if (batch.length === 0) return; // Idle: do not touch the cursor row.
          const deadline = opts.clock() + opts.budgetMs;
          let lastSeq = 0;
          let newestEventAt = -Infinity;
          for (let i = 0; i < batch.length; i++) {
            if (i > 0 && opts.clock() >= deadline) break;
            const row = batch[i]!;
            // A detector's work must finish inside this transaction.
            const result: unknown = opts.detector.apply(row, tx);
            if (isThenable(result)) {
              // First, before any other throw: its rejection must never become an unhandled one.
              (result as PromiseLike<unknown>).then(undefined, () => { /* reported by the throw below */ });
              throw new Error('[supervision] a detector must be synchronous');
            }
            // Belt and braces: whatever the detector ran, the transaction must still be ours.
            if (!database.inTransaction) throw new Error('[supervision] a detector ended the transaction');
            lastSeq = row.seq;
            newestEventAt = Math.max(newestEventAt, row.event_at);
            processed += 1;
          }
          if (processed > 0) st.setCursor.run(SUPERVISION_CURSOR_NAME, lastSeq);
          // Open incidents of groups without new evidence must age while other
          // evidence keeps arriving too, not only on an empty inbox. Same txn,
          // after the cursor moved, so "backlog after" sees what is really left.
          // Cutoff is the tick's real time (wall clock), never only the last
          // drained row's event_at: a gap after that stamp (quiet 10:00, window
          // ends 10:05, write-fail gap 10:06, drain of a 10:05:30 row at 10:07)
          // must still block resolve. Max with newestEventAt so future-stamped
          // evidence still ages when it leads the clock.
          if (processed > 0 && typeof opts.detector.tickQuiet === 'function' && hasOpenIncident(database)) {
            const quietAt = Math.max(newestEventAt, wallNow(opts.now));
            const quiet: unknown = opts.detector.tickQuiet(tx, quietAt);
            if (isThenable(quiet)) {
              (quiet as PromiseLike<unknown>).then(undefined, () => { /* reported by the throw below */ });
              throw new Error('[supervision] a detector must be synchronous');
            }
            if (!database.inTransaction) throw new Error('[supervision] a detector ended the transaction');
          }
        }).immediate();
        committed = true;
      } finally {
        open = false;
      }
      // After the commit, one snapshot: backlog and `more` always agree.
      const backlog = backlogNow();
      return { more: backlog > 0, backlog, processed };
    } catch (err) {
      if (!isBusy(err)) throw err;
      // Locked. Either nothing was done (processed 0), or the chunk committed and
      // only the backlog read after it was locked: the committed work still counts.
      let backlog = 0;
      try { if (stmts) backlog = backlogNow(); } catch (e) { if (!isBusy(e)) throw e; }
      // A lock at COMMIT (rollback journal) rolls the chunk back: then nothing counts.
      return { more: true, backlog, processed: committed ? processed : 0, busy: true };
    }
  });
}

/** Evaluate one chunk on the main database connection. */
export function evaluateStep(opts: EvaluateOptions = {}): EvaluateResult {
  return evaluateStepWith(db, opts);
}

/** Evaluate one chunk on an arbitrary connection (tests / second handle). */
export function evaluateStepWith(
  database: Database.Database,
  opts: EvaluateOptions = {},
): EvaluateResult {
  // Inside a caller's transaction .immediate() is only a savepoint: the caller could
  // still roll back what this step reports as processed.
  if (database.inTransaction) throw new Error('[supervision] evaluate must not run inside another transaction');
  return runChunk(database, () => (database === db ? mainStmts : stmtsFor(database)), {
    maxRows: opts.maxRows ?? DEFAULT_MAX_ROWS,
    budgetMs: opts.budgetMs ?? DEFAULT_BUDGET_MS,
    clock: opts.clock ?? (() => performance.now()),
    detector: opts.detector ?? defaultDetector(),
    now: opts.now,
  });
}

export type SupervisionMode = 'off' | 'observe';

export function parseSupervisionMode(raw: string | undefined): SupervisionMode {
  const v = (raw ?? 'observe').trim().toLowerCase();
  if (v === 'observe') return 'observe';
  if (v === 'off') return 'off';
  console.warn(`[supervision] unknown TIMON_SUPERVISION=${JSON.stringify(raw)}, treating as off`);
  return 'off';
}

export type StartSupervisionOptions = {
  intervalMs?: number;
  evaluate?: () => EvaluateResult | Promise<EvaluateResult>;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
};

/**
 * Starts the observe loop. `off` / unknown: no timer, no DB work.
 * Observe: one tick per interval (default 60 s), ticks never overlap, timer unref'd.
 */
export function startSupervision(
  modeInput: string = process.env.TIMON_SUPERVISION ?? 'observe',
  opts: StartSupervisionOptions = {},
): () => void {
  const mode = parseSupervisionMode(modeInput);
  if (mode === 'off') {
    return () => { /* nothing to stop */ };
  }

  // Quiet time only counts after this mark (restart inside a quiet window freezes resolve).
  markSupervisionStarted(Date.now());

  const intervalMs = opts.intervalMs ?? TICK_MS;
  const setTimeoutFn = opts.setTimeoutFn ?? setTimeout;
  const clearTimeoutFn = opts.clearTimeoutFn ?? clearTimeout;
  const evaluate = opts.evaluate ?? (() => evaluateStep());

  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let running = false;

  const schedule = (ms: number) => {
    timer = setTimeoutFn(() => { void tick(); }, ms) as ReturnType<typeof setTimeout>;
    timer.unref?.();
  };

  const tick = async () => {
    timer = null;
    if (stopped || running) return;
    running = true;
    let delay = intervalMs;
    try {
      const result = await Promise.resolve(evaluate());
      if (result.busy) delay = Math.min(intervalMs, BUSY_DELAY_MS);
    } catch (err) {
      console.warn(`[supervision] evaluate paused: ${describeError(err)}`);
      delay = ERROR_DELAY_MS;
    } finally {
      running = false;
    }
    if (!stopped) schedule(delay);
  };

  schedule(intervalMs);
  return () => {
    stopped = true;
    if (timer) clearTimeoutFn(timer);
    timer = null;
  };
}

/**
 * Delete inbox rows older than SUPERVISION_EVIDENCE_DAYS that are at or below
 * the cursor (C08: rows above the cursor are never deleted). Delete resolved
 * incidents older than SUPERVISION_INCIDENT_DAYS.
 */
export function pruneSupervision(now = Date.now()): { inbox: number; incidents: number } {
  const evidenceCutoff = now - SUPERVISION_EVIDENCE_DAYS * 86_400_000;
  const incidentCutoff = now - SUPERVISION_INCIDENT_DAYS * 86_400_000;
  const cur = (mainStmts.getCursor.get(SUPERVISION_CURSOR_NAME) as { n: number } | undefined)?.n ?? 0;

  const inbox = db.prepare(
    `DELETE FROM supervision_inbox
      WHERE arrived_at < ?
        AND seq <= ?`,
  ).run(evidenceCutoff, cur).changes;

  const incidents = db.prepare(
    `DELETE FROM supervision_incidents
      WHERE state = 'resolved'
        AND updated_at < ?`,
  ).run(incidentCutoff).changes;

  return { inbox, incidents };
}
