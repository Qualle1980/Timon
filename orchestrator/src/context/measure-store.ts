/**
 * P14 S0: per-request context measurements (`context_request_measures`).
 *
 * Content-free by construction: every column is a number, an id, a short hex
 * hash or an enum, and `record` refuses any value that does not fit. No text,
 * argument, output, tool name or path can land here. One row per request a
 * remote driver sent — failed and cancelled ones included — so the maximum
 * input of a single request and the sum over a task stay separate figures.
 *
 * Attempt: the rounds of one driver turn share it; a new driver turn (or a new
 * session) under the same logical turn key is the next attempt (a Timon replay).
 */
import type { Database } from 'better-sqlite3';
import type { RemoteRequestMeasure } from '../backends/types.js';

export type ContextMeasureInput = RemoteRequestMeasure & {
  readonly missionId: string;
  readonly backend: string;
  /** Logical usage turn (`<mission>:turn:<n>`); null when none is open. */
  readonly turnKey: string | null;
  readonly ts: number;
};

export type ContextMeasureRow = {
  id: number;
  mission_id: string;
  backend: string;
  session_id: string;
  turn_key: string | null;
  attempt: number;
  turn: number;
  round: number;
  ts: number;
  outcome: 'ok' | 'error' | 'cancelled';
  request_bytes: number;
  instructions_bytes: number;
  tools_bytes: number;
  tool_count: number;
  history_bytes: number;
  history_items: number;
  input_bytes: number;
  turn_items_bytes: number;
  turn_items: number;
  prefix_hash: string;
  shared_prefix_bytes: number | null;
  shared_prefix_items: number | null;
  usage_status: 'reported' | 'partial' | 'missing';
  input_tokens: number | null;
  cached_input_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
};

export type ContextMeasureStore = {
  /** False (nothing stored) when a value does not fit the content-free shape. */
  record(input: ContextMeasureInput): boolean;
  /**
   * The fitting inputs in one transaction; returns how many were stored. Never
   * waits for another writer: a busy database throws at once (busy timeout 0
   * for this write only) and the caller drops the batch.
   */
  recordBatch(inputs: readonly ContextMeasureInput[]): number;
  list(missionId: string): ContextMeasureRow[];
};

const TABLE_SQL = `
CREATE TABLE IF NOT EXISTS context_request_measures (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mission_id TEXT NOT NULL,
  backend TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_key TEXT,
  attempt INTEGER NOT NULL,
  turn INTEGER NOT NULL,
  round INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('ok', 'error', 'cancelled')),
  request_bytes INTEGER NOT NULL,
  instructions_bytes INTEGER NOT NULL,
  tools_bytes INTEGER NOT NULL,
  tool_count INTEGER NOT NULL,
  history_bytes INTEGER NOT NULL,
  history_items INTEGER NOT NULL,
  input_bytes INTEGER NOT NULL,
  turn_items_bytes INTEGER NOT NULL,
  turn_items INTEGER NOT NULL,
  prefix_hash TEXT NOT NULL,
  shared_prefix_bytes INTEGER,
  shared_prefix_items INTEGER,
  usage_status TEXT NOT NULL CHECK(usage_status IN ('reported', 'partial', 'missing')),
  input_tokens INTEGER,
  cached_input_tokens INTEGER,
  output_tokens INTEGER,
  reasoning_tokens INTEGER,
  FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS idx_context_request_measures_mission ON context_request_measures(mission_id, id);
`;

const MEASURE_FIELDS = ['sessionId', 'turn', 'round', 'outcome', 'requestBytes', 'instructionsBytes', 'toolsBytes',
  'toolCount', 'historyBytes', 'historyItems', 'inputBytes', 'turnItemsBytes', 'turnItems', 'prefixHash',
  'sharedPrefixBytes', 'sharedPrefixItems'] as const;
const USAGE_FIELDS = ['inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningTokens'] as const;
const INPUT_FIELDS = ['missionId', 'backend', 'turnKey', 'ts'] as const;

/** A primitive kept as is; anything else becomes a value the shape check refuses. */
const primitive = (v: unknown): string | number | null =>
  v === null || typeof v === 'string' || typeof v === 'number' ? v : Number.NaN;

/**
 * A plain copy of the allowed fields only, each read exactly once, as primitives.
 * The store validates and writes only this copy, so a provider getter never runs
 * inside the write (where the busy timeout is zero). Null when a read throws.
 */
export function copyRequestMeasure(m: unknown): RemoteRequestMeasure | null {
  try {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
    const src = m as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of MEASURE_FIELDS) out[k] = primitive(src[k]);
    const u = src.usage;
    if (u === null) out.usage = null;
    else if (u && typeof u === 'object' && !Array.isArray(u)) {
      const usage: Record<string, unknown> = {};
      for (const k of USAGE_FIELDS) usage[k] = primitive((u as Record<string, unknown>)[k]);
      out.usage = usage;
    } else out.usage = Number.NaN;
    return out as RemoteRequestMeasure;
  } catch {
    return null;
  }
}

/** `copyRequestMeasure` plus the daemon's own fields. */
export function copyContextMeasure(m: unknown): ContextMeasureInput | null {
  const base = copyRequestMeasure(m);
  if (!base) return null;
  try {
    const src = m as Record<string, unknown>;
    const out: Record<string, unknown> = { ...base };
    for (const k of INPUT_FIELDS) out[k] = primitive(src[k]);
    return out as ContextMeasureInput;
  } catch {
    return null;
  }
}

const ID = /^[A-Za-z0-9:._-]{1,128}$/;
const HASH = /^[0-9a-f]{8,64}$/;
const OUTCOMES = new Set(['ok', 'error', 'cancelled']);

const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const countOrNull = (v: unknown): v is number | null => v === null || count(v);
// Type first: RegExp.test coerces its input, so a Buffer or array would pass as its string form.
const id = (v: unknown): v is string => typeof v === 'string' && ID.test(v);

function valid(m: ContextMeasureInput): boolean {
  if (!id(m.missionId) || !id(m.backend) || !id(m.sessionId)) return false;
  if (m.turnKey !== null && !id(m.turnKey)) return false;
  if (typeof m.prefixHash !== 'string' || !HASH.test(m.prefixHash)) return false;
  if (typeof m.outcome !== 'string' || !OUTCOMES.has(m.outcome)) return false;
  const counts = [m.ts, m.turn, m.round, m.requestBytes, m.instructionsBytes, m.toolsBytes, m.toolCount,
    m.historyBytes, m.historyItems, m.inputBytes, m.turnItemsBytes, m.turnItems];
  if (!counts.every(count)) return false;
  if (!countOrNull(m.sharedPrefixBytes) || !countOrNull(m.sharedPrefixItems)) return false;
  if (m.usage !== null) {
    const u = m.usage;
    if (typeof u !== 'object' || Array.isArray(u) || ![u.inputTokens, u.cachedInputTokens, u.outputTokens, u.reasoningTokens].every(countOrNull)) return false;
  }
  return true;
}

function usageStatus(u: RemoteRequestMeasure['usage']): ContextMeasureRow['usage_status'] {
  if (!u) return 'missing';
  const figures = [u.inputTokens, u.cachedInputTokens, u.outputTokens, u.reasoningTokens];
  if (figures.every((n) => n !== null)) return 'reported';
  return figures.some((n) => n !== null) ? 'partial' : 'missing';
}

export function createContextMeasureStore(database: Database): ContextMeasureStore {
  let ready = false;
  const ensure = (): void => {
    if (ready) return;
    // An older build created the table without STRICT; measurements are disposable,
    // so a non-strict table is rebuilt rather than kept with its looser typing.
    const existing = database.prepare(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'context_request_measures'`,
    ).get() as { sql: string | null } | undefined;
    database.transaction(() => {
      if (existing && !/\)\s*STRICT\s*$/i.test(existing.sql ?? '')) {
        database.exec('DROP TABLE context_request_measures');
      }
      database.exec(TABLE_SQL);
    })();
    ready = true;
  };

  const attemptOf = (m: ContextMeasureInput): number => {
    if (m.turnKey === null) return 1;
    const same = database.prepare(
      `SELECT attempt FROM context_request_measures
        WHERE mission_id = ? AND turn_key = ? AND session_id = ? AND turn = ? ORDER BY id DESC LIMIT 1`,
    ).get(m.missionId, m.turnKey, m.sessionId, m.turn) as { attempt: number } | undefined;
    if (same) return same.attempt;
    const max = database.prepare(
      `SELECT MAX(attempt) AS n FROM context_request_measures WHERE mission_id = ? AND turn_key = ?`,
    ).get(m.missionId, m.turnKey) as { n: number | null };
    return (max.n ?? 0) + 1;
  };

  const insert = (m: ContextMeasureInput): void => {
    const u = m.usage;
    database.prepare(`
INSERT INTO context_request_measures (
  mission_id, backend, session_id, turn_key, attempt, turn, round, ts, outcome,
  request_bytes, instructions_bytes, tools_bytes, tool_count, history_bytes, history_items,
  input_bytes, turn_items_bytes, turn_items, prefix_hash, shared_prefix_bytes, shared_prefix_items,
  usage_status, input_tokens, cached_input_tokens, output_tokens, reasoning_tokens
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      m.missionId, m.backend, m.sessionId, m.turnKey, attemptOf(m), m.turn, m.round, m.ts, m.outcome,
      m.requestBytes, m.instructionsBytes, m.toolsBytes, m.toolCount, m.historyBytes, m.historyItems,
      m.inputBytes, m.turnItemsBytes, m.turnItems, m.prefixHash, m.sharedPrefixBytes, m.sharedPrefixItems,
      usageStatus(u), u?.inputTokens ?? null, u?.cachedInputTokens ?? null, u?.outputTokens ?? null, u?.reasoningTokens ?? null,
    );
  };
  // Copy first (every getter read once, outside the transaction), then check the copy.
  const fitting = (m: unknown): ContextMeasureInput | null => {
    const c = copyContextMeasure(m);
    return c && valid(c) ? c : null;
  };

  return {
    record(input) {
      const m = fitting(input);
      if (!m) return false;
      ensure();
      database.transaction(() => insert(m))();
      return true;
    },
    recordBatch(inputs) {
      const ok = inputs.map(fitting).filter((m): m is ContextMeasureInput => m !== null);
      if (ok.length === 0) return 0;
      const timeout = database.pragma('busy_timeout', { simple: true }) as number;
      database.pragma('busy_timeout = 0');
      try {
        ensure();
        database.transaction(() => { for (const m of ok) insert(m); })();
      } finally {
        database.pragma(`busy_timeout = ${Number(timeout) || 0}`);
      }
      return ok.length;
    },
    list(missionId) {
      ensure();
      return database.prepare(`SELECT * FROM context_request_measures WHERE mission_id = ? ORDER BY id`).all(missionId) as ContextMeasureRow[];
    },
  };
}

export type ContextMeasureQueue = {
  /** O(1): false when the queue is full (the measurement is dropped). Never throws. */
  push(input: ContextMeasureInput): boolean;
  pending(): number;
};

/**
 * Off the turn's path: `push` only queues; the write runs on a later tick
 * (setImmediate), in one short batch, after the dialect has emitted its events
 * and dispatched its tools. Bounded; a busy or failing store drops the batch
 * (a shadow measurement is never worth a stalled event loop).
 */
export function createContextMeasureQueue(
  store: ContextMeasureStore,
  opts: { maxQueued?: number; batch?: number; warn?: (message: string) => void } = {},
): ContextMeasureQueue {
  const maxQueued = opts.maxQueued ?? 256;
  const batch = opts.batch ?? 64;
  const warn = opts.warn ?? ((message: string) => console.warn(message));
  const queue: ContextMeasureInput[] = [];
  let scheduled = false;

  const flush = (): void => {
    scheduled = false;
    const items = queue.splice(0, batch);
    if (queue.length > 0) { scheduled = true; setImmediate(flush); }
    try {
      store.recordBatch(items);
    } catch (e) {
      warn(`[context] ${items.length} measurement(s) not recorded: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  return {
    push(input) {
      if (queue.length >= maxQueued) return false;
      queue.push(input);
      if (!scheduled) { scheduled = true; setImmediate(flush); }
      return true;
    },
    pending: () => queue.length,
  };
}
