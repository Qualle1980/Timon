/**
 * Usage of one finished turn (`turn_usage`). A figure the provider did not
 * report is null, never 0.
 *
 * A `result` may carry the figures of its turn, of the process or of the whole
 * conversation, and nothing in the figure says which. The provider's codec does,
 * in `payload.usage_counters`. What no codec declared is not attributed to a turn.
 */

import type { Database } from 'better-sqlite3';
import type { UsageCounters } from './backends/codecs/events.js';

export type TurnUsageStatus = 'reported' | 'partial' | 'missing';

export type TurnUsage = {
  input_tokens: number | null;
  cached_read_tokens: number | null;
  cache_write_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  cost_usd: number | null;
  /** As the provider sent it, whatever it counts. */
  reported_cost_usd: number | null;
  reported_input_tokens: number | null;
  reported_output_tokens: number | null;
  /** Named by the provider, never copied from the request. */
  used_model: string | null;
  status: TurnUsageStatus;
};

export type TurnUsageRow = TurnUsage & {
  id: string;
  mission_id: string;
  turn_key: string;
  event_id: number;
  ts: number;
  backend: string | null;
  account: string | null;
  /** Failed, and replayed by Timon: part of the turn that followed. */
  replayed: 0 | 1;
  requested_model: string | null;
};

/** Turns since a moment, all backends: known cost summed, turns without one counted. */
export type TurnCostTotal = {
  turns: number;
  cost_usd: number | null;
  unknown_cost_turns: number;
};

export type MonthlyUsageBucket = {
  month: string;
  backend: string | null;
  turns: number;
  cost_usd: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
  unknown_cost_turns: number;
  unknown_token_turns: number;
};

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Sum of what is known; null when nothing is, or when a zero is all that is known. */
export function sumKnown(values: Array<number | null | undefined>): number | null {
  const known = values.filter((n): n is number => typeof n === 'number');
  const sum = known.reduce((s, n) => s + n, 0);
  return known.length === 0 || (sum === 0 && known.length < values.length) ? null : sum;
}

/** The last amount of the same provider in this mission, null before any. */
export type EarlierCost = number | 'unattributed' | null;

export type SeenCost = { processCost?: number | null; earlierCost: EarlierCost };

export type ThreadTokenTotals = Pick<TurnUsage, 'input_tokens' | 'output_tokens' | 'cached_read_tokens'>;

function figure(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function tokenTotal(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function threadTokenTotalsOf(payload: unknown): ThreadTokenTotals | null {
  const p = record(payload);
  if (record(p?.usage_counters)?.tokens !== 'thread') return null;
  const usage = record(p?.usage);
  return {
    input_tokens: tokenTotal(usage?.input_tokens),
    output_tokens: tokenTotal(usage?.output_tokens),
    cached_read_tokens: tokenTotal(usage?.cache_read_input_tokens),
  };
}

function tokenDelta(total: number | null, base: number | null | undefined): number | null {
  return total !== null && base != null && total >= base ? total - base : null;
}

function usedModel(p: Record<string, unknown> | null): string | null {
  if (typeof p?.model === 'string' && p.model) return p.model;
  const usage = Object.entries(record(p?.modelUsage) ?? {}).filter(([model]) => model);
  if (usage.length === 1) return usage[0]![0];
  // Claude lists every model a turn touched: the answer's model next to a small one for side
  // work, and two entries left an Opus answer marked "unknown model" (live test 9, L9-5). The
  // one that wrote clearly the most output answered; a tie or no figures stays unknown.
  const written = usage
    .map(([model, entry]) => {
      const out = record(entry)?.outputTokens;
      return { model, out: typeof out === 'number' && Number.isFinite(out) ? out : 0 };
    })
    .sort((a, b) => b.out - a.out);
  const [first, second] = written;
  return first && first.out > 0 && first.out > (second?.out ?? 0) ? first.model : null;
}

/**
 * `processCost` is the last amount the running process reported, undefined
 * before its first and null when its last turn named none: the next may cover
 * that turn too. A process that resumes a conversation may go on counting
 * from where the previous one stopped (`earlierCost`) or start again: only an
 * amount below the earlier one of the same provider proves a fresh counter,
 * anything else is unknown.
 */
function turnCost(
  scope: UsageCounters['cost'],
  reported: number | null,
  processCost: number | null | undefined,
  earlierCost: EarlierCost,
): number | null {
  if (reported === null || scope === undefined) return null;
  if (scope === 'turn') return reported;
  if (processCost === null) return null;
  if (processCost !== undefined) return reported >= processCost ? reported - processCost : reported;
  if (earlierCost === 'unattributed') return null;
  return earlierCost !== null && earlierCost > 0 && reported >= earlierCost ? null : reported;
}

export function turnUsageOf(
  payload: unknown,
  seen: SeenCost = { earlierCost: null },
  thread?: { totals: ThreadTokenTotals; base: ThreadTokenTotals | null },
): TurnUsage {
  const p = record(payload);
  const counters = record(p?.usage_counters);
  const reportedUsage = record(p?.usage);
  const usage = counters?.tokens === 'turn' ? reportedUsage : null;
  const scope = counters?.cost === 'turn' || counters?.cost === 'process' ? counters.cost : undefined;
  const reported = figure(p?.total_cost_usd);
  const figures = {
    input_tokens: thread ? tokenDelta(thread.totals.input_tokens, thread.base?.input_tokens) : figure(usage?.input_tokens),
    cached_read_tokens: thread ? tokenDelta(thread.totals.cached_read_tokens, thread.base?.cached_read_tokens) : figure(usage?.cache_read_input_tokens),
    cache_write_tokens: figure(usage?.cache_creation_input_tokens),
    output_tokens: thread ? tokenDelta(thread.totals.output_tokens, thread.base?.output_tokens) : figure(usage?.output_tokens),
    reasoning_tokens: figure(usage?.reasoning_tokens),
    cost_usd: turnCost(scope, reported, seen.processCost, seen.earlierCost),
  };
  const main = [figures.input_tokens, figures.output_tokens, figures.cost_usd];
  const known = Object.values(figures).some((n) => n !== null);
  return {
    ...figures,
    reported_cost_usd: reported,
    reported_input_tokens: figure(reportedUsage?.input_tokens),
    reported_output_tokens: figure(reportedUsage?.output_tokens),
    used_model: usedModel(p),
    status: main.every((n) => n !== null) ? 'reported' : known ? 'partial' : 'missing',
  };
}

const TURN_USAGE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS turn_usage (
  id TEXT PRIMARY KEY,
  mission_id TEXT NOT NULL,
  turn_key TEXT NOT NULL,
  event_id INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  backend TEXT,
  account TEXT,
  requested_model TEXT,
  used_model TEXT,
  input_tokens INTEGER,
  cached_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  output_tokens INTEGER,
  reasoning_tokens INTEGER,
  cost_usd REAL,
  reported_cost_usd REAL,
  reported_input_tokens INTEGER,
  reported_output_tokens INTEGER,
  thread_tokens INTEGER NOT NULL DEFAULT 0,
  replayed INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN ('reported', 'partial', 'missing')),
  UNIQUE(event_id),
  UNIQUE(mission_id, turn_key),
  FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_turn_usage_mission ON turn_usage(mission_id, ts);
CREATE INDEX IF NOT EXISTS idx_turn_usage_month ON turn_usage(ts, backend);
CREATE TABLE IF NOT EXISTS thread_token_totals (
  mission_id TEXT NOT NULL,
  backend_instance TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cached_read_tokens INTEGER,
  PRIMARY KEY (mission_id, backend_instance, thread_id),
  FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
);
`;

/**
 * Adds the table. `turn_usage_base` holds what a mission had counted without rows
 * of its own: seeded once with the totals from before the table, then by
 * `clearTurnUsage`. A zero from before the table is dropped: it was written for
 * a figure nobody reported as well as for a real one.
 */
export function initTurnUsage(db: Database): void {
  db.transaction(() => {
    db.exec(TURN_USAGE_TABLE_SQL);
    const columns = db.pragma('table_info(turn_usage)') as { name: string }[];
    if (!columns.some(({ name }) => name === 'thread_tokens')) {
      db.exec('ALTER TABLE turn_usage ADD COLUMN thread_tokens INTEGER NOT NULL DEFAULT 0');
    }
    if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'turn_usage_base'`).get()) return;
    db.exec(`
UPDATE missions SET total_cost_usd = NULLIF(total_cost_usd, 0), tokens_in = NULLIF(tokens_in, 0), tokens_out = NULLIF(tokens_out, 0)
 WHERE total_cost_usd = 0 OR tokens_in = 0 OR tokens_out = 0;
CREATE TABLE turn_usage_base (
  mission_id TEXT PRIMARY KEY,
  cost_usd REAL,
  tokens_in INTEGER,
  tokens_out INTEGER,
  FOREIGN KEY (mission_id) REFERENCES missions(id) ON DELETE CASCADE
);
INSERT INTO turn_usage_base (mission_id, cost_usd, tokens_in, tokens_out)
  SELECT id, total_cost_usd, tokens_in, tokens_out FROM missions
   WHERE total_cost_usd IS NOT NULL OR tokens_in IS NOT NULL OR tokens_out IS NOT NULL;
`);
  })();
}
