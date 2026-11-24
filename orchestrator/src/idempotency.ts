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
 *
 * Effect start for a spawn: `dbApi.createMission` inside `spawnAgent` (agent.ts).
 * A throw after that row exists is never a clean release.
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

/**
 * Thrown when `completeIdempotent` cannot find this boot's reserved row.
 * The route must report it and must not start a second spawn.
 */
export class IdempotencyReservationLostError extends Error {
  readonly code = 'idempotency_reservation_lost' as const;
  constructor(
    readonly scope: string,
    readonly owner: string,
    readonly key: string,
  ) {
    super(
      `idempotency reservation lost for scope=${scope} owner=${owner} key=${key}; `
      + `the effect may already have run — resolve or inspect before retrying`,
    );
    this.name = 'IdempotencyReservationLostError';
  }
}

const AMBIGUOUS_MESSAGE =
  `This idempotency key is ambiguous after an interrupted attempt. `
  + `A person can resolve it with POST ${IDEMPOTENCY_RESOLVE_PATH} `
  + `(action "confirm" with the mission id, or "abandon" to free the key).`;

/**
 * SpawnBody field inventory for the shared effect fingerprint.
 *
 * IN  — changes what the spawned mission does or how it is labelled for the effect.
 * OUT — does not belong in the shared hash (key itself, correlation, or route-only).
 *
 * | field              | in/out | why |
 * |--------------------|--------|-----|
 * | agent / agent_name | IN     | which agent runs |
 * | mission / input    | IN     | the brief |
 * | resume_session_id  | IN     | absent (latest), null (fresh) and an id are three requests |
 * | model(_override)   | IN     | model choice |
 * | backend(_override) | IN     | backend choice |
 * | reasoning_effort   | IN     | model effort |
 * | extra_skills       | IN     | injected skills |
 * | extra_mcp_servers  | IN     | injected MCP servers |
 * | extra_allowed_tools| IN     | pre-allowed tools |
 * | title              | IN     | preset mission title |
 * | attachments        | IN     | content digest (not raw bytes) |
 * | pasted             | IN     | clipboard pastes are turn content |
 * | voiceContext       | IN     | spoken context is turn content |
 * | images             | IN     | content digest of inline images |
 * | source_channel     | IN     | source tagging changes spawn source |
 * | source_meta        | IN*    | other meta changes effect; parent_mission_id stripped (*) |
 * | idempotency_key    | OUT    | is the key, not the effect |
 * | trace_id           | OUT    | correlation only |
 * | parent_mission_id  | OUT    | route-specific lineage; shared hash omits it (TIM-0074) |
 * | partition          | OUT    | ownership is the table column, not the hash |
 */
export type SpawnFingerprintInput = {
  agent: string;
  mission: string;
  resume_session_id?: string | null;
  model?: string | null;
  backend?: string | null;
  reasoning_effort?: string | null;
  extra_skills?: readonly string[] | null;
  extra_mcp_servers?: readonly string[] | null;
  extra_allowed_tools?: readonly string[] | null;
  title?: string | null;
  attachments?: unknown;
  pasted?: unknown;
  voiceContext?: unknown;
  images?: unknown;
  source_channel?: string | null;
  source_meta?: unknown;
};

let bootId: string = randomUUID();

let schemaReady = false;

export function processBootId(): string {
  return bootId;
}

/** Test-only: simulate a new process on the same database. */
export function setProcessBootIdForTests(id: string): void {
  bootId = id;
}

/** Deep key-sorted JSON so nested object content participates in the hash. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Digest of attachment / image payloads: every field, with the data as a hash, never raw bytes. */
function payloadDigestList(value: unknown): unknown {
  if (value == null) return null;
  if (!Array.isArray(value)) return { digest: sha256Hex(canonicalJson(value)) };
  return value.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const rec = item as Record<string, unknown>;
    const data = typeof rec.data === 'string' ? sha256Hex(rec.data) : null;
    return { ...rec, data: undefined, data_sha256: data ?? sha256Hex(canonicalJson(rec.data ?? null)) };
  });
}

function sourceMetaForFingerprint(meta: unknown): unknown {
  if (meta == null) return null;
  if (typeof meta !== 'object' || Array.isArray(meta)) return meta;
  const copy: Record<string, unknown> = { ...(meta as Record<string, unknown>) };
  delete copy.parent_mission_id;
  return copy;
}

/**
 * Stable fingerprint of the request fields that define the effect.
 * Used by both POST /api/missions and POST /api/missions/delegate so a retry
 * that switches routes still replays the same mission. Omits parent_mission_id
 * and any ownership partition string.
 */
export function spawnRequestFingerprint(parts: SpawnFingerprintInput | Record<string, unknown>): string {
  const input = parts as SpawnFingerprintInput;
  const normalised = {
    agent: input.agent,
    mission: input.mission,
    // Absent resumes the latest session, null starts a fresh one: not the same request.
    resume: input.resume_session_id === undefined ? 'latest' : [input.resume_session_id],
    model: input.model ?? null,
    backend: input.backend ?? null,
    reasoning_effort: input.reasoning_effort ?? null,
    extra_skills: input.extra_skills ?? null,
    extra_mcp_servers: input.extra_mcp_servers ?? null,
    extra_allowed_tools: input.extra_allowed_tools ?? null,
    title: input.title ?? null,
    attachments: payloadDigestList(input.attachments),
    pasted: input.pasted ?? null,
    voiceContext: input.voiceContext ?? null,
    images: payloadDigestList(input.images),
    source_channel: input.source_channel ?? null,
    source_meta: sourceMetaForFingerprint(input.source_meta),
  };
  return sha256Hex(canonicalJson(normalised));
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

/**
 * Verify the idempotency table from db.ts is readable with the expected
 * columns. Does not CREATE — schema ownership stays in db.ts alone.
 */
export function ensureIdempotencySchema(): void {
  if (schemaReady) {
    try {
      db.prepare(`SELECT scope, owner, key, fingerprint, state, mission_id, created_at, updated_at, boot_id FROM idempotency LIMIT 0`).all();
      return;
    } catch {
      schemaReady = false;
    }
  }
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

export function missionRowExists(missionId: string | null | undefined): boolean {
  if (!missionId) return false;
  const row = db.prepare(`SELECT 1 AS ok FROM missions WHERE id = ?`).get(missionId) as { ok: number } | undefined;
  return Boolean(row);
}

/**
 * Reserve the key in a transaction before any effect. Same fingerprint + done
 * → replay. Live reserved → in progress. Dead reserved with an existing mission
 * row → done + replay (known outcome). Dead reserved without a mission → ambiguous.
 * Different fingerprint → conflict.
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
      const decide = (existing: IdempotencyRow): ReserveResult => {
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
        // Dead process from another boot.
        if (missionRowExists(existing.mission_id)) {
          const knownId = existing.mission_id as string;
          db.prepare(
            `UPDATE idempotency SET state = 'done', mission_id = ?, updated_at = ?, boot_id = ?
             WHERE scope = ? AND owner = ? AND key = ?`,
          ).run(knownId, now, bootId, scope, owner, key);
          return { kind: 'replay', missionId: knownId };
        }
        db.prepare(
          `UPDATE idempotency SET state = 'ambiguous', mission_id = NULL, updated_at = ?, boot_id = ?
           WHERE scope = ? AND owner = ? AND key = ?`,
        ).run(now, bootId, scope, owner, key);
        return ambiguousResult(null);
      };

      const existing = readRow(scope, owner, key);
      if (existing) return decide(existing);
      try {
        db.prepare(
          `INSERT INTO idempotency (scope, owner, key, fingerprint, state, mission_id, created_at, updated_at, boot_id)
           VALUES (?, ?, ?, ?, 'reserved', ?, ?, ?, ?)`,
        ).run(scope, owner, key, fingerprint, missionId, now, now, bootId);
        return { kind: 'acquired' };
      } catch (insertErr) {
        // Concurrent HTTP handlers can both miss the row and race the INSERT.
        // Re-read and decide; a real store failure still surfaces as unavailable.
        const raced = readRow(scope, owner, key);
        if (!raced) throw insertErr;
        return decide(raced);
      }
    })();
  } catch (err) {
    return { kind: 'unavailable', message: `idempotency store unavailable: ${(err as Error).message}` };
  }
}

/**
 * The reserved mission id identifies the attempt: a late answer of an earlier
 * attempt must not settle a key that was released and reserved again.
 */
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
     WHERE scope = ? AND owner = ? AND key = ? AND state = 'reserved' AND boot_id = ?
       AND (mission_id IS NULL OR mission_id = ?)`,
  ).run(input.missionId, now, bootId, input.scope, input.owner, input.key, bootId, input.missionId);
  if (result.changes === 0) {
    throw new IdempotencyReservationLostError(input.scope, input.owner, input.key);
  }
}

/**
 * Drop a reservation that certainly had no effect yet (same boot, still
 * reserved, and no mission row for the reserved id). Callers must check the
 * mission row before calling when spawnAgent may have created it.
 */
export function releaseIdempotent(input: { scope: string; owner: string; key: string; missionId: string }): void {
  try {
    ensureIdempotencySchema();
    db.prepare(
      `DELETE FROM idempotency WHERE scope = ? AND owner = ? AND key = ? AND state = 'reserved' AND boot_id = ?
       AND (mission_id IS NULL OR mission_id = ?)`,
    ).run(input.scope, input.owner, input.key, bootId, input.missionId);
  } catch {
    // Fail closed on the next reserve rather than throwing from a cleanup path.
  }
}

/**
 * Mark ambiguous only a reserved row of this boot. Never touches done (a
 * post-completion lineage failure must not corrupt a finished reservation).
 */
export function markIdempotentAmbiguous(input: {
  scope: string;
  owner: string;
  key: string;
  missionId: string;
}): void {
  ensureIdempotencySchema();
  db.prepare(
    `UPDATE idempotency SET state = 'ambiguous', updated_at = ?
     WHERE scope = ? AND owner = ? AND key = ? AND state = 'reserved' AND boot_id = ?
       AND (mission_id IS NULL OR mission_id = ?)`,
  ).run(Date.now(), input.scope, input.owner, input.key, bootId, input.missionId);
}

export function resolveIdempotent(input: ResolveInput): ResolveResult {
  try {
    ensureIdempotencySchema();
  } catch (err) {
    return { ok: false, reason: `idempotency store unavailable: ${(err as Error).message}` };
  }
  const row = readRow(input.scope, input.owner, input.key);
  if (!row) return { ok: false, reason: 'idempotency key not found' };
  if (row.state !== 'ambiguous') {
    if (row.state === 'done') return { ok: false, reason: 'idempotency key is already done' };
    return { ok: false, reason: 'idempotency key is still reserved' };
  }
  const now = Date.now();
  try {
    if (input.action === 'abandon') {
      db.prepare(`DELETE FROM idempotency WHERE scope = ? AND owner = ? AND key = ? AND state = 'ambiguous'`)
        .run(input.scope, input.owner, input.key);
      return { ok: true };
    }
    const missionId = input.missionId ?? row.mission_id;
    if (!missionId) return { ok: false, reason: 'confirm requires a mission_id' };
    const mission = db.prepare(
      `SELECT owner_user_id AS owner_user_id FROM missions WHERE id = ?`,
    ).get(missionId) as { owner_user_id: string | null } | undefined;
    if (!mission) return { ok: false, reason: 'mission not found' };
    if (ownerFromUserId(mission.owner_user_id) !== input.owner) {
      return { ok: false, reason: 'mission not found' };
    }
    db.prepare(
      `UPDATE idempotency SET state = 'done', mission_id = ?, updated_at = ?, boot_id = ?
       WHERE scope = ? AND owner = ? AND key = ? AND state = 'ambiguous'`,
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
