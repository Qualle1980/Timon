/**
 * ChatGPT Plan provider plugin (P12 S5): switch, consent, auth routes, plain turn.
 * Fetch and the OAuth session are fakes. Nothing here contacts the network, and no
 * test value is a real credential. Each test names the wrong variant it catches.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createProviderContext } from '../../../packages/sdk/src/testing/index.js';
import type { ProviderOAuthSession } from '../../../packages/sdk/src/provider.js';
import { apply } from '../../official-providers/provider-chatgpt-plan/lib/index.js';
import { createChatgptPlanDialect } from '../../official-providers/provider-chatgpt-plan/lib/dialect.js';
import { registerAuthRoutes } from '../../official-providers/provider-chatgpt-plan/lib/auth-routes.js';
import { CHATGPT_PLAN_PROFILE, CHATGPT_PLAN_MODELS } from '../../official-providers/provider-chatgpt-plan/lib/profile.js';
import { DISPLAY_NAME, OAUTH_SESSION_SPEC } from '../../official-providers/provider-chatgpt-plan/lib/contract.js';
import { toResponsesTools } from '../../official-providers/provider-chatgpt-plan/lib/tools.js';
import { z } from 'zod';

const TOKEN = 'chatgpt-plan-test-access-token';
const RESPONSES_URL = 'https://api.openai.com/v1/responses';
const USAGE_LINK = 'https://chatgpt.com/settings/usage';

type Seen = { url: string; init: RequestInit };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function sseResponse(events: string, status = 200): Response {
  return new Response(events, { status, headers: { 'Content-Type': 'text/event-stream' } });
}

function completedSse(text: string, usage?: Record<string, unknown> | null): string {
  const completed = usage === null
    ? { type: 'response.completed', response: {} }
    : {
      type: 'response.completed',
      response: {
        usage: usage ?? {
          input_tokens: 11,
          output_tokens: 4,
          input_tokens_details: { cached_tokens: 1 },
          output_tokens_details: { reasoning_tokens: 0 },
        },
      },
    };
  return [
    'event: response.created\ndata: {"type":"response.created"}\n\n',
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`,
  ].join('');
}

function scriptedFetch(reply: (call: Seen) => Response | Promise<Response>) {
  const calls: Seen[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const call = { url, init: init ?? {} };
    calls.push(call);
    return reply(call);
  };
  return { calls, fetchImpl };
}

function authorization(call: Seen): string | null {
  return new Headers(call.init.headers).get('authorization');
}

function parsedBody(call: Seen): Record<string, unknown> {
  assert.equal(typeof call.init.body, 'string');
  return JSON.parse(call.init.body as string) as Record<string, unknown>;
}

function fakeSession(overrides: Partial<{
  access: Awaited<ReturnType<ProviderOAuthSession['getAccessToken']>>;
  status: Awaited<ReturnType<ProviderOAuthSession['status']>>;
  startLogin: () => Promise<Awaited<ReturnType<ProviderOAuthSession['startLogin']>>>;
}> = {}): ProviderOAuthSession & { getAccessTokenCalls: number; startLoginCalls: number } {
  let getAccessTokenCalls = 0;
  let startLoginCalls = 0;
  const session: ProviderOAuthSession & { getAccessTokenCalls: number; startLoginCalls: number } = {
    get getAccessTokenCalls() { return getAccessTokenCalls; },
    get startLoginCalls() { return startLoginCalls; },
    async startLogin() {
      startLoginCalls += 1;
      if (overrides.startLogin) return overrides.startLogin();
      return {
        authorizeUrl: 'https://auth.openai.com/api/accounts/authorize?x=1',
        attemptId: 'attempt-1',
        done: Promise.resolve({ state: 'active' as const, sub: 'user-1', expiresAt: Date.now() + 3600_000, scope: 'chatgpt.tokens.use.direct', lastErrorCode: null }),
      };
    },
    async completeCallback() {
      return { state: 'active', sub: 'user-1', expiresAt: Date.now() + 3600_000, scope: 'chatgpt.tokens.use.direct', lastErrorCode: null };
    },
    async getAccessToken() {
      getAccessTokenCalls += 1;
      return overrides.access ?? { ok: true as const, accessToken: TOKEN, expiresAt: Date.now() + 3600_000 };
    },
    async logout() { return { remoteConfirmed: true }; },
    async status() {
      return overrides.status ?? { state: 'active', sub: 'user-1', expiresAt: Date.now() + 3600_000, scope: 'chatgpt.tokens.use.direct', lastErrorCode: null };
    },
  };
  return session;
}

function memoryKv() {
  const map = new Map<string, string>();
  return {
    map,
    async get(key: string) { return map.get(key); },
    async set(key: string, value: string) { map.set(key, value); },
    async del(key: string) { map.delete(key); },
    async list() { return [...map.entries()].map(([key, value]) => ({ key, value })); },
  };
}

type Emitted = { type: string; payload: Record<string, unknown> };

function openTurn(options: {
  session: ProviderOAuthSession;
  fetchImpl?: typeof fetch;
  backgroundConsent?: boolean;
  isBackgroundTurn?: boolean | (() => boolean) | 'production-default';
  kv?: ReturnType<typeof memoryKv>;
  env?: Record<string, string>;
  model?: string;
  effort?: string;
}) {
  const emitted: Emitted[] = [];
  const dialect = createChatgptPlanDialect(
    createProviderContext({ oauthSession: options.session }).provider.runtime,
    {
      fetch: options.fetchImpl,
      session: options.session,
      backgroundConsent: options.backgroundConsent ?? false,
      // 'production-default' leaves the option out, as lib/index.js does today.
      ...(options.isBackgroundTurn === 'production-default'
        ? {}
        : {
          isBackgroundTurn: typeof options.isBackgroundTurn === 'function'
            ? options.isBackgroundTurn
            : () => options.isBackgroundTurn === true,
        }),
      kv: options.kv,
    },
  );
  const driver = dialect.openSession({
    spawn: {
      agentName: 'tester',
      systemPrompt: 'Be brief.',
      message: '',
      resumeSession: null,
      cfg: { model: options.model ?? CHATGPT_PLAN_MODELS[0]!, ...(options.effort ? { reasoningEffort: options.effort } : {}) },
      missionId: 'mission-chatgpt-plan-1',
    },
    host: {
      emit: (ev) => { emitted.push(ev as Emitted); },
      requestPermission: async () => ({ allow: false }),
      end: () => {},
      saveResume: () => { throw new Error('ChatGPT Plan must not save a resume state'); },
    },
    env: options.env ?? {},
    profileId: 'chatgpt-plan',
  });
  return { dialect, driver, emitted };
}

test('manifest: ChatGPT Plan, oauthSession, hosts, settings defaults off (wrong: API-key provider shape)', () => {
  const json = JSON.parse(readFileSync(new URL('../../official-providers/provider-chatgpt-plan/package.json', import.meta.url), 'utf8')) as {
    exports?: Record<string, string>;
    timon: {
      id: string;
      apiVersion: number;
      kind: string;
      label: string;
      permissions: string[];
      provider: { oauthSession: boolean; backends: Array<{ id: string }> };
      http: { hosts: Array<{ host: string; why: string }> };
      settings: Array<{ key: string; type: string; default?: unknown; label: string }>;
      client?: { slots: string[]; external: string[]; mode: string };
    };
  };
  assert.equal(json.timon.id, 'provider-chatgpt-plan');
  assert.equal(json.timon.kind, 'provider');
  assert.equal(json.timon.label, DISPLAY_NAME);
  assert.ok(json.timon.apiVersion >= 18);
  assert.equal(json.timon.provider.oauthSession, true);
  assert.deepEqual(json.timon.provider.backends.map((b) => b.id), ['chatgpt-plan']);
  assert.ok(json.timon.permissions.includes('backends:register'));
  assert.ok(json.timon.permissions.includes('http:outbound'));
  assert.deepEqual(json.timon.http.hosts.map((h) => h.host).sort(), ['api.openai.com', 'auth.openai.com']);
  for (const host of json.timon.http.hosts) assert.ok(host.why.length > 0);
  const enabled = json.timon.settings.find((s) => s.key === 'enabled');
  const consent = json.timon.settings.find((s) => s.key === 'backgroundConsent');
  assert.equal(enabled?.type, 'boolean');
  assert.equal(enabled?.default, false);
  assert.equal(consent?.type, 'boolean');
  assert.equal(consent?.default, false);
  assert.match(consent?.label ?? '', /ChatGPT plan|autonomous|revoke/i);
  assert.equal(new URL(OAUTH_SESSION_SPEC.endpoints.jwks).hostname, OAUTH_SESSION_SPEC.allowedJwksHost);
  assert.equal(json.exports?.['./client'], './lib/client.js');
  assert.deepEqual(json.timon.client?.slots, ['settings.provider.section']);
  assert.deepEqual(json.timon.client?.external, ['react', '@timon/ui']);
  assert.equal(json.timon.client?.mode, 'esm');
});

test('switch off -> no dialect, no profile, no auth routes (wrong: register anyway)', () => {
  const routes: Array<{ method: string; path: string }> = [];
  const session = fakeSession();
  const ctx = createProviderContext({
    settings: { enabled: false },
    oauthSession: session,
  });
  const extended = Object.assign(ctx, {
    router() {
      return {
        use() { return this; },
        post(path: string) { routes.push({ method: 'post', path }); return this; },
        get(path: string) { routes.push({ method: 'get', path }); return this; },
      };
    },
    user: () => ({ id: 'u1' }),
    storage: { kv: memoryKv() },
  });
  apply(extended as typeof ctx);
  assert.equal(ctx.registered.dialects.has('chatgpt-plan'), false);
  assert.equal(ctx.registered.productProfiles.some((p) => p.id === 'chatgpt-plan'), false);
  assert.deepEqual(routes, []);
});

test('switch on registers dialect, profile, and auth routes', () => {
  const routes: Array<{ method: string; path: string }> = [];
  const session = fakeSession();
  const ctx = createProviderContext({
    settings: { enabled: true, backgroundConsent: false },
    oauthSession: session,
  });
  const extended = Object.assign(ctx, {
    router() {
      return {
        use() { return this; },
        post(path: string) { routes.push({ method: 'post', path }); return this; },
        get(path: string) { routes.push({ method: 'get', path }); return this; },
      };
    },
    user: () => ({ id: 'u1' }),
    storage: { kv: memoryKv() },
  });
  apply(extended as typeof ctx);
  assert.ok(ctx.registered.dialects.has('chatgpt-plan'));
  const profile = ctx.registered.productProfiles.find((p) => p.id === 'chatgpt-plan');
  assert.ok(profile);
  assert.equal(profile.label, DISPLAY_NAME);
  assert.equal(profile.dialect, 'chatgpt-plan');
  assert.deepEqual(Object.keys(profile.env ?? {}), []);
  assert.equal(routes.some((r) => r.method === 'post' && r.path === '/login'), true);
  assert.equal(routes.some((r) => r.method === 'post' && r.path === '/callback'), true);
  assert.equal(routes.some((r) => r.method === 'post' && r.path === '/logout'), true);
  assert.equal(routes.some((r) => r.method === 'get' && r.path === '/status'), true);
});

test('OPENAI_API_KEY set + not signed in -> needs_login; fetch never sees an sk- bearer (wrong: API-key fallback)', async () => {
  const session = fakeSession({
    access: { ok: false, reason: 'needs_login', code: 'needs_login' },
  });
  const { calls, fetchImpl } = scriptedFetch(() => jsonResponse({}));
  process.env.OPENAI_API_KEY = 'sk-should-never-be-sent';
  try {
    const { driver, emitted } = openTurn({ session, fetchImpl, env: { OPENAI_API_KEY: 'sk-should-never-be-sent' } });
    await driver.start();
    const outcome = await driver.prompt('Hi');
    assert.equal(outcome.stopReason, 'error');
    assert.match(String(emitted.at(-1)?.payload.error), /needs_login/);
    assert.equal(calls.length, 0);
    assert.equal(session.getAccessTokenCalls, 1);
    driver.close();
  } finally {
    delete process.env.OPENAI_API_KEY;
  }
});

test('403 not_eligible -> structured error and startLogin is never called (wrong: login loop)', async () => {
  const session = fakeSession();
  const { calls, fetchImpl } = scriptedFetch(() => jsonResponse({
    error: { code: 'not_eligible', message: 'plan' },
  }, 403));
  const { driver, emitted } = openTurn({ session, fetchImpl });
  await driver.start();
  const outcome = await driver.prompt('Hi');
  assert.equal(outcome.stopReason, 'error');
  assert.equal(emitted.at(-1)?.payload.api_error_status, 403);
  assert.match(String(emitted.at(-1)?.payload.error), /not_eligible|not eligible/i);
  assert.equal(session.startLoginCalls, 0);
  assert.equal(calls.length, 1);
  driver.close();
});

test('429 mid-stream -> apiErrorStatus 429 + usage settings link (wrong: invent a reset time)', async () => {
  const session = fakeSession();
  const sse = [
    'event: response.created\ndata: {"type":"response.created"}\n\n',
    'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}}\n\n',
  ].join('');
  const { fetchImpl } = scriptedFetch(() => sseResponse(sse));
  const { driver, emitted } = openTurn({ session, fetchImpl });
  await driver.start();
  const outcome = await driver.prompt('Hi');
  assert.equal(outcome.stopReason, 'error');
  assert.equal(emitted.at(-1)?.payload.api_error_status, 429);
  assert.match(String(emitted.at(-1)?.payload.error), new RegExp(USAGE_LINK.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(String(emitted.at(-1)?.payload.error), /reset|minutes|hours|tomorrow/i);
  driver.close();
});

test('EOF without completed -> error and exactly one POST (wrong: resend)', async () => {
  const session = fakeSession();
  const sse = 'event: response.created\ndata: {"type":"response.created"}\n\n'
    + 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hi"}\n\n';
  const { calls, fetchImpl } = scriptedFetch(() => sseResponse(sse));
  const { driver, emitted } = openTurn({ session, fetchImpl });
  await driver.start();
  const outcome = await driver.prompt('Hi');
  assert.equal(outcome.stopReason, 'error');
  assert.match(String(emitted.at(-1)?.payload.error), /without completion|unknown/i);
  assert.equal(calls.length, 1);
  driver.close();
});

test('usage missing -> null stays null (wrong: coerce to 0)', async () => {
  const session = fakeSession();
  const { fetchImpl } = scriptedFetch(() => sseResponse(completedSse('hello', null)));
  const { driver, emitted } = openTurn({ session, fetchImpl });
  await driver.start();
  const outcome = await driver.prompt('Hi');
  assert.equal(outcome.stopReason, 'end_turn');
  const result = emitted.at(-1);
  assert.equal(result?.payload.is_error, false);
  const usage = result?.payload.usage as Record<string, unknown> | undefined;
  assert.ok(usage);
  assert.equal(usage.input_tokens, null);
  assert.equal(usage.output_tokens, null);
  driver.close();
});

test('autonomous turn without consent -> background_consent_required; getAccessToken not called (wrong: spend the plan quietly)', async () => {
  const session = fakeSession();
  const { calls, fetchImpl } = scriptedFetch(() => sseResponse(completedSse('nope')));
  const kv = memoryKv();
  const { driver, emitted } = openTurn({
    session, fetchImpl, backgroundConsent: false, isBackgroundTurn: true, kv,
  });
  await driver.start();
  const outcome = await driver.prompt('Hi');
  assert.equal(outcome.stopReason, 'error');
  assert.match(String(emitted.at(-1)?.payload.error), /background_consent_required/);
  assert.equal(session.getAccessTokenCalls, 0);
  assert.equal(calls.length, 0);
  driver.close();
});

test('without an autonomy signal every turn needs consent (wrong: unknown counts as foreground)', async () => {
  const session = fakeSession();
  const { calls, fetchImpl } = scriptedFetch(() => sseResponse(completedSse('nope')));
  const { driver, emitted } = openTurn({
    session, fetchImpl, backgroundConsent: false, isBackgroundTurn: 'production-default', kv: memoryKv(),
  });
  await driver.start();
  const outcome = await driver.prompt('Hi');
  assert.equal(outcome.stopReason, 'error');
  assert.match(String(emitted.at(-1)?.payload.error), /background_consent_required/);
  assert.equal(session.getAccessTokenCalls, 0);
  assert.equal(calls.length, 0);
  driver.close();
});

test('autonomous turn with consent -> runs and stores a timestamp (wrong: ignore the opt-in)', async () => {
  const session = fakeSession();
  const { calls, fetchImpl } = scriptedFetch(() => sseResponse(completedSse('ok')));
  const kv = memoryKv();
  const { driver, emitted } = openTurn({
    session, fetchImpl, backgroundConsent: true, isBackgroundTurn: true, kv,
  });
  await driver.start();
  const outcome = await driver.prompt('Hi');
  assert.equal(outcome.stopReason, 'end_turn');
  assert.equal(calls.length, 1);
  assert.equal(session.getAccessTokenCalls, 1);
  const stored = await kv.get('backgroundConsent');
  assert.ok(stored);
  const parsed = JSON.parse(stored!) as { consentedAt?: string };
  assert.equal(typeof parsed.consentedAt, 'string');
  assert.ok(Date.parse(parsed.consentedAt!) > 0);
  assert.equal(emitted.some((ev) => ev.type === 'assistant'), true);
  driver.close();
});

test('auth routes never return a token; only a signed-in person may call them (wrong: leak bearer / open routes)', async () => {
  const session = fakeSession();
  type Handler = (req: { body?: unknown }, res: {
    statusCode: number;
    body: unknown;
    status(code: number): { json(body: unknown): void };
    json(body: unknown): void;
  }) => void | Promise<void>;
  const handlers = new Map<string, Handler>();
  let currentUser: { id: string } | undefined = { id: 'person-1' };
  const router = {
    use(fn: (req: unknown, res: unknown, next: () => void) => void) {
      // Run the auth guard through a synthetic call later via wrapped handlers.
      const guard = fn;
      const wrap = (handler: Handler): Handler => async (req, res) => {
        let passed = false;
        guard({}, {
          status(code: number) {
            return {
              json(body: unknown) {
                res.statusCode = code;
                res.body = body;
              },
            };
          },
        }, () => { passed = true; });
        if (!passed) return;
        await handler(req, res);
      };
      // Replace post/get after use() to wrap — store guard for the next registrations.
      (router as { _wrap?: (h: Handler) => Handler })._wrap = wrap;
      return router;
    },
    post(path: string, handler: Handler) {
      const wrap = (router as { _wrap?: (h: Handler) => Handler })._wrap ?? ((h: Handler) => h);
      handlers.set(`POST ${path}`, wrap(handler));
      return router;
    },
    get(path: string, handler: Handler) {
      const wrap = (router as { _wrap?: (h: Handler) => Handler })._wrap ?? ((h: Handler) => h);
      handlers.set(`GET ${path}`, wrap(handler));
      return router;
    },
  };
  registerAuthRoutes({
    router: () => router,
    user: () => currentUser,
  }, session);

  const run = async (key: string, body?: unknown) => {
    const res = {
      statusCode: 200,
      body: undefined as unknown,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: unknown) {
        this.body = payload;
      },
    };
    await handlers.get(key)!({ body }, res);
    return res;
  };

  const login = await run('POST /login');
  assert.equal(login.statusCode, 200);
  const loginBody = login.body as Record<string, unknown>;
  assert.equal(typeof loginBody.authorizeUrl, 'string');
  assert.equal('accessToken' in loginBody, false);
  assert.equal('token' in loginBody, false);
  assert.equal('done' in loginBody, false);

  const status = await run('GET /status');
  assert.equal(status.statusCode, 200);
  const statusBody = JSON.stringify(status.body);
  assert.equal(statusBody.includes(TOKEN), false);
  assert.equal(statusBody.includes('accessToken'), false);

  const callback = await run('POST /callback', { url: 'http://127.0.0.1/auth/callback?code=x&state=y' });
  assert.equal(callback.statusCode, 200);
  assert.equal(JSON.stringify(callback.body).includes(TOKEN), false);

  currentUser = undefined;
  const denied = await run('GET /status');
  assert.equal(denied.statusCode, 401);
});

test('bearer taken fresh per turn (wrong: cache the access token across turns)', async () => {
  const session = fakeSession();
  const { calls, fetchImpl } = scriptedFetch(() => sseResponse(completedSse('one')));
  const { driver } = openTurn({ session, fetchImpl });
  await driver.start();
  assert.equal((await driver.prompt('First')).stopReason, 'end_turn');
  assert.equal((await driver.prompt('Second')).stopReason, 'end_turn');
  assert.equal(session.getAccessTokenCalls, 2);
  assert.equal(calls.length, 2);
  assert.equal(authorization(calls[0]!), `Bearer ${TOKEN}`);
  assert.equal(authorization(calls[1]!), `Bearer ${TOKEN}`);
  for (const call of calls) {
    assert.equal(call.url, RESPONSES_URL);
    assert.equal(call.init.redirect, 'manual');
    const body = parsedBody(call);
    assert.equal(body.store, false);
    assert.equal(body.stream, true);
    assert.equal(body.parallel_tool_calls, false);
    assert.equal((body.input as Array<{ role: string }>)[0]?.role, 'developer');
    assert.equal((body.input as Array<{ role: string }>).some((m) => m.role === 'system'), false);
  }
  driver.close();
});

test('dialect declarations: no localEnv names, worktree true, session not resumable', () => {
  const dialect = createChatgptPlanDialect(createProviderContext({ oauthSession: fakeSession() }).provider.runtime, {
    session: fakeSession(),
  });
  assert.equal(dialect.id, 'chatgpt-plan');
  assert.equal(dialect.transport, 'remote');
  assert.equal(dialect.sessionResumable, false);
  assert.equal(dialect.rateLimitReporting, 'structured');
  assert.deepEqual(dialect.localEnv, { names: [], prefixes: [] });
  assert.equal(dialect.capabilities.worktree, true);
  assert.deepEqual(CHATGPT_PLAN_PROFILE.models.map((m) => m.slug), [...CHATGPT_PLAN_MODELS]);
});

test('discoverModels reads the account catalog from GET /v1/models, keeps visibility "list" in server order (wrong: a hardcoded list)', async () => {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), auth: new Headers(init?.headers).get('authorization') });
    return jsonResponse({ models: [
      { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list' },
      { slug: 'internal-x', display_name: 'X', visibility: 'hide' },
      { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1 Sol', visibility: 'list' },
    ] });
  }) as typeof fetch;
  const dialect = createChatgptPlanDialect(createProviderContext({ oauthSession: fakeSession() }).provider.runtime, {
    session: fakeSession(), fetch: fetchImpl,
  });
  const models = await dialect.discoverModels!({ id: 'chatgpt-plan', cmd: '', env: {} });
  assert.deepEqual(models, [{ slug: 'gpt-6.2-sol' }, { slug: 'gpt-6.1-sol' }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/models');
  assert.match(calls[0].auth ?? '', /^Bearer /);
});

test('discoverModels rejects (catalogue keeps its fallback) on HTTP error, empty list or no fetch (wrong: silently answer stale ids)', async () => {
  const mk = (fetchImpl?: typeof fetch) => createChatgptPlanDialect(createProviderContext({ oauthSession: fakeSession() }).provider.runtime, {
    session: fakeSession(), fetch: fetchImpl,
  });
  const profile = { id: 'chatgpt-plan', cmd: '', env: {} };
  await assert.rejects(mk(async () => new Response('no', { status: 401 })).discoverModels!(profile), /chatgpt_models_http_401/);
  await assert.rejects(mk(async () => jsonResponse({ models: [] })).discoverModels!(profile), /chatgpt_models_empty/);
  await assert.rejects(mk(undefined).discoverModels!(profile), /chatgpt_models_unavailable/);
});

test('refresh_not_ready is transient with retryAt; revoked maps cleanly (wrong: treat as needs_login always)', async () => {
  const retryAt = Date.now() + 60_000;
  const notReady = fakeSession({
    access: { ok: false, reason: 'refresh_not_ready', code: 'refresh_not_ready', retryAt },
  });
  const a = openTurn({ session: notReady, fetchImpl: scriptedFetch(() => jsonResponse({})).fetchImpl });
  await a.driver.start();
  assert.equal((await a.driver.prompt('Hi')).stopReason, 'error');
  assert.match(String(a.emitted.at(-1)?.payload.error), /refresh_not_ready/);
  assert.match(String(a.emitted.at(-1)?.payload.error), new RegExp(String(retryAt)));
  a.driver.close();

  const revoked = fakeSession({
    access: { ok: false, reason: 'revoked', code: 'revoked' },
  });
  const b = openTurn({ session: revoked, fetchImpl: scriptedFetch(() => jsonResponse({})).fetchImpl });
  await b.driver.start();
  assert.equal((await b.driver.prompt('Hi')).stopReason, 'error');
  assert.match(String(b.emitted.at(-1)?.payload.error), /revoked/);
  b.driver.close();
});

test('the wire copy of a host tool schema drops look-around/back-reference patterns the API refuses, keeps plain ones (wrong: invalid_json_schema from git_stage)', () => {
  // Same pattern as host-tools/tools/git-write.ts NAMED_FILE: look-aheads.
  const NAMED_FILE = /^(?![-:])(?!(?:.*[\\/])?\.{1,2}(?:[\\/]|$))[^*?[\]\u0000-\u001f]*[^*?[\]\u0000-\u001f\\/]$/;
  const input = z.object({ files: z.array(z.string().regex(NAMED_FILE)).min(1), sha: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
  const built = toResponsesTools([{ name: 'git_stage', description: 'stage', inputSchema: z.toJSONSchema(input) as Record<string, unknown> }]);
  assert.ok(built);
  const fn = (built.tools[0] as { tools: Array<{ parameters: any }> }).tools[0];
  assert.equal(fn.parameters.properties.files.items.pattern, undefined);
  assert.equal(fn.parameters.properties.sha.pattern, '^[0-9a-f]{64}$');
  assert.ok(!JSON.stringify(fn.parameters).includes('(?!'));
});

test('the agent reasoning level goes out as reasoning.effort; none set = no reasoning field (wrong: level ignored)', async () => {
  for (const [effort, expected] of [['high', { effort: 'high' }], [undefined, undefined], ['BAD LEVEL', undefined]] as const) {
    const session = fakeSession();
    const { calls, fetchImpl } = scriptedFetch(() => sseResponse(completedSse('ok')));
    const { driver } = openTurn({ session, fetchImpl, effort });
    await driver.start();
    assert.equal((await driver.prompt('Hi')).stopReason, 'end_turn');
    assert.deepEqual(parsedBody(calls[0]!).reasoning, expected);
    driver.close();
  }
});

test('discoverModels carries the per-model reasoning levels from supported_reasoning_levels (wrong: no levels to pick)', async () => {
  const fetchImpl = (async () => jsonResponse({ models: [
    { slug: 'gpt-6.2-sol', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }] },
    { slug: 'gpt-6.1-mini', visibility: 'list' },
  ] })) as typeof fetch;
  const dialect = createChatgptPlanDialect(createProviderContext({ oauthSession: fakeSession() }).provider.runtime, { session: fakeSession(), fetch: fetchImpl });
  const models = await dialect.discoverModels!({ id: 'chatgpt-plan', cmd: '', env: {} });
  assert.deepEqual(models, [{ slug: 'gpt-6.2-sol', supportedReasoningLevels: ['low', 'medium', 'high'] }, { slug: 'gpt-6.1-mini' }]);
});
