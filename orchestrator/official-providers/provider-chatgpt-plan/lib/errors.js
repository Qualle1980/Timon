// @ts-check
/**
 * Error classification and usage extraction for the Responses stream.
 *
 * Kind values drive the dialect: rate_limit carries apiErrorStatus 429 for the
 * structured limit path; not_eligible must never trigger a re-login;
 * unknown_outcome (EOF without response.completed) must never be resent.
 * Messages built here never include a response body or a bearer token.
 */

/**
 * @typedef {'rate_limit' | 'auth' | 'not_eligible' | 'transport' | 'invalid_request' | 'unknown_outcome' | 'server'} ErrorKind
 * @typedef {{ kind: ErrorKind; apiErrorStatus?: number; code?: string }} ClassifiedError
 * @typedef {{
 *   input_tokens: number | null;
 *   output_tokens: number | null;
 *   cached_input_tokens: number | null;
 *   reasoning_tokens: number | null;
 * }} UsageFigures
 */

const RATE_LIMIT_CODE = 'subscription_sharing_usage_limit_exceeded';

export class ResponsesWireError extends Error {
  /**
   * @param {ErrorKind} kind
   * @param {string} message
   * @param {{ status?: number; code?: string }} [details]
   */
  constructor(kind, message, details = {}) {
    super(message);
    this.name = 'ResponsesWireError';
    this.kind = kind;
    if (details.status !== undefined) this.status = details.status;
    if (details.code !== undefined) this.code = details.code;
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} body
 * @param {unknown} [streamEvent]
 * @returns {string | undefined}
 */
function extractCode(body, streamEvent) {
  const fromDetail = (/** @type {unknown} */ detail) => {
    if (!isObject(detail)) return undefined;
    if (typeof detail.code === 'string' && detail.code.length > 0) return detail.code;
    if (typeof detail.error === 'string' && detail.error.length > 0) return detail.error;
    if (isObject(detail.error)) {
      if (typeof detail.error.code === 'string' && detail.error.code.length > 0) return detail.error.code;
      if (typeof detail.error.error === 'string' && detail.error.error.length > 0) return detail.error.error;
    }
    return undefined;
  };

  if (isObject(streamEvent)) {
    const type = typeof streamEvent.type === 'string' ? streamEvent.type : '';
    if (type === 'error') {
      const code = fromDetail(streamEvent.error) ?? fromDetail(streamEvent);
      if (code) return code;
    }
    if (type === 'response.failed' || type === 'response.incomplete') {
      const response = streamEvent.response;
      if (isObject(response)) {
        const code = fromDetail(response.error) ?? fromDetail(response);
        if (code) return code;
      }
      const code = fromDetail(streamEvent);
      if (code) return code;
    }
  }
  return fromDetail(body);
}

/**
 * @param {string | undefined} code
 * @returns {boolean}
 */
function isNotEligible(code) {
  if (!code) return false;
  return code === 'not_eligible'
    || code === 'subscription_sharing_user_not_eligible'
    || code.endsWith('not_eligible');
}

/**
 * Map an HTTP status, optional JSON body, and optional mid-stream event to a
 * stable kind. Never embeds body text in the result.
 *
 * @param {number | null | undefined} status
 * @param {unknown} bodyJsonOrNull
 * @param {unknown} [streamEvent]
 * @returns {ClassifiedError}
 */
export function classify(status, bodyJsonOrNull, streamEvent) {
  if (isObject(streamEvent) && streamEvent.type === 'eof') {
    return { kind: 'unknown_outcome' };
  }

  const code = extractCode(bodyJsonOrNull, streamEvent);

  if (status === 429 || code === RATE_LIMIT_CODE) {
    /** @type {ClassifiedError} */
    const out = { kind: 'rate_limit', apiErrorStatus: 429 };
    if (code) out.code = code;
    return out;
  }

  if (status === 401) {
    /** @type {ClassifiedError} */
    const out = { kind: 'auth', apiErrorStatus: 401 };
    if (code) out.code = code;
    return out;
  }

  if (status === 403 && isNotEligible(code)) {
    /** @type {ClassifiedError} */
    const out = { kind: 'not_eligible', apiErrorStatus: 403 };
    if (code) out.code = code;
    return out;
  }

  if (status === 520 || status === 502 || status === 503) {
    // HTML (or any non-JSON) bodies are passed as null — never echoed.
    return { kind: 'transport', apiErrorStatus: status };
  }

  if (status === 400 || status === 422) {
    /** @type {ClassifiedError} */
    const out = { kind: 'invalid_request', apiErrorStatus: status };
    if (code) out.code = code;
    return out;
  }

  if (typeof status === 'number' && status >= 500) {
    /** @type {ClassifiedError} */
    const out = { kind: 'server', apiErrorStatus: status };
    if (code) out.code = code;
    return out;
  }

  if (isObject(streamEvent)) {
    const type = typeof streamEvent.type === 'string' ? streamEvent.type : '';
    if (type === 'error' || type === 'response.failed') {
      if (isNotEligible(code)) {
        /** @type {ClassifiedError} */
        const out = { kind: 'not_eligible' };
        if (code) out.code = code;
        return out;
      }
      /** @type {ClassifiedError} */
      const out = { kind: 'server' };
      if (code) out.code = code;
      return out;
    }
    if (type === 'response.incomplete') {
      return { kind: 'unknown_outcome', ...(code ? { code } : {}) };
    }
  }

  if (status === 403) {
    /** @type {ClassifiedError} */
    const out = { kind: 'invalid_request', apiErrorStatus: 403 };
    if (code) out.code = code;
    return out;
  }

  /** @type {ClassifiedError} */
  const out = { kind: 'server' };
  if (typeof status === 'number') out.apiErrorStatus = status;
  if (code) out.code = code;
  return out;
}

/**
 * Safe English message for a classified failure. Never includes body text or tokens.
 *
 * @param {ClassifiedError} classified
 * @returns {ResponsesWireError}
 */
export function errorFromClassify(classified) {
  /** @type {Record<ErrorKind, string>} */
  const messages = {
    rate_limit: 'ChatGPT plan usage limit exceeded',
    auth: 'ChatGPT rejected the credential',
    not_eligible: 'This ChatGPT account is not eligible for token sharing',
    transport: 'ChatGPT transport failed',
    invalid_request: 'ChatGPT rejected the request',
    unknown_outcome: 'The response stream ended without completion',
    server: 'ChatGPT server error',
  };
  return new ResponsesWireError(
    classified.kind,
    messages[classified.kind] ?? 'ChatGPT request failed',
    {
      ...(classified.apiErrorStatus !== undefined ? { status: classified.apiErrorStatus } : {}),
      ...(classified.code !== undefined ? { code: classified.code } : {}),
    },
  );
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Usage from a `response.completed` event. Missing counters stay `null`
 * (never defaulted to 0).
 *
 * @param {unknown} completedEvent
 * @returns {UsageFigures}
 */
export function extractUsage(completedEvent) {
  const root = isObject(completedEvent) ? completedEvent : null;
  const response = root && isObject(root.response) ? root.response : root;
  const usage = response && isObject(response.usage) ? response.usage : null;
  const inputDetails = usage && isObject(usage.input_tokens_details) ? usage.input_tokens_details : null;
  const outputDetails = usage && isObject(usage.output_tokens_details) ? usage.output_tokens_details : null;
  return {
    input_tokens: numberOrNull(usage?.input_tokens),
    output_tokens: numberOrNull(usage?.output_tokens),
    cached_input_tokens: numberOrNull(inputDetails?.cached_tokens),
    reasoning_tokens: numberOrNull(outputDetails?.reasoning_tokens),
  };
}
