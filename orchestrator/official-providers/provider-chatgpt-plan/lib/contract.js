// @ts-check
/**
 * ChatGPT-plan plugin contract (P12 S0).
 *
 * 1. The OAuth session spec this plugin hands the provider-neutral core
 *    (src/oauth-session/types.ts, `OAuthSessionSpec`). Every provider-specific
 *    value lives here, never in the core.
 * 2. The host-tool port the plugin expects from the core. It mirrors the P11
 *    contract (host-tools/types.ts ToolCallRequest / ToolResult): the plugin sees
 *    a tools list and calls `callTool({callId, tool, version, schemaHash, input})`.
 *    The mission and owner fields of ToolCallRequest are filled in by the host,
 *    never by the plugin.
 *
 * Sources: research/A-siwc.md and research/ANTWORT-P12-2026-11-27.md (retrieved
 * 2026-11-27; discovery fetched live). What they leave open is in TODO_RESEARCH,
 * never guessed.
 */

/** The maintainer's decision, 2026-11-27: the agent registers as "Jarvis". */
export const AGENT_NAME_HINT = 'Jarvis';
/** The maintainer's decision, 2026-11-27. */
export const DISPLAY_NAME = 'ChatGPT Plan';

/** The only hosts this plugin may contact (manifest http.hosts in S5). */
export const ALLOWED_HOSTS = Object.freeze(['auth.openai.com', 'api.openai.com']);

/** Without this granted scope there is no inference; the set is refused. */
export const REQUIRED_SCOPE = 'chatgpt.tokens.use.direct';

const ISSUER = 'https://auth.openai.com';

/**
 * Values the research has not confirmed. Each consumer must handle them as unknown
 * (store raw, do not interpret, do not rely on the claim) until a source says more.
 */
export const TODO_RESEARCH = Object.freeze({
  /**
   * Resolved 2026-11-27 from the official SIWC SDK (credentialsForRequest): number =
   * Unix seconds (×1000), string = Date.parse; anything else -> diagnostic
   * earliest_refresh_at_unparsable (store raw, treat as no hint, never guess ms).
   */
  earliestRefreshAtFormat:
    'number = Unix seconds (×1000); string = Date.parse; else earliest_refresh_at_unparsable (store raw, no ms guess)',
  /**
   * Resolved 2026-11-27: nonce/azp are not required on a refresh-grant ID token;
   * sub must equal the stored subject (account change -> reject).
   */
  refreshIdTokenClaims:
    'refresh ID token: nonce/azp not required; sub must equal stored sub (reject on change)',
  /**
   * Resolved 2026-11-27: refresh inside the last 60 s before access expiry, but never
   * before earliest_refresh_at; if access is already expired and earliest is still
   * ahead -> refresh_not_ready (retryAt).
   */
  earlyRefreshBehaviour:
    'refresh within 60s of expiry, never before earliest_refresh_at; expired+blocked -> refresh_not_ready',
  /** parallel_tool_calls accepted values on the preview route: undocumented. */
  parallelToolCalls: 'TODO_RESEARCH: parallel_tool_calls not guaranteed; serialize locally',
});

/**
 * Spec for the neutral core. Endpoints: authorize from the sign-in guide, token and
 * revocation from the token reference, jwks and RS256 from the live discovery
 * document (id_token_signing_alg_values_supported: ["RS256"]).
 */
export const OAUTH_SESSION_SPEC = Object.freeze({
  issuer: ISSUER,
  discoveryUrl: `${ISSUER}/.well-known/openid-configuration`,
  endpoints: Object.freeze({
    authorization: `${ISSUER}/api/accounts/authorize`,
    token: `${ISSUER}/api/accounts/oauth/token`,
    revocation: `${ISSUER}/api/accounts/oauth/revoke`,
    jwks: `${ISSUER}/.well-known/jwks.json`,
  }),
  clientRegistration: Object.freeze({
    mode: /** @type {const} */ ('dynamic'),
    /** Entry client id for the first registration only; the issued oaiapp_ id replaces it. */
    bootstrapClientId: 'dynamic_agent_client',
    issuedClientIdParam: 'client_id',
    /** Sent on the first registration, left out on re-authorization. */
    firstAuthorizeParams: Object.freeze({ agent_name_hint: AGENT_NAME_HINT }),
    // Off like the reference devkit (sendHostId defaults off): auth.openai.com rejects it.
    hostIdParam: null,
  }),
  scopes: Object.freeze(['openid', 'profile', 'email', 'offline_access', 'resource.invoke', REQUIRED_SCOPE]),
  requiredGrantedScopes: Object.freeze([REQUIRED_SCOPE]),
  resource: 'https://api.openai.com/v1',
  redirectPath: '/auth/callback',
  allowedJwksHost: 'auth.openai.com',
  allowedAlgorithms: Object.freeze(['RS256']),
});

// ---------------------------------------------------------------------------
// Host-tool port (mirror of P11 host-tools/types.ts)

/**
 * @typedef {{
 *   name: string;
 *   version: number;
 *   description: string;
 *   schemaHash: string;
 *   inputSchema: Record<string, unknown>;
 * }} HostToolDescriptor  one entry of the tools list the plugin may offer the model
 *
 * @typedef {{
 *   callId: string;
 *   tool: string;
 *   version: number;
 *   schemaHash: string;
 *   input: unknown;
 * }} HostToolCall  P11 ToolCallRequest minus missionId/ownerUserId (host fills them)
 *
 * @typedef {'received' | 'awaiting_approval' | 'approved' | 'running' | 'succeeded' | 'failed' | 'denied' | 'blocked' | 'unknown'} HostToolJournalState
 *
 * @typedef {{ code: string; message: string; ruleId?: string }} HostToolError
 *   code is one of P11 TOOL_ERROR_CODES (unknown_tool, invalid_input, schema_hash_mismatch,
 *   denied, ..., outcome_unknown); a refusal goes back to the model as a tool output.
 *
 * @typedef {{ ok: true; callId: string; state: 'succeeded'; output: unknown }
 *   | { ok: false; callId: string; state: HostToolJournalState; error: HostToolError }} HostToolResult
 *
 * @typedef {{
 *   tools: readonly HostToolDescriptor[];
 *   callTool: (call: HostToolCall, signal?: AbortSignal) => Promise<HostToolResult>;
 * }} HostToolPort
 */

/**
 * True only for a port that can execute: a tools array AND a callTool function.
 * Without callTool the plugin offers no tools at all.
 * @param {unknown} value
 * @returns {value is HostToolPort}
 */
export function isHostToolPort(value) {
  if (!value || typeof value !== 'object') return false;
  const port = /** @type {{ tools?: unknown; callTool?: unknown }} */ (value);
  return Array.isArray(port.tools) && typeof port.callTool === 'function';
}

/**
 * Build the call for a parsed, schema-valid function call. The version and schema
 * hash come from the descriptor the model was shown, so a changed tool is refused
 * by the host (schema_hash_mismatch) instead of running with a stale shape.
 * @param {{ callId: string; tool: HostToolDescriptor; input: unknown }} args
 * @returns {HostToolCall}
 */
export function toHostToolCall({ callId, tool, input }) {
  return { callId, tool: tool.name, version: tool.version, schemaHash: tool.schemaHash, input };
}
