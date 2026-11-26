/**
 * Supervision evidence intake (GA-1 observe).
 *
 * One indexed write per call. Missing/empty owner → unassigned counter only.
 * Same (kind, logical_key) → one row (INSERT OR IGNORE). Never throws to the
 * caller: a dispatcher hook must not change its result because supervision failed.
 * TIMON_SUPERVISION=off → no writes (mode read once, then cached).
 */
import { db } from '../db.js';

export type EvidenceKind = 'outcome' | 'wake' | 'refusal' | 'exposure' | 'usage';

export type RecordEvidenceInput = {
  kind: EvidenceKind;
  logicalKey: string;
  ownerUserId: string | null | undefined;
  eventAt: number;
  data?: Record<string, unknown> | string;
};

const insertInbox = db.prepare(
  `INSERT OR IGNORE INTO supervision_inbox
     (kind, logical_key, owner_user_id, event_at, arrived_at, data)
   VALUES (?, ?, ?, ?, ?, ?)`,
);

const bumpUnassigned = db.prepare(
  `INSERT INTO supervision_unassigned (kind, day, count) VALUES (?, ?, 1)
   ON CONFLICT(kind, day) DO UPDATE SET count = count + 1`,
);

let evidenceErrors = 0;
let evidenceErrorLogged = false;
/** null = not yet read; false = off / unknown; true = observe. */
let writesEnabled: boolean | null = null;

/** Test helper: drop the cached TIMON_SUPERVISION read. */
export function resetEvidenceModeCache(): void {
  writesEnabled = null;
}

function supervisionWritesEnabled(): boolean {
  if (writesEnabled === null) {
    const v = (process.env.TIMON_SUPERVISION ?? 'observe').trim().toLowerCase();
    writesEnabled = v === 'observe';
  }
  return writesEnabled;
}

/** Test/observability: how many recordEvidence calls failed since process start. */
export function evidenceErrorCount(): number {
  return evidenceErrors;
}

function dayNumber(ms: number): number {
  return Math.floor(ms / 86_400_000);
}

function encodeData(data: RecordEvidenceInput['data']): string {
  if (data === undefined) return '{}';
  if (typeof data === 'string') return data;
  return JSON.stringify(data);
}

/**
 * Records one evidence row (or bumps the unassigned counter). Swallow every
 * error after counting it; log the first failure only. Returns false when the
 * write failed so `observe` / hooks can record a continuity gap; never throws.
 */
export function recordEvidence(input: RecordEvidenceInput, now: number = Date.now()): boolean {
  try {
    if (!supervisionWritesEnabled()) return true;
    const owner = input.ownerUserId?.trim() ?? '';
    const arrivedAt = now;
    if (!owner) {
      bumpUnassigned.run(input.kind, dayNumber(arrivedAt));
      return true;
    }
    insertInbox.run(
      input.kind,
      input.logicalKey,
      owner,
      input.eventAt,
      arrivedAt,
      encodeData(input.data),
    );
    return true;
  } catch (err) {
    evidenceErrors += 1;
    if (!evidenceErrorLogged) {
      evidenceErrorLogged = true;
      // The thrown value can be anything (null, an object whose toString throws).
      let reason = 'unprintable error';
      try {
        reason = err instanceof Error ? err.message : String(err);
      } catch { /* keep the fallback */ }
      try {
        console.warn(`[supervision] recordEvidence failed: ${reason}`);
      } catch { /* logging must not reach the caller either */ }
    }
    return false;
  }
}
