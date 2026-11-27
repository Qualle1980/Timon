/**
 * P12 S3 — revoke the refresh token remotely, then clear tokens locally.
 *
 * Client authentication is none: the body carries client_id + token. Tokens are
 * never placed in error messages. A network failure still clears local tokens
 * and reports `revoke_unconfirmed`.
 */
import type { OAuthSessionStoreApi } from './store.js';
import type { OAuthSessionRecord, OAuthSessionSpec } from './types.js';

export interface SessionKey {
  readonly store: string;
  readonly key: string;
}

export interface RevokeOptions {
  readonly store: OAuthSessionStoreApi;
  readonly key: SessionKey;
  readonly spec: OAuthSessionSpec;
  readonly fetchImpl: typeof fetch;
}

export type RevokeResult = {
  readonly remoteConfirmed: boolean;
  readonly code?: 'revoke_unconfirmed' | 'not_found';
};

function refreshTokenOf(record: OAuthSessionRecord): string | null {
  return record.pending?.refresh ?? record.active?.refresh ?? null;
}

async function postRevoke(opts: {
  spec: OAuthSessionSpec;
  clientId: string;
  token: string;
  fetchImpl: typeof fetch;
}): Promise<'confirmed' | 'unconfirmed'> {
  const body = new URLSearchParams({
    client_id: opts.clientId,
    token: opts.token,
    token_type_hint: 'refresh_token',
  });

  // Bounded retries (bauplan: max 2 attempts).
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await opts.fetchImpl(opts.spec.endpoints.revocation, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body,
      });
      // Any HTTP answer counts as a confirmed attempt; local clear proceeds either way.
      return 'confirmed';
    } catch {
      if (attempt === 1) return 'unconfirmed';
    }
  }
  return 'unconfirmed';
}

function writeRevoked(
  sessions: OAuthSessionStoreApi,
  key: SessionKey,
  record: OAuthSessionRecord,
  generation: number,
  lastErrorCode: string | null,
): boolean {
  return sessions.write(
    key.store,
    key.key,
    {
      ...record,
      state: 'revoked',
      active: null,
      pending: null,
      lastErrorCode,
    },
    generation,
  );
}

/**
 * Revoke the stored refresh token at the spec revocation endpoint, then mark the
 * session revoked (tokens removed; clientId / hostId / sub kept).
 */
export async function revoke(opts: RevokeOptions): Promise<RevokeResult> {
  const { store: sessions, key, spec, fetchImpl } = opts;
  const loaded = sessions.read(key.store, key.key);
  if (!loaded) return { remoteConfirmed: true, code: 'not_found' };

  const { record, generation } = loaded;
  if (record.state === 'revoked') {
    return { remoteConfirmed: true };
  }

  const token = refreshTokenOf(record);
  let remoteConfirmed = true;
  let code: RevokeResult['code'];

  if (token) {
    const outcome = await postRevoke({
      spec,
      clientId: record.clientId,
      token,
      fetchImpl,
    });
    if (outcome === 'unconfirmed') {
      remoteConfirmed = false;
      code = 'revoke_unconfirmed';
    }
  }

  writeRevoked(sessions, key, record, generation, code ?? null);
  return code ? { remoteConfirmed, code } : { remoteConfirmed };
}
