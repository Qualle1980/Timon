// @ts-check
/**
 * Remote dialect for the ChatGPT Plan provider: plain turns and, when the host
 * lends tools, the tool loop (S7).
 *
 * Access tokens come from `getAccessToken` before EVERY request, each round of
 * the tool loop included (never cached, never put in env). There is no
 * OPENAI_API_KEY fallback.
 *
 * Autonomy: the host says whether nobody watches the mission
 * (`host.unattended`). `false` = a person's chat, which runs without the
 * background opt-in; `true` or absent = background (safe side of the SIWC
 * consent rule): without backgroundConsent no turn runs. Tests may inject
 * `isBackgroundTurn`.
 *
 * Tool loop: the full history is resent every round (no previous_response_id;
 * store:false). The model's function_call items stay in it, each followed by
 * its function_call_output under the same call_id. Calls run one at a time.
 */
import { randomUUID } from 'node:crypto';
import { classify, errorFromClassify, extractUsage, ResponsesWireError } from './errors.js';
import { buildResponsesBody, postResponses } from './request.js';
import { parseSse } from './sse.js';
import { CHATGPT_PLAN_MODELS } from './profile.js';
import { isHostToolPort, toHostToolCall } from './contract.js';
import { schemaViolation, toResponsesTools, TOOL_NAMESPACE } from './tools.js';

export { TOOL_NAMESPACE };

/** Requests per turn at most; a model still calling tools after that ends the turn with an error. */
export const MAX_TOOL_ROUNDS = 16;

const RESPONSES_URL = 'https://api.openai.com/v1/responses';
const MODELS_URL = 'https://api.openai.com/v1/models';
/** A reasoning level name as the model list and the agent config carry it. */
const LEVEL_NAME = /^[a-z][a-z0-9_-]{0,39}$/;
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
 *     host?: import('@timon-ai/sdk/provider').RemoteSessionHost;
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
 * @typedef {{ call_id: string; name: string; namespace?: string; arguments: string }} WireCall
 */

/**
 * Read a stream that must end in `response.completed`: assistant text deltas,
 * plus the function calls, each taken only from its `output_item.done` (the
 * arguments are complete there). A call that was announced but never done, or
 * one without call_id/name/arguments, makes the outcome unclear: error.
 *
 * @param {Response} response
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ text: string; usageEvent: unknown; calls: WireCall[] } | { error: import('./errors.js').ClassifiedError }>}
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
    logRejection(response, body);
    return { error: classify(response.status, body) };
  }
  if (!response.body) {
    return { error: classify(response.status, null, { type: 'eof' }) };
  }

  let text = '';
  /** @type {unknown} */
  let completedEvent = null;
  /** @type {WireCall[]} */
  const calls = [];
  /** @type {Set<unknown>} */
  const openCalls = new Set();
  const unclear = () => ({ error: classify(response.status, null, { type: 'eof' }) });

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
      if ((type === 'response.output_item.added' || type === 'response.output_item.done')
        && isObject(data) && isObject(data.item) && data.item.type === 'function_call') {
        const item = data.item;
        const key = typeof data.output_index === 'number' ? data.output_index : item.id;
        if (type === 'response.output_item.added') {
          openCalls.add(key);
          continue;
        }
        openCalls.delete(key);
        if (typeof item.call_id !== 'string' || item.call_id.length === 0
          || typeof item.name !== 'string' || typeof item.arguments !== 'string') {
          return unclear();
        }
        calls.push({
          call_id: item.call_id,
          name: item.name,
          ...(typeof item.namespace === 'string' ? { namespace: item.namespace } : {}),
          arguments: item.arguments,
        });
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

  if (!completedEvent || openCalls.size > 0) return unclear();
  return { text, usageEvent: completedEvent, calls };
}

/**
 * Sum usage over the rounds of a turn. A counter missing in any round makes
 * the sum unknown (null): a partial sum would under-report the plan's use.
 *
 * @param {import('./errors.js').UsageFigures | null} sum
 * @param {import('./errors.js').UsageFigures} round
 * @returns {import('./errors.js').UsageFigures}
 */
function addUsage(sum, round) {
  if (!sum) return round;
  /** @param {number | null} a @param {number | null} b */
  const add = (a, b) => (a === null || b === null ? null : a + b);
  return {
    input_tokens: add(sum.input_tokens, round.input_tokens),
    output_tokens: add(sum.output_tokens, round.output_tokens),
    cached_input_tokens: add(sum.cached_input_tokens, round.cached_input_tokens),
    reasoning_tokens: add(sum.reasoning_tokens, round.reasoning_tokens),
  };
}

/**
 * One safe diagnostic line for a refused request: HTTP status, request id, and the API's own
 * error code/param/message (never the bearer token, never the request body).
 * @param {Response} response
 * @param {unknown} body
 */
function logRejection(response, body) {
  const err = body && typeof body === 'object' && 'error' in body && body.error && typeof body.error === 'object' ? /** @type {Record<string, unknown>} */ (body.error) : {};
  const str = (v) => (typeof v === 'string' ? v.slice(0, 400) : null);
  console.warn(`[chatgpt-plan] responses refused status=${response.status} request_id=${response.headers.get('x-request-id') ?? '-'} code=${str(err.code) ?? '-'} param=${str(err.param) ?? '-'} message=${str(err.message) ?? '-'}`);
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
  // Unknown autonomy = background: only an explicit `unattended: false` is a person's turn.
  const isBackgroundTurn = options.isBackgroundTurn ?? (({ host }) => host?.unattended !== false);
  const kv = options.kv;

  /**
   * @param {import('@timon-ai/sdk/provider').RemoteSessionOpenArgs} args
   */
  function openSession({ spawn, host, env: _env, launch }) {
    const model = spawn.cfg?.model;
    // The agent's chosen level (agent editor offers the levels discoverModels reported).
    const effort = typeof spawn.cfg?.reasoningEffort === 'string' && LEVEL_NAME.test(spawn.cfg.reasoningEffort)
      ? spawn.cfg.reasoningEffort : null;
    /** @type {import('./request.js').InputMessage[]} */
    const messages = [];
    // Tools only when the host can run them: no callTool, no tools offered.
    const port = isHostToolPort(host) ? host : null;
    const offered = port ? toResponsesTools(port.tools) : null;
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

    /**
     * @param {string} code
     * @param {string} message
     * @returns {{ forModel: Record<string, unknown>; isError: boolean }}
     */
    const refusal = (code, message) => ({ forModel: { ok: false, error: { code, message } }, isError: true });

    /**
     * Run one function call. Never throws: every outcome, a refusal included,
     * becomes the output the model reads. Unreadable or invalid arguments never
     * reach the host.
     *
     * @param {WireCall} call
     * @param {AbortSignal} signal
     * @returns {Promise<{ forModel: Record<string, unknown>; isError: boolean }>}
     */
    async function runToolCall(call, signal) {
      /** @type {unknown} */
      let input;
      let readable = true;
      try {
        input = JSON.parse(call.arguments);
      } catch {
        readable = false;
      }
      host.emit(events.toolUseEvent({ id: call.call_id, name: call.name, input: readable ? input : call.arguments }));
      const descriptor = port && offered && (call.namespace === undefined || call.namespace === TOOL_NAMESPACE)
        ? offered.byName.get(call.name)
        : undefined;
      if (!port || !descriptor) {
        return refusal('unknown_tool', `There is no tool ${call.namespace ? `${call.namespace}.` : ''}${call.name}.`);
      }
      if (!readable) return refusal('invalid_arguments', 'The arguments are not valid JSON; send one JSON object.');
      const violation = schemaViolation(descriptor.inputSchema, input);
      if (violation) return refusal('invalid_input', `The input does not fit the tool's schema: ${violation}.`);
      try {
        const result = await port.callTool(toHostToolCall({ callId: call.call_id, tool: descriptor, input }), signal);
        if (result.ok) return { forModel: { ok: true, output: result.output }, isError: false };
        return {
          forModel: { ok: false, state: result.state, error: { code: result.error.code, message: result.error.message } },
          isError: true,
        };
      } catch {
        // callTool never rejects by contract; a broken host still answers the model.
        return refusal('outcome_unknown', 'The tool call did not report how it ended.');
      }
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
        if (isBackgroundTurn({ spawn, launch, host })) {
          if (!backgroundConsent) {
            return failTurn(
              'background_consent_required',
              'Background use of the ChatGPT plan needs express consent. Enable backgroundConsent in the ChatGPT Plan settings.',
            );
          }
          await rememberConsent(kv);
        }

        const turnStart = messages.length;
        // A failed or cancelled turn leaves no trace in the history.
        const rollback = () => { messages.length = turnStart; };
        const cancelled = () => {
          rollback();
          host.emit(cancelledResult());
          return { stopReason: /** @type {const} */ ('cancelled') };
        };
        messages.push({ role: 'user', content: text });
        const ctrl = new AbortController();
        running = ctrl;
        /** @type {import('./errors.js').UsageFigures | null} */
        let usage = null;
        try {
          for (let round = 0; ; round += 1) {
            if (ctrl.signal.aborted) return cancelled();

            // Fresh token before every request — never cache, never read OPENAI_API_KEY.
            const access = await session.getAccessToken(ctrl.signal);
            if (!access.ok) {
              rollback();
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
            if (ctrl.signal.aborted) return cancelled();

            const body = buildResponsesBody({
              model,
              developer,
              messages,
              ...(offered ? { tools: offered.tools } : {}),
            });
            // SIWC guidance: serialize tool calls locally and say so.
            body.parallel_tool_calls = false;
            if (effort) body.reasoning = { effort };

            const response = await postResponses(fetchImpl, RESPONSES_URL, body, access.accessToken, ctrl.signal);
            if (closed) throw new Error('the session was closed');
            if (ctrl.signal.aborted) return cancelled();

            const outcome = await consumeResponsesStream(response, ctrl.signal);
            if (closed) throw new Error('the session was closed');
            if (ctrl.signal.aborted) return cancelled();

            if ('error' in outcome) {
              rollback();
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

            usage = addUsage(usage, extractUsage(outcome.usageEvent));

            if (outcome.calls.length === 0) {
              messages.push({ role: 'assistant', content: outcome.text });
              host.emit(events.assistantTextEvent(outcome.text));
              host.emit(events.resultSuccessEvent({
                usage: {
                  inputTokens: usage.input_tokens,
                  outputTokens: usage.output_tokens,
                  cacheReadInputTokens: usage.cached_input_tokens,
                  reasoningTokens: usage.reasoning_tokens,
                },
                counters: { tokens: 'turn' },
              }));
              return { stopReason: 'end_turn' };
            }

            // The last allowed request still asks for tools: stop before running
            // calls whose results no request would ever carry.
            if (round + 1 >= MAX_TOOL_ROUNDS) {
              rollback();
              return failTurn(
                'tool_round_limit',
                `The model still called tools after ${MAX_TOOL_ROUNDS} requests; the turn was stopped.`,
              );
            }

            if (outcome.text) {
              messages.push({ role: 'assistant', content: outcome.text });
              host.emit(events.assistantTextEvent(outcome.text));
            }
            for (const call of outcome.calls) {
              if (ctrl.signal.aborted) return cancelled();
              // The original item stays in the history (without the item id:
              // store:false keeps nothing on the server to refer to).
              messages.push({ type: 'function_call', ...call });
              const answer = await runToolCall(call, ctrl.signal);
              const output = JSON.stringify(answer.forModel);
              messages.push({ type: 'function_call_output', call_id: call.call_id, output });
              host.emit(events.toolResultEvent({ toolUseId: call.call_id, content: output, isError: answer.isError }));
            }
          }
        } catch (err) {
          rollback();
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
    // The signed-in account's own catalog (SIWC "Models and inference"): GET /v1/models
    // with the same OAuth token, keep `visibility: "list"`, server order, pass `slug`.
    // Rejects when it cannot tell; the catalogue then keeps the profile's fallback list.
    async discoverModels() {
      if (typeof fetchImpl !== 'function' || !session) throw new Error('chatgpt_models_unavailable');
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10_000);
      try {
        const access = await session.getAccessToken(ctrl.signal);
        if (!access.ok) throw new Error(`chatgpt_models_${access.reason ?? 'signed_out'}`);
        const response = await fetchImpl(MODELS_URL, {
          method: 'GET',
          headers: { Authorization: `Bearer ${access.accessToken}`, Accept: 'application/json' },
          signal: ctrl.signal,
        });
        if (!response.ok) throw new Error(`chatgpt_models_http_${response.status}`);
        const body = await response.json();
        const list = Array.isArray(body?.models) ? body.models : [];
        const models = list
          .filter((m) => m && m.visibility === 'list' && typeof m.slug === 'string' && m.slug)
          .map((m) => {
            const levels = Array.isArray(m.supported_reasoning_levels)
              ? m.supported_reasoning_levels
                .map((l) => (l && typeof l === 'object' ? l.effort : l))
                .filter((e) => typeof e === 'string' && LEVEL_NAME.test(e))
              : [];
            return levels.length > 0 ? { slug: m.slug, supportedReasoningLevels: levels } : { slug: m.slug };
          });
        if (models.length === 0) throw new Error('chatgpt_models_empty');
        return models;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
