/**
 * P12 S0 — the provider-neutral OAuth session contract.
 *
 * A provider plugin that signs in through OAuth/OIDC (authorization code + PKCE on a
 * loopback redirect, rotating refresh tokens) hands the core an `OAuthSessionSpec`:
 * pure data, every URL and claim rule supplied by the plugin. The core names no
 * provider (backends/no-provider-names.test.ts) and holds no default endpoint.
 *
 * Refresh follows "seal, verify, release": a token set coming back from the token
 * endpoint is sealed as `pending` before anything uses it, verified, and only then
 * promoted to `active`. The transitions below are data so the store (S1) and the
 * refresh path (S3) check the same table.
 */

import { z } from 'zod';

// ---------------------------------------------------------------------------
// States and transitions

/**
 * active       a verified token set is in use
 * pending      a token set is sealed but not verified yet (login or refresh result)
 * exchanging   a refresh exchange is in flight under a lease; the old set is kept
 * needs_login  no usable set; the person must sign in again (client/host ids kept)
 * revoked      signed out; no tokens
 */
export const OAUTH_SESSION_STATES = ['active', 'pending', 'exchanging', 'needs_login', 'revoked'] as const;
export type OAuthSessionState = (typeof OAUTH_SESSION_STATES)[number];

/**
 * Allowed transitions. Reading guide:
 *  - login: needs_login | revoked | active -> pending (code exchanged, sealed at once)
 *  - refresh: active -> exchanging -> pending -> active
 *  - exchanging without a sealed pending set (crash, expired lease, terminal error)
 *    -> needs_login; never a second exchange
 *  - exchanging -> active is only a rollback of the pre-exchange set after a transient
 *    failure (network / 5xx); a new token set still must go exchanging -> pending.
 *  - pending that fails verification for good (other subject, terminal error) -> needs_login
 *  - logout: any state with tokens -> revoked
 */
export const OAUTH_SESSION_TRANSITIONS: Readonly<Record<OAuthSessionState, readonly OAuthSessionState[]>> = Object.freeze({
  active: Object.freeze(['exchanging', 'pending', 'needs_login', 'revoked'] as const),
  pending: Object.freeze(['active', 'needs_login', 'revoked'] as const),
  exchanging: Object.freeze(['pending', 'needs_login', 'revoked', 'active'] as const),
  needs_login: Object.freeze(['pending', 'revoked'] as const),
  revoked: Object.freeze(['pending'] as const),
});

export interface TransitionContext {
  /** True only once the pending set passed every check (signature, iss, aud, sub, scope, ...). */
  readonly verified?: boolean;
  /** True only for the exchanging -> active rollback to the pre-exchange set after a transient failure. */
  readonly rollback?: boolean;
}

/** Whether `from -> to` is allowed. `pending -> active` additionally needs `verified: true`. */
export function canTransition(from: OAuthSessionState, to: OAuthSessionState, context: TransitionContext = {}): boolean {
  const allowed = Object.hasOwn(OAUTH_SESSION_TRANSITIONS, from) ? OAUTH_SESSION_TRANSITIONS[from] : undefined;
  if (!allowed || !allowed.includes(to)) return false;
  if (from === 'pending' && to === 'active') return context.verified === true;
  if (from === 'exchanging' && to === 'active') return context.rollback === true;
  return true;
}

// ---------------------------------------------------------------------------
// Sealed record

/** One token set as received from the token endpoint. Never logged. */
export const oauthTokenSetSchema = z.strictObject({
  access: z.string().min(1),
  /** Required: a set without a refresh token cannot be renewed and is refused. */
  refresh: z.string().min(1),
  /** Null when a refresh response carried none; the login set always has one (S2 checks). */
  idToken: z.string().min(1).nullable(),
  /** Access-token expiry, epoch milliseconds, computed by the core from expires_in. */
  expiresAt: z.number().int().nonnegative(),
  /**
   * The server's "earliest refresh" hint exactly as received. Its unit and format are
   * not documented yet, so the core stores it raw and never interprets it here.
   */
  earliestRefreshAtRaw: z.union([z.string(), z.number()]).nullable(),
  /** Granted scopes, space-separated as received. */
  scope: z.string(),
});
export type OAuthTokenSet = z.infer<typeof oauthTokenSetSchema>;

const recordShape = z.strictObject({
  /** Client id issued at registration; kept across needs_login. */
  clientId: z.string().min(1),
  /** Stable random host id sent at authorization; kept across needs_login and revoked. */
  hostId: z.string().min(1),
  /** Verified subject; null before the first verified login. */
  sub: z.string().min(1).nullable(),
  active: oauthTokenSetSchema.nullable(),
  pending: oauthTokenSetSchema.nullable(),
  state: z.enum(OAUTH_SESSION_STATES),
  /** Bumped on every write; a write carrying an older generation is refused (S1 CAS). */
  generation: z.number().int().nonnegative(),
  /** Last OAuth/transport error code, never a response body. */
  lastErrorCode: z.string().nullable(),
});

/** The record as sealed in the store: shape plus state/slot invariants. */
export const oauthSessionRecordSchema = recordShape.superRefine((record, ctx) => {
  const fail = (message: string): void => ctx.addIssue({ code: 'custom', message });
  switch (record.state) {
    case 'active':
      if (!record.active) fail('active needs an active token set');
      if (record.pending) fail('active carries no pending set');
      break;
    case 'pending':
      if (!record.pending) fail('pending needs a pending token set');
      break;
    case 'exchanging':
      if (!record.active) fail('exchanging keeps the old active set');
      if (record.pending) fail('exchanging with a pending set must be pending');
      break;
    case 'needs_login':
      if (record.pending) fail('needs_login carries no pending set');
      break;
    case 'revoked':
      if (record.active || record.pending) fail('revoked carries no tokens');
      break;
  }
});
export type OAuthSessionRecord = z.infer<typeof recordShape>;

// ---------------------------------------------------------------------------
// Terminal refresh errors

/**
 * OAuth error codes after which the refresh token is dead for good. Only these may
 * delete tokens (client and host ids stay). Anything else keeps the tokens.
 */
export const TERMINAL_REFRESH_ERROR_CODES = Object.freeze([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
] as const);
export type TerminalRefreshErrorCode = (typeof TERMINAL_REFRESH_ERROR_CODES)[number];

/** Statuses that never delete tokens, even with a terminal code in the body. */
export const NEVER_DELETE_STATUSES: readonly number[] = Object.freeze([401, 403, 503, 520]);

export interface RefreshFailure {
  /** HTTP status of the token endpoint answer; absent for network errors and aborts. */
  readonly status?: number;
  /** The `error` field of the OAuth error body, if any. */
  readonly code?: string | null;
}

/** Whether a failed refresh may delete the stored tokens. */
export function mayDeleteTokens(failure: RefreshFailure): boolean {
  const { status, code } = failure;
  // Network errors, aborts, success codes, 401/403 (scope, policy, region) and every
  // 5xx (503 routing, 520 edge) keep the tokens, whatever code a body claims.
  if (status === undefined || status < 400 || status >= 500 || NEVER_DELETE_STATUSES.includes(status)) return false;
  return typeof code === 'string' && (TERMINAL_REFRESH_ERROR_CODES as readonly string[]).includes(code);
}

// ---------------------------------------------------------------------------
// Spec a plugin passes

/** Algorithms the core never accepts, whatever a plugin asks: none and every symmetric one. */
const FORBIDDEN_ALGORITHM = /^(none|HS\d+)$/i;

const httpsUrl = z.url({ protocol: /^https$/ });

export const oauthSessionSpecSchema = z.strictObject({
  /** Exact `iss` value; must equal the issuer discovery returns. */
  issuer: httpsUrl,
  discoveryUrl: httpsUrl,
  /**
   * Endpoints the plugin knows. Discovery wins at runtime when it agrees on the host;
   * these pin what the core may contact.
   */
  endpoints: z.strictObject({
    authorization: httpsUrl,
    token: httpsUrl,
    revocation: httpsUrl,
    jwks: httpsUrl,
  }),
  /**
   * static: a fixed public client id.
   * dynamic: the client id is issued on the first authorization; until then the
   * authorize request carries `bootstrapClientId` and `firstAuthorizeParams`
   * (left out on re-authorization). The issued id comes back on the callback.
   */
  clientRegistration: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('static'), clientId: z.string().min(1) }),
    z.strictObject({
      mode: z.literal('dynamic'),
      bootstrapClientId: z.string().min(1),
      /** Callback query parameter that carries the issued client id. */
      issuedClientIdParam: z.string().min(1),
      /** Extra authorize parameters sent on the first registration only. */
      firstAuthorizeParams: z.record(z.string(), z.string()),
      /** Authorize parameter that carries the stable host id, if the issuer wants one. */
      hostIdParam: z.string().min(1).nullable(),
    }),
  ]),
  /** Requested scopes. */
  scopes: z.array(z.string().min(1)).min(1),
  /** Scopes the token response must grant, or the set is refused. */
  requiredGrantedScopes: z.array(z.string().min(1)),
  /** RFC 8707 resource indicator, sent on authorize, code exchange and refresh. */
  resource: httpsUrl.nullable(),
  /** Path of the loopback redirect (`http://127.0.0.1:<ephemeral>/<path>`). */
  redirectPath: z.string().regex(/^\/[A-Za-z0-9/_-]*$/),
  /** The only host a JWKS may be fetched from. */
  allowedJwksHost: z.string().min(1),
  /** ID-token signature algorithms; none and HS* are refused. */
  allowedAlgorithms: z.array(z.string().min(1).refine((alg) => !FORBIDDEN_ALGORITHM.test(alg), 'algorithm not allowed')).min(1),
});
export type OAuthSessionSpec = z.infer<typeof oauthSessionSpecSchema>;

// ---------------------------------------------------------------------------
// Service (types only; S4 builds it)

/** What `status()` reports; never a token. */
export interface OAuthSessionStatus {
  readonly state: OAuthSessionState;
  readonly sub: string | null;
  /** Access-token expiry of the active set, epoch ms, or null. */
  readonly expiresAt: number | null;
  readonly scope: string | null;
  readonly lastErrorCode: string | null;
}

export interface StartLoginResult {
  /** URL to open in the browser. */
  readonly authorizeUrl: string;
  /** Opaque id of this attempt; one callback, short TTL. */
  readonly attemptId: string;
  /** Resolves when the loopback callback was handled (or the attempt expired). */
  readonly done: Promise<OAuthSessionStatus>;
}

export type AccessTokenResult =
  | { readonly ok: true; readonly accessToken: string; readonly expiresAt: number }
  | {
      readonly ok: false;
      /** needs_login: sign in again; unavailable: transient (JWKS/network), try the turn later. */
      readonly reason: 'needs_login' | 'revoked' | 'unavailable' | 'aborted';
      readonly code: string | null;
    }
  | {
      readonly ok: false;
      /**
       * Access token is expired (or unusable) but earliest_refresh_at is still in the
       * future. The turn should fail transiently and retry at `retryAt`.
       */
      readonly reason: 'refresh_not_ready';
      readonly code: 'refresh_not_ready';
      readonly retryAt: number;
    };

export interface OAuthSessionService {
  /** Bind the loopback callback, build the authorize URL (state, nonce, PKCE S256). */
  startLogin(options?: { readonly signal?: AbortSignal }): Promise<StartLoginResult>;
  /** Fallback: the person pastes the callback URL; same checks as the loopback route. */
  completeCallback(callbackUrl: string, options?: { readonly signal?: AbortSignal }): Promise<OAuthSessionStatus>;
  /** A valid access token, refreshing under the lease when due. Never throws a token into a message. */
  getAccessToken(signal?: AbortSignal): Promise<AccessTokenResult>;
  /** Revoke the refresh token remotely (bounded retries), then delete locally. */
  logout(options?: { readonly signal?: AbortSignal }): Promise<{ readonly remoteConfirmed: boolean }>;
  status(): Promise<OAuthSessionStatus>;
}
