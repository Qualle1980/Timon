/**
 * Child-process helper for oauth-session store cross-process lease tests.
 * Not a test file (name ends in `.test-helper.ts`, outside `*.test.ts`).
 *
 * Env: TIMON_HOME, OAUTH_SESSION_DB, OAUTH_SESSION_STORE, OAUTH_SESSION_KEY,
 * OAUTH_SESSION_HOLDER, OAUTH_SESSION_COUNTER, OAUTH_SESSION_TTL_MS,
 * OAUTH_SESSION_HOLD_MS (how long to hold the lease after a mocked "exchange"),
 * OAUTH_SESSION_GO (optional start barrier: writes `<go>.ready-<holder>`, then
 * waits for the file `<go>` before it tries the lease).
 */
import Database from 'better-sqlite3';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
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

// Start barrier (optional): say "ready", then wait for the parent's "go", so two
// children race for the lease at the same moment instead of one finishing its
// whole hold before the other has even loaded (a slow tsx start on CI).
const goPath = process.env.OAUTH_SESSION_GO;
if (goPath) {
  writeFileSync(`${goPath}.ready-${holder}`, '');
  const deadline = Date.now() + 30_000;
  while (!existsSync(goPath)) {
    if (Date.now() > deadline) {
      console.error('no go signal within 30 s');
      process.exit(3);
    }
    await sleep(5);
  }
}

const won = sessions.acquireLease(storeName, key, holder, ttlMs);
if (won) {
  // Mocked token exchange: only the lease holder may count one.
  appendFileSync(counterPath, 'exchange\n', 'utf8');
  await sleep(holdMs);
  sessions.releaseLease(storeName, key, holder);
}

db.close();
process.exit(won ? 0 : 1);
