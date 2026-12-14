/**
 * The CI readings the evaluator keeps (plan: Timon-Build/reviews/PLAN-bewertungsinstanz-2026-12-14.md, §4.3).
 *
 * `integrations.checks` holds only the forge's latest reading, so "red, then
 * green" is lost as soon as the next poll lands. This module keeps, per pull
 * request head (integration id + head sha), the first and the last settled
 * result. A pending reading settles nothing: it is not stored as a result.
 *
 * Only jobs Timon opened itself have an integration row; a chain without one
 * has no CI figure (null), which the rubric scores as "not scorable".
 */
import { db } from './db.js';
import type { ChainFacts, CiResult } from './evaluation-types.js';

const TABLE_SQL = `
CREATE TABLE IF NOT EXISTS evaluation_ci (
  integration_id TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  first_result TEXT NOT NULL,
  last_result TEXT NOT NULL,
  failing INTEGER NOT NULL DEFAULT 0,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (integration_id, head_sha)
);`;

export function ensureEvaluationCiSchema(): void {
  db.exec(TABLE_SQL);
}

ensureEvaluationCiSchema();

type CheckItem = { status?: unknown };

/**
 * The settled result of one stored forge reading: any failed check is a
 * failure, any pending one keeps the whole reading pending, all passed or
 * skipped is a success. No check at all, or a body that does not parse, is
 * null: nothing to keep.
 */
export function ciResultOfChecks(checks: string | null): CiResult | null {
  if (checks === null || checks === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(checks);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const items = (parsed as { items?: unknown }).items;
  if (!Array.isArray(items) || items.length === 0) return null;
  const statuses = (items as CheckItem[]).map((item) => (typeof item?.status === 'string' ? item.status : ''));
  if (statuses.includes('fail')) return 'failure';
  if (statuses.some((s) => s !== 'pass' && s !== 'skipped')) return 'pending';
  return 'success';
}

type IntegrationCiRow = { id: string; head_sha: string | null; checks: string | null };

const selectIntegration = db.prepare(`SELECT id, head_sha, checks FROM integrations WHERE id = ?`);
const selectCi = db.prepare(
  `SELECT first_result, last_result, failing FROM evaluation_ci WHERE integration_id = ? AND head_sha = ?`,
);
const insertCi = db.prepare(
  `INSERT INTO evaluation_ci (integration_id, head_sha, first_result, last_result, failing, first_at, last_at)
   VALUES (?, ?, ?, ?, ?, ?, ?)`,
);
const updateCi = db.prepare(
  `UPDATE evaluation_ci SET last_result = ?, failing = ?, last_at = ? WHERE integration_id = ? AND head_sha = ?`,
);

/**
 * Takes the integration's current reading into `evaluation_ci`. Returns true
 * when the stored figures changed (a new head, or a new settled result), so
 * the caller re-scores only then. A repeat of the same reading writes nothing.
 */
export function recordIntegrationCi(integrationId: string, now: number = Date.now()): boolean {
  const row = selectIntegration.get(integrationId) as IntegrationCiRow | undefined;
  if (!row || !row.head_sha) return false;
  const result = ciResultOfChecks(row.checks);
  if (result === null || result === 'pending') return false;
  const failing = result === 'failure' ? 1 : 0;
  const prev = selectCi.get(row.id, row.head_sha) as
    | { first_result: string; last_result: string; failing: number }
    | undefined;
  if (!prev) {
    insertCi.run(row.id, row.head_sha, result, result, failing, now, now);
    return true;
  }
  const nextFailing = prev.failing === 1 || failing === 1 ? 1 : 0;
  if (prev.last_result === result && prev.failing === nextFailing) return false;
  updateCi.run(result, nextFailing, now, row.id, row.head_sha);
  return true;
}

const selectChainCi = db.prepare(
  `SELECT ec.first_result AS first_result, ec.last_result AS last_result, ec.failing AS failing
     FROM evaluation_ci ec
     INNER JOIN integrations i ON i.id = ec.integration_id
    WHERE i.series_id = ?
    ORDER BY ec.first_at ASC, ec.last_at ASC`,
);
const selectSeries = db.prepare(`SELECT series_id FROM tasks WHERE id = ?`);
const selectIntegrationSeries = db.prepare(`SELECT series_id FROM integrations WHERE id = ?`);

function asCi(value: string): CiResult | null {
  return value === 'success' || value === 'failure' || value === 'pending' ? value : null;
}

/**
 * The CI figure of one chain, through `tasks.series_id` → `integrations.series_id`:
 * the first result of the first head, the last result of the last head, and
 * how many heads were red at some point. Null without a stored reading.
 */
export function ciOfChain(rootTaskId: string): ChainFacts['ci'] {
  const task = selectSeries.get(rootTaskId) as { series_id: string | null } | undefined;
  if (!task?.series_id) return null;
  const rows = selectChainCi.all(task.series_id) as { first_result: string; last_result: string; failing: number }[];
  if (rows.length === 0) return null;
  return {
    first: asCi(rows[0]!.first_result),
    last: asCi(rows[rows.length - 1]!.last_result),
    redRounds: rows.filter((r) => r.failing === 1).length,
  };
}

const selectSeriesRoots = db.prepare(
  `SELECT DISTINCT COALESCE(verification_root_id, id) AS root_id FROM tasks WHERE series_id = ?`,
);

/** Chain roots whose CI figure an integration feeds, for a re-score after a new reading. */
export function chainRootsOfIntegration(integrationId: string): string[] {
  const row = selectIntegrationSeries.get(integrationId) as { series_id: string | null } | undefined;
  if (!row?.series_id) return [];
  return (selectSeriesRoots.all(row.series_id) as { root_id: string }[]).map((r) => r.root_id);
}
