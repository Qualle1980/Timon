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
);
CREATE INDEX IF NOT EXISTS idx_context_request_measures_mission ON context_request_measures(mission_id, id);
`;

const ID = /^[A-Za-z0-9:._-]{1,128}$/;
const HASH = /^[0-9a-f]{8,64}$/;
const OUTCOMES = new Set(['ok', 'error', 'cancelled']);

const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const countOrNull = (v: unknown): v is number | null => v === null || count(v);

function valid(m: ContextMeasureInput): boolean {
  if (!ID.test(m.missionId) || !ID.test(m.backend) || !ID.test(m.sessionId)) return false;
  if (m.turnKey !== null && !ID.test(m.turnKey)) return false;
  if (!HASH.test(m.prefixHash) || !OUTCOMES.has(m.outcome)) return false;
  const counts = [m.ts, m.turn, m.round, m.requestBytes, m.instructionsBytes, m.toolsBytes, m.toolCount,
    m.historyBytes, m.historyItems, m.inputBytes, m.turnItemsBytes, m.turnItems];
  if (!counts.every(count)) return false;
  if (!countOrNull(m.sharedPrefixBytes) || !countOrNull(m.sharedPrefixItems)) return false;
  if (m.usage !== null) {
    const u = m.usage;
    if (typeof u !== 'object' || ![u.inputTokens, u.cachedInputTokens, u.outputTokens, u.reasoningTokens].every(countOrNull)) return false;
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
    database.exec(TABLE_SQL);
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

  return {
    record(m) {
      if (!m || typeof m !== 'object' || !valid(m)) return false;
      ensure();
      const u = m.usage;
      database.transaction(() => {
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
      })();
      return true;
    },
    list(missionId) {
      ensure();
      return database.prepare(`SELECT * FROM context_request_measures WHERE mission_id = ? ORDER BY id`).all(missionId) as ContextMeasureRow[];
    },
  };
}
