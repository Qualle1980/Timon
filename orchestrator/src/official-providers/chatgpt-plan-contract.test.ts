/**
 * ChatGPT-plan plugin contract (P12 S0): the spec it hands the neutral OAuth session
 * core, and the host-tool port shape it expects (mirrors P11 ToolCallRequest/ToolResult).
 *
 * Each test names the wrong variant it catches.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_NAME_HINT,
  DISPLAY_NAME,
  ALLOWED_HOSTS,
  OAUTH_SESSION_SPEC,
  REQUIRED_SCOPE,
  TODO_RESEARCH,
  isHostToolPort,
  toHostToolCall,
} from '../../official-providers/provider-chatgpt-plan/lib/contract.js';
import { oauthSessionSpecSchema } from '../oauth-session/types.js';

test('the plugin spec satisfies the neutral core schema (wrong variant: a spec field the core does not know)', () => {
  const parsed = oauthSessionSpecSchema.safeParse(OAUTH_SESSION_SPEC);
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
});

test('the maintainer decisions: hint Jarvis, display name ChatGPT Plan (wrong variant: the old Timon hint)', () => {
  assert.equal(AGENT_NAME_HINT, 'Jarvis');
  assert.equal(DISPLAY_NAME, 'ChatGPT Plan');
  assert.equal(OAUTH_SESSION_SPEC.clientRegistration.mode, 'dynamic');
  assert.equal(OAUTH_SESSION_SPEC.clientRegistration.firstAuthorizeParams.agent_name_hint, 'Jarvis');
});

test('scopes carry the direct-use scope and offline access (wrong variant: no refresh token, or no inference grant)', () => {
  assert.equal(REQUIRED_SCOPE, 'chatgpt.tokens.use.direct');
  assert.ok(OAUTH_SESSION_SPEC.scopes.includes(REQUIRED_SCOPE));
  assert.ok(OAUTH_SESSION_SPEC.scopes.includes('offline_access'));
  assert.ok(OAUTH_SESSION_SPEC.scopes.includes('openid'));
  assert.deepEqual(OAUTH_SESSION_SPEC.requiredGrantedScopes, [REQUIRED_SCOPE]);
});

test('every URL is https on an allowed host, JWKS only on the issuer host (wrong variant: a key set from anywhere)', () => {
  assert.deepEqual([...ALLOWED_HOSTS].sort(), ['api.openai.com', 'auth.openai.com']);
  const spec = OAUTH_SESSION_SPEC;
  for (const raw of [spec.issuer, spec.discoveryUrl, spec.resource, spec.endpoints.authorization, spec.endpoints.token, spec.endpoints.revocation, spec.endpoints.jwks]) {
    const url = new URL(raw);
    assert.equal(url.protocol, 'https:', raw);
    assert.ok(ALLOWED_HOSTS.includes(url.hostname), raw);
  }
  assert.equal(spec.allowedJwksHost, new URL(spec.issuer).hostname);
  assert.equal(new URL(spec.endpoints.jwks).hostname, spec.allowedJwksHost);
});

test('only asymmetric algorithms, never none or HS* (wrong variant: algorithm downgrade)', () => {
  assert.ok(OAUTH_SESSION_SPEC.allowedAlgorithms.length > 0);
  for (const alg of OAUTH_SESSION_SPEC.allowedAlgorithms) assert.doesNotMatch(alg, /^(none|HS\d+)$/i);
  assert.equal(oauthSessionSpecSchema.safeParse({ ...OAUTH_SESSION_SPEC, allowedAlgorithms: ['none'] }).success, false);
  assert.equal(oauthSessionSpecSchema.safeParse({ ...OAUTH_SESSION_SPEC, allowedAlgorithms: ['HS256'] }).success, false);
});

test('redirect is a loopback path, never a fixed host or port (wrong variant: localhost:1455 baked in)', () => {
  assert.equal(OAUTH_SESSION_SPEC.redirectPath, '/auth/callback');
  assert.equal(oauthSessionSpecSchema.safeParse({ ...OAUTH_SESSION_SPEC, redirectPath: 'http://localhost:1455/cb' }).success, false);
});

test('S3-resolved research values are recorded; remaining unknowns stay marked (wrong variant: a silent default for earliest_refresh_at)', () => {
  assert.equal(typeof TODO_RESEARCH, 'object');
  assert.ok(Object.isFrozen(TODO_RESEARCH));
  assert.ok('earliestRefreshAtFormat' in TODO_RESEARCH);
  assert.match(TODO_RESEARCH.earliestRefreshAtFormat, /Unix seconds|Date\.parse|earliest_refresh_at_unparsable/);
  assert.match(TODO_RESEARCH.refreshIdTokenClaims, /nonce\/azp not required/);
  assert.match(TODO_RESEARCH.earlyRefreshBehaviour, /refresh_not_ready/);
  assert.match(TODO_RESEARCH.parallelToolCalls, /^TODO_RESEARCH:/);
});

test('host tool port mirrors P11: tools list + callTool; a port without callTool means no tools (wrong variant: tools without an executor)', async () => {
  assert.equal(isHostToolPort(undefined), false);
  assert.equal(isHostToolPort({ tools: [] }), false);
  assert.equal(isHostToolPort({ tools: [], callTool: 'x' }), false);
  const seen: unknown[] = [];
  const port = {
    tools: [{ name: 'file_read', version: 1, description: 'Read a file.', schemaHash: 'h1', inputSchema: { type: 'object' } }],
    callTool: async (req: unknown) => {
      seen.push(req);
      return { ok: true, callId: 'c1', state: 'succeeded', output: 'x' };
    },
  };
  assert.equal(isHostToolPort(port), true);
  const call = toHostToolCall({ callId: 'c1', tool: port.tools[0]!, input: { path: 'a' } });
  assert.deepEqual(call, { callId: 'c1', tool: 'file_read', version: 1, schemaHash: 'h1', input: { path: 'a' } });
  await port.callTool(call);
  assert.deepEqual(Object.keys(seen[0] as object).sort(), ['callId', 'input', 'schemaHash', 'tool', 'version']);
});
