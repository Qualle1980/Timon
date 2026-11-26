/**
 * Supervision cursor evaluator (GA-1 observe).
 *
 * Pattern from mission-stats.ts: one IMMEDIATE transaction per chunk, re-read
 * inside the transaction, time budget, recursive unref'd setTimeout, stop
 * function, error back-off. Idle (no new rows) = zero writes.
 */
import Database from 'better-sqlite3';
import { db } from '../db.js';

/** Evidence retention in days. Setting name when exposed: TIMON_SUPERVISION_EVIDENCE_DAYS. */
export const SUPERVISION_EVIDENCE_DAYS = 30;
/** Resolved-incident retention in days. Setting name when exposed: TIMON_SUPERVISION_INCIDENT_DAYS. */
export const SUPERVISION_INCIDENT_DAYS = 180;

export const SUPERVISION_CURSOR_NAME = 'inbox';

const DEFAULT_MAX_ROWS = 500;
const DEFAULT_BUDGET_MS = 15;
const TICK_MS = 60_000;
const ERROR_DELAY_MS = 30_000;
const BUSY_ATTEMPTS = 8;

export type InboxRow = {
  seq: number;
  kind: string;
  logical_key: string;
  owner_user_id: string;
  event_at: number;
  arrived_at: number;
  data: string;
};

/** Transaction handle passed to detectors: statements run in the evaluator's IMMEDIATE txn. */
export type DetectorTx = Pick<Database.Database, 'prepare' | 'exec'>;

export type Detector = {
  apply(row: InboxRow, tx: DetectorTx): void;
};

export type Clock = () => number;

export type EvaluateResult = {
  more: boolean;
  backlog: number;
  processed: number;
};

export type EvaluateOptions = {
  maxRows?: number;
  budgetMs?: number;
  clock?: Clock;
  detector?: Detector;
};

const noopDetector: Detector = { apply() { /* GA-1-B registers real detectors */ } };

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
  database: Database.Database,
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

function isBusy(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED';
}

function sleepSync(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    /* bounded spin for SQLITE_BUSY back-off inside sync better-sqlite3 */
  }
}

function withBusyRetry<T>(fn: () => T): T {
  let last: unknown;
  for (let attempt = 0; attempt < BUSY_ATTEMPTS; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (!isBusy(err)) throw err;
      last = err;
      sleepSync(5 * (attempt + 1));
    }
  }
  throw last;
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
    backlog: database.prepare(
      `SELECT COUNT(*) AS n FROM supervision_inbox WHERE seq > ?`,
    ),
  };
}

const mainStmts = stmtsFor(db);

function runChunk(
  database: Database.Database,
  stmts: Stmts,
  opts: Required<Pick<EvaluateOptions, 'maxRows' | 'budgetMs' | 'clock' | 'detector'>>,
): EvaluateResult {
  // Idle check outside any transaction: under WAL a read never waits for a
  // writer, so an idle tick neither takes nor waits for the write lock. A row
  // committed right after this check is picked up by the next tick.
  if (!stmts.hasNew.get(SUPERVISION_CURSOR_NAME)) {
    return { more: false, backlog: 0, processed: 0 };
  }
  return withBusyRetry(() => {
    let processed = 0;
    let lastSeq = 0;
    let more = false;

    const body = database.transaction(() => {
      const cur = (stmts.getCursor.get(SUPERVISION_CURSOR_NAME) as { n: number } | undefined)?.n ?? 0;
      // Fetch one extra to know whether more remain after this chunk.
      const rows = stmts.readRows.all(cur, opts.maxRows + 1) as InboxRow[];
      more = rows.length > opts.maxRows;
      const batch = more ? rows.slice(0, opts.maxRows) : rows;
      if (batch.length === 0) {
        // Idle: do not touch the cursor row.
        return;
      }
      const deadline = opts.clock() + opts.budgetMs;
      const tx: DetectorTx = database;
      for (let i = 0; i < batch.length; i++) {
        if (i > 0 && opts.clock() >= deadline) {
          more = true;
          break;
        }
        const row = batch[i]!;
        opts.detector.apply(row, tx);
        lastSeq = row.seq;
        processed += 1;
      }
      if (processed > 0) {
        stmts.setCursor.run(SUPERVISION_CURSOR_NAME, lastSeq);
      }
    });
    body.immediate();

    const finalCursor = processed > 0
      ? lastSeq
      : ((stmts.getCursor.get(SUPERVISION_CURSOR_NAME) as { n: number } | undefined)?.n ?? 0);
    const backlog = (stmts.backlog.get(finalCursor) as { n: number }).n;
    return { more: more || backlog > 0, backlog, processed };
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
  const stmts = database === db ? mainStmts : stmtsFor(database);
  return runChunk(database, stmts, {
    maxRows: opts.maxRows ?? DEFAULT_MAX_ROWS,
    budgetMs: opts.budgetMs ?? DEFAULT_BUDGET_MS,
    clock: opts.clock ?? (() => performance.now()),
    detector: opts.detector ?? noopDetector,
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
      await Promise.resolve(evaluate());
    } catch (err) {
      console.warn(`[supervision] evaluate paused: ${(err as Error).message}`);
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
