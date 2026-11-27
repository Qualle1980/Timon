/**
 * P12 S1 — persistent OAuth session store.
 *
 * Sealed records, CAS on `generation`, and a cross-process lease taken inside
 * `BEGIN IMMEDIATE`. The table is owned here (same pattern as egress/journal):
 * `CREATE TABLE IF NOT EXISTS`, additive only.
 *
 * Provider-neutral: no provider name appears in this module.
 */
import type Database from 'better-sqlite3';
import { db as daemonDb } from '../db.js';
import { openWithVault, sealWithVault } from '../secrets/store.js';
import type { SecretIdentity } from '../secrets/box.js';
import {
  canTransition,
  oauthSessionRecordSchema,
  type OAuthSessionRecord,
  type TransitionContext,
} from './types.js';

export type RecoverExpiredAction = 'needs_login' | 'kept_pending' | 'none';

export interface OAuthSessionStoreApi {
  read(store: string, key: string): { record: OAuthSessionRecord; generation: number } | null;
  /**
   * CAS write. `expectedGeneration === -1` inserts when absent. Returns false on
   * a generation mismatch, a failed transition, or a schema violation. Never a
   * blind UPDATE.
   */
  write(
    store: string,
    key: string,
    record: OAuthSessionRecord,
    expectedGeneration: number,
    context?: TransitionContext,
  ): boolean;
  acquireLease(store: string, key: string, holder: string, ttlMs: number, now?: number): boolean;
  releaseLease(store: string, key: string, holder: string): boolean;
  recoverExpired(store: string, key: string, now: number): RecoverExpiredAction;
}

type SessionRow = {
  store: string;
  key: string;
  generation: number;
  sealed_record: string;
  lease_holder: string | null;
  lease_expires_at: number | null;
  updated_at: number;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS oauth_sessions (
  store TEXT NOT NULL,
  key TEXT NOT NULL,
  generation INTEGER NOT NULL,
  sealed_record TEXT NOT NULL,
  lease_holder TEXT,
  lease_expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (store, key)
);
`;

function ensureSchema(database: Database.Database): void {
  database.exec(SCHEMA);
}

function openRecord(sealed: string, identity: SecretIdentity): OAuthSessionRecord {
  const plain = openWithVault(sealed, identity);
  const parsed = oauthSessionRecordSchema.safeParse(JSON.parse(plain) as unknown);
  if (!parsed.success) {
    throw new Error(`oauth session record failed schema: ${parsed.error.message}`);
  }
  return parsed.data;
}

function sealRecord(record: OAuthSessionRecord, identity: SecretIdentity): string {
  return sealWithVault(JSON.stringify(record), identity);
}

export function createOAuthSessionStore(
  database: Database.Database,
  identity: SecretIdentity,
): OAuthSessionStoreApi {
  ensureSchema(database);

  const selectRow = database.prepare(
    `SELECT store, key, generation, sealed_record, lease_holder, lease_expires_at, updated_at
     FROM oauth_sessions WHERE store = ? AND key = ?`,
  );
  const insertRow = database.prepare(
    `INSERT INTO oauth_sessions
      (store, key, generation, sealed_record, lease_holder, lease_expires_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, NULL, ?)`,
  );
  const updateRow = database.prepare(
    `UPDATE oauth_sessions
     SET generation = ?, sealed_record = ?, updated_at = ?
     WHERE store = ? AND key = ? AND generation = ?`,
  );
  const takeLease = database.prepare(
    `UPDATE oauth_sessions
     SET lease_holder = ?, lease_expires_at = ?, updated_at = ?
     WHERE store = ? AND key = ?`,
  );
  const clearLease = database.prepare(
    `UPDATE oauth_sessions
     SET lease_holder = NULL, lease_expires_at = NULL, updated_at = ?
     WHERE store = ? AND key = ? AND lease_holder = ?`,
  );
  const clearLeaseAny = database.prepare(
    `UPDATE oauth_sessions
     SET lease_holder = NULL, lease_expires_at = NULL, updated_at = ?
     WHERE store = ? AND key = ?`,
  );

  function read(store: string, key: string): { record: OAuthSessionRecord; generation: number } | null {
    const row = selectRow.get(store, key) as SessionRow | undefined;
    if (!row) return null;
    const record = openRecord(row.sealed_record, identity);
    if (record.generation !== row.generation) {
      throw new Error(
        `oauth session generation mismatch: sealed ${record.generation} vs column ${row.generation}`,
      );
    }
    return { record, generation: row.generation };
  }

  function write(
    store: string,
    key: string,
    record: OAuthSessionRecord,
    expectedGeneration: number,
    context: TransitionContext = {},
  ): boolean {
    if (!Number.isInteger(expectedGeneration) || expectedGeneration < -1) return false;

    const nextGeneration = expectedGeneration + 1;
    const toStore: OAuthSessionRecord = { ...record, generation: nextGeneration };
    const parsed = oauthSessionRecordSchema.safeParse(toStore);
    if (!parsed.success) return false;

    const run = database.transaction(() => {
      const existing = selectRow.get(store, key) as SessionRow | undefined;

      if (expectedGeneration === -1) {
        if (existing) return false;
        const sealed = sealRecord(parsed.data, identity);
        insertRow.run(store, key, nextGeneration, sealed, Date.now());
        return true;
      }

      if (!existing) return false;
      if (existing.generation !== expectedGeneration) return false;

      const current = openRecord(existing.sealed_record, identity);
      if (!canTransition(current.state, parsed.data.state, context)) return false;
      // A rollback may only restore the very set the exchange started from, never a new one.
      if (
        current.state === 'exchanging'
        && parsed.data.state === 'active'
        && JSON.stringify(current.active) !== JSON.stringify(parsed.data.active)
      ) {
        return false;
      }

      const sealed = sealRecord(parsed.data, identity);
      const result = updateRow.run(nextGeneration, sealed, Date.now(), store, key, expectedGeneration);
      return result.changes === 1;
    });

    return run.immediate();
  }

  function acquireLease(
    store: string,
    key: string,
    holder: string,
    ttlMs: number,
    now: number = Date.now(),
  ): boolean {
    if (!holder || ttlMs <= 0) return false;
    const run = database.transaction(() => {
      const row = selectRow.get(store, key) as SessionRow | undefined;
      if (!row) return false;
      const heldByOther =
        row.lease_holder != null
        && row.lease_holder !== holder
        && row.lease_expires_at != null
        && row.lease_expires_at > now;
      if (heldByOther) return false;
      takeLease.run(holder, now + ttlMs, now, store, key);
      return true;
    });
    return run.immediate();
  }

  function releaseLease(store: string, key: string, holder: string): boolean {
    const result = clearLease.run(Date.now(), store, key, holder);
    return result.changes === 1;
  }

  function recoverExpired(store: string, key: string, now: number): RecoverExpiredAction {
    const run = database.transaction(() => {
      const row = selectRow.get(store, key) as SessionRow | undefined;
      if (!row) return 'none' as const;

      const leaseLive =
        row.lease_holder != null
        && row.lease_expires_at != null
        && row.lease_expires_at > now;
      if (leaseLive) return 'none' as const;

      const record = openRecord(row.sealed_record, identity);

      if (record.state === 'exchanging') {
        // No pending by schema: the refresh never sealed a result → needs_login,
        // never a second exchange.
        const next: OAuthSessionRecord = {
          ...record,
          state: 'needs_login',
          active: null,
          pending: null,
          generation: row.generation + 1,
          lastErrorCode: record.lastErrorCode,
        };
        const parsed = oauthSessionRecordSchema.safeParse(next);
        if (!parsed.success) return 'none' as const;
        if (!canTransition(record.state, 'needs_login')) return 'none' as const;
        const sealed = sealRecord(parsed.data, identity);
        const updated = updateRow.run(parsed.data.generation, sealed, now, store, key, row.generation);
        if (updated.changes !== 1) return 'none' as const;
        clearLeaseAny.run(now, store, key);
        return 'needs_login' as const;
      }

      if (record.state === 'pending') {
        // Pending stays; S3 verifies it. Drop the expired lease only.
        clearLeaseAny.run(now, store, key);
        return 'kept_pending' as const;
      }

      if (row.lease_holder != null) clearLeaseAny.run(now, store, key);
      return 'none' as const;
    });
    return run.immediate();
  }

  return { read, write, acquireLease, releaseLease, recoverExpired };
}

// ---------------------------------------------------------------------------
// Daemon db (module functions)

const DAEMON_IDENTITY: SecretIdentity = { secretId: 'oauth_session', name: 'sealed_record' };

let daemonStore: OAuthSessionStoreApi | null = null;

function getDaemonStore(): OAuthSessionStoreApi {
  if (!daemonStore) daemonStore = createOAuthSessionStore(daemonDb, DAEMON_IDENTITY);
  return daemonStore;
}

/** Idempotent schema install on the shared daemon database. */
export function ensureOAuthSessionSchema(): void {
  ensureSchema(daemonDb);
}

export function read(store: string, key: string): { record: OAuthSessionRecord; generation: number } | null {
  return getDaemonStore().read(store, key);
}

export function write(
  store: string,
  key: string,
  record: OAuthSessionRecord,
  expectedGeneration: number,
  context?: TransitionContext,
): boolean {
  return getDaemonStore().write(store, key, record, expectedGeneration, context);
}

export function acquireLease(
  store: string,
  key: string,
  holder: string,
  ttlMs: number,
  now?: number,
): boolean {
  return getDaemonStore().acquireLease(store, key, holder, ttlMs, now);
}

export function releaseLease(store: string, key: string, holder: string): boolean {
  return getDaemonStore().releaseLease(store, key, holder);
}

export function recoverExpired(store: string, key: string, now: number): RecoverExpiredAction {
  return getDaemonStore().recoverExpired(store, key, now);
}
