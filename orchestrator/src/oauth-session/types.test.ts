/**
 * OAuth session contract (P12 S0): states, transitions, sealed record, terminal refresh codes.
 *
 * Provider-neutral: no test value here names a provider. Each test names the wrong
 * variant it catches.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OAUTH_SESSION_STATES,
  OAUTH_SESSION_TRANSITIONS,
  TERMINAL_REFRESH_ERROR_CODES,
  canTransition,
  mayDeleteTokens,
  oauthSessionRecordSchema,
  oauthTokenSetSchema,
  type OAuthSessionRecord,
} from './types.js';

const TOKENS = {
  access: 'test-access-not-a-credential',
  refresh: 'test-refresh-not-a-credential',
  idToken: 'test-id-token',
  expiresAt: 1_800_000_000_000,
  earliestRefreshAtRaw: null,
  scope: 'openid offline_access',
};

function record(over: Partial<OAuthSessionRecord> = {}): OAuthSessionRecord {
  return {
    clientId: 'client-test',
    hostId: 'host-test',
    sub: 'subject-test',
    active: TOKENS,
    pending: null,
    state: 'active',
    generation: 3,
    lastErrorCode: null,
    ...over,
  };
}

// --- transitions -----------------------------------------------------------

test('exchanging -> active is rollback-only; a new result still goes through pending (wrong variant: seal skipped for a new set)', () => {
  // Transient refresh failure may restore the pre-exchange set (S3).
  assert.equal(canTransition('exchanging', 'active'), false);
  assert.equal(canTransition('exchanging', 'active', { rollback: true }), true);
  assert.ok(OAUTH_SESSION_TRANSITIONS.exchanging.includes('active'));
  // A newly issued set is sealed as pending before it becomes active.
  assert.equal(canTransition('exchanging', 'pending'), true);
  assert.equal(canTransition('pending', 'active', { verified: true }), true);
});

test('pending -> active only after verification (wrong variant: unverified ID token promoted)', () => {
  assert.equal(canTransition('pending', 'active'), false);
  assert.equal(canTransition('pending', 'active', { verified: false }), false);
  assert.equal(canTransition('pending', 'active', { verified: true }), true);
});

test('exchanging without pending ends in needs_login, never a second exchange (wrong variant: exchanging -> exchanging)', () => {
  assert.equal(canTransition('exchanging', 'needs_login'), true);
  assert.equal(canTransition('exchanging', 'exchanging'), false);
  assert.equal(canTransition('needs_login', 'exchanging'), false);
  assert.equal(canTransition('revoked', 'exchanging'), false);
  // A pending set is only verified, never exchanged again.
  assert.equal(canTransition('pending', 'exchanging'), false);
});

test('no state reaches active except through pending or exchanging rollback (wrong variant: a shortcut row in the table)', () => {
  for (const from of OAUTH_SESSION_STATES) {
    if (from === 'pending' || from === 'exchanging') continue;
    assert.equal(canTransition(from, 'active', { verified: true }), false, `${from} -> active`);
  }
});

test('the transition table names only known states and an unknown state is refused', () => {
  for (const [from, tos] of Object.entries(OAUTH_SESSION_TRANSITIONS)) {
    assert.ok((OAUTH_SESSION_STATES as readonly string[]).includes(from), from);
    for (const to of tos) assert.ok((OAUTH_SESSION_STATES as readonly string[]).includes(to), `${from} -> ${to}`);
  }
  assert.equal(canTransition('bogus' as never, 'active'), false);
  assert.ok(Object.isFrozen(OAUTH_SESSION_TRANSITIONS));
});

// --- record schema ---------------------------------------------------------

test('a valid sealed record parses', () => {
  assert.equal(oauthSessionRecordSchema.safeParse(record()).success, true);
});

test('a token set without refresh token fails the schema (wrong variant: refresh optional, access-only set stored)', () => {
  const { refresh: _drop, ...noRefresh } = TOKENS;
  assert.equal(oauthTokenSetSchema.safeParse(noRefresh).success, false);
  assert.equal(oauthTokenSetSchema.safeParse({ ...TOKENS, refresh: '' }).success, false);
  assert.equal(oauthSessionRecordSchema.safeParse(record({ active: noRefresh as never })).success, false);
  assert.equal(
    oauthSessionRecordSchema.safeParse(record({ state: 'pending', pending: noRefresh as never })).success,
    false,
  );
});

test('state and token slots agree (wrong variant: pending state with no pending set, active with a stale pending)', () => {
  assert.equal(oauthSessionRecordSchema.safeParse(record({ state: 'pending', pending: null })).success, false);
  assert.equal(oauthSessionRecordSchema.safeParse(record({ state: 'pending', pending: TOKENS })).success, true);
  assert.equal(oauthSessionRecordSchema.safeParse(record({ state: 'active', active: null })).success, false);
  assert.equal(oauthSessionRecordSchema.safeParse(record({ state: 'active', pending: TOKENS })).success, false);
  assert.equal(oauthSessionRecordSchema.safeParse(record({ state: 'exchanging', active: null })).success, false);
  assert.equal(oauthSessionRecordSchema.safeParse(record({ state: 'exchanging', pending: TOKENS })).success, false);
  assert.equal(oauthSessionRecordSchema.safeParse(record({ state: 'revoked', active: TOKENS })).success, false);
  assert.equal(oauthSessionRecordSchema.safeParse(record({ state: 'revoked', active: null, sub: null })).success, true);
  // needs_login keeps client and host ids; tokens may be gone.
  assert.equal(oauthSessionRecordSchema.safeParse(record({ state: 'needs_login', active: null })).success, true);
});

test('unknown fields and a negative generation are refused (wrong variant: a loose record that smuggles fields)', () => {
  assert.equal(oauthSessionRecordSchema.safeParse({ ...record(), extra: 1 }).success, false);
  assert.equal(oauthSessionRecordSchema.safeParse(record({ generation: -1 })).success, false);
  assert.equal(oauthSessionRecordSchema.safeParse(record({ clientId: '' })).success, false);
  assert.equal(oauthSessionRecordSchema.safeParse(record({ hostId: '' })).success, false);
});

// --- terminal refresh codes ------------------------------------------------

test('only the listed terminal codes may delete tokens (wrong variant: any 4xx or any error deletes)', () => {
  assert.deepEqual([...TERMINAL_REFRESH_ERROR_CODES].sort(), [
    'invalid_grant',
    'invalid_refresh_token',
    'refresh_token_expired',
    'refresh_token_invalidated',
    'refresh_token_reused',
    'token_expired',
  ]);
  for (const code of TERMINAL_REFRESH_ERROR_CODES) assert.equal(mayDeleteTokens({ status: 400, code }), true, code);
  for (const code of ['invalid_request', 'invalid_client', 'server_error', 'temporarily_unavailable', 'access_denied', '']) {
    assert.equal(mayDeleteTokens({ status: 400, code }), false, code);
  }
  assert.equal(mayDeleteTokens({ status: 400 }), false);
  assert.equal(mayDeleteTokens({ status: 400, code: null }), false);
  assert.equal(mayDeleteTokens({ status: 400, code: 'INVALID_GRANT' }), false);
});

test('401/403/503/520 never delete, even with a terminal code (wrong variant: the code wins over a transient status)', () => {
  for (const status of [401, 403, 503, 520, 500, 502]) {
    assert.equal(mayDeleteTokens({ status }), false, String(status));
    assert.equal(mayDeleteTokens({ status, code: 'invalid_grant' }), false, `${status} invalid_grant`);
  }
  // No status at all (network error, abort): never delete.
  assert.equal(mayDeleteTokens({ code: 'invalid_grant' }), false);
});
