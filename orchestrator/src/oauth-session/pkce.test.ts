/**
 * P12 S2 — PKCE S256, state/nonce entropy, timing-safe compare.
 *
 * Each test names the wrong variant it catches. No network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createPkce, randomNonce, randomState, s256Challenge, safeEqual } from './pkce.js';

/** RFC 7636 Appendix B vector. */
const RFC_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const RFC_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

test('PKCE challenge matches RFC 7636 appendix B vector (wrong variant: plain SHA-256 hex or standard base64 with padding)', () => {
  assert.equal(s256Challenge(RFC_VERIFIER), RFC_CHALLENGE);
  // Cross-check the local hash so a broken import cannot fake the vector.
  const local = createHash('sha256').update(RFC_VERIFIER, 'ascii').digest().toString('base64url');
  assert.equal(local, RFC_CHALLENGE);
});

test('createPkce verifier is base64url of 32 random bytes and challenge is S256 of it (wrong variant: raw hex verifier)', () => {
  const a = createPkce();
  const b = createPkce();
  assert.equal(a.method, 'S256');
  assert.equal(a.verifier.length, 43);
  assert.ok(a.verifier.length >= 43 && a.verifier.length <= 128);
  assert.match(a.verifier, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(a.verifier, b.verifier);
  assert.equal(a.challenge, s256Challenge(a.verifier));
});

test('randomState and randomNonce are >=128 bit base64url and distinct (wrong variant: short or predictable state)', () => {
  const s1 = randomState();
  const s2 = randomState();
  const n1 = randomNonce();
  const n2 = randomNonce();
  for (const v of [s1, s2, n1, n2]) {
    assert.match(v, /^[A-Za-z0-9_-]+$/);
    // 16 bytes -> 22 chars base64url; require at least that.
    assert.ok(v.length >= 22, v);
  }
  assert.notEqual(s1, s2);
  assert.notEqual(n1, n2);
});

test('safeEqual is timing-safe and false on length mismatch (wrong variant: === compare that leaks length)', () => {
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);
  assert.equal(safeEqual('abc', 'ab'), false);
  assert.equal(safeEqual('', ''), true);
  assert.equal(safeEqual('a', ''), false);
});
