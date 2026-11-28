/**
 * P12 S4a — OAuthSessionService: login orchestration on top of store / oidc / loopback / refresh / revoke.
 *
 * Provider-neutral: every URL and claim rule comes from the validated spec. Tokens
 * never appear in status(), errors, or logs.
 */
import { randomBytes } from 'node:crypto';
import {
  buildAuthorizeUrl,
  checkGrantedScopes,
  OidcError,
  parseCallback,
  verifyIdToken,
  type JwksFetch,
} from './oidc.js';
import { createPkce, randomNonce, randomState } from './pkce.js';
import { startLoopback, LoopbackError, type LoopbackServer } from './loopback.js';
import { getAccessToken as refreshGetAccessToken } from './refresh.js';
import { revoke as revokeSession } from './revoke.js';
import type { OAuthSessionStoreApi } from './store.js';
import {
  oauthSessionSpecSchema,
  type AccessTokenResult,
  type OAuthSessionRecord,
  type OAuthSessionService,
  type OAuthSessionSpec,
  type OAuthSessionStatus,
  type OAuthTokenSet,
  type StartLoginResult,
} from './types.js';

const DEFAULT_LOOPBACK_TIMEOUT_MS = 600_000;

export interface CreateOAuthSessionServiceOptions {
  readonly spec: unknown;
  readonly store: OAuthSessionStoreApi;
  readonly storeName: string;
  readonly key: string;
  readonly hostId: string;
  readonly fetchImpl: typeof fetch;
  readonly jwksFetch: JwksFetch;
  /** Epoch ms clock; number or getter. */
  readonly now?: number | (() => number);
  /** Stable lease holder id for getAccessToken (one per service / process). */
  readonly holderId?: string;
  readonly loopbackTimeoutMs?: number;
}

type Attempt = {
  readonly attemptId: string;
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly firstRegistration: boolean;
  readonly storedClientId: string | undefined;
  readonly hostId: string;
  readonly loopback: LoopbackServer;
  readonly done: Promise<OAuthSessionStatus>;
  settle: (status: OAuthSessionStatus) => void;
  finished: boolean;
  superseded: boolean;
  processing: Promise<OAuthSessionStatus> | null;
};

function clock(now: CreateOAuthSessionServiceOptions['now']): number {
  if (typeof now === 'function') return now();
  if (typeof now === 'number') return now;
  return Date.now();
}

function emptyStatus(code: string | null = null): OAuthSessionStatus {
  return {
    state: 'needs_login',
    sub: null,
    expiresAt: null,
    scope: null,
    lastErrorCode: code,
  };
}

function statusFromRecord(record: OAuthSessionRecord): OAuthSessionStatus {
  const set = record.state === 'active' ? record.active : record.state === 'pending' ? record.pending : record.active;
  return {
    state: record.state,
    sub: record.sub,
    expiresAt: set?.expiresAt ?? null,
    scope: set?.scope ?? null,
    lastErrorCode: record.lastErrorCode,
  };
}

function oauthErrorCode(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const code = (body as { error?: unknown }).error;
  return typeof code === 'string' ? code : null;
}

function tokenSetFromAuthCodeResponse(
  payload: Record<string, unknown>,
  nowMs: number,
): { ok: true; set: OAuthTokenSet } | { ok: false; code: string } {
  const access = payload.access_token;
  if (typeof access !== 'string' || !access) return { ok: false, code: 'invalid_token_response' };
  const refresh = payload.refresh_token;
  if (typeof refresh !== 'string' || !refresh) return { ok: false, code: 'missing_refresh_token' };
  const idTokenRaw = payload.id_token;
  const idToken =
    idTokenRaw === undefined || idTokenRaw === null
      ? null
      : typeof idTokenRaw === 'string' && idTokenRaw
        ? idTokenRaw
        : null;
  if (idTokenRaw !== undefined && idTokenRaw !== null && idToken === null) {
    return { ok: false, code: 'invalid_token_response' };
  }
  const expiresIn =
    typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in)
      ? payload.expires_in
      : 3600;
  const scope = typeof payload.scope === 'string' ? payload.scope : '';
  const earliestRaw = Object.hasOwn(payload, 'earliest_refresh_at')
    ? (payload.earliest_refresh_at as string | number | null)
    : null;
  const earliestRefreshAtRaw =
    earliestRaw === null || earliestRaw === undefined
      ? null
      : typeof earliestRaw === 'string' || typeof earliestRaw === 'number'
        ? earliestRaw
        : null;

  return {
    ok: true,
    set: {
      access,
      refresh,
      idToken,
      expiresAt: nowMs + Math.max(0, expiresIn) * 1000,
      earliestRefreshAtRaw,
      scope,
    },
  };
}

/** A code fit for a log line: word characters only, bounded (a provider's `error` is free text). */
function logSafeCode(code: unknown): string {
  if (typeof code !== 'string') return 'unknown';
  const safe = code.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64);
  return safe || 'unknown';
}

/** The system code under a failed fetch (`ECONNREFUSED`, `UND_ERR_*`), never its message. */
function causeCodeOf(err: unknown): string | null {
  let at: unknown = err;
  for (let depth = 0; depth < 3 && at && typeof at === 'object'; depth += 1) {
    const code = (at as { code?: unknown }).code;
    if (typeof code === 'string' && code) return logSafeCode(code);
    at = (at as { cause?: unknown }).cause;
  }
  return null;
}

function errorCodeOf(err: unknown): string {
  if (err instanceof OidcError) return err.code;
  if (err instanceof LoopbackError) return err.code;
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  return 'login_failed';
}

/**
 * Build the provider-neutral OAuth session service for one (store, key) pair.
 */
export function createOAuthSessionService(options: CreateOAuthSessionServiceOptions): OAuthSessionService {
  const parsed = oauthSessionSpecSchema.safeParse(options.spec);
  if (!parsed.success) {
    throw new Error(`oauth session spec invalid: ${parsed.error.message}`);
  }
  const spec: OAuthSessionSpec = parsed.data;
  const {
    store: sessions,
    storeName,
    key,
    hostId,
    fetchImpl,
    jwksFetch,
  } = options;
  const loopbackTimeoutMs = options.loopbackTimeoutMs ?? DEFAULT_LOOPBACK_TIMEOUT_MS;
  const holderId = options.holderId ?? `oauth-session-${process.pid}-${randomBytes(8).toString('hex')}`;

  let current: Attempt | null = null;
  /** Error code of the last finished login attempt (null: none, or it succeeded). A failed
   *  attempt never writes the store when no record exists, so status() would not show it. */
  let lastAttemptErrorCode: string | null = null;

  function readStatus(): OAuthSessionStatus {
    const loaded = sessions.read(storeName, key);
    if (!loaded) return emptyStatus(lastAttemptErrorCode);
    return statusFromRecord(loaded.record);
  }

  /** Every attempt outcome passes here once: logged by code only (never a token, code or URL). */
  function noteAttemptOutcome(status: OAuthSessionStatus): void {
    lastAttemptErrorCode = status.lastErrorCode;
    if (status.lastErrorCode) {
      console.warn(`[oauth-session] ${logSafeCode(storeName)}: login attempt failed: ${logSafeCode(status.lastErrorCode)} (state ${status.state})`);
    } else {
      console.log(`[oauth-session] ${logSafeCode(storeName)}: login attempt ended: ${status.state}`);
    }
  }

  async function postAuthorizationCode(opts: {
    code: string;
    clientId: string;
    redirectUri: string;
    verifier: string;
    signal?: AbortSignal;
  }): Promise<{ ok: true; set: OAuthTokenSet } | { ok: false; code: string }> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: opts.code,
      code_verifier: opts.verifier,
      redirect_uri: opts.redirectUri,
      client_id: opts.clientId,
    });
    if (spec.resource) body.set('resource', spec.resource);

    let response: Response;
    try {
      response = await fetchImpl(spec.endpoints.token, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body,
        redirect: 'manual',
        signal: opts.signal,
      });
    } catch (err) {
      if (opts.signal?.aborted) return { ok: false, code: 'aborted' };
      const cause = causeCodeOf(err);
      console.warn(`[oauth-session] ${logSafeCode(storeName)}: token request failed: network_error${cause ? ` (${cause})` : ''}`);
      return { ok: false, code: 'network_error' };
    }

    const text = await response.text();
    let parsedBody: unknown = null;
    if (text) {
      try {
        parsedBody = JSON.parse(text) as unknown;
      } catch {
        parsedBody = null;
      }
    }

    if (!response.ok) {
      return { ok: false, code: oauthErrorCode(parsedBody) ?? `http_${response.status}` };
    }
    if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
      return { ok: false, code: 'invalid_token_response' };
    }
    return tokenSetFromAuthCodeResponse(parsedBody as Record<string, unknown>, clock(options.now));
  }

  function writePending(
    clientId: string,
    pending: OAuthTokenSet,
    existing: { record: OAuthSessionRecord; generation: number } | null,
  ): { record: OAuthSessionRecord; generation: number } | null {
    if (!existing) {
      const record: OAuthSessionRecord = {
        clientId,
        hostId,
        sub: null,
        active: null,
        pending,
        state: 'pending',
        generation: 0,
        lastErrorCode: null,
      };
      const ok = sessions.write(storeName, key, record, -1);
      if (!ok) return null;
      return sessions.read(storeName, key);
    }

    const { record, generation } = existing;
    const next: OAuthSessionRecord = {
      ...record,
      clientId,
      hostId: record.hostId || hostId,
      state: 'pending',
      pending,
      // From active: keep old active until verified promotion. From needs_login/revoked: no tokens.
      active: record.state === 'active' ? record.active : null,
      lastErrorCode: null,
    };
    const ok = sessions.write(storeName, key, next, generation);
    if (!ok) return null;
    return sessions.read(storeName, key);
  }

  function writeNeedsLogin(
    record: OAuthSessionRecord,
    generation: number,
    code: string,
  ): OAuthSessionStatus {
    sessions.write(
      storeName,
      key,
      {
        ...record,
        state: 'needs_login',
        active: null,
        pending: null,
        lastErrorCode: code,
      },
      generation,
    );
    const loaded = sessions.read(storeName, key);
    return loaded ? statusFromRecord(loaded.record) : emptyStatus(code);
  }

  function statusPendingWithError(code: string): OAuthSessionStatus {
    // Store CAS refuses same-state writes, so lastErrorCode may stay null on the
    // sealed pending row (refresh.ts has the same limit). Surface the code on the
    // returned status; getAccessToken still verifies the sealed pending set.
    const loaded = sessions.read(storeName, key);
    const base = loaded ? statusFromRecord(loaded.record) : emptyStatus(code);
    return {
      state: 'pending',
      sub: base.sub,
      expiresAt: base.expiresAt,
      scope: base.scope,
      lastErrorCode: code,
    };
  }

  async function processCallbackUrl(
    attempt: Attempt,
    callbackUrl: string | URL,
    signal?: AbortSignal,
  ): Promise<OAuthSessionStatus> {
    if (attempt.superseded) {
      const status = emptyStatus('login_superseded');
      if (!attempt.finished) {
        attempt.finished = true;
        attempt.settle(status);
      }
      return status;
    }

    let parsedCb: { code: string; clientId: string };
    try {
      parsedCb = parseCallback(callbackUrl, {
        expectedState: attempt.state,
        firstRegistration: attempt.firstRegistration,
        storedClientId: attempt.storedClientId,
        spec,
      });
    } catch (err) {
      const code = errorCodeOf(err);
      // Pre-POST failures do not rewrite the sealed record (same-state writes are refused).
      const loaded = sessions.read(storeName, key);
      const finalStatus: OAuthSessionStatus = loaded
        ? { ...statusFromRecord(loaded.record), lastErrorCode: code }
        : emptyStatus(code);
      if (!attempt.finished) {
        attempt.finished = true;
        attempt.settle(finalStatus);
      }
      try {
        await attempt.loopback.close();
      } catch {
        // ignore
      }
      return finalStatus;
    }

    const exchanged = await postAuthorizationCode({
      code: parsedCb.code,
      clientId: parsedCb.clientId,
      redirectUri: attempt.redirectUri,
      verifier: attempt.verifier,
      signal,
    });

    if (!exchanged.ok) {
      // A failed login attempt never touches the stored session: an active set stays usable.
      const loaded = sessions.read(storeName, key);
      const status: OAuthSessionStatus = loaded
        ? { ...statusFromRecord(loaded.record), lastErrorCode: exchanged.code }
        : emptyStatus(exchanged.code);
      if (!attempt.finished) {
        attempt.finished = true;
        attempt.settle(status);
      }
      try {
        await attempt.loopback.close();
      } catch {
        // ignore
      }
      return status;
    }

    const existing = sessions.read(storeName, key);
    const sealed = writePending(parsedCb.clientId, exchanged.set, existing);
    if (!sealed) {
      const status = emptyStatus('cas_conflict');
      if (!attempt.finished) {
        attempt.finished = true;
        attempt.settle(status);
      }
      try {
        await attempt.loopback.close();
      } catch {
        // ignore
      }
      return status;
    }

    let { record, generation } = sealed;
    const pending = exchanged.set;

    // Login requires an ID token.
    if (!pending.idToken) {
      const status = writeNeedsLogin(record, generation, 'id_token_missing');
      if (!attempt.finished) {
        attempt.finished = true;
        attempt.settle(status);
      }
      try {
        await attempt.loopback.close();
      } catch {
        // ignore
      }
      return status;
    }

    try {
      const claims = await verifyIdToken(pending.idToken, {
        spec,
        jwksFetch,
        expectedNonce: attempt.nonce,
        clientId: parsedCb.clientId,
        now: Math.floor(clock(options.now) / 1000),
        // No expectedSub here: an interactive login may switch the account on purpose
        // (logout keeps sub). The refresh path pins sub instead.
      });

      const missing = checkGrantedScopes(pending.scope, spec.requiredGrantedScopes);
      if (missing.length > 0) {
        const status = writeNeedsLogin(record, generation, 'scope_missing');
        if (!attempt.finished) {
          attempt.finished = true;
          attempt.settle(status);
        }
        try {
          await attempt.loopback.close();
        } catch {
          // ignore
        }
        return status;
      }

      const promoted = sessions.write(
        storeName,
        key,
        {
          ...record,
          state: 'active',
          active: pending,
          pending: null,
          sub: claims.sub,
          clientId: parsedCb.clientId,
          lastErrorCode: null,
        },
        generation,
        { verified: true },
      );
      if (!promoted) {
        const status = emptyStatus('cas_conflict');
        if (!attempt.finished) {
          attempt.finished = true;
          attempt.settle(status);
        }
        try {
          await attempt.loopback.close();
        } catch {
          // ignore
        }
        return status;
      }
      const after = sessions.read(storeName, key);
      const status = after ? statusFromRecord(after.record) : emptyStatus(null);
      if (!attempt.finished) {
        attempt.finished = true;
        attempt.settle(status);
      }
      try {
        await attempt.loopback.close();
      } catch {
        // ignore
      }
      return status;
    } catch (err) {
      const code = errorCodeOf(err);
      // Re-read in case generation moved (should not).
      const latest = sessions.read(storeName, key) ?? sealed;
      ({ record, generation } = latest);

      if (code === 'jwks_unavailable') {
        const status = statusPendingWithError(code);
        if (!attempt.finished) {
          attempt.finished = true;
          attempt.settle(status);
        }
        try {
          await attempt.loopback.close();
        } catch {
          // ignore
        }
        return status;
      }

      const status = writeNeedsLogin(record, generation, code);
      if (!attempt.finished) {
        attempt.finished = true;
        attempt.settle(status);
      }
      try {
        await attempt.loopback.close();
      } catch {
        // ignore
      }
      return status;
    }
  }

  function beginProcess(
    attempt: Attempt,
    callbackUrl: string | URL,
    signal?: AbortSignal,
  ): Promise<OAuthSessionStatus> {
    if (attempt.processing) return attempt.processing;
    attempt.processing = processCallbackUrl(attempt, callbackUrl, signal);
    return attempt.processing;
  }

  async function cancelAttempt(attempt: Attempt, code: string): Promise<void> {
    attempt.superseded = true;
    if (!attempt.finished) {
      attempt.finished = true;
      const loaded = sessions.read(storeName, key);
      attempt.settle(loaded ? { ...statusFromRecord(loaded.record), lastErrorCode: code } : emptyStatus(code));
    }
    try {
      await attempt.loopback.close();
    } catch {
      // ignore
    }
  }

  const service: OAuthSessionService = {
    async startLogin(_options?: { readonly signal?: AbortSignal }): Promise<StartLoginResult> {
      if (current && !current.finished) {
        const prev = current;
        current = null;
        await cancelAttempt(prev, 'login_superseded');
      }

      const loaded = sessions.read(storeName, key);
      const storedClientId = loaded?.record.clientId;
      // First registration when no stored client id (absent record, or revoked/needs_login without one — schema always has clientId when present).
      const firstRegistration = !storedClientId;

      const pkce = createPkce();
      const state = randomState();
      const nonce = randomNonce();
      const attemptId = randomBytes(16).toString('base64url');

      const loopback = await startLoopback({
        path: spec.redirectPath,
        timeoutMs: loopbackTimeoutMs,
      });

      const authorizeUrl = buildAuthorizeUrl({
        spec,
        clientId: storedClientId,
        redirectUri: loopback.redirectUri,
        state,
        nonce,
        challenge: pkce.challenge,
        hostId,
        firstRegistration,
      }).toString();

      let resolveDone!: (status: OAuthSessionStatus) => void;
      const done = new Promise<OAuthSessionStatus>((resolve) => {
        resolveDone = resolve;
      });
      // A caller may drop `done` (the provider's login route does): the outcome is noted here.
      const settle = (status: OAuthSessionStatus): void => {
        noteAttemptOutcome(status);
        resolveDone(status);
      };
      lastAttemptErrorCode = null;

      const attempt: Attempt = {
        attemptId,
        state,
        nonce,
        verifier: pkce.verifier,
        redirectUri: loopback.redirectUri,
        firstRegistration,
        storedClientId,
        hostId,
        loopback,
        done,
        settle,
        finished: false,
        superseded: false,
        processing: null,
      };
      current = attempt;

      void (async () => {
        try {
          const url = await loopback.wait();
          if (attempt.superseded || attempt.finished) return;
          await beginProcess(attempt, url, _options?.signal);
        } catch (err) {
          if (attempt.finished || attempt.superseded) return;
          const code = errorCodeOf(err);
          // 'closed' from completeCallback / supersede is handled elsewhere.
          if (code === 'closed') return;
          const status = emptyStatus(code === 'timeout' ? 'timeout' : code);
          attempt.finished = true;
          attempt.settle(status);
          try {
            await loopback.close();
          } catch {
            // ignore
          }
        }
      })();

      return { authorizeUrl, attemptId, done };
    },

    async completeCallback(
      callbackUrl: string,
      completeOptions?: { readonly signal?: AbortSignal },
    ): Promise<OAuthSessionStatus> {
      const attempt = current;
      if (!attempt || attempt.finished || attempt.superseded) {
        return emptyStatus('no_attempt');
      }
      return beginProcess(attempt, callbackUrl, completeOptions?.signal);
    },

    async getAccessToken(signal?: AbortSignal): Promise<AccessTokenResult> {
      void signal;
      return refreshGetAccessToken({
        store: sessions,
        key: { store: storeName, key },
        spec,
        fetchImpl,
        jwksFetch,
        now: options.now,
        holder: holderId,
      });
    },

    async logout(_options?: { readonly signal?: AbortSignal }): Promise<{ readonly remoteConfirmed: boolean }> {
      void _options;
      if (current && !current.finished) {
        const prev = current;
        current = null;
        await cancelAttempt(prev, 'login_superseded');
      }
      const result = await revokeSession({
        store: sessions,
        key: { store: storeName, key },
        spec,
        fetchImpl,
      });
      return { remoteConfirmed: result.remoteConfirmed };
    },

    async status(): Promise<OAuthSessionStatus> {
      return readStatus();
    },
  };

  return service;
}
