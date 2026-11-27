/**
 * P12 S3 — getAccessToken: lease, seal-then-verify refresh, crash recovery.
 *
 * Each test names the wrong variant it catches. Provider-neutral: no provider name.
 */
import './../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { resolveMasterKey } from '../secrets/key.js';
import type { SecretIdentity } from '../secrets/box.js';
import { createOAuthSessionStore, type OAuthSessionStoreApi } from './store.js';
import { clearJwksCacheForTests, type Jwk, type JwksFetch } from './oidc.js';
import { getAccessToken, REFRESH_SKEW_MS, type SessionKey } from './refresh.js';
import type { OAuthSessionRecord, OAuthSessionSpec, OAuthTokenSet } from './types.js';

resolveMasterKey({ keyring: null });

const IDENTITY: SecretIdentity = { secretId: 'oauth_session_test', name: 'record' };
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = publicKey.export({ format: 'jwk' }) as Jwk;
publicJwk.kid = 'refresh-kid-1';
publicJwk.use = 'sig';
publicJwk.alg = 'RS256';

const ISSUER = 'https://issuer.example';
const CLIENT_ID = 'client-issued-1';
const HOST_ID = 'host-stable-1';
const SUB = 'subject-1';
const SCOPE = 'openid offline_access resource.invoke';
const STORE = 'sess-store';
const KEY = 'sess-key';
const SESSION_KEY: SessionKey = { store: STORE, key: KEY };

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function signRs256(header: Record<string, unknown>, payload: Record<string, unknown>, key: KeyObject = privateKey): string {
  const h = base64urlJson(header);
  const p = base64urlJson(payload);
  const data = `${h}.${p}`;
  const sig = sign('RSA-SHA256', Buffer.from(data, 'utf8'), key);
  return `${data}.${sig.toString('base64url')}`;
}

function idToken(over: Record<string, unknown> = {}, nowSec = 1_700_000_000): string {
  return signRs256(
    { alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' },
    {
      iss: ISSUER,
      sub: SUB,
      aud: CLIENT_ID,
      exp: nowSec + 3600,
      iat: nowSec - 10,
      ...over,
    },
  );
}

function makeSpec(over: Partial<OAuthSessionSpec> = {}): OAuthSessionSpec {
  return {
    issuer: ISSUER,
    discoveryUrl: `${ISSUER}/.well-known/openid-configuration`,
    endpoints: {
      authorization: `${ISSUER}/authorize`,
      token: `${ISSUER}/token`,
      revocation: `${ISSUER}/revoke`,
      jwks: `${ISSUER}/.well-known/jwks.json`,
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
    ...over,
  };
}

function tokens(over: Partial<OAuthTokenSet> = {}): OAuthTokenSet {
  return {
    access: 'access-old',
    refresh: 'refresh-old',
    idToken: 'id-old',
    expiresAt: 1_800_000_000_000,
    earliestRefreshAtRaw: null,
    scope: SCOPE,
    ...over,
  };
}

function activeRecord(over: Partial<OAuthSessionRecord> = {}): OAuthSessionRecord {
  return {
    clientId: CLIENT_ID,
    hostId: HOST_ID,
    sub: SUB,
    active: tokens(),
    pending: null,
    state: 'active',
    generation: 0,
    lastErrorCode: null,
    ...over,
  };
}

function openStore(): { db: Database.Database; sessions: OAuthSessionStoreApi } {
  const dir = mkdtempSync(join(tmpdir(), 'timon-oauth-refresh-'));
  const db = new Database(join(dir, 'sessions.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  return { db, sessions: createOAuthSessionStore(db, IDENTITY) };
}

function jwksOk(): JwksFetch {
  return async () => ({ keys: [publicJwk] });
}

function jwksDown(): JwksFetch {
  return async () => {
    throw new Error('jwks unreachable');
  };
}

type TokenJson = {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in: number;
  scope: string;
  earliest_refresh_at?: unknown;
};

function tokenResponse(body: TokenJson, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function countingFetch(handler: (url: string, init?: RequestInit) => Promise<Response> | Response): {
  fetchImpl: typeof fetch;
  posts: RequestInit[];
} {
  const posts: RequestInit[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') posts.push(init ?? {});
    return handler(url, init);
  }) as typeof fetch;
  return { fetchImpl, posts };
}

test.beforeEach(() => {
  clearJwksCacheForTests();
});

test('active and not near expiry returns the token without a lease or POST (wrong variant: refresh on every call)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  assert.equal(
    sessions.write(STORE, KEY, activeRecord({ active: tokens({ expiresAt: now + 10 * 60_000 }) }), -1),
    true,
  );
  const { fetchImpl, posts } = countingFetch(() => {
    throw new Error('token endpoint must not be called');
  });
  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h1',
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.accessToken, 'access-old');
    assert.equal(result.expiresAt, now + 10 * 60_000);
  }
  assert.equal(posts.length, 0);
  db.close();
});

test('crash before the HTTP answer (exchanging, lease expired) -> needs_login, no second POST (wrong variant: retry the exchange)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  assert.equal(sessions.write(STORE, KEY, activeRecord({ active: tokens({ expiresAt: now - 1 }) }), -1), true);
  const first = sessions.read(STORE, KEY)!;
  assert.equal(
    sessions.write(STORE, KEY, { ...first.record, state: 'exchanging', pending: null }, first.generation),
    true,
  );
  assert.equal(sessions.acquireLease(STORE, KEY, 'dead-holder', 50, now - 1000), true);

  const { fetchImpl, posts } = countingFetch(() => tokenResponse({
    access_token: 'access-new',
    refresh_token: 'refresh-new',
    id_token: idToken({}, Math.floor(now / 1000)),
    expires_in: 3600,
    scope: SCOPE,
  }));

  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-recover',
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'needs_login');
  assert.equal(posts.length, 0);
  const after = sessions.read(STORE, KEY)!;
  assert.equal(after.record.state, 'needs_login');
  assert.equal(after.record.active, null);
  assert.equal(after.record.clientId, CLIENT_ID);
  db.close();
});

test('crash after the answer before pending write -> needs_login (wrong variant: second POST with a rotated refresh token)', async () => {
  // Same durable state as a crash after the HTTP answer: exchanging, no pending, lease dead.
  // Recovery must not exchange again — the server may already have rotated the refresh token.
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  assert.equal(sessions.write(STORE, KEY, activeRecord({ active: tokens({ expiresAt: now - 1 }) }), -1), true);
  const first = sessions.read(STORE, KEY)!;
  assert.equal(
    sessions.write(STORE, KEY, { ...first.record, state: 'exchanging', pending: null }, first.generation),
    true,
  );
  const { fetchImpl, posts } = countingFetch(() => {
    throw new Error('must not POST');
  });
  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now: now + 60_000,
    holder: 'h-recover-2',
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'needs_login');
  assert.equal(posts.length, 0);
  db.close();
});

test('crash after pending before verify -> next call verifies pending, zero POSTs (wrong variant: re-exchange a sealed set)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  const nowSec = Math.floor(now / 1000);
  const pending = tokens({
    access: 'access-pending',
    refresh: 'refresh-pending',
    idToken: idToken({}, nowSec),
    expiresAt: now + 3_600_000,
  });
  assert.equal(
    sessions.write(
      STORE,
      KEY,
      activeRecord({
        state: 'pending',
        active: tokens({ expiresAt: now - 1 }),
        pending,
      }),
      -1,
    ),
    true,
  );
  const { fetchImpl, posts } = countingFetch(() => {
    throw new Error('must not POST');
  });
  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-pending',
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.accessToken, 'access-pending');
  assert.equal(posts.length, 0);
  const after = sessions.read(STORE, KEY)!;
  assert.equal(after.record.state, 'active');
  assert.equal(after.record.pending, null);
  assert.equal(after.record.active?.refresh, 'refresh-pending');
  db.close();
});

test('jwks down after exchange keeps pending (wrong variant: needs_login / re-exchange when JWKS is briefly gone)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  assert.equal(
    sessions.write(STORE, KEY, activeRecord({ active: tokens({ expiresAt: now + 30_000 }) }), -1),
    true,
  );
  const { fetchImpl, posts } = countingFetch(() =>
    tokenResponse({
      access_token: 'access-new',
      refresh_token: 'refresh-new',
      id_token: idToken({}, Math.floor(now / 1000)),
      expires_in: 3600,
      scope: SCOPE,
    }),
  );
  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksDown(),
    now,
    holder: 'h-jwks',
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reason, 'unavailable');
    assert.equal(result.code, 'jwks_unavailable');
  }
  assert.equal(posts.length, 1);
  const after = sessions.read(STORE, KEY)!;
  assert.equal(after.record.state, 'pending');
  assert.equal(after.record.pending?.refresh, 'refresh-new');
  db.close();
});

test('response without a new refresh token is rejected (wrong variant: reuse the old refresh token)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  assert.equal(
    sessions.write(STORE, KEY, activeRecord({ active: tokens({ expiresAt: now + 30_000 }) }), -1),
    true,
  );
  const { fetchImpl } = countingFetch(() =>
    tokenResponse({
      access_token: 'access-new',
      // no refresh_token
      id_token: idToken({}, Math.floor(now / 1000)),
      expires_in: 3600,
      scope: SCOPE,
    }),
  );
  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-no-rt',
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'needs_login');
  const after = sessions.read(STORE, KEY)!;
  assert.equal(after.record.state, 'needs_login');
  assert.equal(after.record.active, null);
  db.close();
});

test('refreshed set without the required scope is not activated (wrong variant: skip the granted-scope check)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  assert.equal(
    sessions.write(STORE, KEY, activeRecord({ active: tokens({ expiresAt: now + 30_000 }) }), -1),
    true,
  );
  const { fetchImpl } = countingFetch(() =>
    tokenResponse({
      access_token: 'access-new',
      refresh_token: 'refresh-new',
      id_token: idToken({}, Math.floor(now / 1000)),
      expires_in: 3600,
      scope: 'openid',
    }),
  );
  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-scope',
  });
  assert.equal(result.ok, false);
  const after = sessions.read(STORE, KEY)!;
  assert.notEqual(after.record.state, 'active');
  db.close();
});

test('changed sub is rejected (wrong variant: accept another account after refresh)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  assert.equal(
    sessions.write(STORE, KEY, activeRecord({ active: tokens({ expiresAt: now + 30_000 }) }), -1),
    true,
  );
  const { fetchImpl } = countingFetch(() =>
    tokenResponse({
      access_token: 'access-new',
      refresh_token: 'refresh-new',
      id_token: idToken({ sub: 'other-subject' }, Math.floor(now / 1000)),
      expires_in: 3600,
      scope: SCOPE,
    }),
  );
  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-sub',
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reason, 'needs_login');
    assert.equal(result.code, 'sub_changed');
  }
  const after = sessions.read(STORE, KEY)!;
  assert.equal(after.record.state, 'needs_login');
  db.close();
});

test('earliest_refresh_at as Unix seconds is parsed (wrong variant: treat the number as milliseconds)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  const earliestSec = Math.floor(now / 1000) - 10;
  assert.equal(
    sessions.write(
      STORE,
      KEY,
      activeRecord({
        active: tokens({
          expiresAt: now + 30_000,
          earliestRefreshAtRaw: earliestSec,
        }),
      }),
      -1,
    ),
    true,
  );
  const { fetchImpl, posts } = countingFetch(() =>
    tokenResponse({
      access_token: 'access-new',
      refresh_token: 'refresh-new',
      id_token: idToken({}, Math.floor(now / 1000)),
      expires_in: 3600,
      scope: SCOPE,
      earliest_refresh_at: earliestSec + 3600,
    }),
  );
  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-sec',
  });
  assert.equal(result.ok, true);
  assert.equal(posts.length, 1);
  db.close();
});

test('earliest_refresh_at as ISO string is parsed (wrong variant: ignore string hints)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  const iso = new Date(now - 5_000).toISOString();
  assert.equal(
    sessions.write(
      STORE,
      KEY,
      activeRecord({
        active: tokens({ expiresAt: now + 30_000, earliestRefreshAtRaw: iso }),
      }),
      -1,
    ),
    true,
  );
  const { fetchImpl, posts } = countingFetch(() =>
    tokenResponse({
      access_token: 'access-new',
      refresh_token: 'refresh-new',
      id_token: idToken({}, Math.floor(now / 1000)),
      expires_in: 3600,
      scope: SCOPE,
    }),
  );
  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-iso',
  });
  assert.equal(result.ok, true);
  assert.equal(posts.length, 1);
  db.close();
});

test('earliest_refresh_at garbage yields diagnostic and is treated as no hint (wrong variant: silent ms guess)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  // A string Date.parse rejects — must not be guessed as milliseconds.
  assert.equal(
    sessions.write(
      STORE,
      KEY,
      activeRecord({
        active: tokens({
          expiresAt: now + 30_000,
          earliestRefreshAtRaw: 'not-a-date@@@',
        }),
      }),
      -1,
    ),
    true,
  );
  const { fetchImpl, posts } = countingFetch(() =>
    tokenResponse({
      access_token: 'access-new',
      refresh_token: 'refresh-new',
      id_token: idToken({}, Math.floor(now / 1000)),
      expires_in: 3600,
      scope: SCOPE,
    }),
  );
  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-garbage',
  });
  assert.equal(result.ok, true);
  assert.equal(posts.length, 1, 'unparsable hint must not block refresh (no silent ms guess)');
  const after = sessions.read(STORE, KEY)!;
  assert.equal(after.record.lastErrorCode, 'earliest_refresh_at_unparsable');
  db.close();
});

test('refresh_not_ready when access expired and earliest not yet reached (wrong variant: force refresh early)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  const earliestSec = Math.floor(now / 1000) + 120;
  assert.equal(
    sessions.write(
      STORE,
      KEY,
      activeRecord({
        active: tokens({
          expiresAt: now - 1,
          earliestRefreshAtRaw: earliestSec,
        }),
      }),
      -1,
    ),
    true,
  );
  const { fetchImpl, posts } = countingFetch(() => {
    throw new Error('must not POST');
  });
  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-not-ready',
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reason, 'refresh_not_ready');
    assert.equal(result.code, 'refresh_not_ready');
    assert.equal(result.retryAt, earliestSec * 1000);
  }
  assert.equal(posts.length, 0);
  const after = sessions.read(STORE, KEY)!;
  assert.equal(after.record.state, 'active');
  assert.ok(after.record.active);
  db.close();
});

test('refresh only inside the 60 s window (wrong variant: refresh minutes early)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  assert.equal(
    sessions.write(
      STORE,
      KEY,
      activeRecord({
        active: tokens({ expiresAt: now + REFRESH_SKEW_MS + 5_000 }),
      }),
      -1,
    ),
    true,
  );
  const { fetchImpl, posts } = countingFetch(() => {
    throw new Error('must not POST');
  });
  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-window',
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.accessToken, 'access-old');
  assert.equal(posts.length, 0);
  db.close();
});

test('two concurrent getAccessToken in one process -> one POST (wrong variant: double refresh)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  assert.equal(
    sessions.write(STORE, KEY, activeRecord({ active: tokens({ expiresAt: now + 30_000 }) }), -1),
    true,
  );
  let resolveGate: () => void;
  const gate = new Promise<void>((r) => {
    resolveGate = r;
  });
  let postCount = 0;
  const fetchImpl = (async () => {
    postCount += 1;
    await gate;
    return tokenResponse({
      access_token: 'access-new',
      refresh_token: 'refresh-new',
      id_token: idToken({}, Math.floor(now / 1000)),
      expires_in: 3600,
      scope: SCOPE,
    });
  }) as typeof fetch;

  const a = getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-a',
  });
  const b = getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-b',
  });
  // Let both enter before the HTTP answer.
  await new Promise((r) => setTimeout(r, 20));
  resolveGate!();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.ok, true);
  assert.equal(rb.ok, true);
  assert.equal(postCount, 1);
  db.close();
});

test('invalid_grant -> needs_login and tokens deleted (wrong variant: keep a dead refresh token)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  assert.equal(
    sessions.write(STORE, KEY, activeRecord({ active: tokens({ expiresAt: now + 30_000 }) }), -1),
    true,
  );
  const { fetchImpl } = countingFetch(
    () =>
      new Response(JSON.stringify({ error: 'invalid_grant' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
  );
  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-ig',
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reason, 'needs_login');
    assert.equal(result.code, 'invalid_grant');
  }
  const after = sessions.read(STORE, KEY)!;
  assert.equal(after.record.state, 'needs_login');
  assert.equal(after.record.active, null);
  assert.equal(after.record.pending, null);
  assert.equal(after.record.clientId, CLIENT_ID);
  assert.equal(after.record.hostId, HOST_ID);
  db.close();
});

test('503 keeps credentials (wrong variant: delete tokens on a transient 5xx)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  assert.equal(
    sessions.write(STORE, KEY, activeRecord({ active: tokens({ expiresAt: now + 30_000 }) }), -1),
    true,
  );
  const { fetchImpl } = countingFetch(() => new Response('unavailable', { status: 503 }));
  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-503',
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'unavailable');
  const after = sessions.read(STORE, KEY)!;
  assert.equal(after.record.state, 'active');
  assert.equal(after.record.active?.refresh, 'refresh-old');
  db.close();
});

test('401 alone does not delete tokens (wrong variant: treat 401 as revoked)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  assert.equal(
    sessions.write(STORE, KEY, activeRecord({ active: tokens({ expiresAt: now + 30_000 }) }), -1),
    true,
  );
  const { fetchImpl } = countingFetch(
    () =>
      new Response(JSON.stringify({ error: 'invalid_grant' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
  );
  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-401',
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'unavailable');
  const after = sessions.read(STORE, KEY)!;
  assert.equal(after.record.state, 'active');
  assert.ok(after.record.active);
  db.close();
});

test('POST body has grant_type, client_id, refresh_token, resource and NO scope (wrong variant: send scope on refresh)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  assert.equal(
    sessions.write(STORE, KEY, activeRecord({ active: tokens({ expiresAt: now + 30_000 }) }), -1),
    true,
  );
  let body = '';
  const { fetchImpl } = countingFetch((_url, init) => {
    body = String(init?.body ?? '');
    return tokenResponse({
      access_token: 'access-new',
      refresh_token: 'refresh-new',
      id_token: idToken({}, Math.floor(now / 1000)),
      expires_in: 3600,
      scope: SCOPE,
    });
  });
  await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-body',
  });
  const params = new URLSearchParams(body);
  assert.equal(params.get('grant_type'), 'refresh_token');
  assert.equal(params.get('client_id'), CLIENT_ID);
  assert.equal(params.get('refresh_token'), 'refresh-old');
  assert.equal(params.get('resource'), 'https://api.example/v1');
  assert.equal(params.has('scope'), false);
  db.close();
});

test('errors and results never contain raw token strings (wrong variant: leak refresh token in a message)', async () => {
  const { db, sessions } = openStore();
  const now = 1_700_000_000_000;
  const secret = 'super-secret-refresh-TOKEN-xyz';
  assert.equal(
    sessions.write(
      STORE,
      KEY,
      activeRecord({ active: tokens({ refresh: secret, expiresAt: now + 30_000 }) }),
      -1,
    ),
    true,
  );
  const { fetchImpl } = countingFetch(
    () =>
      new Response(JSON.stringify({ error: 'invalid_grant', error_description: `bad ${secret}` }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
  );
  const result = await getAccessToken({
    store: sessions,
    key: SESSION_KEY,
    spec: makeSpec(),
    fetchImpl,
    jwksFetch: jwksOk(),
    now,
    holder: 'h-leak',
  });
  assert.equal(JSON.stringify(result).includes(secret), false);
  db.close();
});
