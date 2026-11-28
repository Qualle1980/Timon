/**
 * P12 S4a — OAuthSessionService (login orchestration).
 *
 * Each test names the wrong variant it catches. Real loopback on 127.0.0.1,
 * real sealed store on a temp db, fake token/JWKS fetch with generated RSA keys.
 * The test plays the browser by fetching redirectUri with code+state[+client_id].
 */
import './../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { resolveMasterKey } from '../secrets/key.js';
import type { SecretIdentity } from '../secrets/box.js';
import { createOAuthSessionStore, type OAuthSessionStoreApi } from './store.js';
import { clearJwksCacheForTests, type Jwk, type JwksFetch } from './oidc.js';
import { clearRefreshInFlightForTests } from './refresh.js';
import { createOAuthSessionService } from './service.js';
import type { OAuthSessionRecord, OAuthSessionSpec, OAuthSessionStatus, OAuthTokenSet } from './types.js';

resolveMasterKey({ keyring: null });

const IDENTITY: SecretIdentity = { secretId: 'oauth_session_test', name: 'record' };
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = publicKey.export({ format: 'jwk' }) as Jwk;
publicJwk.kid = 'svc-kid-1';
publicJwk.use = 'sig';
publicJwk.alg = 'RS256';

const ISSUER = 'https://issuer.example';
const ISSUED_CLIENT_ID = 'oaiapp_issued_1';
const BOOTSTRAP_CLIENT_ID = 'bootstrap_client';
const HOST_ID = 'host-stable-svc';
const SUB = 'subject-svc-1';
const SCOPE = 'openid offline_access resource.invoke';
const STORE = 'svc-store';
const KEY = 'svc-key';
const ACCESS = 'access-token-PLAIN-MUST-NOT-LEAK';
const REFRESH = 'refresh-token-PLAIN-MUST-NOT-LEAK';
const FIRST_HINT = 'TestAgent';

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function signRs256(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  key: KeyObject = privateKey,
): string {
  const h = base64urlJson(header);
  const p = base64urlJson(payload);
  const data = `${h}.${p}`;
  const sig = sign('RSA-SHA256', Buffer.from(data, 'utf8'), key);
  return `${data}.${sig.toString('base64url')}`;
}

function idToken(over: Record<string, unknown> = {}, nowSec = Math.floor(Date.now() / 1000)): string {
  return signRs256(
    { alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' },
    {
      iss: ISSUER,
      sub: SUB,
      aud: ISSUED_CLIENT_ID,
      azp: ISSUED_CLIENT_ID,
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
      bootstrapClientId: BOOTSTRAP_CLIENT_ID,
      issuedClientIdParam: 'client_id',
      firstAuthorizeParams: { agent_name_hint: FIRST_HINT },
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

function openStore(): { db: Database.Database; sessions: OAuthSessionStoreApi } {
  const dir = mkdtempSync(join(tmpdir(), 'timon-oauth-svc-'));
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

type TokenHandler = (url: string, init?: RequestInit) => Promise<Response> | Response;

function countingFetch(handler: TokenHandler): {
  fetchImpl: typeof fetch;
  posts: Array<{ url: string; init: RequestInit }>;
} {
  const posts: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if ((init?.method ?? 'GET').toUpperCase() === 'POST') {
      posts.push({ url, init: init ?? {} });
    }
    return handler(url, init);
  }) as typeof fetch;
  return { fetchImpl, posts };
}

function tokenJson(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    access_token: ACCESS,
    refresh_token: REFRESH,
    id_token: idToken({ nonce: 'will-be-replaced' }),
    expires_in: 3600,
    scope: SCOPE,
    ...over,
  };
}

function parseBody(init?: RequestInit): URLSearchParams {
  return new URLSearchParams(String(init?.body ?? ''));
}

/** Play the browser: hit the loopback redirect with code + state (+ issued client_id). */
async function hitCallback(
  authorizeUrl: string,
  opts: { code?: string; state?: string | null; clientId?: string | null; extra?: Record<string, string> } = {},
): Promise<Response> {
  const auth = new URL(authorizeUrl);
  const redirectUri = auth.searchParams.get('redirect_uri');
  assert.ok(redirectUri, 'authorize URL must carry redirect_uri');
  const state = opts.state === null ? '' : (opts.state ?? auth.searchParams.get('state') ?? '');
  const cb = new URL(redirectUri);
  cb.searchParams.set('code', opts.code ?? `code-${randomBytes(4).toString('hex')}`);
  if (opts.state !== null) cb.searchParams.set('state', state);
  if (opts.clientId !== null) {
    cb.searchParams.set('client_id', opts.clientId ?? ISSUED_CLIENT_ID);
  }
  if (opts.extra) {
    for (const [k, v] of Object.entries(opts.extra)) cb.searchParams.set(k, v);
  }
  return fetch(cb.href);
}

function activeSeed(over: Partial<OAuthSessionRecord> = {}): OAuthSessionRecord {
  const tokens: OAuthTokenSet = {
    access: ACCESS,
    refresh: REFRESH,
    idToken: 'id-seed',
    expiresAt: Date.now() + 3_600_000,
    earliestRefreshAtRaw: null,
    scope: SCOPE,
  };
  return {
    clientId: ISSUED_CLIENT_ID,
    hostId: HOST_ID,
    sub: SUB,
    active: tokens,
    pending: null,
    state: 'active',
    generation: 0,
    lastErrorCode: null,
    ...over,
  };
}

test.beforeEach(() => {
  clearJwksCacheForTests();
  clearRefreshInFlightForTests();
});

test('first registration happy path -> active; authorize has PKCE S256 + nonce + firstAuthorizeParams; POST has code_verifier and no client secret (wrong variant: client_secret or missing PKCE)', async () => {
  const { db, sessions } = openStore();
  let authorizeNonce = '';
  const { fetchImpl, posts } = countingFetch((_url, init) => {
    const body = parseBody(init);
    assert.equal(body.get('grant_type'), 'authorization_code');
    assert.ok(body.get('code_verifier'));
    assert.ok(body.get('code'));
    assert.ok(body.get('redirect_uri'));
    assert.equal(body.get('client_id'), ISSUED_CLIENT_ID);
    assert.equal(body.get('resource'), 'https://api.example/v1');
    assert.equal(body.get('client_secret'), null);
    assert.equal(init?.redirect, 'manual');
    return new Response(
      JSON.stringify(tokenJson({ id_token: idToken({ nonce: authorizeNonce }) })),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });

  const service = createOAuthSessionService({
    spec: makeSpec(),
    store: sessions,
    storeName: STORE,
    key: KEY,
    hostId: HOST_ID,
    fetchImpl,
    jwksFetch: jwksOk(),
  });

  const login = await service.startLogin();
  const auth = new URL(login.authorizeUrl);
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(auth.searchParams.get('code_challenge'));
  assert.ok(auth.searchParams.get('nonce'));
  assert.ok(auth.searchParams.get('state'));
  assert.equal(auth.searchParams.get('client_id'), BOOTSTRAP_CLIENT_ID);
  assert.equal(auth.searchParams.get('agent_name_hint'), FIRST_HINT);
  assert.equal(auth.searchParams.get('ext_agent_host_id'), HOST_ID);
  authorizeNonce = auth.searchParams.get('nonce')!;

  const res = await hitCallback(login.authorizeUrl);
  assert.equal(res.status, 200);

  const status = await login.done;
  assert.equal(status.state, 'active');
  assert.equal(status.sub, SUB);
  assert.equal(status.scope, SCOPE);
  assert.ok(status.expiresAt);
  assert.equal(status.lastErrorCode, null);
  assert.equal(posts.length, 1);

  const stored = sessions.read(STORE, KEY)!;
  assert.equal(stored.record.state, 'active');
  assert.equal(stored.record.clientId, ISSUED_CLIENT_ID);
  assert.equal(stored.record.active?.access, ACCESS);
  db.close();
});

test('state mismatch -> no token POST at all (wrong variant: exchanging the code before checking state)', async () => {
  const { db, sessions } = openStore();
  const { fetchImpl, posts } = countingFetch(() => {
    throw new Error('token endpoint must not be called');
  });
  const service = createOAuthSessionService({
    spec: makeSpec(),
    store: sessions,
    storeName: STORE,
    key: KEY,
    hostId: HOST_ID,
    fetchImpl,
    jwksFetch: jwksOk(),
  });
  const login = await service.startLogin();
  await hitCallback(login.authorizeUrl, { state: 'wrong-state-value-xxxxx' });
  const status = await login.done;
  assert.notEqual(status.state, 'active');
  assert.equal(status.lastErrorCode, 'state_mismatch');
  assert.equal(posts.length, 0);
  db.close();
});

test('nonce mismatch -> not active (wrong variant: accepting an ID token with a foreign nonce)', async () => {
  const { db, sessions } = openStore();
  const { fetchImpl, posts } = countingFetch(() =>
    new Response(
      JSON.stringify(tokenJson({ id_token: idToken({ nonce: 'foreign-nonce-bbbbbbbb' }) })),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  );
  const service = createOAuthSessionService({
    spec: makeSpec(),
    store: sessions,
    storeName: STORE,
    key: KEY,
    hostId: HOST_ID,
    fetchImpl,
    jwksFetch: jwksOk(),
  });
  const login = await service.startLogin();
  await hitCallback(login.authorizeUrl);
  const status = await login.done;
  assert.notEqual(status.state, 'active');
  assert.equal(status.lastErrorCode, 'nonce_mismatch');
  assert.equal(posts.length, 1);
  const stored = sessions.read(STORE, KEY);
  assert.ok(stored);
  assert.notEqual(stored.record.state, 'active');
  db.close();
});

test('missing issued client id on first registration -> error, no POST (wrong variant: proceeding with bootstrap id as the audience)', async () => {
  const { db, sessions } = openStore();
  const { fetchImpl, posts } = countingFetch(() => {
    throw new Error('token endpoint must not be called');
  });
  const service = createOAuthSessionService({
    spec: makeSpec(),
    store: sessions,
    storeName: STORE,
    key: KEY,
    hostId: HOST_ID,
    fetchImpl,
    jwksFetch: jwksOk(),
  });
  const login = await service.startLogin();
  await hitCallback(login.authorizeUrl, { clientId: null });
  const status = await login.done;
  assert.notEqual(status.state, 'active');
  assert.equal(status.lastErrorCode, 'client_id_missing');
  assert.equal(posts.length, 0);
  db.close();
});

test('re-login uses stored clientId and no firstAuthorizeParams (wrong variant: sending agent_name_hint again)', async () => {
  const { db, sessions } = openStore();
  assert.equal(
    sessions.write(
      STORE,
      KEY,
      activeSeed({ state: 'needs_login', active: null, lastErrorCode: 'invalid_grant' }),
      -1,
    ),
    true,
  );

  let authorizeNonce = '';
  const { fetchImpl, posts } = countingFetch((_url, init) => {
    const body = parseBody(init);
    assert.equal(body.get('client_id'), ISSUED_CLIENT_ID);
    return new Response(
      JSON.stringify(tokenJson({ id_token: idToken({ nonce: authorizeNonce }) })),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });

  const service = createOAuthSessionService({
    spec: makeSpec(),
    store: sessions,
    storeName: STORE,
    key: KEY,
    hostId: HOST_ID,
    fetchImpl,
    jwksFetch: jwksOk(),
  });
  const login = await service.startLogin();
  const auth = new URL(login.authorizeUrl);
  assert.equal(auth.searchParams.get('client_id'), ISSUED_CLIENT_ID);
  assert.equal(auth.searchParams.get('agent_name_hint'), null);
  authorizeNonce = auth.searchParams.get('nonce')!;

  // Re-login callback may omit issued client_id; stored one is used.
  await hitCallback(login.authorizeUrl, { clientId: null });
  const status = await login.done;
  assert.equal(status.state, 'active');
  assert.equal(posts.length, 1);
  db.close();
});

test('login after logout may switch the account (wrong variant: pinning the old sub on an interactive login)', async () => {
  const { db, sessions } = openStore();
  assert.equal(
    sessions.write(STORE, KEY, activeSeed({ state: 'needs_login', active: null, lastErrorCode: 'invalid_grant' }), -1),
    true,
  );
  const oldSub = sessions.read(STORE, KEY)!.record.sub;
  let authorizeNonce = '';
  const { fetchImpl } = countingFetch(() =>
    new Response(JSON.stringify(tokenJson({ id_token: idToken({ nonce: authorizeNonce, sub: 'user-other-account' }) })), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
  const service = createOAuthSessionService({
    spec: makeSpec(), store: sessions, storeName: STORE, key: KEY, hostId: HOST_ID, fetchImpl, jwksFetch: jwksOk(),
  });
  const login = await service.startLogin();
  authorizeNonce = new URL(login.authorizeUrl).searchParams.get('nonce')!;
  await hitCallback(login.authorizeUrl, { clientId: null });
  const status = await login.done;
  assert.notEqual(oldSub, 'user-other-account');
  assert.equal(status.state, 'active');
  assert.equal(status.sub, 'user-other-account');
  db.close();
});

test('a failed code exchange leaves an active session usable (wrong variant: needs_login on a failed login attempt)', async () => {
  const { db, sessions } = openStore();
  assert.equal(sessions.write(STORE, KEY, activeSeed(), -1), true);
  const { fetchImpl } = countingFetch(() =>
    new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400, headers: { 'content-type': 'application/json' } }),
  );
  const service = createOAuthSessionService({
    spec: makeSpec(), store: sessions, storeName: STORE, key: KEY, hostId: HOST_ID, fetchImpl, jwksFetch: jwksOk(),
  });
  const login = await service.startLogin();
  await hitCallback(login.authorizeUrl, { clientId: null });
  const status = await login.done;
  assert.equal(status.state, 'active');
  assert.equal(sessions.read(STORE, KEY)!.record.state, 'active');
  assert.ok(sessions.read(STORE, KEY)!.record.active);
  db.close();
});

test('second startLogin supersedes the first; first callback then fails (wrong variant: two concurrent loopbacks racing)', async () => {
  const { db, sessions } = openStore();
  let authorizeNonce2 = '';
  const { fetchImpl, posts } = countingFetch((_url, init) => {
    void init;
    return new Response(
      JSON.stringify(tokenJson({ id_token: idToken({ nonce: authorizeNonce2 }) })),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
  const service = createOAuthSessionService({
    spec: makeSpec(),
    store: sessions,
    storeName: STORE,
    key: KEY,
    hostId: HOST_ID,
    fetchImpl,
    jwksFetch: jwksOk(),
    loopbackTimeoutMs: 30_000,
  });

  const first = await service.startLogin();
  const firstRedirect = new URL(first.authorizeUrl).searchParams.get('redirect_uri')!;
  const second = await service.startLogin();
  authorizeNonce2 = new URL(second.authorizeUrl).searchParams.get('nonce')!;

  const firstDone = await first.done;
  assert.equal(firstDone.lastErrorCode, 'login_superseded');
  assert.notEqual(firstDone.state, 'active');

  // Hitting the superseded loopback must not activate a session.
  try {
    await fetch(`${firstRedirect}?code=late&state=x&client_id=${ISSUED_CLIENT_ID}`);
  } catch {
    // Connection may already be closed.
  }

  await hitCallback(second.authorizeUrl);
  const secondDone = await second.done;
  assert.equal(secondDone.state, 'active');
  assert.equal(posts.length, 1);
  db.close();
});

test('paste fallback completeCallback runs the same checks; bad state rejected (wrong variant: paste path skipping state)', async () => {
  const { db, sessions } = openStore();
  const { fetchImpl, posts } = countingFetch(() => {
    throw new Error('token endpoint must not be called');
  });
  const service = createOAuthSessionService({
    spec: makeSpec(),
    store: sessions,
    storeName: STORE,
    key: KEY,
    hostId: HOST_ID,
    fetchImpl,
    jwksFetch: jwksOk(),
  });
  const login = await service.startLogin();
  const redirectUri = new URL(login.authorizeUrl).searchParams.get('redirect_uri')!;
  const bad = `${redirectUri}?code=c1&state=bad-state&client_id=${ISSUED_CLIENT_ID}`;
  const status = await service.completeCallback(bad);
  assert.equal(status.lastErrorCode, 'state_mismatch');
  assert.notEqual(status.state, 'active');
  assert.equal(posts.length, 0);

  // done settles the same way
  const doneStatus = await login.done;
  assert.equal(doneStatus.lastErrorCode, 'state_mismatch');
  db.close();
});

test('JWKS down at login -> pending; getAccessToken with JWKS up -> active without a second token POST (wrong variant: re-exchanging the code)', async () => {
  const { db, sessions } = openStore();
  let authorizeNonce = '';
  let jwks: JwksFetch = jwksDown();
  const { fetchImpl, posts } = countingFetch(() =>
    new Response(
      JSON.stringify(tokenJson({ id_token: idToken({ nonce: authorizeNonce }) })),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  );

  const service = createOAuthSessionService({
    spec: makeSpec(),
    store: sessions,
    storeName: STORE,
    key: KEY,
    hostId: HOST_ID,
    fetchImpl,
    jwksFetch: async (url) => jwks(url),
  });

  const login = await service.startLogin();
  authorizeNonce = new URL(login.authorizeUrl).searchParams.get('nonce')!;
  await hitCallback(login.authorizeUrl);
  const afterLogin = await login.done;
  assert.equal(afterLogin.state, 'pending');
  assert.equal(afterLogin.lastErrorCode, 'jwks_unavailable');
  assert.equal(posts.length, 1);

  jwks = jwksOk();
  const token = await service.getAccessToken();
  assert.equal(token.ok, true);
  if (token.ok) {
    assert.equal(token.accessToken, ACCESS);
  }
  assert.equal(posts.length, 1, 'no second token POST');
  const st = await service.status();
  assert.equal(st.state, 'active');
  db.close();
});

test('status never contains token strings (wrong variant: leaking access/refresh into status JSON)', async () => {
  const { db, sessions } = openStore();
  let authorizeNonce = '';
  const { fetchImpl } = countingFetch(() =>
    new Response(
      JSON.stringify(tokenJson({ id_token: idToken({ nonce: authorizeNonce }) })),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  );
  const service = createOAuthSessionService({
    spec: makeSpec(),
    store: sessions,
    storeName: STORE,
    key: KEY,
    hostId: HOST_ID,
    fetchImpl,
    jwksFetch: jwksOk(),
  });
  const login = await service.startLogin();
  authorizeNonce = new URL(login.authorizeUrl).searchParams.get('nonce')!;
  await hitCallback(login.authorizeUrl);
  await login.done;

  const status: OAuthSessionStatus = await service.status();
  const dumped = JSON.stringify(status);
  assert.doesNotMatch(dumped, new RegExp(ACCESS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(dumped, new RegExp(REFRESH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(status.state, 'active');
  assert.ok(!('access' in status));
  assert.ok(!('refresh' in status));
  assert.ok(!('accessToken' in status));
  db.close();
});

test('logout clears tokens and keeps clientId (wrong variant: wiping clientId so re-login looks like first registration)', async () => {
  const { db, sessions } = openStore();
  let authorizeNonce = '';
  const { fetchImpl } = countingFetch((url, init) => {
    if (String(url).endsWith('/revoke')) {
      return new Response(null, { status: 200 });
    }
    return new Response(
      JSON.stringify(tokenJson({ id_token: idToken({ nonce: authorizeNonce }) })),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
  const service = createOAuthSessionService({
    spec: makeSpec(),
    store: sessions,
    storeName: STORE,
    key: KEY,
    hostId: HOST_ID,
    fetchImpl,
    jwksFetch: jwksOk(),
  });
  const login = await service.startLogin();
  authorizeNonce = new URL(login.authorizeUrl).searchParams.get('nonce')!;
  await hitCallback(login.authorizeUrl);
  await login.done;

  const out = await service.logout();
  assert.equal(out.remoteConfirmed, true);
  const stored = sessions.read(STORE, KEY)!;
  assert.equal(stored.record.state, 'revoked');
  assert.equal(stored.record.active, null);
  assert.equal(stored.record.pending, null);
  assert.equal(stored.record.clientId, ISSUED_CLIENT_ID);
  assert.equal(stored.record.hostId, HOST_ID);

  // Next startLogin is a re-login (no firstAuthorizeParams).
  const again = await service.startLogin();
  const auth = new URL(again.authorizeUrl);
  assert.equal(auth.searchParams.get('client_id'), ISSUED_CLIENT_ID);
  assert.equal(auth.searchParams.get('agent_name_hint'), null);
  const redirectUri = auth.searchParams.get('redirect_uri')!;
  await service.completeCallback(`${redirectUri}?code=x&state=bad&client_id=${ISSUED_CLIENT_ID}`);
  db.close();
});

test('a refused token POST with no stored session is logged (code only) and shown by status() (wrong variant: lastErrorCode null, nothing logged)', async () => {
  const { db, sessions } = openStore();
  const SECRET_CODE = 'auth-code-MUST-NOT-LEAK';
  const { fetchImpl, posts } = countingFetch(() => {
    throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
  });
  const service = createOAuthSessionService({
    spec: makeSpec(), store: sessions, storeName: STORE, key: KEY, hostId: HOST_ID, fetchImpl, jwksFetch: jwksOk(),
  });
  const logged: string[] = [];
  const original = { warn: console.warn, log: console.log, error: console.error, info: console.info };
  for (const k of ['warn', 'log', 'error', 'info'] as const) {
    console[k] = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  }
  let status: OAuthSessionStatus;
  try {
    assert.equal((await service.status()).lastErrorCode, null, 'nothing attempted yet');
    const login = await service.startLogin();
    await hitCallback(login.authorizeUrl, { code: SECRET_CODE });
    assert.equal((await login.done).lastErrorCode, 'network_error');
    status = await service.status();
  } finally {
    Object.assign(console, original);
  }
  assert.equal(posts.length, 1);
  assert.equal(sessions.read(STORE, KEY), null, 'no record was written');
  assert.equal(status.state, 'needs_login');
  assert.equal(status.lastErrorCode, 'network_error');
  const text = logged.join('\n');
  assert.match(text, /network_error/);
  assert.match(text, /ECONNREFUSED/, 'the cause code helps diagnose a refused POST');
  assert.equal(text.includes(SECRET_CODE), false, 'never the authorization code');
  assert.equal(/https?:\/\//.test(text), false, 'never a URL');
  db.close();
});

test('a later successful login clears the attempt error status() showed (wrong variant: a stale error after sign-in)', async () => {
  const { db, sessions } = openStore();
  let fail = true;
  let authorizeNonce = '';
  const { fetchImpl } = countingFetch(() => {
    if (fail) return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify(tokenJson({ id_token: idToken({ nonce: authorizeNonce }) })), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const service = createOAuthSessionService({
    spec: makeSpec(), store: sessions, storeName: STORE, key: KEY, hostId: HOST_ID, fetchImpl, jwksFetch: jwksOk(),
  });
  const original = console.warn;
  console.warn = () => {};
  try {
    const first = await service.startLogin();
    await hitCallback(first.authorizeUrl);
    await first.done;
    assert.equal((await service.status()).lastErrorCode, 'invalid_grant');
    fail = false;
    const second = await service.startLogin();
    assert.equal((await service.status()).lastErrorCode, null, 'a new attempt starts clean');
    authorizeNonce = new URL(second.authorizeUrl).searchParams.get('nonce')!;
    await hitCallback(second.authorizeUrl);
    assert.equal((await second.done).state, 'active');
  } finally {
    console.warn = original;
  }
  const status = await service.status();
  assert.equal(status.state, 'active');
  assert.equal(status.lastErrorCode, null);
  db.close();
});
