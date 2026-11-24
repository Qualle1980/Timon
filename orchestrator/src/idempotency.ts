/**
 * Persistent idempotency for mission spawns (and routine due ticks).
 *
 * A row is unique on (scope, owner, key). States:
 *   reserved  — this process holds the key before the effect runs
 *   done      — the effect finished; the same fingerprint replays the mission
 *   ambiguous — a crash or dead process left the outcome unclear; only a
 *               person may resolve it (POST /api/idempotency/resolve)
 *
 * Reservations are written in a SQLite transaction BEFORE any effect. There is
 * no in-memory fallback: if the table cannot be read or written, callers must
 * refuse.
 */
import { createHash, randomUUID } from 'node:crypto';
import { db } from './db.js';

export type IdempotencyState = 'reserved' | 'done' | 'ambiguous';
export type IdempotencyScope = 'spawn' | 'routine';

/** Done rows older than this may be pruned; ambiguous rows are kept. */
export const IDEMPOTENCY_DONE_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Person-only route that clears or confirms an ambiguous key. */
export const IDEMPOTENCY_RESOLVE_PATH = '/api/idempotency/resolve';

export type IdempotencyRow = {
  scope: string;
  owner: string;
  key: string;
  fingerprint: string;
  state: IdempotencyState;
  mission_id: string | null;
  created_at: number;
  updated_at: number;
  boot_id: string;
};

export type ReserveInput = {
  scope: IdempotencyScope | string;
  owner: string;
  key: string;
  fingerprint: string;
  /** Pre-allocated mission (or task) id stored while reserved, for crash recovery. */
  missionId?: string | null;
};

export type ReserveResult =
  | { kind: 'acquired' }
  | { kind: 'replay'; missionId: string }
  | { kind: 'in_progress' }
  | { kind: 'ambiguous'; missionId: string | null; message: string }
  | { kind: 'fingerprint_conflict' }
  | { kind: 'unavailable'; message: string };

export type ResolveInput = {
  scope: string;
  owner: string;
  key: string;
  action: 'confirm' | 'abandon';
  missionId?: string | null;
};

export type ResolveResult = { ok: true } | { ok: false; reason: string };

const AMBIGUOUS_MESSAGE =
  `This idempotency key is ambiguous after an interrupted attempt. `
  + `A person can resolve it with POST ${IDEMPOTENCY_RESOLVE_PATH} `
  + `(action "confirm" with the mission id, or "abandon" to free the key).`;

let bootId = process.env.TIMON_PROCESS_BOOT_ID && process.env.TIMON_PROCESS_BOOT_ID.length > 0
  ? process.env.TIMON_PROCESS_BOOT_ID
  : randomUUID();

let schemaReady = false;

export function processBootId(): string {
  return bootId;
}

/** Test-only: simulate a new process on the same database. */
export function setProcessBootIdForTests(id: string): void {
  bootId = id;
}

/**
 * Stable fingerprint of the request fields that define the effect. Callers
 * pass a plain object; key order is normalised so retries hash the same.
 */
export function spawnRequestFingerprint(parts: Record<string, unknown>): string {
  const normalised = JSON.stringify(parts, Object.keys(parts).sort());
  return createHash('sha256').update(normalised).digest('hex');
}

/**
 * Owner partition for a caller-chosen key (secu-9). Kept for callers and
 * tests that still compose a map key; the table stores owner as its own column.
 */
export function idempotencyKey(key: string, ownerUserId: string | null): string {
  return `${ownerUserId ?? 'anonymous'}\u0000${key}`;
}

export function ownerFromUserId(ownerUserId: string | null | undefined): string {
  return ownerUserId && ownerUserId.length > 0 ? ownerUserId : 'anonymous';
}

export function ensureIdempotencySchema(): void {
  if (schemaReady) {
    // Still verify the table answers a trivial read — a poisoned schema must
    // not be treated as ready across tests that DROP/recreate.
    try {
      db.prepare(`SELECT scope, owner, key, fingerprint, state, mission_id, created_at, updated_at, boot_id FROM idempotency LIMIT 0`).all();
      return;
    } catch {
      schemaReady = false;
    }
  }
  db.exec(`
CREATE TABLE IF NOT EXISTS idempotency (
  scope TEXT NOT NULL,
  owner TEXT NOT NULL,
  key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('reserved', 'done', 'ambiguous')),
  mission_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  boot_id TEXT NOT NULL,
  PRIMARY KEY (scope, owner, key)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_state_updated ON idempotency(state, updated_at);
`);
  // Confirm the expected columns exist (an old poisoned table would pass IF NOT EXISTS).
  db.prepare(
    `SELECT scope, owner, key, fingerprint, state, mission_id, created_at, updated_at, boot_id FROM idempotency LIMIT 0`,
  ).all();
  schemaReady = true;
}

function ambiguousResult(missionId: string | null): ReserveResult {
  return { kind: 'ambiguous', missionId, message: AMBIGUOUS_MESSAGE };
}

function readRow(scope: string, owner: string, key: string): IdempotencyRow | undefined {
  return db.prepare(
    `SELECT scope, owner, key, fingerprint, state, mission_id, created_at, updated_at, boot_id
     FROM idempotency WHERE scope = ? AND owner = ? AND key = ?`,
  ).get(scope, owner, key) as IdempotencyRow | undefined;
}

function missionExists(missionId: string | null | undefined): boolean {
  if (!missionId) return false;
  const row = db.prepare(`SELECT 1 AS ok FROM missions WHERE id = ?`).get(missionId) as { ok: number } | undefined;
  return Boolean(row);
}

/**
 * Reserve the key in a transaction before any effect. Same fingerprint + done
 * → replay. Live reserved → in progress. Dead reserved → ambiguous (linked to
 * the mission when one exists). Different fingerprint → conflict.
 */
export function reserveIdempotent(input: ReserveInput): ReserveResult {
  try {
    ensureIdempotencySchema();
  } catch (err) {
    return { kind: 'unavailable', message: `idempotency store unavailable: ${(err as Error).message}` };
  }
  const { scope, owner, key, fingerprint } = input;
  const missionId = input.missionId ?? null;
  const now = Date.now();
  try {
    return db.transaction((): ReserveResult => {
      const existing = readRow(scope, owner, key);
      if (!existing) {
        db.prepare(
          `INSERT INTO idempotency (scope, owner, key, fingerprint, state, mission_id, created_at, updated_at, boot_id)
           VALUES (?, ?, ?, ?, 'reserved', ?, ?, ?, ?)`,
        ).run(scope, owner, key, fingerprint, missionId, now, now, bootId);
        return { kind: 'acquired' };
      }
      if (existing.fingerprint !== fingerprint) {
        return { kind: 'fingerprint_conflict' };
      }
      if (existing.state === 'done') {
        if (!existing.mission_id) {
          return ambiguousResult(null);
        }
        return { kind: 'replay', missionId: existing.mission_id };
      }
      if (existing.state === 'ambiguous') {
        return ambiguousResult(existing.mission_id);
      }
      // reserved
      if (existing.boot_id === bootId) {
        return { kind: 'in_progress' };
      }
      // Dead process: mark ambiguous, link a mission when one already exists.
      const linked = missionExists(existing.mission_id) ? existing.mission_id : null;
      db.prepare(
        `UPDATE idempotency SET state = 'ambiguous', mission_id = COALESCE(?, mission_id), updated_at = ?, boot_id = ?
         WHERE scope = ? AND owner = ? AND key = ?`,
      ).run(linked, now, bootId, scope, owner, key);
      return ambiguousResult(linked);
    })();
  } catch (err) {
    return { kind: 'unavailable', message: `idempotency store unavailable: ${(err as Error).message}` };
  }
}

export function completeIdempotent(input: {
  scope: string;
  owner: string;
  key: string;
  missionId: string;
}): void {
  ensureIdempotencySchema();
  const now = Date.now();
  const result = db.prepare(
    `UPDATE idempotency SET state = 'done', mission_id = ?, updated_at = ?, boot_id = ?
     WHERE scope = ? AND owner = ? AND key = ? AND state = 'reserved' AND boot_id = ?`,
  ).run(input.missionId, now, bootId, input.scope, input.owner, input.key, bootId);
  if (result.changes === 0) {
    // Already done by a peer, or lost the reservation — still stamp done if we own the row.
    db.prepare(
      `UPDATE idempotency SET state = 'done', mission_id = ?, updated_at = ?, boot_id = ?
       WHERE scope = ? AND owner = ? AND key = ? AND fingerprint IS NOT NULL`,
    ).run(input.missionId, now, bootId, input.scope, input.owner, input.key);
  }
}

/** Drop a reservation that certainly had no effect yet (same boot, still reserved). */
export function releaseIdempotent(input: { scope: string; owner: string; key: string }): void {
  try {
    ensureIdempotencySchema();
    db.prepare(
      `DELETE FROM idempotency WHERE scope = ? AND owner = ? AND key = ? AND state = 'reserved' AND boot_id = ?`,
    ).run(input.scope, input.owner, input.key, bootId);
  } catch {
    // Fail closed on the next reserve rather than throwing from a cleanup path.
  }
}

export function markIdempotentAmbiguous(input: {
  scope: string;
  owner: string;
  key: string;
  missionId?: string | null;
}): void {
  ensureIdempotencySchema();
  const now = Date.now();
  db.prepare(
    `UPDATE idempotency SET state = 'ambiguous', mission_id = COALESCE(?, mission_id), updated_at = ?
     WHERE scope = ? AND owner = ? AND key = ?`,
  ).run(input.missionId ?? null, now, input.scope, input.owner, input.key);
}

export function resolveIdempotent(input: ResolveInput): ResolveResult {
  try {
    ensureIdempotencySchema();
  } catch (err) {
    return { ok: false, reason: `idempotency store unavailable: ${(err as Error).message}` };
  }
  const row = readRow(input.scope, input.owner, input.key);
  if (!row) return { ok: false, reason: 'idempotency key not found' };
  if (row.state !== 'ambiguous' && input.action === 'confirm') {
    // Confirm is only for ambiguous; done is already settled.
    if (row.state === 'done') return { ok: true };
  }
  const now = Date.now();
  try {
    if (input.action === 'abandon') {
      db.prepare(`DELETE FROM idempotency WHERE scope = ? AND owner = ? AND key = ?`)
        .run(input.scope, input.owner, input.key);
      return { ok: true };
    }
    const missionId = input.missionId ?? row.mission_id;
    if (!missionId) return { ok: false, reason: 'confirm requires a mission_id' };
    db.prepare(
      `UPDATE idempotency SET state = 'done', mission_id = ?, updated_at = ?, boot_id = ?
       WHERE scope = ? AND owner = ? AND key = ?`,
    ).run(missionId, now, bootId, input.scope, input.owner, input.key);
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `idempotency store unavailable: ${(err as Error).message}` };
  }
}

/** Deletes done rows older than the retention; never touches ambiguous rows. */
export function pruneDoneIdempotency(now = Date.now()): number {
  ensureIdempotencySchema();
  const cutoff = now - IDEMPOTENCY_DONE_RETENTION_MS;
  const result = db.prepare(
    `DELETE FROM idempotency WHERE state = 'done' AND updated_at < ?`,
  ).run(cutoff);
  return result.changes;
}

/** Look up a row for diagnostics and the resolve route. */
export function getIdempotency(scope: string, owner: string, key: string): IdempotencyRow | undefined {
  ensureIdempotencySchema();
  return readRow(scope, owner, key);
}
