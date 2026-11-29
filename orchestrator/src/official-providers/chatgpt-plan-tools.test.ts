/**
 * ChatGPT Plan provider plugin (P12 S7): the tool loop in the Responses dialect
 * and the autonomy signal from the host. Fetch, the OAuth session and the host
 * tools are fakes; nothing here contacts the network. Each test names the wrong
 * variant it catches.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProviderContext } from '../../../packages/sdk/src/testing/index.js';
import type {
  HostToolCallRequest, HostToolDescriptor, HostToolResult, ProviderOAuthSession, RemoteSessionHost,
} from '../../../packages/sdk/src/provider.js';
import {
  createChatgptPlanDialect, MAX_TOOL_ROUNDS, TOOL_NAMESPACE,
} from '../../official-providers/provider-chatgpt-plan/lib/dialect.js';
import { CHATGPT_PLAN_MODELS } from '../../official-providers/provider-chatgpt-plan/lib/profile.js';

const TOKEN = 'chatgpt-plan-test-access-token';

type Seen = { url: string; init: RequestInit };
type Emitted = { type: string; payload: Record<string, unknown> };
type Usage = Record<string, unknown> | null;
type WireCall = { call_id: string; name: string; namespace?: string; arguments: string };

const USAGE_A = { input_tokens: 10, output_tokens: 3, input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 1 } };
const USAGE_B = { input_tokens: 20, output_tokens: 5, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 0 } };

function sse(events: Array<Record<string, unknown>>): Response {
  const text = events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(text, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function completed(usage: Usage): Record<string, unknown> {
  return { type: 'response.completed', response: usage === null ? {} : { usage } };
}

/** One round in which the model calls tools (arguments streamed, then the done item). */
function toolRound(calls: WireCall[], usage: Usage = USAGE_A, text = ''): Response {
  const events: Array<Record<string, unknown>> = [{ type: 'response.created' }];
  if (text) events.push({ type: 'response.output_text.delta', delta: text });
  calls.forEach((c, i) => {
    const item = { type: 'function_call', id: `fc_${i}`, status: 'completed', ...c };
    events.push({ type: 'response.output_item.added', output_index: i, item: { ...item, arguments: '' } });
    events.push({ type: 'response.function_call_arguments.delta', output_index: i, delta: c.arguments.slice(0, 3) });
    events.push({ type: 'response.output_item.done', output_index: i, item });
  });
  events.push(completed(usage));
  return sse(events);
}

function textRound(text: string, usage: Usage = USAGE_B): Response {
  return sse([{ type: 'response.created' }, { type: 'response.output_text.delta', delta: text }, completed(usage)]);
}

function scriptedFetch(replies: Array<() => Response>) {
  const calls: Seen[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init: init ?? {} });
    const next = replies[Math.min(calls.length - 1, replies.length - 1)];
    if (!next) throw new Error('no scripted reply');
    return next();
  };
  return { calls, fetchImpl };
}

function bodyOf(call: Seen): Record<string, unknown> {
  return JSON.parse(call.init.body as string) as Record<string, unknown>;
}

function fakeSession(): ProviderOAuthSession & { getAccessTokenCalls: number } {
  let n = 0;
  const active = { state: 'active' as const, sub: 'u', expiresAt: Date.now() + 3600_000, scope: 'chatgpt.tokens.use.direct', lastErrorCode: null };
  return {
    get getAccessTokenCalls() { return n; },
    async startLogin() { return { authorizeUrl: 'https://auth.openai.com/x', attemptId: 'a', done: Promise.resolve(active) }; },
    async completeCallback() { return active; },
    async getAccessToken() { n += 1; return { ok: true as const, accessToken: `${TOKEN}-${n}`, expiresAt: Date.now() + 3600_000 }; },
    async logout() { return { remoteConfirmed: true }; },
    async status() { return active; },
  };
}

const READ_TOOL: HostToolDescriptor = {
  name: 'file_read',
  version: 1,
  description: 'Read a file of the mission folder.',
  inputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  },
  schemaHash: 'hash-file-read-1',
};

function fakeTools(answer: (req: HostToolCallRequest) => HostToolResult | Promise<HostToolResult>) {
  const seen: HostToolCallRequest[] = [];
  return {
    seen,
    tools: [READ_TOOL] as readonly HostToolDescriptor[],
    async callTool(req: HostToolCallRequest): Promise<HostToolResult> { seen.push(req); return answer(req); },
  };
}

const okRead = (req: HostToolCallRequest): HostToolResult => ({ ok: true, callId: req.callId, state: 'succeeded', output: { content: 'hello' } });

function open(options: {
  fetchImpl: typeof fetch;
  session?: ReturnType<typeof fakeSession>;
  host?: Partial<Pick<RemoteSessionHost, 'tools' | 'callTool' | 'unattended' | 'usageLimitHeld'>>;
  backgroundConsent?: boolean;
  productionAutonomy?: boolean;
}) {
  const session = options.session ?? fakeSession();
  const emitted: Emitted[] = [];
  const dialect = createChatgptPlanDialect(createProviderContext({ oauthSession: session }).provider.runtime, {
    fetch: options.fetchImpl,
    session,
    backgroundConsent: options.backgroundConsent ?? false,
    ...(options.productionAutonomy ? {} : { isBackgroundTurn: () => false }),
  });
  const driver = dialect.openSession({
    spawn: {
      agentName: 'tester', systemPrompt: 'Be brief.', message: '', resumeSession: null,
      cfg: { model: CHATGPT_PLAN_MODELS[0]! }, missionId: 'mission-chatgpt-plan-tools',
    },
    host: {
      emit: (ev) => { emitted.push(ev as Emitted); },
      requestPermission: async () => ({ allow: false }),
      end: () => {},
      saveResume: () => { throw new Error('no resume state'); },
      ...options.host,
    },
    env: {},
    profileId: 'chatgpt-plan',
  });
  return { driver, emitted, session };
}

function outputsOf(call: Seen): Array<{ call_id: string; output: Record<string, unknown> }> {
  return (bodyOf(call).input as Array<Record<string, unknown>>)
    .filter((i) => i.type === 'function_call_output')
    .map((i) => ({ call_id: String(i.call_id), output: JSON.parse(String(i.output)) as Record<string, unknown> }));
}

const lastResult = (emitted: Emitted[]) => emitted.filter((e) => e.type === 'result').at(-1)!.payload;

test('tools offered as one namespace with parallel_tool_calls false (wrong: flat tools, additional_tools, or parallel)', async () => {
  const host = fakeTools(okRead);
  const { calls, fetchImpl } = scriptedFetch([() => textRound('hi')]);
  const { driver } = open({ fetchImpl, host });
  await driver.start();
  assert.equal((await driver.prompt('Hi')).stopReason, 'end_turn');
  const body = bodyOf(calls[0]!);
  assert.equal(body.parallel_tool_calls, false);
  const tools = body.tools as Array<Record<string, unknown>>;
  assert.equal(tools.length, 1);
  assert.equal(tools[0]!.type, 'namespace');
  assert.equal(tools[0]!.name, TOOL_NAMESPACE);
  assert.match(TOOL_NAMESPACE, /^[a-zA-Z0-9_-]{1,128}$/);
  const fns = tools[0]!.tools as Array<Record<string, unknown>>;
  assert.equal(fns.length, 1);
  assert.equal(fns[0]!.type, 'function');
  assert.equal(fns[0]!.name, 'file_read');
  assert.equal(fns[0]!.strict, true);
  const params = fns[0]!.parameters as Record<string, unknown>;
  assert.equal(params.type, 'object');
  assert.equal('$schema' in params, false);
  assert.equal((body.input as Array<Record<string, unknown>>).some((i) => i.type === 'additional_tools'), false);
  driver.close();
});

test('no callTool -> the body carries no tools (wrong: offer tools nobody can run)', async () => {
  const { calls, fetchImpl } = scriptedFetch([() => textRound('hi')]);
  const { driver } = open({ fetchImpl, host: { tools: [READ_TOOL] } });
  await driver.start();
  assert.equal((await driver.prompt('Hi')).stopReason, 'end_turn');
  assert.equal('tools' in bodyOf(calls[0]!), false);
  driver.close();
});

test('namespace/name split, call_id round-trips, function_call kept in the resent history (wrong: joined name, item id, previous_response_id)', async () => {
  const host = fakeTools(okRead);
  const { calls, fetchImpl } = scriptedFetch([
    () => toolRound([{ call_id: 'call_abc', namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{"path":"a.txt"}' }], USAGE_A, 'Looking.'),
    () => textRound('done'),
  ]);
  const { driver, emitted, session } = open({ fetchImpl, host });
  await driver.start();
  assert.equal((await driver.prompt('Read a.txt')).stopReason, 'end_turn');
  assert.deepEqual(host.seen, [{ callId: 'call_abc', tool: 'file_read', version: 1, schemaHash: 'hash-file-read-1', input: { path: 'a.txt' } }]);
  assert.equal(calls.length, 2);
  const second = bodyOf(calls[1]!);
  assert.equal('previous_response_id' in second, false);
  const input = second.input as Array<Record<string, unknown>>;
  assert.equal(input[0]!.role, 'developer');
  assert.equal(input[1]!.role, 'user');
  const fcIndex = input.findIndex((i) => i.type === 'function_call');
  const outIndex = input.findIndex((i) => i.type === 'function_call_output');
  assert.ok(fcIndex > 1 && outIndex === fcIndex + 1, JSON.stringify(input));
  assert.deepEqual(input[fcIndex], { type: 'function_call', call_id: 'call_abc', namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{"path":"a.txt"}' });
  assert.equal(input[outIndex]!.call_id, 'call_abc');
  assert.deepEqual(JSON.parse(String(input[outIndex]!.output)), { ok: true, output: { content: 'hello' } });
  // Each round takes a fresh access token.
  assert.equal(session.getAccessTokenCalls, 2);
  assert.equal(new Headers(calls[1]!.init.headers).get('authorization'), `Bearer ${TOKEN}-2`);
  // The UI sees the call and its result.
  assert.ok(emitted.some((e) => JSON.stringify(e).includes('"tool_use"') && JSON.stringify(e).includes('call_abc')));
  assert.ok(emitted.some((e) => JSON.stringify(e).includes('"tool_result"') && JSON.stringify(e).includes('call_abc')));
  driver.close();
});

test('unreadable arguments -> callTool 0x and an error output to the model (wrong: call with {} or throw)', async () => {
  const host = fakeTools(okRead);
  const { calls, fetchImpl } = scriptedFetch([
    () => toolRound([{ call_id: 'call_bad', namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{"path": "a.t' }]),
    () => textRound('sorry'),
  ]);
  const { driver } = open({ fetchImpl, host });
  await driver.start();
  assert.equal((await driver.prompt('Read')).stopReason, 'end_turn');
  assert.equal(host.seen.length, 0);
  const [out] = outputsOf(calls[1]!);
  assert.equal(out!.call_id, 'call_bad');
  assert.equal(out!.output.ok, false);
  assert.equal((out!.output.error as { code: string }).code, 'invalid_arguments');
  driver.close();
});

test('schema violation and unknown tool -> callTool 0x, error outputs (wrong: let the host sort it out / drop the call)', async () => {
  const host = fakeTools(okRead);
  const { calls, fetchImpl } = scriptedFetch([
    () => toolRound([
      { call_id: 'call_extra', namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{"path":"a","mode":"x"}' },
      { call_id: 'call_type', namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{"path":3}' },
      { call_id: 'call_missing', namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{}' },
      { call_id: 'call_unknown', namespace: TOOL_NAMESPACE, name: 'rm_rf', arguments: '{}' },
      { call_id: 'call_ns', namespace: 'other', name: 'file_read', arguments: '{"path":"a"}' },
    ]),
    () => textRound('ok'),
  ]);
  const { driver } = open({ fetchImpl, host });
  await driver.start();
  assert.equal((await driver.prompt('Go')).stopReason, 'end_turn');
  assert.equal(host.seen.length, 0);
  const outs = outputsOf(calls[1]!);
  assert.deepEqual(outs.map((o) => o.call_id), ['call_extra', 'call_type', 'call_missing', 'call_unknown', 'call_ns']);
  assert.deepEqual(outs.map((o) => (o.output.error as { code: string }).code), ['invalid_input', 'invalid_input', 'invalid_input', 'unknown_tool', 'unknown_tool']);
  driver.close();
});

test('denied and unattended_denied go back to the model as outputs (wrong: end the turn or swallow the refusal)', async () => {
  const host = fakeTools((req) => ({
    ok: false, callId: req.callId, state: 'denied',
    error: { code: req.callId === 'c1' ? 'denied' : 'unattended_denied', message: 'refused' },
  }));
  const { calls, fetchImpl } = scriptedFetch([
    () => toolRound([
      { call_id: 'c1', namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{"path":"a"}' },
      { call_id: 'c2', namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{"path":"b"}' },
    ]),
    () => textRound('I was not allowed.'),
  ]);
  const { driver } = open({ fetchImpl, host });
  await driver.start();
  assert.equal((await driver.prompt('Go')).stopReason, 'end_turn');
  assert.deepEqual(host.seen.map((s) => s.callId), ['c1', 'c2']);
  const outs = outputsOf(calls[1]!);
  assert.deepEqual(outs.map((o) => [o.call_id, o.output.ok, (o.output.error as { code: string }).code]), [
    ['c1', false, 'denied'], ['c2', false, 'unattended_denied'],
  ]);
  driver.close();
});

test('tool calls run one at a time (wrong: run them in parallel)', async () => {
  let active = 0;
  let maxActive = 0;
  const host = fakeTools(async (req) => {
    active += 1; maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 5));
    active -= 1;
    return okRead(req);
  });
  const { fetchImpl } = scriptedFetch([
    () => toolRound([
      { call_id: 'p1', namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{"path":"a"}' },
      { call_id: 'p2', namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{"path":"b"}' },
    ]),
    () => textRound('ok'),
  ]);
  const { driver } = open({ fetchImpl, host });
  await driver.start();
  assert.equal((await driver.prompt('Go')).stopReason, 'end_turn');
  assert.equal(maxActive, 1);
  driver.close();
});

test('cancel between rounds stops the loop: no further request (wrong: finish the loop anyway)', async () => {
  let cancel: () => Promise<void> = async () => {};
  const host = fakeTools(async (req) => { await cancel(); return okRead(req); });
  const { calls, fetchImpl } = scriptedFetch([
    () => toolRound([{ call_id: 'c1', namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{"path":"a"}' }]),
    () => textRound('never'),
  ]);
  const { driver, emitted } = open({ fetchImpl, host });
  cancel = () => driver.cancel();
  await driver.start();
  assert.equal((await driver.prompt('Go')).stopReason, 'cancelled');
  assert.equal(calls.length, 1);
  assert.equal(lastResult(emitted).subtype, 'cancelled');
  driver.close();
});

test('a pool hold recorded during the turn stops the next tool round: no further request, usage-limit outcome (wrong: each round posts again)', async () => {
  // PR A round 6: a parallel Codex turn meets a 429 while this turn runs its tool.
  let held = false;
  const tools = fakeTools(async (req) => { held = true; return okRead(req); });
  const { calls, fetchImpl } = scriptedFetch([
    () => toolRound([{ call_id: 'c1', namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{"path":"a"}' }]),
    () => textRound('never'),
  ]);
  let asked = 0;
  const { driver, emitted } = open({ fetchImpl, host: { ...tools, usageLimitHeld: () => { asked += 1; return held; } } });
  await driver.start();
  assert.equal((await driver.prompt('Go')).stopReason, 'error');
  assert.equal(calls.length, 1, 'nothing posted after the hold');
  assert.equal(asked, 2, 'asked before each request');
  const result = lastResult(emitted);
  assert.equal(result.api_error_status, 429, 'the usage-limit outcome');
  assert.match(String(result.error), /usage limit/);
  driver.close();
});

test(`round limit ${MAX_TOOL_ROUNDS} -> structured error, no request beyond it (wrong: loop forever)`, async () => {
  const host = fakeTools(okRead);
  let n = 0;
  const { calls, fetchImpl } = scriptedFetch([
    () => { n += 1; return toolRound([{ call_id: `loop_${n}`, namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{"path":"a"}' }]); },
  ]);
  const { driver, emitted } = open({ fetchImpl, host });
  await driver.start();
  assert.equal((await driver.prompt('Go')).stopReason, 'error');
  assert.equal(calls.length, MAX_TOOL_ROUNDS);
  // The last round's calls are not run: no request would carry their results.
  assert.equal(host.seen.length, MAX_TOOL_ROUNDS - 1);
  const result = lastResult(emitted);
  assert.equal(result.is_error, true);
  assert.match(String(result.error), /^tool_round_limit:/);
  driver.close();
});

test('last allowed request forbids tools -> the turn ends with an answer (wrong: error after all rounds)', async () => {
  const host = fakeTools(okRead);
  let n = 0;
  const scripted = scriptedFetch([
    () => {
      n += 1;
      const sent = bodyOf(scripted.calls[scripted.calls.length - 1]!);
      if (sent.tool_choice === 'none') return textRound('summary so far');
      return toolRound([{ call_id: `loop_${n}`, namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{"path":"a"}' }]);
    },
  ]);
  const { driver, emitted } = open({ fetchImpl: scripted.fetchImpl, host });
  await driver.start();
  assert.equal((await driver.prompt('Go')).stopReason, 'end_turn');
  assert.equal(scripted.calls.length, MAX_TOOL_ROUNDS);
  // Only the last request forbids tools; the tool list itself stays (same cached prefix).
  const bodies = scripted.calls.map(bodyOf);
  assert.deepEqual(bodies.map((b) => b.tool_choice ?? null), [...Array(MAX_TOOL_ROUNDS - 1).fill(null), 'none']);
  assert.ok(Array.isArray(bodies[MAX_TOOL_ROUNDS - 1]!.tools));
  assert.equal(host.seen.length, MAX_TOOL_ROUNDS - 1);
  assert.notEqual(lastResult(emitted).is_error, true);
  driver.close();
});

test('usage is summed over the rounds (wrong: report only the last round)', async () => {
  const host = fakeTools(okRead);
  const { fetchImpl } = scriptedFetch([
    () => toolRound([{ call_id: 'c1', namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{"path":"a"}' }], USAGE_A),
    () => textRound('done', USAGE_B),
  ]);
  const { driver, emitted } = open({ fetchImpl, host });
  await driver.start();
  await driver.prompt('Go');
  const usage = JSON.stringify(lastResult(emitted));
  // 10+20 input, 3+5 output, 2+4 cached.
  assert.match(usage, /"input_tokens":30/);
  assert.match(usage, /"output_tokens":8/);
  assert.match(usage, /"cache_read_input_tokens":6/);
  driver.close();
});

test('one round without usage -> the sum is unknown (null), never a partial count (wrong: add what is there)', async () => {
  const host = fakeTools(okRead);
  const { fetchImpl } = scriptedFetch([
    () => toolRound([{ call_id: 'c1', namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{"path":"a"}' }], null),
    () => textRound('done', USAGE_B),
  ]);
  const { driver, emitted } = open({ fetchImpl, host });
  await driver.start();
  await driver.prompt('Go');
  const usage = JSON.stringify(lastResult(emitted));
  assert.match(usage, /"input_tokens":null/);
  assert.match(usage, /"output_tokens":null/);
  driver.close();
});

test('autonomy signal: host.unattended false runs without consent; true or absent needs it (wrong: ignore the signal / trust a missing one)', async () => {
  for (const [unattended, expected] of [[false, 'end_turn'], [true, 'error'], [undefined, 'error']] as const) {
    const { calls, fetchImpl } = scriptedFetch([() => textRound('hi')]);
    const { driver, emitted } = open({
      fetchImpl, productionAutonomy: true, backgroundConsent: false,
      host: unattended === undefined ? {} : { unattended },
    });
    await driver.start();
    assert.equal((await driver.prompt('Hi')).stopReason, expected, `unattended=${String(unattended)}`);
    if (expected === 'error') {
      assert.equal(calls.length, 0);
      assert.match(String(lastResult(emitted).error), /background_consent_required/);
    }
    driver.close();
  }
});
