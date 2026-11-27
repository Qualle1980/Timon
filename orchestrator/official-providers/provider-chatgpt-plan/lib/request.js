// @ts-check
/**
 * Responses request builder and single-shot POST.
 *
 * The SIWC preview route rejects Chat Completions fields and a `system` role.
 * Forbidden keys are listed once and must stay absent from every body this
 * module builds. There is no retry: an unclear outcome must not be resent.
 */
import { ResponsesWireError } from './errors.js';

/**
 * Fields the ChatGPT-plan Responses route must never receive.
 * Listed for tests and callers that assert the wire shape.
 */
export const FORBIDDEN_RESPONSES_FIELDS = Object.freeze([
  'previous_response_id',
  'temperature',
  'max_output_tokens',
  'user',
  'metadata',
]);

/**
 * A role message, or a typed history item of the tool loop
 * (`function_call` / `function_call_output`), sent as is.
 *
 * @typedef {{ role: string; content: string } | { type: 'function_call'; call_id: string; name: string; namespace?: string; arguments: string } | { type: 'function_call_output'; call_id: string; output: string }} InputMessage
 */

/**
 * Build a Responses body: `store:false`, `stream:true`, developer message first.
 * A `system` role in `messages` is rejected (never converted).
 *
 * @param {{
 *   model: string;
 *   developer: string;
 *   messages: readonly InputMessage[];
 *   tools?: unknown;
 *   reasoning?: unknown;
 * }} options
 * @returns {Record<string, unknown>}
 */
export function buildResponsesBody(options) {
  if (typeof options.model !== 'string' || options.model.length === 0) {
    throw new ResponsesWireError('invalid_request', 'Responses model id is missing');
  }
  if (typeof options.developer !== 'string') {
    throw new ResponsesWireError('invalid_request', 'Responses developer message is missing');
  }
  if (!Array.isArray(options.messages)) {
    throw new ResponsesWireError('invalid_request', 'Responses messages must be an array');
  }
  for (const message of options.messages) {
    if (!message || typeof message !== 'object') {
      throw new ResponsesWireError('invalid_request', 'Responses message is unreadable');
    }
    if ('role' in message && message.role === 'system') {
      throw new ResponsesWireError(
        'invalid_request',
        'Responses input rejects the system role; use the developer message',
      );
    }
  }

  /** @type {Array<Record<string, unknown>>} */
  const input = [{ role: 'developer', content: options.developer }];
  for (const message of options.messages) {
    if ('type' in message && typeof message.type === 'string') {
      // Tool-loop items keep their exact fields: the model pairs them by call_id.
      input.push({ ...message });
      continue;
    }
    if (!('role' in message)) {
      throw new ResponsesWireError('invalid_request', 'Responses message is unreadable');
    }
    input.push({ role: message.role, content: message.content });
  }

  /** @type {Record<string, unknown>} */
  const body = {
    model: options.model,
    store: false,
    stream: true,
    input,
  };
  if (options.tools !== undefined) body.tools = options.tools;
  if (options.reasoning !== undefined) body.reasoning = options.reasoning;

  for (const field of FORBIDDEN_RESPONSES_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      delete body[field];
    }
  }
  return body;
}

/**
 * One Responses POST. Never retried. Redirects are refused. Errors never
 * include the bearer token or a response body.
 *
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {unknown} body
 * @param {string} token
 * @param {AbortSignal} [signal]
 * @returns {Promise<Response>}
 */
export async function postResponses(fetchImpl, url, body, token, signal) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) throw err;
    throw new ResponsesWireError('transport', 'The Responses request did not complete');
  }

  if (
    response.redirected
    || response.type === 'opaqueredirect'
    || (response.status >= 300 && response.status < 400)
  ) {
    await discard(response);
    throw new ResponsesWireError(
      'transport',
      'The Responses request was redirected; the redirect was not followed',
      { status: response.status || undefined },
    );
  }
  return response;
}

/** Drop a body that must never be copied into an error or a log. */
async function discard(response) {
  try {
    await response.arrayBuffer();
  } catch {
    // Status is the only fact we keep.
  }
}
