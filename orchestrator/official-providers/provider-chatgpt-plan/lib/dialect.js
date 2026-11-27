// @ts-check
/**
 * Remote dialect for the ChatGPT Plan provider — plain turn only (no tool loop; S7).
 *
 * Access tokens come from `getAccessToken` on every turn (never cached, never put
 * in env). There is no OPENAI_API_KEY fallback.
 *
 * Autonomy: `RemoteSessionOpenArgs` / `BuildSpawnOpts` / `BackendLaunchContext`
 * carry no source_channel or autonomy flag today. Until the core exposes one,
 * every turn counts as BACKGROUND (safe side of the SIWC consent rule): without
 * backgroundConsent no turn runs. Tests inject `isBackgroundTurn`.
 */
import { randomUUID } from 'node:crypto';
import { classify, errorFromClassify, extractUsage, ResponsesWireError } from './errors.js';
import { buildResponsesBody, postResponses } from './request.js';
import { parseSse } from './sse.js';
import { CHATGPT_PLAN_MODELS } from './profile.js';

const RESPONSES_URL = 'https://api.openai.com/v1/responses';
const USAGE_SETTINGS_URL = 'https://chatgpt.com/settings/usage';
const CONSENT_KV_KEY = 'backgroundConsent';

const CAPABILITIES = Object.freeze({ loadSession: false, resume: false, mcp: false, image: false });

/**
 * @typedef {{
 *   get?(key: string): Promise<string | undefined> | string | undefined;
 *   set?(key: string, value: string): Promise<void> | void;
 * }} ConsentKv
 *
 * @typedef {{
 *   fetch?: typeof fetch;
 *   session: import('@timon-ai/sdk/provider').ProviderOAuthSession;
 *   backgroundConsent?: boolean;
 *   isBackgroundTurn?: (args: {
 *     spawn: import('@timon-ai/sdk/provider').BuildSpawnOpts;
 *     launch?: import('@timon-ai/sdk/provider').BackendLaunchContext;
 *   }) => boolean;
 *   kv?: ConsentKv;
 * }} ChatgptPlanDialectOptions
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {ConsentKv | undefined} kv
 * @returns {Promise<void>}
 */
async function rememberConsent(kv) {
  if (!kv || typeof kv.set !== 'function') return;
  if (typeof kv.get === 'function') {
    const existing = await kv.get(CONSENT_KV_KEY);
    if (typeof existing === 'string' && existing.length > 0) return;
  }
  await kv.set(CONSENT_KV_KEY, JSON.stringify({ consentedAt: new Date().toISOString() }));
}

/**
 * Read assistant text deltas from a completed stream. Returns null when the
 * stream never reached `response.completed`.
 *
 * @param {Response} response
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ text: string; usageEvent: unknown } | { error: import('./errors.js').ClassifiedError }>}
 */
async function consumeResponsesStream(response, signal) {
  if (!response.ok) {
    /** @type {unknown} */
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { error: classify(response.status, body) };
  }
  if (!response.body) {
    return { error: classify(response.status, null, { type: 'eof' }) };
  }

  let text = '';
  /** @type {unknown} */
  let completedEvent = null;

  try {
    for await (const ev of parseSse(response.body)) {
      if (signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      const data = ev.data;
      const type = (isObject(data) && typeof data.type === 'string' ? data.type : ev.event) || '';

      if (type === 'response.output_text.delta' && isObject(data) && typeof data.delta === 'string') {
        text += data.delta;
        continue;
      }
      if (type === 'response.completed') {
        completedEvent = data;
        continue;
      }
      if (type === 'error' || type === 'response.failed' || type === 'response.incomplete') {
        return { error: classify(response.status, null, data) };
      }
    }
  } catch (err) {
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) throw err;
    return { error: classify(response.status, null, { type: 'eof' }) };
  }

  if (!completedEvent) {
    return { error: classify(response.status, null, { type: 'eof' }) };
  }
  return { text, usageEvent: completedEvent };
}

/**
 * @param {import('@timon-ai/sdk/provider').ProviderRuntime} runtime
 * @param {ChatgptPlanDialectOptions} options
 * @returns {import('@timon-ai/sdk/provider').RemoteDialect}
 */
export function createChatgptPlanDialect(runtime, options) {
  const { events } = runtime;
  const fetchImpl = options.fetch;
  const session = options.session;
  const backgroundConsent = options.backgroundConsent === true;
  // Unknown autonomy = background: never run on the plan without consent.
  const isBackgroundTurn = options.isBackgroundTurn ?? (() => true);
  const kv = options.kv;

  /**
   * @param {import('@timon-ai/sdk/provider').RemoteSessionOpenArgs} args
   */
  function openSession({ spawn, host, env: _env, launch }) {
    const model = spawn.cfg?.model;
    /** @type {{ role: string; content: string }[]} */
    const messages = [];
    /** @type {import('@timon-ai/sdk/provider').SessionInfo | null} */
    let info = null;
    let closed = false;
    /** @type {AbortController | null} */
    let running = null;
    const developer = typeof spawn.systemPrompt === 'string' ? spawn.systemPrompt : '';

    const cancelledResult = () => {
      const base = events.resultSuccessEvent();
      return { type: /** @type {'result'} */ ('result'), payload: { .../** @type {Record<string, unknown>} */ (base.payload), subtype: 'cancelled' } };
    };

    /**
     * @param {string} code
     * @param {string} message
     * @param {{ apiErrorStatus?: number }} [extra]
     */
    function failTurn(code, message, extra = {}) {
      host.emit(events.resultErrorEvent({
        error: `${code}: ${message}`,
        ...(extra.apiErrorStatus !== undefined ? { apiErrorStatus: extra.apiErrorStatus } : {}),
      }));
      return { stopReason: /** @type {const} */ ('error') };
    }

    return {
      get info() { return info; },

      async start() {
        if (closed) throw new Error('the session is closed');
        if (typeof model !== 'string' || model.length === 0) throw new Error('ChatGPT Plan model id is missing');
        const sessionId = randomUUID();
        info = { sessionId, capabilities: CAPABILITIES, resumed: false };
        host.emit(events.systemInitEvent({ sessionId, backend: 'chatgpt-plan', model }));
        return info;
      },

      async prompt(text, images) {
        if (closed) throw new Error('the session is closed');
        if (!info || typeof model !== 'string' || model.length === 0) throw new Error('the session is not started');
        if (running) throw new Error('a turn is already running');
        if (images && images.length > 0) {
          return failTurn('invalid_request', 'ChatGPT Plan plain turns do not accept images');
        }
        if (typeof fetchImpl !== 'function') {
          return failTurn(
            'transport',
            'ChatGPT Plan cannot reach api.openai.com until that host is allowed in pluginPolicy.http.byPlugin for provider-chatgpt-plan, or in pluginPolicy.http.allow.',
          );
        }

        // Background consent gate (SIWC: obtain express consent before background use).
        if (isBackgroundTurn({ spawn, launch })) {
          if (!backgroundConsent) {
            return failTurn(
              'background_consent_required',
              'Background use of the ChatGPT plan needs express consent. Enable backgroundConsent in the ChatGPT Plan settings.',
            );
          }
          await rememberConsent(kv);
        }

        // Fresh token every turn — never cache, never read OPENAI_API_KEY.
        const access = await session.getAccessToken(running?.signal);
        if (!access.ok) {
          if (access.reason === 'refresh_not_ready') {
            return failTurn(
              'refresh_not_ready',
              `Access token refresh is not ready yet; retry at ${access.retryAt}`,
            );
          }
          if (access.reason === 'revoked') {
            return failTurn('revoked', 'The ChatGPT plan session was revoked; sign in again.');
          }
          if (access.reason === 'needs_login') {
            return failTurn('needs_login', 'Sign in with ChatGPT before running a turn.');
          }
          return failTurn(access.reason, access.code ?? access.reason);
        }

        messages.push({ role: 'user', content: text });
        const ctrl = new AbortController();
        running = ctrl;
        try {
          const body = buildResponsesBody({
            model,
            developer,
            messages,
          });
          // SIWC guidance: serialize tool calls locally; send false (S5 plain turn has no tools).
          body.parallel_tool_calls = false;

          const response = await postResponses(fetchImpl, RESPONSES_URL, body, access.accessToken, ctrl.signal);
          if (closed) throw new Error('the session was closed');
          if (ctrl.signal.aborted) {
            messages.pop();
            host.emit(cancelledResult());
            return { stopReason: 'cancelled' };
          }

          const outcome = await consumeResponsesStream(response, ctrl.signal);
          if (closed) throw new Error('the session was closed');
          if (ctrl.signal.aborted) {
            messages.pop();
            host.emit(cancelledResult());
            return { stopReason: 'cancelled' };
          }

          if ('error' in outcome) {
            messages.pop();
            const classified = outcome.error;
            // not_eligible must never start a login loop.
            if (classified.kind === 'not_eligible') {
              const err = errorFromClassify(classified);
              return failTurn(
                classified.code ?? 'not_eligible',
                err.message,
                { apiErrorStatus: classified.apiErrorStatus },
              );
            }
            if (classified.kind === 'rate_limit') {
              return failTurn(
                classified.code ?? 'subscription_sharing_usage_limit_exceeded',
                `ChatGPT plan usage limit exceeded. See ${USAGE_SETTINGS_URL}`,
                { apiErrorStatus: 429 },
              );
            }
            const err = errorFromClassify(classified);
            return failTurn(
              classified.code ?? classified.kind,
              err.message,
              classified.apiErrorStatus !== undefined ? { apiErrorStatus: classified.apiErrorStatus } : {},
            );
          }

          messages.push({ role: 'assistant', content: outcome.text });
          host.emit(events.assistantTextEvent(outcome.text));
          const figures = extractUsage(outcome.usageEvent);
          host.emit(events.resultSuccessEvent({
            usage: {
              inputTokens: figures.input_tokens,
              outputTokens: figures.output_tokens,
              cacheReadInputTokens: figures.cached_input_tokens,
              reasoningTokens: figures.reasoning_tokens,
            },
            counters: { tokens: 'turn' },
          }));
          return { stopReason: 'end_turn' };
        } catch (err) {
          messages.pop();
          if (closed) throw new Error('the session was closed');
          if (ctrl.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
            host.emit(cancelledResult());
            return { stopReason: 'cancelled' };
          }
          if (err instanceof ResponsesWireError) {
            return failTurn(err.code ?? err.kind, err.message, err.status !== undefined ? { apiErrorStatus: err.status } : {});
          }
          const message = err instanceof Error && err.message ? err.message : 'ChatGPT Plan request failed';
          host.emit(events.resultErrorEvent({ error: message }));
          return { stopReason: 'error' };
        } finally {
          if (running === ctrl) running = null;
        }
      },

      async cancel() {
        running?.abort();
      },

      close() {
        if (closed) return;
        closed = true;
        running?.abort();
      },
    };
  }

  return {
    id: 'chatgpt-plan',
    transport: 'remote',
    sessionResumable: false,
    sessionStore: 'per-mission',
    permissionModel: 'none',
    rateLimitReporting: 'structured',
    hostedConnectors: false,
    capabilities: { worktree: true, timonMcp: false, attachments: false, timonPreamble: false },
    // No API-key fallback: an empty localEnv means a user file cannot name OPENAI_API_KEY.
    localEnv: { names: [], prefixes: [] },
    extractSessionId: events.extractInitSessionId,
    openSession,
    async discoverModels() {
      return CHATGPT_PLAN_MODELS.map((slug) => ({ slug }));
    },
  };
}
