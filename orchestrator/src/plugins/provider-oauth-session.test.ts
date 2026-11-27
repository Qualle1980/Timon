/**
 * P12 S4 — `ctx.provider.oauthSession(spec)`, written from a plugin's side.
 *
 * Whose session a plugin reaches is decided by the daemon (the plugin's own id),
 * never by what the plugin passes; a plugin that did not declare the capability
 * gets a clear refusal; a spec the core refuses never reaches the service factory;
 * a plugin gets one service. The service itself is a fake here (`service.ts` is
 * plugged in by the daemon through `setOAuthSessionServiceFactory`).
 */
import '../test-home.js';
import '../../tests/helpers/paid-license.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';

const { readManifest, PLUGIN_API_VERSION } = await import('./manifest.js');
const { createPluginContext, daemonHost, PluginPermissionError } = await import('./context.js');
const { PluginPolicyError, resetPluginPolicyState } = await import('./policy.js');
const { TimonConfigSchema } = await import('../config/schema.js');
const { setConfig, resetConfig } = await import('../config/load.js');
const { setOAuthSessionServiceFactory, OAUTH_SESSION_KEY } = await import('../backends/provider-oauth-session.js');
type FactoryOptions = import('../backends/provider-oauth-session.js').OAuthSessionServiceFactoryOptions;
type Service = import('../oauth-session/types.js').OAuthSessionService;

function withPolicy(pluginPolicy: Record<string, unknown>): void {
  setConfig(TimonConfigSchema.parse({ pluginPolicy }));
  resetPluginPolicyState();
}
test.after(() => { resetConfig(); resetPluginPolicyState(); setOAuthSessionServiceFactory(null); });

const SPEC = {
  issuer: 'https://auth.example.test',
  discoveryUrl: 'https://auth.example.test/.well-known/openid-configuration',
  endpoints: {
    authorization: 'https://auth.example.test/authorize',
    token: 'https://auth.example.test/token',
    revocation: 'https://auth.example.test/revoke',
    jwks: 'https://auth.example.test/jwks',
  },
  clientRegistration: { mode: 'static', clientId: 'client-1' },
  scopes: ['openid'],
  requiredGrantedScopes: [],
  resource: null,
  redirectPath: '/callback',
  allowedJwksHost: 'auth.example.test',
  allowedAlgorithms: ['RS256'],
};

/**
 * A fake service over one shared map, keyed exactly as the real store is
 * (store name + key): what one plugin writes is visible to another only if the
 * daemon handed both the same store name.
 */
function fakeFactory() {
  const sessions = new Map<string, string>();
  const calls: FactoryOptions[] = [];
  setOAuthSessionServiceFactory((options) => {
    calls.push(options);
    const slot = `${options.storeName}\u0000${options.key}`;
    const service: Service & { signIn(sub: string): void } = {
      signIn(sub) { sessions.set(slot, sub); },
      async startLogin() { throw new Error('not in this test'); },
      async completeCallback() { throw new Error('not in this test'); },
      async getAccessToken() {
        const sub = sessions.get(slot);
        return sub ? { ok: true as const, accessToken: `token-of-${sub}`, expiresAt: 1 } : { ok: false as const, reason: 'needs_login' as const, code: null };
      },
      async logout() { return { remoteConfirmed: true }; },
      async status() {
        const sub = sessions.get(slot) ?? null;
        return { state: sub ? 'active' as const : 'needs_login' as const, sub, expiresAt: null, scope: null, lastErrorCode: null };
      },
    };
    return service;
  });
  return { calls };
}

function providerCtx(id: string, options: { permissions?: string[]; oauthSession?: boolean } = {}) {
  const permissions = options.permissions ?? ['backends:register', 'http:outbound'];
  const provider = options.oauthSession === false ? {} : { oauthSession: true };
  const res = readManifest({ timon: { id, kind: 'provider', apiVersion: PLUGIN_API_VERSION, permissions, provider } });
  assert.equal(res.ok, true, `invalid test manifest for ${id}`);
  if (!res.ok) throw new Error('unreachable');
  return createPluginContext(new Context(), { manifest: res.manifest, version: '1.0.0' }, daemonHost());
}

test('a plugin never reaches another plugin\'s session: the store name is its own id, not its input (wrong: store name from input)', async () => {
  const { calls } = fakeFactory();
  const a = providerCtx('acme-oauth-a').provider.oauthSession(SPEC) as Service & { signIn(sub: string): void };
  const b = providerCtx('acme-oauth-b').provider.oauthSession(SPEC) as Service & { signIn(sub: string): void };
  assert.deepEqual(calls.map((c) => [c.storeName, c.key]), [['acme-oauth-a', OAUTH_SESSION_KEY], ['acme-oauth-b', OAUTH_SESSION_KEY]]);
  b.signIn('person-b');
  assert.deepEqual(await a.getAccessToken(), { ok: false, reason: 'needs_login', code: null }, 'A must not see B\'s session');
  assert.equal((await b.status()).sub, 'person-b');
  // A spec that tries to name a store is refused before any service exists.
  const before = calls.length;
  assert.throws(() => providerCtx('acme-oauth-c').provider.oauthSession({ ...SPEC, storeName: 'acme-oauth-b', store: 'acme-oauth-b', key: OAUTH_SESSION_KEY }), /invalid spec/);
  assert.equal(calls.length, before);
});

test('a plugin that did not declare provider.oauthSession is refused, naming the declaration (wrong: capability not checked)', () => {
  const { calls } = fakeFactory();
  const ctx = providerCtx('acme-oauth-undeclared', { oauthSession: false });
  assert.throws(() => ctx.provider.oauthSession(SPEC), (error: unknown) => error instanceof PluginPolicyError && /provider\.oauthSession/.test(error.message));
  assert.equal(calls.length, 0);
});

test('a provider without http:outbound is refused (wrong: permission not checked)', () => {
  // `backends:register` is required of every `kind: provider` manifest already; the facade gate checks it again.
  const { calls } = fakeFactory();
  assert.throws(() => providerCtx('acme-oauth-nonet', { permissions: ['backends:register'] }).provider.oauthSession(SPEC), PluginPermissionError);
  assert.equal(calls.length, 0);
});

test('an invalid spec is refused before the factory runs (wrong: factory called with an unchecked spec)', () => {
  const { calls } = fakeFactory();
  const ctx = providerCtx('acme-oauth-spec');
  const bad: Array<[string, unknown]> = [
    ['alg none', { ...SPEC, allowedAlgorithms: ['none'] }],
    ['alg HS256', { ...SPEC, allowedAlgorithms: ['RS256', 'HS256'] }],
    ['http JWKS', { ...SPEC, endpoints: { ...SPEC.endpoints, jwks: 'http://auth.example.test/jwks' } }],
    ['JWKS off allowedJwksHost', { ...SPEC, endpoints: { ...SPEC.endpoints, jwks: 'https://keys.elsewhere.test/jwks' } }],
    ['http token endpoint', { ...SPEC, endpoints: { ...SPEC.endpoints, token: 'http://auth.example.test/token' } }],
    ['not an object', 'https://auth.example.test'],
  ];
  for (const [why, spec] of bad) {
    assert.throws(() => ctx.provider.oauthSession(spec as typeof SPEC), /invalid spec/, why);
  }
  assert.equal(calls.length, 0);
});

test('the same plugin gets the same instance; another spec is refused (wrong: one service per call)', () => {
  const { calls } = fakeFactory();
  const ctx = providerCtx('acme-oauth-same');
  const first = ctx.provider.oauthSession(SPEC);
  assert.equal(ctx.provider.oauthSession(structuredClone(SPEC)), first);
  assert.throws(() => ctx.provider.oauthSession({ ...SPEC, scopes: ['openid', 'more'] }), /another spec/);
  assert.equal(calls.length, 1);
});

test('the host id is stable per plugin and differs between plugins, and the plugin cannot rewrite it (wrong: drawn per call / shared)', async () => {
  const { calls } = fakeFactory();
  providerCtx('acme-oauth-host').provider.oauthSession(SPEC);
  providerCtx('acme-oauth-host').provider.oauthSession(SPEC);
  providerCtx('acme-oauth-other').provider.oauthSession(SPEC);
  const [h1, h2, h3] = calls.map((c) => c.hostId);
  assert.match(h1!, /^host_[0-9a-f]{32}$/);
  assert.equal(h2, h1);
  assert.notEqual(h3, h1);
  const res = readManifest({ timon: { id: 'acme-oauth-host', apiVersion: PLUGIN_API_VERSION, permissions: ['storage'] } });
  if (!res.ok) throw new Error('unreachable');
  const kv = createPluginContext(new Context(), { manifest: res.manifest, version: '1.0.0' }, daemonHost()).storage.kv;
  await assert.rejects(kv.set('@oauth-session/host-id', 'host_0'), /reserved/);
  await assert.rejects(kv.get('@oauth-session/host-id'), /reserved/);
  assert.deepEqual((await kv.list('@oauth-session/')).length, 0);
});

test('the service fetches only through the plugin\'s own allowlist, redirects refused (wrong: the daemon\'s open fetch)', async () => {
  const { calls } = fakeFactory();
  withPolicy({ http: { allow: [] } });
  providerCtx('acme-oauth-net').provider.oauthSession(SPEC);
  const { fetchImpl, jwksFetch } = calls[0]!;
  await assert.rejects(fetchImpl('https://auth.example.test/token'), PluginPolicyError);
  await assert.rejects(jwksFetch('https://auth.example.test/jwks'), PluginPolicyError);
  const seen: Array<RequestInit | undefined> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => { seen.push(init); return new Response('{"keys":[]}', { status: 200 }); }) as typeof fetch;
  try {
    withPolicy({ http: { allow: ['auth.example.test'] } });
    assert.deepEqual(await jwksFetch('https://auth.example.test/jwks'), { keys: [] });
    await fetchImpl('https://auth.example.test/token', { method: 'POST', redirect: 'follow' });
    assert.equal(seen.length, 2);
    for (const init of seen) assert.equal(init?.redirect, 'error');
  } finally {
    globalThis.fetch = original;
    withPolicy({});
  }
});

test('without a registered service the call says so (wrong: silent undefined)', () => {
  setOAuthSessionServiceFactory(null);
  assert.throws(() => providerCtx('acme-oauth-nofactory').provider.oauthSession(SPEC), /not available/);
});
