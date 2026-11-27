/**
 * P12 S2 — ID-token verification (RS256 via node:crypto), authorize URL, callback parse.
 *
 * Every URL, host, scope and algorithm comes from the spec object. This module
 * names no provider.
 */
import { createPublicKey, verify as cryptoVerify, type JsonWebKey as CryptoJwk } from 'node:crypto';
import type { OAuthSessionSpec } from './types.js';
import { safeEqual } from './pkce.js';

const CLOCK_SKEW_SEC = 60;
const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;

/** JWK as returned by a JWKS document (node crypto shape). */
export type Jwk = CryptoJwk & { kid?: string; use?: string; alg?: string };

export class OidcError extends Error {
  readonly code: string;
  readonly providerError?: string;

  constructor(code: string, message?: string, options?: { providerError?: string }) {
    super(message ?? code);
    this.name = 'OidcError';
    this.code = code;
    if (options?.providerError !== undefined) this.providerError = options.providerError;
  }
}

export type JwksFetch = (url: string) => Promise<{ keys: readonly Jwk[] }>;

export interface IdTokenClaims {
  readonly sub: string;
  readonly iss: string;
  readonly aud: string | readonly string[];
  readonly exp: number;
  readonly iat: number;
  readonly nonce?: string;
  readonly azp?: string;
  readonly [key: string]: unknown;
}

export interface VerifyIdTokenOptions {
  readonly spec: OAuthSessionSpec;
  readonly jwksFetch: JwksFetch;
  /** Present on login; omitted on refresh (nonce/azp not required). */
  readonly expectedNonce?: string;
  /** On refresh: when set, must equal the token `sub`. */
  readonly expectedSub?: string;
  readonly clientId: string;
  /** Unix seconds (JWT clock). */
  readonly now: number;
}

type CacheEntry = { readonly jwk: Jwk; readonly expiresAt: number };

/** JWKS entries keyed by `${jwksUrl}\0${kid}`. */
const jwksCache = new Map<string, CacheEntry>();

function cacheKey(jwksUrl: string, kid: string): string {
  return `${jwksUrl}\0${kid}`;
}

function decodeJsonPart(part: string): unknown {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as unknown;
  } catch {
    throw new OidcError('invalid_token', 'JWT part is not JSON');
  }
}

function audienceIncludes(aud: unknown, clientId: string): boolean {
  if (typeof aud === 'string') return aud === clientId;
  if (Array.isArray(aud)) return aud.some((a) => a === clientId);
  return false;
}

function assertJwksUrl(spec: OAuthSessionSpec): URL {
  let url: URL;
  try {
    url = new URL(spec.endpoints.jwks);
  } catch {
    throw new OidcError('jwks_host', 'JWKS URL is not absolute');
  }
  if (url.protocol !== 'https:') {
    throw new OidcError('jwks_host', 'JWKS URL must be https');
  }
  if (url.hostname !== spec.allowedJwksHost) {
    throw new OidcError('jwks_host', 'JWKS host is not allowed');
  }
  return url;
}

function isRsaSigKey(jwk: Jwk): boolean {
  if (jwk.kty !== 'RSA') return false;
  if (jwk.use !== undefined && jwk.use !== 'sig') return false;
  if (jwk.alg !== undefined && jwk.alg !== 'RS256') return false;
  return true;
}

async function resolveKey(
  kid: string,
  jwksUrl: string,
  jwksFetch: JwksFetch,
  nowMs: number,
): Promise<Jwk> {
  const hit = jwksCache.get(cacheKey(jwksUrl, kid));
  if (hit && hit.expiresAt > nowMs) return hit.jwk;

  // Unknown or expired kid: fetch once (refetch on unknown kid even if other kids are warm).
  let doc: { keys: readonly Jwk[] };
  try {
    doc = await jwksFetch(jwksUrl);
  } catch {
    throw new OidcError('jwks_unavailable', 'JWKS fetch failed');
  }
  if (!doc || !Array.isArray(doc.keys)) {
    throw new OidcError('jwks_unavailable', 'JWKS document missing keys');
  }

  const expiresAt = nowMs + JWKS_CACHE_TTL_MS;
  for (const key of doc.keys) {
    const keyKid = typeof key.kid === 'string' ? key.kid : undefined;
    if (!keyKid) continue;
    jwksCache.set(cacheKey(jwksUrl, keyKid), { jwk: key, expiresAt });
  }

  const found = jwksCache.get(cacheKey(jwksUrl, kid));
  if (!found || found.expiresAt <= nowMs) {
    throw new OidcError('kid_mismatch', 'no JWKS key for kid');
  }
  return found.jwk;
}

/** Verify an ID token. Throws OidcError with a stable `code`. */
export async function verifyIdToken(
  idToken: string,
  options: VerifyIdTokenOptions,
): Promise<IdTokenClaims> {
  const { spec, jwksFetch, expectedNonce, expectedSub, clientId, now } = options;

  const parts = idToken.split('.');
  if (parts.length !== 3) throw new OidcError('invalid_token', 'JWT must have three parts');
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];

  const header = decodeJsonPart(headerPart);
  if (!header || typeof header !== 'object' || Array.isArray(header)) {
    throw new OidcError('invalid_token', 'JWT header is not an object');
  }
  const alg = (header as { alg?: unknown }).alg;
  if (typeof alg !== 'string' || !spec.allowedAlgorithms.includes(alg) || /^(none|HS\d+)$/i.test(alg)) {
    // Reject before any key material is touched (alg none / HS* confusion).
    throw new OidcError('alg_not_allowed', 'algorithm not allowed');
  }

  const kid = (header as { kid?: unknown }).kid;
  if (typeof kid !== 'string' || kid.length === 0) {
    throw new OidcError('kid_mismatch', 'kid missing');
  }

  const jwksUrl = assertJwksUrl(spec);
  const jwk = await resolveKey(kid, jwksUrl.href, jwksFetch, Date.now());
  if (!isRsaSigKey(jwk)) {
    throw new OidcError('kid_mismatch', 'JWKS key is not an RSA sig key');
  }

  let key;
  try {
    key = createPublicKey({ key: jwk, format: 'jwk' });
  } catch {
    throw new OidcError('invalid_token', 'JWKS key could not be imported');
  }

  let signature: Buffer;
  try {
    signature = Buffer.from(signaturePart, 'base64url');
  } catch {
    throw new OidcError('bad_signature', 'signature encoding');
  }
  const signingInput = Buffer.from(`${headerPart}.${payloadPart}`, 'utf8');
  const ok = cryptoVerify('RSA-SHA256', signingInput, key, signature);
  if (!ok) throw new OidcError('bad_signature', 'signature mismatch');

  const payload = decodeJsonPart(payloadPart);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new OidcError('invalid_token', 'JWT payload is not an object');
  }
  const claims = payload as Record<string, unknown>;

  if (claims.iss !== spec.issuer) {
    throw new OidcError('iss_mismatch', 'issuer mismatch');
  }
  if (!audienceIncludes(claims.aud, clientId)) {
    throw new OidcError('aud_mismatch', 'audience mismatch');
  }

  // azp is optional; when present it must equal the client id (login and refresh).
  if (typeof claims.azp === 'string' && claims.azp !== clientId) {
    throw new OidcError('azp_mismatch', 'azp mismatch');
  }

  if (typeof claims.exp !== 'number' || !(claims.exp > now - CLOCK_SKEW_SEC)) {
    throw new OidcError('expired', 'token expired');
  }
  if (typeof claims.iat !== 'number' || !(claims.iat <= now + CLOCK_SKEW_SEC)) {
    throw new OidcError('invalid_token', 'iat in the future');
  }
  if (typeof claims.sub !== 'string' || claims.sub.length === 0) {
    throw new OidcError('missing_sub', 'sub missing');
  }

  // Login requires nonce; refresh (expectedNonce omitted) does not.
  if (expectedNonce !== undefined) {
    if (typeof claims.nonce !== 'string' || !safeEqual(claims.nonce, expectedNonce)) {
      throw new OidcError('nonce_mismatch', 'nonce mismatch');
    }
  }

  if (expectedSub !== undefined && claims.sub !== expectedSub) {
    throw new OidcError('sub_changed', 'subject changed');
  }

  return claims as IdTokenClaims;
}

/** Scopes from `requiredGrantedScopes` that are absent from the token response. */
export function checkGrantedScopes(
  tokenResponseScope: string,
  requiredGrantedScopes: readonly string[],
): string[] {
  const granted = new Set(tokenResponseScope.split(/\s+/).filter(Boolean));
  return requiredGrantedScopes.filter((s) => !granted.has(s));
}

export interface BuildAuthorizeUrlOptions {
  readonly spec: OAuthSessionSpec;
  readonly clientId?: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly nonce: string;
  readonly challenge: string;
  readonly hostId: string;
  readonly firstRegistration: boolean;
}

/** Build the authorization-endpoint URL from the spec and PKCE values. */
export function buildAuthorizeUrl(options: BuildAuthorizeUrlOptions): URL {
  const { spec, redirectUri, state, nonce, challenge, hostId, firstRegistration } = options;
  const url = new URL(spec.endpoints.authorization);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', spec.scopes.join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (spec.resource) url.searchParams.set('resource', spec.resource);

  const reg = spec.clientRegistration;
  if (reg.mode === 'dynamic') {
    const clientId = firstRegistration ? reg.bootstrapClientId : (options.clientId ?? '');
    url.searchParams.set('client_id', clientId);
    if (reg.hostIdParam) url.searchParams.set(reg.hostIdParam, hostId);
    if (firstRegistration) {
      for (const [key, value] of Object.entries(reg.firstAuthorizeParams)) {
        url.searchParams.set(key, value);
      }
    }
  } else {
    url.searchParams.set('client_id', options.clientId ?? reg.clientId);
  }

  return url;
}

export interface ParseCallbackOptions {
  readonly expectedState: string;
  readonly firstRegistration: boolean;
  readonly storedClientId?: string;
  readonly spec: OAuthSessionSpec;
}

/**
 * Parse the loopback (or pasted) callback URL.
 * Order: state first, then provider error, then code / issued client id.
 */
export function parseCallback(
  callbackUrl: URL | string,
  options: ParseCallbackOptions,
): { code: string; clientId: string } {
  const { expectedState, firstRegistration, storedClientId, spec } = options;
  const url = typeof callbackUrl === 'string' ? new URL(callbackUrl) : callbackUrl;
  const state = url.searchParams.get('state') ?? '';

  // State first — even when an error param is present.
  if (!safeEqual(state, expectedState)) {
    throw new OidcError('state_mismatch', 'state mismatch');
  }

  const error = url.searchParams.get('error');
  if (error) {
    throw new OidcError('provider_error', 'provider returned an error', { providerError: error });
  }

  const code = url.searchParams.get('code');
  if (!code) throw new OidcError('invalid_token', 'authorization code missing');

  const reg = spec.clientRegistration;
  if (reg.mode === 'dynamic') {
    const issued = url.searchParams.get(reg.issuedClientIdParam);
    if (firstRegistration) {
      if (!issued) throw new OidcError('client_id_missing', 'issued client id missing');
      return { code, clientId: issued };
    }
    if (issued) {
      if (!storedClientId || issued !== storedClientId) {
        throw new OidcError('client_id_mismatch', 'issued client id differs from stored');
      }
      return { code, clientId: issued };
    }
    if (!storedClientId) throw new OidcError('client_id_missing', 'stored client id missing');
    return { code, clientId: storedClientId };
  }

  const clientId = storedClientId ?? reg.clientId;
  return { code, clientId };
}

/** Test helper: clear the JWKS kid cache. */
export function clearJwksCacheForTests(): void {
  jwksCache.clear();
}
