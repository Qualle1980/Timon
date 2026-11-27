/**
 * P11 host tool journal (slice S3): durable life of one call.
 *
 * Owns `host_tool_calls` (additive, created here — same pattern as
 * egress/journal.ts). Compare-and-set transitions; the only way into
 * `running` is `redeem` inside BEGIN IMMEDIATE with a one-time consumed_at.
 */
import type Database from 'better-sqlite3';
import { db } from '../db.js';
import {
  canTransition,
  isTerminalState,
  JOURNAL_STATES,
  type JournalState,
  type ToolClass,
  type ToolErrorCode,
} from './types.js';

export const RESULT_SUMMARY_MAX = 2000;

export interface HostToolCallRow {
  mission_id: string;
  call_id: string;
  digest: string;
  tool: string;
  version: number;
  class: string;
  rule: string;
  state: JournalState;
  approval_digest: string | null;
  approved_by: string | null;
  consumed_at: number | null;
  created_at: number;
  updated_at: number;
  result_digest: string | null;
  result_summary: string | null;
  /** The redacted output of a succeeded call, canonical JSON: what a retry with the same callId gets back. */
  result_output: string | null;
  error_code: string | null;
}

export interface RecordMeta {
  tool: string;
  version: number;
  class: ToolClass;
  rule: string;
}

export type RecordResult =
  | { ok: true; row: HostToolCallRow }
  | { ok: false; code: 'call_id_conflict'; row: HostToolCallRow };

export type RedeemResult =
  | { ok: true }
  | { ok: false; code: 'already_consumed' | 'digest_changed' | 'not_redeemable' };

export interface TransitionFields {
  approval_digest?: string | null;
  approved_by?: string | null;
  result_digest?: string | null;
  result_summary?: string | null;
  error_code?: string | null;
}

export interface HostToolJournal {
  ensureSchema(): void;
  record(missionId: string, callId: string, digest: string, meta: RecordMeta): RecordResult;
  transition(
    missionId: string,
    callId: string,
    from: JournalState,
    to: JournalState,
    fields?: TransitionFields,
  ): boolean;
  redeem(missionId: string, callId: string, approvalDigest: string): RedeemResult;
  finish(
    missionId: string,
    callId: string,
    state: JournalState,
    resultDigest: string | null,
    summary: string | null,
    errorCode?: ToolErrorCode | string | null,
    output?: string | null,
  ): boolean;
  sweepRunning(): number;
  get(missionId: string, callId: string): HostToolCallRow | undefined;
  listForMission(missionId: string, ownerUserId?: string | null): HostToolCallRow[];
}

type SqliteDb = Database.Database;

const SELECT_ROW = `SELECT mission_id, call_id, digest, tool, version, class, rule, state,
  approval_digest, approved_by, consumed_at, created_at, updated_at,
  result_digest, result_summary, result_output, error_code
  FROM host_tool_calls WHERE mission_id = ? AND call_id = ?`;

function clipSummary(summary: string | null | undefined): string | null {
  if (summary == null) return null;
  return summary.length <= RESULT_SUMMARY_MAX ? summary : summary.slice(0, RESULT_SUMMARY_MAX);
}

function allowedFromStates(to: JournalState): JournalState[] {
  return JOURNAL_STATES.filter((from) => canTransition(from, to));
}

export function createHostToolJournal(database: SqliteDb): HostToolJournal {
  let schemaReady = false;

  const ensureSchema = (): void => {
    if (schemaReady) return;
    database.exec(`
CREATE TABLE IF NOT EXISTS host_tool_calls (
  mission_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  tool TEXT NOT NULL,
  version INTEGER NOT NULL,
  class TEXT NOT NULL,
  rule TEXT NOT NULL,
  state TEXT NOT NULL,
  approval_digest TEXT,
  approved_by TEXT,
  consumed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  result_digest TEXT,
  result_summary TEXT,
  result_output TEXT,
  error_code TEXT,
  PRIMARY KEY (mission_id, call_id)
);
CREATE INDEX IF NOT EXISTS idx_host_tool_calls_mission ON host_tool_calls(mission_id);
CREATE INDEX IF NOT EXISTS idx_host_tool_calls_state ON host_tool_calls(state);
`);
    // A table made before result_output existed gets the column (additive).
    const columns = database.prepare(`PRAGMA table_info(host_tool_calls)`).all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === 'result_output')) database.exec(`ALTER TABLE host_tool_calls ADD COLUMN result_output TEXT`);
    schemaReady = true;
  };

  const get = (missionId: string, callId: string): HostToolCallRow | undefined => {
    ensureSchema();
    return database.prepare(SELECT_ROW).get(missionId, callId) as HostToolCallRow | undefined;
  };

  const record = (missionId: string, callId: string, digest: string, meta: RecordMeta): RecordResult => {
    ensureSchema();
    const now = Date.now();
    // Insert-or-keep in one statement: a second connection racing on the same
    // (mission, call) cannot turn into a constraint error; the stored row wins.
    database.prepare(`
INSERT INTO host_tool_calls (
  mission_id, call_id, digest, tool, version, class, rule, state,
  approval_digest, approved_by, consumed_at, created_at, updated_at,
  result_digest, result_summary, error_code
) VALUES (?, ?, ?, ?, ?, ?, ?, 'received', NULL, NULL, NULL, ?, ?, NULL, NULL, NULL)
ON CONFLICT (mission_id, call_id) DO NOTHING
`).run(missionId, callId, digest, meta.tool, meta.version, meta.class, meta.rule, now, now);
    const row = get(missionId, callId)!;
    if (row.digest === digest) return { ok: true, row };
    return { ok: false, code: 'call_id_conflict', row };
  };

  const transition = (
    missionId: string,
    callId: string,
    from: JournalState,
    to: JournalState,
    fields?: TransitionFields,
  ): boolean => {
    ensureSchema();
    if (!canTransition(from, to)) return false;
    // running is entered only through redeem (CAS + consumed_at).
    if (to === 'running') return false;
    const now = Date.now();
    const result = database.prepare(`
UPDATE host_tool_calls SET
  state = ?,
  updated_at = ?,
  approval_digest = COALESCE(?, approval_digest),
  approved_by = COALESCE(?, approved_by),
  result_digest = COALESCE(?, result_digest),
  result_summary = COALESCE(?, result_summary),
  error_code = COALESCE(?, error_code)
WHERE mission_id = ? AND call_id = ? AND state = ?
`).run(
      to,
      now,
      fields?.approval_digest ?? null,
      fields?.approved_by ?? null,
      fields?.result_digest ?? null,
      fields?.result_summary != null ? clipSummary(fields.result_summary) : null,
      fields?.error_code ?? null,
      missionId,
      callId,
      from,
    );
    return result.changes === 1;
  };

  const redeem = (missionId: string, callId: string, approvalDigest: string): RedeemResult => {
    ensureSchema();
    const now = Date.now();
    database.exec('BEGIN IMMEDIATE');
    try {
      const row = database.prepare(SELECT_ROW).get(missionId, callId) as HostToolCallRow | undefined;
      if (!row) {
        database.exec('ROLLBACK');
        return { ok: false, code: 'not_redeemable' };
      }
      if (row.consumed_at != null || row.state === 'running' || isTerminalState(row.state)) {
        database.exec('ROLLBACK');
        return { ok: false, code: 'already_consumed' };
      }
      // The approval must be for exactly this envelope: stored approval digest,
      // presented digest and the recorded envelope digest all agree.
      if (row.approval_digest !== approvalDigest || approvalDigest !== row.digest) {
        database.exec('ROLLBACK');
        return { ok: false, code: 'digest_changed' };
      }
      if (row.state !== 'approved') {
        database.exec('ROLLBACK');
        return { ok: false, code: 'not_redeemable' };
      }
      const updated = database.prepare(`
UPDATE host_tool_calls
SET state = 'running', consumed_at = ?, updated_at = ?
WHERE mission_id = ? AND call_id = ?
  AND state = 'approved'
  AND consumed_at IS NULL
  AND approval_digest = ?
  AND approval_digest = digest
`).run(now, now, missionId, callId, approvalDigest);
      if (updated.changes !== 1) {
        database.exec('ROLLBACK');
        return { ok: false, code: 'already_consumed' };
      }
      database.exec('COMMIT');
      return { ok: true };
    } catch (error) {
      try { database.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  };

  const finish = (
    missionId: string,
    callId: string,
    state: JournalState,
    resultDigest: string | null,
    summary: string | null,
    errorCode?: ToolErrorCode | string | null,
    output?: string | null,
  ): boolean => {
    ensureSchema();
    if (!isTerminalState(state)) return false;
    const froms = allowedFromStates(state);
    if (froms.length === 0) return false;
    const now = Date.now();
    const placeholders = froms.map(() => '?').join(', ');
    const result = database.prepare(`
UPDATE host_tool_calls SET
  state = ?,
  updated_at = ?,
  result_digest = ?,
  result_summary = ?,
  result_output = ?,
  error_code = COALESCE(?, error_code)
WHERE mission_id = ? AND call_id = ? AND state IN (${placeholders})
`).run(
      state,
      now,
      resultDigest,
      clipSummary(summary),
      output ?? null,
      errorCode ?? null,
      missionId,
      callId,
      ...froms,
    );
    return result.changes === 1;
  };

  const sweepRunning = (): number => {
    ensureSchema();
    const now = Date.now();
    const result = database.prepare(`
UPDATE host_tool_calls
SET state = 'unknown', updated_at = ?, error_code = 'outcome_unknown'
WHERE state = 'running'
`).run(now);
    return result.changes;
  };

  const listForMission = (missionId: string, _ownerUserId?: string | null): HostToolCallRow[] => {
    ensureSchema();
    // A mission sees only its own rows (PK / WHERE mission_id). ownerUserId is
    // reserved for callers; isolation is by mission_id.
    return database.prepare(`
SELECT mission_id, call_id, digest, tool, version, class, rule, state,
  approval_digest, approved_by, consumed_at, created_at, updated_at,
  result_digest, result_summary, result_output, error_code
FROM host_tool_calls
WHERE mission_id = ?
ORDER BY created_at ASC, call_id ASC
`).all(missionId) as HostToolCallRow[];
  };

  return {
    ensureSchema,
    record,
    transition,
    redeem,
    finish,
    sweepRunning,
    get,
    listForMission,
  };
}

const production = createHostToolJournal(db);

export const ensureHostToolSchema = (): void => production.ensureSchema();
export const record = production.record.bind(production);
export const transition = production.transition.bind(production);
export const redeem = production.redeem.bind(production);
export const finish = production.finish.bind(production);
export const sweepRunning = production.sweepRunning.bind(production);
export const get = production.get.bind(production);
export const listForMission = production.listForMission.bind(production);
