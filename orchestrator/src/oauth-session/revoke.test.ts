/**
 * P12 S3 — revoke: remote revocation then local cleared tokens (clientId/hostId kept).
 *
 * Each test names the wrong variant it catches. Provider-neutral: no provider name.
 */
import './../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { resolveMasterKey } from '../secrets/key.js';
import type { SecretIdentity } from '../secrets/box.js';
import { createOAuthSessionStore, type OAuthSessionStoreApi } from './store.js';
import { revoke, type SessionKey } from './revoke.js';
import type { OAuthSessionRecord, OAuthSessionSpec, OAuthTokenSet } from './types.js';

resolveMasterKey({ keyring: null });

const IDENTITY: SecretIdentity = { secretId: 'oauth_session_test', name: 'record' };
const CLIENT_ID = 'client-issued-1';
const HOST_ID = 'host-stable-1';
const STORE = 'revoke-store';
const KEY = 'revoke-key';
const SESSION_KEY: SessionKey = { store: STORE, key: KEY };
const REFRESH = 'refresh-to-revoke';

function makeSpec(): OAuthSessionSpec {
  return {
    issuer: 'https://issuer.example',
    discoveryUrl: 'https://issuer.example/.well-known/openid-configuration',
    endpoints: {
      authorization: 'https://issuer.example/authorize',
      token: 'https://issuer.example/token',
      revocation: 'https://issuer.example/revoke',
      jwks: 'https://issuer.example/.well-known/jwks.json',
    },
    clientRegistration: {
      mode: 'dynamic',
      bootstrapClientId: 'bootstrap_client',
      issuedClientIdParam: 'client_id',
      firstAuthorizeParams: { agent_name_hint: 'TestAgent' },
      hostIdParam: 'ext_agent_host_id',
    },
    scopes: ['openid', 'offline_access', 'resource.invoke'],
    requiredGrantedScopes: ['resource.invoke'],
    resource: 'https://api.example/v1',
    redirectPath: '/auth/callback',
    allowedJwksHost: 'issuer.example',
    allowedAlgorithms: ['RS256'],
  };
}

function tokens(over: Partial<OAuthTokenSet> = {}): OAuthTokenSet {
  return {
    access: 'access-live',
    refresh: REFRESH,
    idToken: 'id-live',
    expiresAt: 1_800_000_000_000,
    earliestRefreshAtRaw: null,
    scope: 'openid offline_access resource.invoke',
    ...over,
  };
}

function activeRecord(over: Partial<OAuthSessionRecord> = {}): OAuthSessionRecord {
  return {
    clientId: CLIENT_ID,
    hostId: HOST_ID,
    sub: 'subject-1',
    active: tokens(),
    pending: null,
    state: 'active',
    generation: 0,
    lastErrorCode: null,
    ...over,
  };
}

function openStore(): { db: Database.Database; sessions: OAuthSessionStoreApi } {
  const dir = mkdtempSync(join(tmpdir(), 'timon-oauth-revoke-'));
  const db = new Database(join(dir, 'sessions.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  return { db, sessions: createOAuthSessionStore(db, IDENTITY) };
}

test('revoke clears tokens and keeps clientId/hostId (wrong variant: wipe the whole record)', async () => {
  const { db, sessions } = openStore();
  assert.equal(sessions.write(STORE, KEY, activeRecord(), -1), true);
  let body = '';
  let url = '';
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    url = String(input);
    body = String(init?.body ?? '');
    return new Response(null, { status: 200 });
  }) as typeof fetch;

  const result = await revoke({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
  });
  assert.equal(result.remoteConfirmed, true);
  assert.equal(url, 'https://issuer.example/revoke');
  const params = new URLSearchParams(body);
  assert.equal(params.get('client_id'), CLIENT_ID);
  assert.equal(params.get('token'), REFRESH);
  assert.equal(params.get('token_type_hint'), 'refresh_token');

  const after = sessions.read(STORE, KEY)!;
  assert.equal(after.record.state, 'revoked');
  assert.equal(after.record.active, null);
  assert.equal(after.record.pending, null);
  assert.equal(after.record.clientId, CLIENT_ID);
  assert.equal(after.record.hostId, HOST_ID);
  assert.equal(after.record.sub, 'subject-1');
  db.close();
});

test('HTTP error still clears tokens locally and reports unconfirmed only on network failure path for 4xx/5xx as confirmed attempt (wrong variant: leave tokens after a 500)', async () => {
  const { db, sessions } = openStore();
  assert.equal(sessions.write(STORE, KEY, activeRecord(), -1), true);
  const fetchImpl = (async () => new Response('nope', { status: 500 })) as typeof fetch;
  const result = await revoke({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
  });
  // A completed HTTP answer (even 5xx) is a confirmed attempt; tokens still cleared.
  assert.equal(result.remoteConfirmed, true);
  const after = sessions.read(STORE, KEY)!;
  assert.equal(after.record.state, 'revoked');
  assert.equal(after.record.active, null);
  db.close();
});

test('network error -> revoke_unconfirmed but tokens still cleared locally (wrong variant: keep tokens when the revoke POST fails to reach the host)', async () => {
  const { db, sessions } = openStore();
  assert.equal(sessions.write(STORE, KEY, activeRecord(), -1), true);
  const fetchImpl = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  const result = await revoke({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
  });
  assert.equal(result.remoteConfirmed, false);
  assert.equal(result.code, 'revoke_unconfirmed');
  const after = sessions.read(STORE, KEY)!;
  assert.equal(after.record.state, 'revoked');
  assert.equal(after.record.active, null);
  assert.equal(after.record.clientId, CLIENT_ID);
  db.close();
});

test('revoke with no refresh token still moves to revoked (wrong variant: no-op when already empty)', async () => {
  const { db, sessions } = openStore();
  assert.equal(
    sessions.write(
      STORE,
      KEY,
      activeRecord({ state: 'needs_login', active: null, pending: null, sub: 'subject-1' }),
      -1,
    ),
    true,
  );
  let posts = 0;
  const fetchImpl = (async () => {
    posts += 1;
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  const result = await revoke({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
  });
  assert.equal(posts, 0);
  assert.equal(result.remoteConfirmed, true);
  const after = sessions.read(STORE, KEY)!;
  assert.equal(after.record.state, 'revoked');
  db.close();
});
