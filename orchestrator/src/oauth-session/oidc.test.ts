/**
 * P12 S2 — ID-token verification, authorize URL, callback parse, granted scopes.
 *
 * Each test names the wrong variant it catches. RSA keys from generateKeyPairSync;
 * no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateKeyPairSync,
  createHmac,
  sign,
  type KeyObject,
} from 'node:crypto';
import {
  OidcError,
  buildAuthorizeUrl,
  checkGrantedScopes,
  clearJwksCacheForTests,
  parseCallback,
  verifyIdToken,
  type Jwk,
  type JwksFetch,
} from './oidc.js';
import type { OAuthSessionSpec } from './types.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = publicKey.export({ format: 'jwk' }) as Jwk;
publicJwk.kid = 'test-kid-1';
publicJwk.use = 'sig';
publicJwk.alg = 'RS256';

const ISSUER = 'https://issuer.example';
const JWKS_HOST = 'issuer.example';
const CLIENT_ID = 'client-test-1';
const NOW = 1_700_000_000; // unix seconds

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function base64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function signRs256(header: Record<string, unknown>, payload: Record<string, unknown>, key: KeyObject = privateKey): string {
  const h = base64urlJson(header);
  const p = base64urlJson(payload);
  const data = `${h}.${p}`;
  const sig = sign('RSA-SHA256', Buffer.from(data, 'utf8'), key);
  return `${data}.${base64url(sig)}`;
}

function validClaims(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    sub: 'subject-1',
    aud: CLIENT_ID,
    exp: NOW + 3600,
    iat: NOW - 10,
    nonce: 'nonce-value-aaaaaaaa',
    azp: CLIENT_ID,
    ...over,
  };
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
    allowedJwksHost: JWKS_HOST,
    allowedAlgorithms: ['RS256'],
    ...over,
  };
}

function jwksFetchOf(keys: Jwk[]): JwksFetch {
  return async () => ({ keys });
}

async function verify(
  token: string,
  over: {
    spec?: OAuthSessionSpec;
    jwksFetch?: JwksFetch;
    expectedNonce?: string;
    expectedSub?: string;
    clientId?: string;
    now?: number;
  } = {},
) {
  return verifyIdToken(token, {
    spec: over.spec ?? makeSpec(),
    jwksFetch: over.jwksFetch ?? jwksFetchOf([publicJwk]),
    expectedNonce: over.expectedNonce,
    expectedSub: over.expectedSub,
    clientId: over.clientId ?? CLIENT_ID,
    now: over.now ?? NOW,
  });
}

function assertCode(err: unknown, code: string): asserts err is OidcError {
  assert.ok(err instanceof OidcError, `expected OidcError, got ${err}`);
  assert.equal(err.code, code);
}

// --- verifyIdToken -----------------------------------------------------------

test('verifyIdToken accepts a valid RS256 token (happy path)', async () => {
  const token = signRs256({ alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' }, validClaims());
  const claims = await verify(token, { expectedNonce: 'nonce-value-aaaaaaaa' });
  assert.equal(claims.sub, 'subject-1');
  assert.equal(claims.iss, ISSUER);
});

test('alg none is rejected before any key use (wrong variant: unsigned JWT with alg none)', async () => {
  const h = base64urlJson({ alg: 'none', typ: 'JWT' });
  const p = base64urlJson(validClaims());
  const token = `${h}.${p}.`;
  let fetchCount = 0;
  await assert.rejects(
    () =>
      verify(token, {
        jwksFetch: async () => {
          fetchCount += 1;
          return { keys: [publicJwk] };
        },
        expectedNonce: 'nonce-value-aaaaaaaa',
      }),
    (err: unknown) => {
      assertCode(err, 'alg_not_allowed');
      return true;
    },
  );
  assert.equal(fetchCount, 0);
});

test('HS256 signed with the RSA public key bytes is rejected (wrong variant: alg confusion)', async () => {
  const header = base64urlJson({ alg: 'HS256', kid: publicJwk.kid, typ: 'JWT' });
  const payload = base64urlJson(validClaims());
  const data = `${header}.${payload}`;
  // Classic confusion: HMAC with the PEM/SPKI public key bytes as the secret.
  const pubDer = publicKey.export({ type: 'spki', format: 'der' });
  const sig = createHmac('sha256', pubDer).update(data, 'utf8').digest();
  const token = `${data}.${base64url(sig)}`;
  let fetchCount = 0;
  await assert.rejects(
    () =>
      verify(token, {
        jwksFetch: async () => {
          fetchCount += 1;
          return { keys: [publicJwk] };
        },
        expectedNonce: 'nonce-value-aaaaaaaa',
      }),
    (err: unknown) => {
      assertCode(err, 'alg_not_allowed');
      return true;
    },
  );
  assert.equal(fetchCount, 0);
});

test('wrong kid is rejected (wrong variant: token kid not in JWKS)', async () => {
  const token = signRs256({ alg: 'RS256', kid: 'other-kid', typ: 'JWT' }, validClaims());
  await assert.rejects(
    () => verify(token, { expectedNonce: 'nonce-value-aaaaaaaa' }),
    (err: unknown) => {
      assertCode(err, 'kid_mismatch');
      return true;
    },
  );
});

test('wrong signature is rejected (wrong variant: payload tampered after signing)', async () => {
  const token = signRs256({ alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' }, validClaims());
  const [h, , s] = token.split('.');
  const tampered = `${h}.${base64urlJson(validClaims({ sub: 'attacker' }))}.${s}`;
  await assert.rejects(
    () => verify(tampered, { expectedNonce: 'nonce-value-aaaaaaaa' }),
    (err: unknown) => {
      assertCode(err, 'bad_signature');
      return true;
    },
  );
});

test('wrong iss is rejected (wrong variant: token from another issuer)', async () => {
  const token = signRs256(
    { alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' },
    validClaims({ iss: 'https://other.example' }),
  );
  await assert.rejects(
    () => verify(token, { expectedNonce: 'nonce-value-aaaaaaaa' }),
    (err: unknown) => {
      assertCode(err, 'iss_mismatch');
      return true;
    },
  );
});

test('aud mismatch is rejected (wrong variant: audience is another client)', async () => {
  const token = signRs256(
    { alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' },
    validClaims({ aud: 'other-client' }),
  );
  await assert.rejects(
    () => verify(token, { expectedNonce: 'nonce-value-aaaaaaaa' }),
    (err: unknown) => {
      assertCode(err, 'aud_mismatch');
      return true;
    },
  );
});

test('azp mismatch is rejected (wrong variant: authorized party is another client)', async () => {
  const token = signRs256(
    { alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' },
    validClaims({ azp: 'other-client' }),
  );
  await assert.rejects(
    () => verify(token, { expectedNonce: 'nonce-value-aaaaaaaa' }),
    (err: unknown) => {
      assertCode(err, 'azp_mismatch');
      return true;
    },
  );
});

test('nonce mismatch is rejected on login (wrong variant: replayed id token)', async () => {
  const token = signRs256({ alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' }, validClaims());
  await assert.rejects(
    () => verify(token, { expectedNonce: 'different-nonce-bbbbbbbb' }),
    (err: unknown) => {
      assertCode(err, 'nonce_mismatch');
      return true;
    },
  );
});

test('expired token is rejected (wrong variant: exp in the past beyond skew)', async () => {
  const token = signRs256(
    { alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' },
    validClaims({ exp: NOW - 120 }),
  );
  await assert.rejects(
    () => verify(token, { expectedNonce: 'nonce-value-aaaaaaaa' }),
    (err: unknown) => {
      assertCode(err, 'expired');
      return true;
    },
  );
});

test('missing sub is rejected (wrong variant: empty or absent subject)', async () => {
  const token = signRs256(
    { alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' },
    validClaims({ sub: '' }),
  );
  await assert.rejects(
    () => verify(token, { expectedNonce: 'nonce-value-aaaaaaaa' }),
    (err: unknown) => {
      assertCode(err, 'missing_sub');
      return true;
    },
  );
});

test('JWKS URL on another host is rejected (wrong variant: keys from a foreign host)', async () => {
  const spec = makeSpec({
    endpoints: {
      authorization: `${ISSUER}/authorize`,
      token: `${ISSUER}/token`,
      revocation: `${ISSUER}/revoke`,
      jwks: 'https://evil.example/.well-known/jwks.json',
    },
  });
  const token = signRs256({ alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' }, validClaims());
  await assert.rejects(
    () => verify(token, { spec, expectedNonce: 'nonce-value-aaaaaaaa' }),
    (err: unknown) => {
      assertCode(err, 'jwks_host');
      return true;
    },
  );
});

test('JWKS fetch failure yields jwks_unavailable, not invalid token (wrong variant: treating outage as bad token)', async () => {
  clearJwksCacheForTests();
  const token = signRs256({ alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' }, validClaims());
  await assert.rejects(
    () =>
      verify(token, {
        jwksFetch: async () => {
          throw new Error('network down');
        },
        expectedNonce: 'nonce-value-aaaaaaaa',
      }),
    (err: unknown) => {
      assertCode(err, 'jwks_unavailable');
      return true;
    },
  );
});

test('refresh path without nonce is ok but changed sub yields sub_changed (wrong variant: accepting another account after refresh)', async () => {
  const token = signRs256(
    { alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' },
    validClaims({ nonce: undefined, azp: undefined }),
  );
  // Strip undefined keys from JSON by rebuilding without them.
  const clean = signRs256(
    { alg: 'RS256', kid: publicJwk.kid, typ: 'JWT' },
    { iss: ISSUER, sub: 'subject-1', aud: CLIENT_ID, exp: NOW + 3600, iat: NOW - 10 },
  );
  void token;
  const claims = await verify(clean); // no expectedNonce → refresh path
  assert.equal(claims.sub, 'subject-1');

  await assert.rejects(
    () => verify(clean, { expectedSub: 'other-subject' }),
    (err: unknown) => {
      assertCode(err, 'sub_changed');
      return true;
    },
  );
});

// --- checkGrantedScopes ------------------------------------------------------

test('checkGrantedScopes returns the missing required scopes', () => {
  assert.deepEqual(checkGrantedScopes('openid resource.invoke', ['resource.invoke']), []);
  assert.deepEqual(checkGrantedScopes('openid', ['resource.invoke']), ['resource.invoke']);
  assert.deepEqual(checkGrantedScopes('a b', ['a', 'c']), ['c']);
});

// --- buildAuthorizeUrl -------------------------------------------------------

test('authorize URL contains firstAuthorizeParams only on first registration (wrong variant: hint sent on every login)', () => {
  const spec = makeSpec();
  const common = {
    spec,
    redirectUri: 'http://127.0.0.1:9/auth/callback',
    state: 'state-1',
    nonce: 'nonce-1',
    challenge: 'challenge-1',
    hostId: 'host-1',
  };
  const first = buildAuthorizeUrl({ ...common, firstRegistration: true });
  assert.equal(first.searchParams.get('client_id'), 'bootstrap_client');
  assert.equal(first.searchParams.get('agent_name_hint'), 'TestAgent');
  assert.equal(first.searchParams.get('ext_agent_host_id'), 'host-1');
  assert.equal(first.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(first.searchParams.get('code_challenge'), 'challenge-1');
  assert.equal(first.searchParams.get('resource'), 'https://api.example/v1');
  assert.ok(first.searchParams.get('scope')?.includes('openid'));

  const again = buildAuthorizeUrl({
    ...common,
    clientId: 'issued_client_1',
    firstRegistration: false,
  });
  assert.equal(again.searchParams.get('client_id'), 'issued_client_1');
  assert.equal(again.searchParams.get('agent_name_hint'), null);
  assert.equal(again.searchParams.get('ext_agent_host_id'), 'host-1');
});

// --- parseCallback -----------------------------------------------------------

test('callback with wrong state AND error param yields state_mismatch (wrong variant: preferring provider error over state)', () => {
  const spec = makeSpec();
  const url = new URL('http://127.0.0.1:9/auth/callback?state=wrong&error=access_denied&code=abc');
  assert.throws(
    () =>
      parseCallback(url, {
        expectedState: 'expected-state-value',
        firstRegistration: true,
        spec,
      }),
    (err: unknown) => {
      assertCode(err, 'state_mismatch');
      return true;
    },
  );
});

test('first registration without client id yields client_id_missing (wrong variant: continuing without issued id)', () => {
  const spec = makeSpec();
  const url = new URL('http://127.0.0.1:9/auth/callback?state=st&code=the-code');
  assert.throws(
    () =>
      parseCallback(url, {
        expectedState: 'st',
        firstRegistration: true,
        spec,
      }),
    (err: unknown) => {
      assertCode(err, 'client_id_missing');
      return true;
    },
  );
});

test('re-login with different client id yields client_id_mismatch (wrong variant: silently switching clients)', () => {
  const spec = makeSpec();
  const url = new URL('http://127.0.0.1:9/auth/callback?state=st&code=the-code&client_id=other-client');
  assert.throws(
    () =>
      parseCallback(url, {
        expectedState: 'st',
        firstRegistration: false,
        storedClientId: 'stored-client',
        spec,
      }),
    (err: unknown) => {
      assertCode(err, 'client_id_mismatch');
      return true;
    },
  );
});

test('parseCallback returns code and client id on success; re-login may omit issued id', () => {
  const spec = makeSpec();
  const first = parseCallback(new URL('http://127.0.0.1:9/auth/callback?state=st&code=c1&client_id=issued-1'), {
    expectedState: 'st',
    firstRegistration: true,
    spec,
  });
  assert.deepEqual(first, { code: 'c1', clientId: 'issued-1' });

  const again = parseCallback(new URL('http://127.0.0.1:9/auth/callback?state=st&code=c2'), {
    expectedState: 'st',
    firstRegistration: false,
    storedClientId: 'issued-1',
    spec,
  });
  assert.deepEqual(again, { code: 'c2', clientId: 'issued-1' });
});

test('provider error after matching state yields provider_error without echoing description tokens', () => {
  const spec = makeSpec();
  const url = new URL(
    'http://127.0.0.1:9/auth/callback?state=st&error=access_denied&error_description=secret-token-value',
  );
  assert.throws(
    () =>
      parseCallback(url, {
        expectedState: 'st',
        firstRegistration: false,
        storedClientId: 'issued-1',
        spec,
      }),
    (err: unknown) => {
      assertCode(err, 'provider_error');
      assert.ok(err instanceof OidcError);
      assert.equal(err.providerError, 'access_denied');
      assert.doesNotMatch(err.message, /secret-token-value/);
      return true;
    },
  );
});

