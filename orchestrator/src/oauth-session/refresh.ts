/**
 * P12 S3 — getAccessToken: cross-process lease, seal-then-verify refresh.
 *
 * Provider-neutral: every URL and claim rule comes from the spec. Tokens never
 * appear in thrown messages or returned error fields.
 */
import {
  checkGrantedScopes,
  OidcError,
  verifyIdToken,
  type JwksFetch,
} from './oidc.js';
import type { OAuthSessionStoreApi } from './store.js';
import {
  mayDeleteTokens,
  type AccessTokenResult,
  type OAuthSessionRecord,
  type OAuthSessionSpec,
  type OAuthTokenSet,
} from './types.js';

/** Refresh when the access token expires within this window. */
export const REFRESH_SKEW_MS = 60_000;

/** Default lease TTL for a refresh exchange. */
export const DEFAULT_LEASE_TTL_MS = 60_000;

export interface SessionKey {
  readonly store: string;
  readonly key: string;
}

export interface GetAccessTokenOptions {
  readonly store: OAuthSessionStoreApi;
  readonly key: SessionKey;
  readonly spec: OAuthSessionSpec;
  readonly fetchImpl: typeof fetch;
  readonly jwksFetch: JwksFetch;
  /** Epoch ms clock; number or getter. */
  readonly now?: number | (() => number);
  readonly holder: string;
  readonly leaseTtlMs?: number;
}

type EarliestParse =
  | { readonly kind: 'none' }
  | { readonly kind: 'ready'; readonly ms: number }
  | { readonly kind: 'unparsable' };

/** Parse earliest_refresh_at like the official SIWC SDK; never guess milliseconds. */
export function parseEarliestRefreshAt(raw: unknown): EarliestParse {
  if (raw === null || raw === undefined) return { kind: 'none' };
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return { kind: 'ready', ms: raw * 1000 };
  }
  if (typeof raw === 'string') {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return { kind: 'ready', ms };
    return { kind: 'unparsable' };
  }
  return { kind: 'unparsable' };
}

function clock(now: GetAccessTokenOptions['now']): number {
  if (typeof now === 'function') return now();
  if (typeof now === 'number') return now;
  return Date.now();
}

function fail(
  reason: 'needs_login' | 'revoked' | 'unavailable' | 'aborted',
  code: string | null,
): AccessTokenResult {
  return { ok: false, reason, code };
}

function notReady(retryAt: number): AccessTokenResult {
  return { ok: false, reason: 'refresh_not_ready', code: 'refresh_not_ready', retryAt };
}

function okToken(set: OAuthTokenSet): AccessTokenResult {
  return { ok: true, accessToken: set.access, expiresAt: set.expiresAt };
}

function sessionFlightKey(key: SessionKey): string {
  return `${key.store}\0${key.key}`;
}

/** In-process single-flight so two callers share one POST. */
const inFlight = new Map<string, Promise<AccessTokenResult>>();

function isNearExpiry(expiresAt: number, nowMs: number): boolean {
  return expiresAt <= nowMs + REFRESH_SKEW_MS;
}

function oauthErrorCode(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const code = (body as { error?: unknown }).error;
  return typeof code === 'string' ? code : null;
}

function tokenSetFromResponse(
  payload: Record<string, unknown>,
  nowMs: number,
): { ok: true; set: OAuthTokenSet } | { ok: false; code: string } {
  const access = payload.access_token;
  if (typeof access !== 'string' || !access) return { ok: false, code: 'invalid_token_response' };
  const refresh = payload.refresh_token;
  if (typeof refresh !== 'string' || !refresh) return { ok: false, code: 'missing_refresh_token' };
  const idToken = payload.id_token;
  const id =
    idToken === undefined || idToken === null
      ? null
      : typeof idToken === 'string' && idToken
        ? idToken
        : null;
  if (idToken !== undefined && idToken !== null && id === null) {
    return { ok: false, code: 'invalid_token_response' };
  }
  const expiresIn =
    typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in)
      ? payload.expires_in
      : 3600;
  const scope = typeof payload.scope === 'string' ? payload.scope : '';
  const earliestRaw =
    Object.hasOwn(payload, 'earliest_refresh_at')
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
      idToken: id,
      expiresAt: nowMs + Math.max(0, expiresIn) * 1000,
      earliestRefreshAtRaw,
      scope,
    },
  };
}

async function verifyPendingSet(
  set: OAuthTokenSet,
  record: OAuthSessionRecord,
  spec: OAuthSessionSpec,
  jwksFetch: JwksFetch,
  nowMs: number,
): Promise<{ ok: true; sub: string } | { ok: false; code: string; terminal: boolean }> {
  if (!set.refresh) return { ok: false, code: 'missing_refresh_token', terminal: true };

  const missing = checkGrantedScopes(set.scope, spec.requiredGrantedScopes);
  if (missing.length > 0) return { ok: false, code: 'scope_missing', terminal: true };

  if (!set.idToken) {
    // Refresh may omit an ID token; subject stays the stored one.
    if (!record.sub) return { ok: false, code: 'missing_sub', terminal: true };
    return { ok: true, sub: record.sub };
  }

  try {
    const claims = await verifyIdToken(set.idToken, {
      spec,
      jwksFetch,
      clientId: record.clientId,
      now: Math.floor(nowMs / 1000),
      ...(record.sub ? { expectedSub: record.sub } : {}),
    });
    return { ok: true, sub: claims.sub };
  } catch (err) {
    const code = err instanceof OidcError ? err.code : 'invalid_token';
    if (code === 'jwks_unavailable') return { ok: false, code, terminal: false };
    if (code === 'sub_changed') return { ok: false, code, terminal: true };
    // Signature / iss / aud / expired: treat as terminal for a sealed refresh result.
    return { ok: false, code, terminal: true };
  }
}

function writeNeedsLogin(
  sessions: OAuthSessionStoreApi,
  key: SessionKey,
  record: OAuthSessionRecord,
  generation: number,
  code: string | null,
): boolean {
  return sessions.write(
    key.store,
    key.key,
    {
      ...record,
      state: 'needs_login',
      active: null,
      pending: null,
      lastErrorCode: code,
    },
    generation,
  );
}

async function postRefresh(opts: {
  spec: OAuthSessionSpec;
  clientId: string;
  refreshToken: string;
  fetchImpl: typeof fetch;
}): Promise<
  | { kind: 'ok'; status: number; payload: Record<string, unknown> }
  | { kind: 'http'; status: number; code: string | null }
  | { kind: 'network'; code: string }
> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: opts.clientId,
    refresh_token: opts.refreshToken,
  });
  // Refresh must not send scope (research binding).
  if (opts.spec.resource) body.set('resource', opts.spec.resource);

  let response: Response;
  try {
    response = await opts.fetchImpl(opts.spec.endpoints.token, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body,
    });
  } catch {
    return { kind: 'network', code: 'network_error' };
  }

  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    return { kind: 'http', status: response.status, code: oauthErrorCode(parsed) };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'http', status: response.status, code: 'invalid_token_response' };
  }
  return { kind: 'ok', status: response.status, payload: parsed as Record<string, unknown> };
}

async function promoteOrKeepPending(
  sessions: OAuthSessionStoreApi,
  key: SessionKey,
  record: OAuthSessionRecord,
  generation: number,
  pending: OAuthTokenSet,
  spec: OAuthSessionSpec,
  jwksFetch: JwksFetch,
  nowMs: number,
  diagnostic: string | null,
): Promise<AccessTokenResult> {
  const verified = await verifyPendingSet(pending, record, spec, jwksFetch, nowMs);
  if (!verified.ok) {
    if (!verified.terminal) {
      // jwks_unavailable: leave pending for a later call.
      if (record.state !== 'pending' || record.pending !== pending) {
        sessions.write(
          key.store,
          key.key,
          {
            ...record,
            state: 'pending',
            pending,
            lastErrorCode: verified.code,
          },
          generation,
        );
      } else if (record.lastErrorCode !== verified.code) {
        sessions.write(
          key.store,
          key.key,
          { ...record, lastErrorCode: verified.code },
          generation,
        );
      }
      return fail('unavailable', verified.code);
    }
    writeNeedsLogin(sessions, key, record, generation, verified.code);
    return fail('needs_login', verified.code);
  }

  const written = sessions.write(
    key.store,
    key.key,
    {
      ...record,
      state: 'active',
      active: pending,
      pending: null,
      sub: verified.sub,
      lastErrorCode: diagnostic,
    },
    generation,
    { verified: true },
  );
  if (!written) return fail('unavailable', 'cas_conflict');
  return okToken(pending);
}

async function getAccessTokenOnce(opts: GetAccessTokenOptions): Promise<AccessTokenResult> {
  const { store: sessions, key, spec, fetchImpl, jwksFetch, holder } = opts;
  const nowMs = clock(opts.now);
  const leaseTtlMs = opts.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  let leaseHeld = false;

  try {
    sessions.recoverExpired(key.store, key.key, nowMs);

    let loaded = sessions.read(key.store, key.key);
    if (!loaded) return fail('needs_login', 'no_session');

    let { record, generation } = loaded;

    if (record.state === 'revoked') return fail('revoked', record.lastErrorCode);
    if (record.state === 'needs_login') return fail('needs_login', record.lastErrorCode);

    // Pending from a prior crash / JWKS blip: verify only, never re-exchange.
    if (record.state === 'pending' && record.pending) {
      return promoteOrKeepPending(
        sessions,
        key,
        record,
        generation,
        record.pending,
        spec,
        jwksFetch,
        nowMs,
        null,
      );
    }

    if (record.state === 'exchanging') {
      // Live lease still held by someone else — wait / unavailable.
      // Expired exchanging was already turned into needs_login by recoverExpired.
      return fail('needs_login', record.lastErrorCode ?? 'exchange_interrupted');
    }

    if (record.state !== 'active' || !record.active) {
      return fail('needs_login', record.lastErrorCode);
    }

    const active = record.active;
    if (!isNearExpiry(active.expiresAt, nowMs)) {
      return okToken(active);
    }

    const earliest = parseEarliestRefreshAt(active.earliestRefreshAtRaw);
    let diagnostic: string | null = null;
    if (earliest.kind === 'unparsable') diagnostic = 'earliest_refresh_at_unparsable';

    if (earliest.kind === 'ready' && earliest.ms > nowMs) {
      if (active.expiresAt <= nowMs) {
        return notReady(earliest.ms);
      }
      // Still valid access inside the skew window but earliest not reached: use it.
      return okToken(active);
    }

    // Need a refresh under the lease.
    if (!sessions.acquireLease(key.store, key.key, holder, leaseTtlMs, nowMs)) {
      return fail('unavailable', 'lease_busy');
    }
    leaseHeld = true;

    // Another process may have finished while we waited for the lock.
    loaded = sessions.read(key.store, key.key);
    if (!loaded) return fail('needs_login', 'no_session');
    ({ record, generation } = loaded);

    if (record.state === 'pending' && record.pending) {
      return promoteOrKeepPending(
        sessions,
        key,
        record,
        generation,
        record.pending,
        spec,
        jwksFetch,
        nowMs,
        null,
      );
    }
    if (record.state === 'active' && record.active && !isNearExpiry(record.active.expiresAt, nowMs)) {
      return okToken(record.active);
    }
    if (record.state === 'needs_login' || record.state === 'revoked') {
      return fail(record.state, record.lastErrorCode);
    }
    if (record.state !== 'active' || !record.active) {
      return fail('needs_login', record.lastErrorCode);
    }

    const refreshFrom = record.active;

    // Checkpoint exchanging BEFORE the HTTP call (CAS on generation).
    const checkpointed = sessions.write(
      key.store,
      key.key,
      {
        ...record,
        state: 'exchanging',
        pending: null,
        active: refreshFrom,
        lastErrorCode: diagnostic,
      },
      generation,
    );
    if (!checkpointed) return fail('unavailable', 'cas_conflict');
    loaded = sessions.read(key.store, key.key);
    if (!loaded) return fail('needs_login', 'no_session');
    ({ record, generation } = loaded);

    const posted = await postRefresh({
      spec,
      clientId: record.clientId,
      refreshToken: refreshFrom.refresh,
      fetchImpl,
    });

    if (posted.kind === 'network') {
      // Transient: roll back to active with the old set.
      sessions.write(
        key.store,
        key.key,
        {
          ...record,
          state: 'active',
          active: refreshFrom,
          pending: null,
          lastErrorCode: posted.code,
        },
        generation,
        { rollback: true },
      );
      return fail('unavailable', posted.code);
    }

    if (posted.kind === 'http') {
      if (mayDeleteTokens({ status: posted.status, code: posted.code })) {
        writeNeedsLogin(sessions, key, record, generation, posted.code);
        return fail('needs_login', posted.code);
      }
      sessions.write(
        key.store,
        key.key,
        {
          ...record,
          state: 'active',
          active: refreshFrom,
          pending: null,
          lastErrorCode: posted.code,
        },
        generation,
        { rollback: true },
      );
      return fail('unavailable', posted.code);
    }

    const parsed = tokenSetFromResponse(posted.payload, nowMs);
    if (!parsed.ok) {
      // Missing refresh token after a successful HTTP answer: terminal.
      writeNeedsLogin(sessions, key, record, generation, parsed.code);
      return fail('needs_login', parsed.code);
    }

    // Seal as pending IMMEDIATELY, then verify.
    const sealed = sessions.write(
      key.store,
      key.key,
      {
        ...record,
        state: 'pending',
        pending: parsed.set,
        active: refreshFrom,
        lastErrorCode: diagnostic,
      },
      generation,
    );
    if (!sealed) return fail('unavailable', 'cas_conflict');
    loaded = sessions.read(key.store, key.key);
    if (!loaded) return fail('needs_login', 'no_session');
    ({ record, generation } = loaded);

    return promoteOrKeepPending(
      sessions,
      key,
      record,
      generation,
      parsed.set,
      spec,
      jwksFetch,
      nowMs,
      diagnostic,
    );
  } finally {
    if (leaseHeld) {
      try {
        sessions.releaseLease(key.store, key.key, holder);
      } catch {
        // Lease release must not mask the result; an expired lease is recovered later.
      }
    }
  }
}

/**
 * Return a usable access token, refreshing under the cross-process lease when due.
 * Never puts a token into an error message.
 */
export async function getAccessToken(opts: GetAccessTokenOptions): Promise<AccessTokenResult> {
  const flightKey = sessionFlightKey(opts.key);
  const existing = inFlight.get(flightKey);
  if (existing) return existing;

  const run = getAccessTokenOnce(opts).finally(() => {
    if (inFlight.get(flightKey) === run) inFlight.delete(flightKey);
  });
  inFlight.set(flightKey, run);
  return run;
}

/** Test helper: drop in-process single-flight entries. */
export function clearRefreshInFlightForTests(): void {
  inFlight.clear();
}
