/**
 * P12 S2 — PKCE S256, state/nonce, timing-safe string compare.
 *
 * Provider-neutral: no URL or provider name lives here.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const VERIFIER_BYTES = 32;
/** >= 128 bit of entropy for state and nonce. */
const STATE_BYTES = 16;

export interface PkcePair {
  readonly verifier: string;
  readonly challenge: string;
  readonly method: 'S256';
}

/** base64url(SHA256(verifier)) per RFC 7636 S256. */
export function s256Challenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest().toString('base64url');
}

/** Fresh PKCE verifier (43 chars) and S256 challenge. */
export function createPkce(): PkcePair {
  const verifier = randomBytes(VERIFIER_BYTES).toString('base64url');
  return { verifier, challenge: s256Challenge(verifier), method: 'S256' };
}

export function randomState(): string {
  return randomBytes(STATE_BYTES).toString('base64url');
}

export function randomNonce(): string {
  return randomBytes(STATE_BYTES).toString('base64url');
}

/** Constant-time equality for equal-length strings; false when lengths differ. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}
