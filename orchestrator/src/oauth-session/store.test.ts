/**
 * P12 S1 — oauth-session store: sealed record, CAS generation, cross-process lease.
 *
 * Each test names the wrong variant it catches. Provider-neutral: no provider name.
 */
import './../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { resolveMasterKey } from '../secrets/key.js';
import type { SecretIdentity } from '../secrets/box.js';
import {
  createOAuthSessionStore,
  type OAuthSessionStoreApi,
} from './store.js';
import type { OAuthSessionRecord, OAuthTokenSet } from './types.js';

resolveMasterKey({ keyring: null });

const HERE = dirname(fileURLToPath(import.meta.url));
const CHILD = join(HERE, 'store-child.test-helper.ts');
const IDENTITY: SecretIdentity = { secretId: 'oauth_session_test', name: 'record' };

const TOKENS: OAuthTokenSet = {
  access: 'test-access-token-PLAIN-MUST-NOT-APPEAR',
  refresh: 'test-refresh-token-PLAIN-MUST-NOT-APPEAR',
  idToken: 'test-id-token',
  expiresAt: 1_800_000_000_000,
  earliestRefreshAtRaw: null,
  scope: 'openid offline_access',
};

function activeRecord(over: Partial<OAuthSessionRecord> = {}): OAuthSessionRecord {
  return {
    clientId: 'client-test',
    hostId: 'host-test',
    sub: 'subject-test',
    active: TOKENS,
    pending: null,
    state: 'active',
    generation: 0,
    lastErrorCode: null,
    ...over,
  };
}

function openStore(): { db: Database.Database; sessions: OAuthSessionStoreApi; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'timon-oauth-session-'));
  const dbPath = join(dir, 'sessions.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  const sessions = createOAuthSessionStore(db, IDENTITY);
  return { db, sessions, dbPath };
}

test('two real child processes: exactly one mocked exchange under the lease (wrong variant: in-process lock like oauth-store serializeRefresh)', async () => {
  const { db, sessions, dbPath } = openStore();
  const store = 'race-store';
  const key = 'race-key';
  assert.equal(sessions.write(store, key, activeRecord(), -1), true);

  const counterPath = join(dirname(dbPath), 'exchange-counter.txt');
  writeFileSync(counterPath, '');

  const envBase = {
    ...process.env,
    TIMON_HOME: process.env.TIMON_HOME!,
    OAUTH_SESSION_DB: dbPath,
    OAUTH_SESSION_STORE: store,
    OAUTH_SESSION_KEY: key,
    OAUTH_SESSION_COUNTER: counterPath,
    OAUTH_SESSION_TTL_MS: '5000',
    OAUTH_SESSION_HOLD_MS: '300',
    // The runner sets `child-v8`: a child inheriting it acts as a test-runner child and
    // never exits under `npm test` (same override as idempotency.test.ts).
    NODE_TEST_CONTEXT: '1',
  };

  function startChild(holder: string) {
    // inherit stderr so the secrets keyring notice cannot fill a pipe and stall the child
    return spawn(process.execPath, ['--import', 'tsx', CHILD], {
      env: { ...envBase, OAUTH_SESSION_HOLDER: holder },
      stdio: ['ignore', 'ignore', 'inherit'],
      cwd: join(HERE, '..', '..'),
    });
  }

  // Release the parent connection before the children race on the same file.
  db.close();

  // Both children wait at a barrier until both have loaded: started one after the
  // other, a slow start let a finish its 300 ms hold before b tried, and b then
  // won the free lease too (CI #103, exits [0, 0]).
  const goPath = join(dirname(dbPath), 'race-go');
  envBase.OAUTH_SESSION_GO = goPath;
  const a = startChild('holder-a');
  const b = startChild('holder-b');
  // Subscribe to both exits before awaiting either: under load b may exit first,
  // and a listener attached after its 'exit' would wait forever.
  const exited = Promise.all([once(a, 'exit'), once(b, 'exit')]) as Promise<[[number | null], [number | null]]>;
  const deadline = Date.now() + 30_000;
  while (!(existsSync(`${goPath}.ready-holder-a`) && existsSync(`${goPath}.ready-holder-b`))) {
    assert.ok(Date.now() < deadline, 'children did not reach the start barrier within 30 s');
    await new Promise((r) => setTimeout(r, 10));
  }
  writeFileSync(goPath, '');
  const [[codeA], [codeB]] = await exited;
  const exits = [codeA, codeB].sort();
  // One winner (0), one loser (1).
  assert.deepEqual(exits, [0, 1], `exit codes a=${codeA} b=${codeB}`);

  const lines = readFileSync(counterPath, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1, `expected exactly one exchange, got ${lines.length}`);
});

test('holder killed while exchanging: expired lease recovers to needs_login, no second exchange (wrong variant: retry the exchange after crash)', () => {
  const { db, sessions } = openStore();
  const store = 'crash-store';
  const key = 'crash-key';
  assert.equal(sessions.write(store, key, activeRecord(), -1), true);
  const first = sessions.read(store, key)!;
  assert.equal(
    sessions.write(store, key, { ...first.record, state: 'exchanging', pending: null }, first.generation),
    true,
  );
  assert.equal(sessions.acquireLease(store, key, 'dead-holder', 50), true);

  // Lease already expired — recovery must not start another exchange.
  const now = Date.now() + 200;
  const action = sessions.recoverExpired(store, key, now);
  assert.equal(action, 'needs_login');

  const after = sessions.read(store, key)!;
  assert.equal(after.record.state, 'needs_login');
  assert.equal(after.record.active, null);
  assert.equal(after.record.pending, null);
  assert.equal(after.record.clientId, 'client-test');
  assert.equal(after.record.hostId, 'host-test');
  db.close();
});

test('write with a stale generation returns false and leaves the row unchanged (wrong variant: blind UPDATE)', () => {
  const { db, sessions } = openStore();
  const store = 'cas-store';
  const key = 'cas-key';
  assert.equal(sessions.write(store, key, activeRecord(), -1), true);
  const first = sessions.read(store, key)!;
  assert.equal(first.generation, 0);
  assert.equal(
    sessions.write(store, key, { ...first.record, state: 'exchanging', pending: null }, first.generation),
    true,
  );
  const before = sessions.read(store, key)!;
  assert.equal(before.generation, 1);
  assert.equal(before.record.state, 'exchanging');

  assert.equal(
    sessions.write(store, key, { ...before.record, state: 'needs_login', active: null, pending: null }, -1),
    false,
    'insert when a row exists must fail',
  );

  assert.equal(
    sessions.write(store, key, { ...before.record, state: 'needs_login', active: null, pending: null }, 0),
    false,
    'stale generation must fail',
  );

  const after = sessions.read(store, key)!;
  assert.equal(after.generation, before.generation);
  assert.equal(after.record.state, 'exchanging');
  assert.equal(after.record.active?.access, TOKENS.access);
  db.close();
});

test('write of a record without a refresh token is rejected by the schema (wrong variant: access-only set stored)', () => {
  const { db, sessions } = openStore();
  const store = 'schema-store';
  const key = 'schema-key';
  const bad = activeRecord({
    active: { ...TOKENS, refresh: '' },
  });
  assert.equal(sessions.write(store, key, bad, -1), false);
  assert.equal(sessions.read(store, key), null);
  db.close();
});

test('exchanging -> active without pending is rejected (wrong variant: refresh result used before it is sealed)', () => {
  const { db, sessions } = openStore();
  const store = 'trans-store';
  const key = 'trans-key';
  assert.equal(sessions.write(store, key, activeRecord(), -1), true);
  const cur = sessions.read(store, key)!;
  assert.equal(
    sessions.write(store, key, { ...cur.record, state: 'exchanging', pending: null }, cur.generation),
    true,
  );
  const mid = sessions.read(store, key)!;
  assert.equal(
    sessions.write(
      store,
      key,
      { ...mid.record, state: 'active', pending: null, active: TOKENS },
      mid.generation,
    ),
    false,
  );
  assert.equal(sessions.read(store, key)!.record.state, 'exchanging');
  // Even flagged as rollback, a set other than the pre-exchange one is refused.
  const other = { ...mid.record.active!, access: 'access-other' };
  assert.equal(
    sessions.write(
      store,
      key,
      { ...mid.record, state: 'active', pending: null, active: other },
      mid.generation,
      { rollback: true },
    ),
    false,
  );
  assert.equal(
    sessions.write(store, key, { ...mid.record, state: 'active', pending: null }, mid.generation, { rollback: true }),
    true,
  );
  db.close();
});

test('sealed_record on disk does not contain the access token in plain text (wrong variant: JSON column)', () => {
  const { db, sessions, dbPath } = openStore();
  const store = 'seal-store';
  const key = 'seal-key';
  assert.equal(sessions.write(store, key, activeRecord(), -1), true);

  const row = db.prepare('SELECT sealed_record FROM oauth_sessions WHERE store = ? AND key = ?').get(store, key) as {
    sealed_record: string;
  };
  assert.ok(row.sealed_record.startsWith('enc:1:'), 'vault envelope');
  assert.equal(row.sealed_record.includes(TOKENS.access), false);
  assert.equal(row.sealed_record.includes(TOKENS.refresh), false);

  // Raw file must not contain the plaintext either.
  const file = readFileSync(dbPath);
  assert.equal(file.includes(Buffer.from(TOKENS.access, 'utf8')), false);
  assert.equal(existsSync(dbPath), true);

  const opened = sessions.read(store, key)!;
  assert.equal(opened.record.active?.access, TOKENS.access);
  db.close();
});
