/**
 * Child-process helper for oauth-session store cross-process lease tests.
 * Not a test file (name ends in `.test-helper.ts`, outside `*.test.ts`).
 *
 * Env: TIMON_HOME, OAUTH_SESSION_DB, OAUTH_SESSION_STORE, OAUTH_SESSION_KEY,
 * OAUTH_SESSION_HOLDER, OAUTH_SESSION_COUNTER, OAUTH_SESSION_TTL_MS,
 * OAUTH_SESSION_HOLD_MS (how long to hold the lease after a mocked "exchange").
 */
import Database from 'better-sqlite3';
import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { createOAuthSessionStore } from './store.js';
import { resolveMasterKey } from '../secrets/key.js';
import type { SecretIdentity } from '../secrets/box.js';

resolveMasterKey({ keyring: null });

const dbPath = process.env.OAUTH_SESSION_DB;
const storeName = process.env.OAUTH_SESSION_STORE ?? 's';
const key = process.env.OAUTH_SESSION_KEY ?? 'k';
const holder = process.env.OAUTH_SESSION_HOLDER ?? `pid-${process.pid}`;
const counterPath = process.env.OAUTH_SESSION_COUNTER;
const ttlMs = Number(process.env.OAUTH_SESSION_TTL_MS ?? '5000');
const holdMs = Number(process.env.OAUTH_SESSION_HOLD_MS ?? '200');

if (!dbPath || !counterPath) {
  console.error('missing OAUTH_SESSION_DB or OAUTH_SESSION_COUNTER');
  process.exit(2);
}

const identity: SecretIdentity = { secretId: 'oauth_session_test', name: 'record' };
const db = new Database(dbPath);
db.pragma('busy_timeout = 5000');
const sessions = createOAuthSessionStore(db, identity);

const won = sessions.acquireLease(storeName, key, holder, ttlMs);
if (won) {
  // Mocked token exchange: only the lease holder may count one.
  appendFileSync(counterPath, 'exchange\n', 'utf8');
  await sleep(holdMs);
  sessions.releaseLease(storeName, key, holder);
}

db.close();
process.exit(won ? 0 : 1);
