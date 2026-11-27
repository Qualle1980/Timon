/**
 * P12 S4 — `ctx.provider.oauthSession(spec)`: the OAuth session service, bound to
 * ONE provider plugin.
 *
 * What the plugin supplies is data only (the spec). Everything that decides WHOSE
 * session it is comes from the trusted plugin identity the facade was built for:
 * the store name is the plugin's own id, the key is fixed, the host id is the
 * plugin's own. Nothing a plugin passes can name another plugin's session.
 *
 * The service itself (`oauth-session/service.ts`) is plugged in through
 * `setOAuthSessionServiceFactory`, so this seam does not depend on it.
 *
 * Provider-neutral: no provider name or URL appears here (no-provider-names.test.ts).
 */
import { randomBytes } from 'node:crypto';
import { dbApi } from '../db.js';
import type { JwksFetch, Jwk } from '../oauth-session/oidc.js';
import { oauthSessionSpecSchema, type OAuthSessionService, type OAuthSessionSpec } from '../oauth-session/types.js';

/** Reserved `plugin_kv` prefix: the plugin's own `ctx.storage.kv` cannot read or write it. */
export const OAUTH_SESSION_KV_PREFIX = '@oauth-session/';
/** The one session key every plugin gets; the store name (the plugin id) is what separates them. */
export const OAUTH_SESSION_KEY = `${OAUTH_SESSION_KV_PREFIX}session`;
const HOST_ID_KEY = `${OAUTH_SESSION_KV_PREFIX}host-id`;
const HOST_ID_PATTERN = /^host_[0-9a-f]{32}$/;

export type OAuthSessionServiceFactoryOptions = {
  readonly spec: OAuthSessionSpec;
  /** The plugin's own id, from the trusted scope; never from plugin input. */
  readonly storeName: string;
  readonly key: string;
  /** Stable per plugin and installation; sent at authorization when the issuer asks for one. */
  readonly hostId: string;
  /** The plugin's network: its declared hosts and the operator's allowlist, redirects refused. */
  readonly fetchImpl: typeof fetch;
  readonly jwksFetch: JwksFetch;
};

export type OAuthSessionServiceFactory = (options: OAuthSessionServiceFactoryOptions) => OAuthSessionService;

let serviceFactory: OAuthSessionServiceFactory | null = null;

/** Registration point the daemon fills with `createOAuthSessionService`; tests pass a fake. `null` clears it. */
export function setOAuthSessionServiceFactory(factory: OAuthSessionServiceFactory | null): void {
  serviceFactory = factory;
}

/** A spec the daemon refuses; carries no URL or token of the spec. */
export class OAuthSessionSpecError extends Error {
  constructor(message: string) {
    super(`oauthSession: invalid spec: ${message}`);
    this.name = 'OAuthSessionSpecError';
  }
}

/** The schema, plus what the schema alone cannot say: the JWKS endpoint sits on `allowedJwksHost`. */
export function parseOAuthSessionSpec(input: unknown): OAuthSessionSpec {
  const parsed = oauthSessionSpecSchema.safeParse(input);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || '(root)'))];
    throw new OAuthSessionSpecError(fields.join(', '));
  }
  const spec = parsed.data;
  if (new URL(spec.endpoints.jwks).hostname.toLowerCase() !== spec.allowedJwksHost.toLowerCase()) {
    throw new OAuthSessionSpecError('endpoints.jwks is not on allowedJwksHost');
  }
  return spec;
}

/**
 * The plugin's host id: drawn once, kept in its own `plugin_kv` under the reserved
 * prefix. Per plugin on purpose: one installation-wide id sent to every issuer would
 * let them link this installation across providers.
 */
export function oauthSessionHostId(pluginId: string): string {
  const stored = dbApi.pluginKvGet(pluginId, HOST_ID_KEY);
  if (stored !== undefined && HOST_ID_PATTERN.test(stored)) return stored;
  const drawn = `host_${randomBytes(16).toString('hex')}`;
  dbApi.pluginKvSet(pluginId, HOST_ID_KEY, drawn);
  return drawn;
}

/** A JWKS fetcher over the plugin's own network. */
export function jwksFetchVia(fetchImpl: typeof fetch): JwksFetch {
  return async (url: string) => {
    const response = await fetchImpl(url, { headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`JWKS answered ${response.status}`);
    const body = (await response.json()) as { keys?: unknown };
    if (!body || !Array.isArray(body.keys)) throw new Error('JWKS document has no keys');
    return { keys: body.keys as Jwk[] };
  };
}

export type OAuthSessionBindingScope = {
  /** The trusted plugin id: the store name of its session. */
  readonly pluginId: string;
  readonly fetchImpl: typeof fetch;
};

/**
 * `ctx.provider.oauthSession` for one plugin: validates the spec BEFORE the factory
 * runs, then hands back one service per plugin. A second call with the same spec
 * returns the same instance; another spec is refused (one session per plugin).
 */
export function createOAuthSessionBinding(scope: OAuthSessionBindingScope): (input: unknown) => OAuthSessionService {
  let bound: { readonly fingerprint: string; readonly service: OAuthSessionService } | null = null;
  return (input) => {
    const spec = parseOAuthSessionSpec(input);
    const fingerprint = JSON.stringify(spec);
    if (bound) {
      if (bound.fingerprint !== fingerprint) {
        throw new Error('oauthSession: this plugin already opened its session with another spec; a plugin has one session');
      }
      return bound.service;
    }
    const factory = serviceFactory;
    if (!factory) throw new Error('oauthSession: the OAuth session service is not available in this daemon');
    const service = factory({
      spec,
      storeName: scope.pluginId,
      key: OAUTH_SESSION_KEY,
      hostId: oauthSessionHostId(scope.pluginId),
      fetchImpl: scope.fetchImpl,
      jwksFetch: jwksFetchVia(scope.fetchImpl),
    });
    bound = { fingerprint, service };
    return service;
  };
}
