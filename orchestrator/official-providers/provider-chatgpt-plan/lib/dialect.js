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
import { createRequestMeter } from './measure.js';

export { TOOL_NAMESPACE };

/**
 * Requests per turn at most. The last one is sent with `tool_choice: 'none'`; a model
 * that still calls tools then ends the turn with an error.
 */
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
 *   createRequestMeter?: () => { snapshot(body: Record<string, unknown>, where: { turnStart: number; source?: readonly unknown[] }): import('./measure.js').RequestSnapshot };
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
 * An incomplete response keeps the usage it reported (`usageEvent`), for the
 * per-request measurement only.
 *
 * @returns {Promise<{ text: string; usageEvent: unknown; calls: WireCall[] } | { error: import('./errors.js').ClassifiedError; usageEvent?: unknown }>}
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
      if (type === 'response.incomplete' && isObject(data) && isObject(data.response) && isObject(data.response.usage)) {
        return { error: classify(response.status, null, data), usageEvent: data };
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
 * P14 S2: a seed the history may be replaced by — known item shapes only, no
 * system role, and every function_call followed by exactly one
 * function_call_output under the same call_id (and no output without its call).
 * Returns copies, or null when the seed is not well formed.
 *
 * @param {unknown} seed
 * @returns {import('./request.js').InputMessage[] | null}
 */
function seedItems(seed) {
  if (!isObject(seed) || !Array.isArray(seed.items)) return null;
  /** @type {import('./request.js').InputMessage[]} */
  const out = [];
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string | null} */
  let open = null;
  for (const item of seed.items) {
    if (!isObject(item)) return null;
    if (item.type === 'function_call') {
      if (open !== null || typeof item.call_id !== 'string' || item.call_id.length === 0 || seen.has(item.call_id)
        || typeof item.name !== 'string' || typeof item.arguments !== 'string'
        || (item.namespace !== undefined && typeof item.namespace !== 'string')) return null;
      seen.add(item.call_id);
      open = item.call_id;
      out.push({
        type: 'function_call', call_id: item.call_id, name: item.name,
        ...(typeof item.namespace === 'string' ? { namespace: item.namespace } : {}),
        arguments: item.arguments,
      });
      continue;
    }
    if (item.type === 'function_call_output') {
      if (open === null || item.call_id !== open || typeof item.output !== 'string') return null;
      open = null;
      out.push({ type: 'function_call_output', call_id: item.call_id, output: item.output });
      continue;
    }
    if (open !== null || item.type !== undefined || (item.role !== 'user' && item.role !== 'assistant')
      || typeof item.content !== 'string') return null;
    out.push({ role: item.role, content: item.content });
  }
  return open === null ? out : null;
}

/**
 * P14 S2: the host's request budget, or null when it set none (or an unusable one).
 *
 * @param {unknown} budget
 * @returns {{ maxRequestBytes: number; maxRoundOutputBytes: number } | null}
 */
function readBudget(budget) {
  if (!isObject(budget)) return null;
  const { maxRequestBytes, maxRoundOutputBytes } = budget;
  if (typeof maxRequestBytes !== 'number' || !(maxRequestBytes > 0)
    || typeof maxRoundOutputBytes !== 'number' || !(maxRoundOutputBytes > 0)) return null;
  return { maxRequestBytes, maxRoundOutputBytes };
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
    // P14 S0: measure each request only when the host asks for it (shadow mode).
    // The meter reads the body and never changes it.
    const measureHook = typeof host.measureRequest === 'function' ? host.measureRequest.bind(host) : null;
    const meter = measureHook ? (options.createRequestMeter ?? createRequestMeter)() : null;
    let turnSeq = 0;
    // P14 S2 (on): checked before every request; absent = none (off and shadow send as before).
    const budget = readBudget(host.contextBudget);
    /** Bytes of a request with no input items (model, developer, tools): fixed per session. */
    /** @type {number | null} */
    let prefixBytes = null;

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
        turnSeq += 1;
        const turnNo = turnSeq;
        /** @type {{ round: number; snap: import('./measure.js').RequestSnapshot } | null} */
        let pending = null;
        /**
         * Hand the measurement of the request in flight to the host, once.
         * Content-free; a failing host never fails the turn.
         * The hook runs here, while the turn is still open (its logical turn key
         * is read now); a host must only queue in it and store later.
         * @param {'ok' | 'error' | 'cancelled'} outcome
         * @param {import('./errors.js').UsageFigures | null} figures
         */
        const settle = (outcome, figures) => {
          if (!pending || !measureHook) return;
          const { round, snap } = pending;
          pending = null;
          try {
            const r = /** @type {unknown} */ (measureHook({
              sessionId: info?.sessionId ?? '',
              turn: turnNo,
              round,
              outcome,
              ...snap,
              usage: figures
                ? {
                  inputTokens: figures.input_tokens,
                  cachedInputTokens: figures.cached_input_tokens,
                  outputTokens: figures.output_tokens,
                  reasoningTokens: figures.reasoning_tokens,
                }
                : null,
            }));
            if (r && typeof (/** @type {{ catch?: unknown }} */ (r)).catch === 'function') {
              /** @type {Promise<unknown>} */ (r).catch(() => {});
            }
          } catch {
            // Measuring never fails a turn.
          }
        };
        // A failed or cancelled turn leaves no trace in the history.
        const rollback = () => { messages.length = turnStart; };
        const cancelled = () => {
          settle('cancelled', null);
          rollback();
          host.emit(cancelledResult());
          return { stopReason: /** @type {const} */ ('cancelled') };
        };
        messages.push({ role: 'user', content: text });
        const ctrl = new AbortController();
        running = ctrl;
        /** @type {import('./errors.js').UsageFigures | null} */
        let usage = null;
        /** UTF-8 bytes of the tool outputs the round before added (P14 S2 cap). */
        let roundOutputBytes = 0;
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

            // PR A round 6: a usage limit recorded on the pool since this turn started (a 429
            // on a parallel Codex turn) stops the turn before its next request is sent.
            if (typeof host.usageLimitHeld === 'function' && host.usageLimitHeld()) {
              rollback();
              return failTurn(
                'subscription_sharing_usage_limit_exceeded',
                `ChatGPT plan usage limit exceeded. See ${USAGE_SETTINGS_URL}`,
                { apiErrorStatus: 429 },
              );
            }
            const body = buildResponsesBody({
              model,
              developer,
              messages,
              ...(offered ? { tools: offered.tools } : {}),
            });
            // The last allowed request forbids tools so the turn ends with an answer
            // instead of an error. The tool list stays: same request prefix, same cache.
            if (offered && round + 1 >= MAX_TOOL_ROUNDS) body.tool_choice = 'none';
            // SIWC guidance: serialize tool calls locally and say so.
            body.parallel_tool_calls = false;
            if (effort) body.reasoning = { effort };
            pending = null;
            if (budget) {
              // Never cut silently: what this turn itself adds and cannot fit is not sent at all.
              // History carried from earlier turns never refuses a turn (a long chat keeps
              // answering; the host rebases it at a boundary or warns), nor does an invariant
              // prefix already past the budget (a setting below it would refuse every turn).
              const sized = (/** @type {import('./request.js').InputMessage[]} */ m) => Buffer.byteLength(JSON.stringify(
                { ...buildResponsesBody({ model, developer, messages: m, ...(offered ? { tools: offered.tools } : {}) }), parallel_tool_calls: false },
              ), 'utf8');
              prefixBytes ??= sized([]);
              const ownBytes = prefixBytes > budget.maxRequestBytes ? 0 : sized(messages.slice(turnStart));
              if (ownBytes > budget.maxRequestBytes || roundOutputBytes > budget.maxRoundOutputBytes) {
                rollback();
                return failTurn(
                  'context_over_budget',
                  roundOutputBytes > budget.maxRoundOutputBytes
                    ? `The tool results of one round (${roundOutputBytes} bytes) exceed the context budget of ${budget.maxRoundOutputBytes} bytes; the turn was stopped.`
                    : `This turn's request (${ownBytes} bytes without the earlier turns) exceeds the context budget of ${budget.maxRequestBytes} bytes; the turn was stopped.`,
                );
              }
            }
            if (meter) {
              // A measurement that cannot be taken is dropped; the request is sent regardless.
              try {
                pending = { round, snap: meter.snapshot(body, { turnStart, source: messages }) };
              } catch {
                pending = null;
              }
            }

            const response = await postResponses(fetchImpl, RESPONSES_URL, body, access.accessToken, ctrl.signal);
            if (closed) throw new Error('the session was closed');
            if (ctrl.signal.aborted) return cancelled();

            const outcome = await consumeResponsesStream(response, ctrl.signal);
            if (closed) throw new Error('the session was closed');
            if (ctrl.signal.aborted) return cancelled();

            if ('error' in outcome) {
              settle('error', 'usageEvent' in outcome && outcome.usageEvent ? extractUsage(outcome.usageEvent) : null);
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

            const roundUsage = extractUsage(outcome.usageEvent);
            settle('ok', roundUsage);
            usage = addUsage(usage, roundUsage);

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
            roundOutputBytes = 0;
            for (const call of outcome.calls) {
              if (ctrl.signal.aborted) return cancelled();
              // The original item stays in the history (without the item id:
              // store:false keeps nothing on the server to refer to).
              messages.push({ type: 'function_call', ...call });
              const answer = await runToolCall(call, ctrl.signal);
              const output = JSON.stringify(answer.forModel);
              messages.push({ type: 'function_call_output', call_id: call.call_id, output });
              roundOutputBytes += Buffer.byteLength(output, 'utf8');
              host.emit(events.toolResultEvent({ toolUseId: call.call_id, content: output, isError: answer.isError }));
            }
          }
        } catch (err) {
          settle(ctrl.signal.aborted || (err instanceof Error && err.name === 'AbortError') ? 'cancelled' : 'error', null);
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

      /**
       * P14 S2: replace the history by Timon's seed, only while idle. The
       * developer message and the tools fixed at open stay as they are.
       * @param {import('@timon-ai/sdk/provider').SessionSeed} seed
       */
      async rebase(seed) {
        if (closed || !info || running) return false;
        const items = seedItems(seed);
        if (!items) return false;
        messages.length = 0;
        messages.push(...items);
        return true;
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
