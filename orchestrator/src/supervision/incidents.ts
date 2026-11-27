/**
 * Incident state machine (Prometheus-like): active → quiet → resolved.
 * A new violation in quiet returns to active with the same id. resolved only
 * after one full window of OBSERVED quiet with complete coverage and no backlog.
 * Gaps (restart, off, failed hook, partial coverage) freeze transitions.
 * S3 resolves on recovery of the same group, not on quiet.
 */
import {
  QUIET_WINDOWS_REQUIRED,
  SUPERVISION_ALLOWED_LATENESS_MS,
} from './constants.js';
import {
  advanceCoverage,
  makeIncidentId,
  type DetectorStatement,
  type DetectorTx,
} from './evaluator.js';
import { quietRestartAt } from './observation.js';

export type IncidentState = 'active' | 'quiet' | 'resolved';

export type OpenIncident = {
  id: string;
  signal: string;
  owner_user_id: string;
  group_key: string;
  state: IncidentState;
  started_at: number;
  updated_at: number;
  journal_only: number;
};

type IncidentMeta = {
  quiet_since?: number;
  closed_until?: number;
  /** Count of late rows that arrived within ALLOWED_LATENESS after close. */
  late_within?: number;
  /** Count of late rows that arrived beyond ALLOWED_LATENESS after close. */
  late_beyond?: number;
};

type IncidentStmts = {
  getOpen: DetectorStatement;
  getResolvedRecent: DetectorStatement;
  listOpen: DetectorStatement;
  listOpenBySignal: DetectorStatement;
  listOpenBySignalAfter: DetectorStatement;
  listOpenS1ForWork: DetectorStatement;
  insert: DetectorStatement;
  setActive: DetectorStatement;
  setQuiet: DetectorStatement;
  setResolved: DetectorStatement;
  getCoverage: DetectorStatement;
  bumpLate: DetectorStatement;
  backlog: DetectorStatement;
  getCursor: DetectorStatement;
  getMeta: DetectorStatement;
  upsertMeta: DetectorStatement;
};

/** Persisted round-robin position for idle S2/S4/S5 aging (started_at, id). */
export type QuietAgeCursor = { started_at: number; id: string };

const QUIET_RR_SIGNAL = '__quiet_rr__';
const QUIET_RR_OWNER = '_';
const QUIET_RR_GROUP = 'cursor';

/**
 * Ordered batches of open episodes. Each must be served by the partial
 * open-order indexes (db.ts) without a temp sort: exported so the F6 plan test
 * explains these exact statements.
 */
export const OPEN_BATCH_SQL = {
  listOpen:
    `SELECT id, signal, owner_user_id, group_key, state, started_at, updated_at, journal_only
           FROM supervision_incidents
          WHERE state IN ('active', 'quiet')
          ORDER BY started_at, id
          LIMIT ?`,
  listOpenBySignal:
    `SELECT id, signal, owner_user_id, group_key, state, started_at, updated_at, journal_only
           FROM supervision_incidents
          WHERE signal = ? AND state IN ('active', 'quiet')
          ORDER BY started_at, id
          LIMIT ?`,
  listOpenBySignalAfter:
    `SELECT id, signal, owner_user_id, group_key, state, started_at, updated_at, journal_only
           FROM supervision_incidents
          WHERE signal = ? AND state IN ('active', 'quiet')
            AND (started_at > ? OR (started_at = ? AND id > ?))
          ORDER BY started_at, id
          LIMIT ?`,
} as const;

const stmtsByTx = new WeakMap<object, IncidentStmts>();

/** Max open incidents examined on one idle quiet tick. */
export const QUIET_TICK_LIMIT = 64;

function metaSignal(signal: string): string {
  return `__incmeta__:${signal}`;
}

function stmts(tx: DetectorTx): IncidentStmts {
  let s = stmtsByTx.get(tx);
  if (s) return s;
  s = {
    getOpen: tx.prepare(
      `SELECT id, signal, owner_user_id, group_key, state, started_at, updated_at, journal_only
         FROM supervision_incidents
        WHERE signal = ? AND owner_user_id = ? AND group_key = ?
          AND state IN ('active', 'quiet')
        LIMIT 1`,
    ),
    getResolvedRecent: tx.prepare(
      `SELECT id, signal, owner_user_id, group_key, state, started_at, updated_at, journal_only
         FROM supervision_incidents
        WHERE signal = ? AND owner_user_id = ? AND group_key = ?
          AND state = 'resolved'
        ORDER BY updated_at DESC
        LIMIT 1`,
    ),
    listOpen: tx.prepare(OPEN_BATCH_SQL.listOpen),
    listOpenBySignal: tx.prepare(OPEN_BATCH_SQL.listOpenBySignal),
    listOpenBySignalAfter: tx.prepare(OPEN_BATCH_SQL.listOpenBySignalAfter),
    listOpenS1ForWork: tx.prepare(
      // Literal, case-sensitive match on work key or workKey|brake.
      // Avoid unescaped LIKE: `task:ABC` must not resolve `task:abc|verification_cap`.
      `SELECT id, signal, owner_user_id, group_key, state, started_at, updated_at, journal_only
         FROM supervision_incidents
        WHERE signal = 'S1' AND owner_user_id = ?
          AND state IN ('active', 'quiet')
          AND (group_key = ? OR substr(group_key, 1, ? ) = ?)
        ORDER BY started_at, id`,
    ),
    insert: tx.prepare(
      `INSERT INTO supervision_incidents
         (id, signal, owner_user_id, group_key, state, started_at, updated_at,
          resolved_reason, card_created, journal_only)
       VALUES (?, ?, ?, ?, 'active', ?, ?, NULL, 0, ?)`,
    ),
    setActive: tx.prepare(
      `UPDATE supervision_incidents
          SET state = 'active', updated_at = ?, resolved_reason = NULL
        WHERE id = ? AND state IN ('active', 'quiet')`,
    ),
    setQuiet: tx.prepare(
      `UPDATE supervision_incidents
          SET state = 'quiet', updated_at = ?
        WHERE id = ? AND state = 'active'`,
    ),
    setResolved: tx.prepare(
      `UPDATE supervision_incidents
          SET state = 'resolved', updated_at = ?, resolved_reason = ?
        WHERE id = ? AND state IN ('active', 'quiet')`,
    ),
    getCoverage: tx.prepare(
      `SELECT covered_until AS n FROM supervision_coverage
        WHERE signal = ? AND owner_user_id = ?`,
    ),
    bumpLate: tx.prepare(
      `INSERT INTO supervision_late (day, count) VALUES (?, 1)
       ON CONFLICT(day) DO UPDATE SET count = count + 1`,
    ),
    backlog: tx.prepare(
      `SELECT COUNT(*) AS n FROM supervision_inbox WHERE seq > ?`,
    ),
    getCursor: tx.prepare(
      `SELECT last_seq AS n FROM supervision_cursor WHERE name = 'inbox'`,
    ),
    getMeta: tx.prepare(
      `SELECT state FROM supervision_detector_state
        WHERE signal = ? AND owner_user_id = ? AND group_key = ?`,
    ),
    upsertMeta: tx.prepare(
      `INSERT INTO supervision_detector_state (signal, owner_user_id, group_key, state)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(signal, owner_user_id, group_key) DO UPDATE SET state = excluded.state`,
    ),
  };
  stmtsByTx.set(tx, s);
  return s;
}

function readMeta(tx: DetectorTx, signal: string, owner: string, group: string): IncidentMeta {
  const row = stmts(tx).getMeta.get(metaSignal(signal), owner, group) as { state: string } | undefined;
  if (!row) return {};
  try {
    const parsed = JSON.parse(row.state) as unknown;
    // Valid JSON null / non-object must reset like missing state: markLateIfClosed
    // and every other reader dereference fields (closed_until, quiet_since).
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as IncidentMeta;
  } catch {
    return {};
  }
}

function writeMeta(
  tx: DetectorTx,
  signal: string,
  owner: string,
  group: string,
  meta: IncidentMeta,
): void {
  stmts(tx).upsertMeta.run(metaSignal(signal), owner, group, JSON.stringify(meta));
}

function dayNumber(ms: number): number {
  return Math.floor(ms / 86_400_000);
}

export function getOpenIncident(
  tx: DetectorTx,
  signal: string,
  owner: string,
  group: string,
): OpenIncident | null {
  const row = stmts(tx).getOpen.get(signal, owner, group) as OpenIncident | undefined;
  return row ?? null;
}

/** Bounded list of open (active/quiet) incidents for an idle quiet tick. */
export function listOpenIncidents(tx: DetectorTx, limit = QUIET_TICK_LIMIT): OpenIncident[] {
  return stmts(tx).listOpen.all(limit) as OpenIncident[];
}

/**
 * Bounded open incidents for one signal. Quiet ticks page per signal so a
 * backlog of S1/S3 episodes waiting for explicit recovery cannot starve S2/S5.
 */
export function listOpenIncidentsBySignal(
  tx: DetectorTx,
  signal: string,
  limit = QUIET_TICK_LIMIT,
): OpenIncident[] {
  return stmts(tx).listOpenBySignal.all(signal, limit) as OpenIncident[];
}

/**
 * Page all open incidents for one signal (cursor by started_at, id) so a
 * sustained batch of 64+ incidents cannot starve a later idle one forever.
 * Used by S2 cause recovery (must see every open group). Idle quiet aging
 * uses {@link takeQuietAgeBatch} instead — a full page here would unbound a tick.
 */
export function listOpenIncidentsBySignalPaged(
  tx: DetectorTx,
  signal: string,
  pageSize = QUIET_TICK_LIMIT,
): OpenIncident[] {
  const out: OpenIncident[] = [];
  let afterStarted = -1;
  let afterId = '';
  const s = stmts(tx);
  for (;;) {
    const batch = (
      afterId === ''
        ? s.listOpenBySignal.all(signal, pageSize)
        : s.listOpenBySignalAfter.all(signal, afterStarted, afterStarted, afterId, pageSize)
    ) as OpenIncident[];
    if (batch.length === 0) break;
    out.push(...batch);
    const last = batch[batch.length - 1]!;
    afterStarted = last.started_at;
    afterId = last.id;
    if (batch.length < pageSize) break;
  }
  return out;
}

function readQuietAgeCursor(tx: DetectorTx): QuietAgeCursor | null {
  const row = stmts(tx).getMeta.get(QUIET_RR_SIGNAL, QUIET_RR_OWNER, QUIET_RR_GROUP) as
    | { state: string }
    | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.state) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const o = parsed as { started_at?: unknown; id?: unknown };
    if (typeof o.started_at !== 'number' || !Number.isFinite(o.started_at)) return null;
    if (typeof o.id !== 'string' || o.id === '') return null;
    return { started_at: o.started_at, id: o.id };
  } catch {
    return null;
  }
}

function writeQuietAgeCursor(tx: DetectorTx, cursor: QuietAgeCursor | null): void {
  const s = stmts(tx);
  if (!cursor) {
    s.upsertMeta.run(QUIET_RR_SIGNAL, QUIET_RR_OWNER, QUIET_RR_GROUP, '{}');
    return;
  }
  s.upsertMeta.run(
    QUIET_RR_SIGNAL,
    QUIET_RR_OWNER,
    QUIET_RR_GROUP,
    JSON.stringify({ started_at: cursor.started_at, id: cursor.id }),
  );
}

/** Idle aging only: S2/S4/S5 share one capped round-robin (S1/S3 wait on recovery). */
const QUIETABLE_SIGNALS = ['S2', 'S4', 'S5'] as const;

/**
 * The next `limit` open S2/S4/S5 episodes by (started_at, id), after `after`
 * when given. One indexed, already-ordered read per signal (at most `limit`
 * rows each), merged here: a single IN query over the three signals had to
 * sort every open episode of them in the immediate transaction.
 */
function listQuietable(
  tx: DetectorTx,
  after: { started_at: number; id: string } | null,
  limit: number,
): OpenIncident[] {
  if (limit <= 0) return [];
  const s = stmts(tx);
  const rows: OpenIncident[] = [];
  for (const signal of QUIETABLE_SIGNALS) {
    rows.push(...(after
      ? s.listOpenBySignalAfter.all(signal, after.started_at, after.started_at, after.id, limit)
      : s.listOpenBySignal.all(signal, limit)) as OpenIncident[]);
  }
  rows.sort((a, b) => (a.started_at - b.started_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return rows.slice(0, limit);
}

/**
 * At most `limit` open S2/S4/S5 incidents for one idle quiet tick, continuing
 * from a persisted round-robin cursor and wrapping to the oldest when the
 * tail is short. Never materializes the full open set. Advances the cursor
 * past the last returned row (or clears it when none are open).
 */
export function takeQuietAgeBatch(
  tx: DetectorTx,
  limit = QUIET_TICK_LIMIT,
): OpenIncident[] {
  const cursor = readQuietAgeCursor(tx);
  const out: OpenIncident[] = [];
  out.push(...listQuietable(tx, cursor, limit));
  if (out.length < limit) {
    const need = limit - out.length;
    const head = listQuietable(tx, null, need);
    // Skip rows already taken from the tail (tiny open set that wrapped).
    const seen = new Set(out.map((r) => r.id));
    for (const row of head) {
      if (seen.has(row.id)) continue;
      out.push(row);
      if (out.length >= limit) break;
    }
  }
  const last = out[out.length - 1];
  if (last) {
    writeQuietAgeCursor(tx, { started_at: last.started_at, id: last.id });
  } else if (cursor) {
    // No quietable open left: drop a stale cursor without writing on S1-only idles.
    writeQuietAgeCursor(tx, null);
  }
  return out;
}

/** Open S1 episodes for a work key (exact or `workKey|brake`), uncapped by quiet paging. */
export function listOpenS1ForWorkKey(
  tx: DetectorTx,
  owner: string,
  workKey: string,
): OpenIncident[] {
  // Prefix length includes the trailing `|` so `task:ABC` matches `task:ABC|…`
  // and never a different casing or a longer stem via LIKE wildcards.
  const prefix = `${workKey}|`;
  return stmts(tx).listOpenS1ForWork.all(owner, workKey, prefix.length, prefix) as OpenIncident[];
}

/** True when at least one open incident exists (read-only probe for idle ticks). */
export function hasOpenIncident(tx: DetectorTx): boolean {
  return listOpenIncidents(tx, 1).length > 0;
}

export function getIncidentMeta(
  tx: DetectorTx,
  signal: string,
  owner: string,
  group: string,
): IncidentMeta {
  return readMeta(tx, signal, owner, group);
}

/**
 * Evidence whose event time falls inside a closed (resolved) quiet window:
 * count as late and never reopen. Returns true when the caller must skip
 * creating/updating an incident from this row.
 */
export function markLateIfClosed(
  tx: DetectorTx,
  signal: string,
  owner: string,
  group: string,
  eventAt: number,
  arrivedAt: number,
): boolean {
  const s = stmts(tx);
  const resolved = s.getResolvedRecent.get(signal, owner, group) as { updated_at: number } | undefined;
  if (!resolved) return false;
  const meta = readMeta(tx, signal, owner, group);
  const closedUntil = meta.closed_until;
  if (closedUntil === undefined) return false;
  if (eventAt > closedUntil) return false;
  // Two distinct late branches (F10): beyond allowed lateness, then within
  // lateness but after close. Both refuse reopen; each leaves a distinct
  // observable so a merged condition fails one of W03/W04.
  if (arrivedAt > closedUntil + SUPERVISION_ALLOWED_LATENESS_MS) {
    s.bumpLate.run(dayNumber(arrivedAt));
    writeMeta(tx, signal, owner, group, {
      ...meta,
      late_beyond: (meta.late_beyond ?? 0) + 1,
    });
    return true;
  }
  if (arrivedAt > closedUntil) {
    s.bumpLate.run(dayNumber(arrivedAt));
    writeMeta(tx, signal, owner, group, {
      ...meta,
      late_within: (meta.late_within ?? 0) + 1,
    });
    return true;
  }
  return false;
}

export type SignalOptions = {
  journalOnly?: boolean;
  startSeq: number;
  /** Real arrival time (for lateness); defaults to eventAt. */
  arrivedAt?: number;
};

/** Record a threshold violation: open/create active, or re-activate quiet. */
export function noteViolation(
  tx: DetectorTx,
  signal: string,
  owner: string,
  group: string,
  eventAt: number,
  opts: SignalOptions,
): string | null {
  const arrivedAt = opts.arrivedAt ?? eventAt;
  if (markLateIfClosed(tx, signal, owner, group, eventAt, arrivedAt)) {
    advanceCoverage(tx, signal, owner, eventAt);
    return null;
  }
  const open = getOpenIncident(tx, signal, owner, group);
  const s = stmts(tx);
  if (open) {
    s.setActive.run(eventAt, open.id);
    writeMeta(tx, signal, owner, group, {});
    advanceCoverage(tx, signal, owner, eventAt);
    return open.id;
  }
  const id = makeIncidentId(signal, owner, group, opts.startSeq);
  s.insert.run(id, signal, owner, group, eventAt, eventAt, opts.journalOnly ? 1 : 0);
  writeMeta(tx, signal, owner, group, {});
  advanceCoverage(tx, signal, owner, eventAt);
  return id;
}

export type QuietCheck = {
  signal: string;
  owner: string;
  group: string;
  windowMs: number;
  eventAt: number;
  /** false freezes (backlog / partial / unknown coverage). */
  observationComplete: boolean;
  /**
   * Seq of the row currently under evaluation. Backlog means rows AFTER this
   * seq (the cursor advances only after the chunk). On an idle tick, omit or
   * pass the current cursor tip.
   */
  currentSeq?: number;
};

/**
 * Backlog for quiet/resolve: rows with seq strictly greater than `afterSeq`.
 * When `afterSeq` is omitted, uses the persisted inbox cursor.
 */
export function hasBacklogAfter(tx: DetectorTx, afterSeq?: number): boolean {
  const s = stmts(tx);
  const tip = afterSeq ?? ((s.getCursor.get() as { n: number } | undefined)?.n ?? 0);
  return ((s.backlog.get(tip) as { n: number }).n) > 0;
}

function coveredUntil(tx: DetectorTx, signal: string, owner: string): number | null {
  const row = stmts(tx).getCoverage.get(signal, owner) as { n: number } | undefined;
  return row ? row.n : null;
}

/**
 * Advance quiet/resolve when observation is complete. Freezes on backlog,
 * missing coverage, or a coverage tip that has not reached the quiet start.
 * A gap or start marker inside the window restarts quiet_since after that mark
 * (never freezes forever); the same gap still blocks the resolution it interrupted.
 */
export function noteQuietOpportunity(tx: DetectorTx, check: QuietCheck): void {
  const open = getOpenIncident(tx, check.signal, check.owner, check.group);
  if (!open) return;
  if (!check.observationComplete || hasBacklogAfter(tx, check.currentSeq)) return;

  const tip = coveredUntil(tx, check.signal, check.owner);
  if (tip === null) return;

  const s = stmts(tx);
  if (open.state === 'active') {
    s.setQuiet.run(check.eventAt, open.id);
    // quiet_since is the tick/row time that first observed quiet — never an
    // earlier coverage watermark (that would shrink the observed window).
    writeMeta(tx, check.signal, check.owner, check.group, { quiet_since: check.eventAt });
    return;
  }
  if (open.state !== 'quiet') return;
  const meta = readMeta(tx, check.signal, check.owner, check.group);
  // Quiet with no quiet_since (lost or JSON-null meta): invent no quiet proof,
  // start a fresh window at this observation so the incident can still resolve.
  if (typeof meta.quiet_since !== 'number' || !Number.isFinite(meta.quiet_since)) {
    writeMeta(tx, check.signal, check.owner, check.group, { ...meta, quiet_since: check.eventAt });
    return;
  }
  const needMs = check.windowMs * QUIET_WINDOWS_REQUIRED;
  const quietEnd = meta.quiet_since + needMs;
  // Wall/event clock must pass the quiet end (empty-inbox ticks age with now).
  if (check.eventAt < quietEnd) return;
  // quiet_since is a tick/row time, often after the last evidence tip (`tip`).
  // Coverage existence (tip !== null above) is enough: unread rows are the
  // backlog check, gaps/starts are quietRestartAt. Requiring tip >= quiet_since
  // would freeze every idle quiet forever.
  // Any gap from quiet_since through the resolution tick blocks that resolve
  // (not only gaps inside quiet_since + windowMs).
  // Through every mark already recorded, not only through `check.eventAt`: a
  // row-driven check passes the row's time, and a gap recorded after that row
  // (10:05:30 row, 10:06 gap, 10:07 evaluation) happened before this resolve.
  const restartAt = quietRestartAt(tx, meta.quiet_since, Number.POSITIVE_INFINITY);
  if (restartAt !== null) {
    // Gap/start before resolution: begin a fresh quiet window after the mark.
    // quiet_since becomes the first re-observed quiet tick (never before the gap).
    writeMeta(tx, check.signal, check.owner, check.group, {
      quiet_since: Math.max(restartAt, check.eventAt),
    });
    return;
  }
  s.setResolved.run(check.eventAt, 'quiet', open.id);
  writeMeta(tx, check.signal, check.owner, check.group, {
    quiet_since: meta.quiet_since,
    closed_until: quietEnd,
  });
}

/** S3 / S1 recovery: success of the same group closes as "recovered". */
export function noteRecovered(
  tx: DetectorTx,
  signal: string,
  owner: string,
  group: string,
  eventAt: number,
): void {
  const open = getOpenIncident(tx, signal, owner, group);
  if (!open) {
    advanceCoverage(tx, signal, owner, eventAt);
    return;
  }
  stmts(tx).setResolved.run(eventAt, 'recovered', open.id);
  writeMeta(tx, signal, owner, group, { closed_until: eventAt });
  advanceCoverage(tx, signal, owner, eventAt);
}

/** Advance coverage without changing incident state. */
export function noteCoverageOnly(
  tx: DetectorTx,
  signal: string,
  owner: string,
  eventAt: number,
): void {
  advanceCoverage(tx, signal, owner, eventAt);
}

/** Inbox cursor tip (0 when unset). Used by idle quiet ticks as currentSeq. */
export function inboxCursorSeq(tx: DetectorTx): number {
  return (stmts(tx).getCursor.get() as { n: number } | undefined)?.n ?? 0;
}
