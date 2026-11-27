/**
 * P12 S4 — the OAuth session types a provider plugin writes against, as a LEAF:
 * no import at all, so the published SDK (`@timon-ai/sdk/provider`) can carry
 * them without zod or a line of the daemon (`backends/sdk-closure.test.ts`).
 *
 * `types.ts` holds the zod schemas and re-exports everything here; a compile-time
 * guard there keeps `OAuthSessionSpecShape` and the schema's output identical.
 */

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
 * What a provider plugin hands `ctx.provider.oauthSession(spec)`: pure data, every
 * URL and claim rule supplied by the plugin. The daemon validates it before use
 * (https only, no `none`/`HS*` algorithm, the JWKS endpoint on `allowedJwksHost`).
 */
export type OAuthSessionSpecShape = {
  /** Exact `iss` value; must equal the issuer discovery returns. */
  issuer: string;
  discoveryUrl: string;
  endpoints: {
    authorization: string;
    token: string;
    revocation: string;
    jwks: string;
  };
  clientRegistration:
    | { mode: 'static'; clientId: string }
    | {
      mode: 'dynamic';
      bootstrapClientId: string;
      /** Callback query parameter that carries the issued client id. */
      issuedClientIdParam: string;
      /** Extra authorize parameters sent on the first registration only. */
      firstAuthorizeParams: Record<string, string>;
      /** Authorize parameter that carries the stable host id, if the issuer wants one. */
      hostIdParam: string | null;
    };
  scopes: string[];
  /** Scopes the token response must grant, or the set is refused. */
  requiredGrantedScopes: string[];
  /** RFC 8707 resource indicator, or null. */
  resource: string | null;
  /** Path of the loopback redirect (`http://127.0.0.1:<ephemeral>/<path>`). */
  redirectPath: string;
  /** The only host a JWKS may be fetched from. */
  allowedJwksHost: string;
  /** ID-token signature algorithms; none and HS* are refused. */
  allowedAlgorithms: string[];
};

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
