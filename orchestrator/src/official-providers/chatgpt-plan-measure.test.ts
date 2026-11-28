/**
 * P14 S0: content-free per-request measurement in the ChatGPT-plan dialect.
 * `host.measureRequest` present = shadow (measure only); absent = off. Fetch,
 * the OAuth session and the host tools are fakes. Each test names the wrong
 * variant it catches.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProviderContext } from '../../../packages/sdk/src/testing/index.js';
import type {
  HostToolCallRequest, HostToolDescriptor, HostToolResult, ProviderOAuthSession, RemoteRequestMeasure, RemoteSessionHost,
} from '../../../packages/sdk/src/provider.js';
import { createChatgptPlanDialect, TOOL_NAMESPACE } from '../../official-providers/provider-chatgpt-plan/lib/dialect.js';
import { createRequestMeter } from '../../official-providers/provider-chatgpt-plan/lib/measure.js';
import { CHATGPT_PLAN_MODELS } from '../../official-providers/provider-chatgpt-plan/lib/profile.js';

type Seen = { url: string; init: RequestInit };
const USAGE = { input_tokens: 100, output_tokens: 7, input_tokens_details: { cached_tokens: 64 }, output_tokens_details: { reasoning_tokens: 2 } };
const SECRET_TEXT = 'Ahmads private note: the door code is 4711';
const SECRET_OUTPUT = 'file content that must never reach a measurement';

function sse(events: Array<Record<string, unknown>>): Response {
  return new Response(events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
    status: 200, headers: { 'Content-Type': 'text/event-stream' },
  });
}
const completed = (usage: Record<string, unknown> | null) => ({ type: 'response.completed', response: usage ? { usage } : {} });
function toolRound(callId: string, args: string): Response {
  const item = { type: 'function_call', id: 'fc_0', status: 'completed', call_id: callId, namespace: TOOL_NAMESPACE, name: 'file_read', arguments: args };
  return sse([
    { type: 'response.created' },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
    { type: 'response.output_item.done', output_index: 0, item },
    completed(USAGE),
  ]);
}
const textRound = (text: string, usage: Record<string, unknown> | null = USAGE) =>
  sse([{ type: 'response.created' }, { type: 'response.output_text.delta', delta: text }, completed(usage)]);

function scriptedFetch(replies: Array<() => Response | Promise<Response>>) {
  const calls: Seen[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    const next = replies[Math.min(calls.length - 1, replies.length - 1)]!;
    return next();
  };
  return { calls, fetchImpl };
}

function fakeSession(): ProviderOAuthSession {
  const active = { state: 'active' as const, sub: 'u', expiresAt: Date.now() + 3600_000, scope: 'chatgpt.tokens.use.direct', lastErrorCode: null };
  return {
    async startLogin() { return { authorizeUrl: 'https://auth.openai.com/x', attemptId: 'a', done: Promise.resolve(active) }; },
    async completeCallback() { return active; },
    async getAccessToken() { return { ok: true as const, accessToken: 'tok-fixed', expiresAt: Date.now() + 3600_000 }; },
    async logout() { return { remoteConfirmed: true }; },
    async status() { return active; },
  };
}

const READ_TOOL: HostToolDescriptor = {
  name: 'file_read', version: 1, description: 'Read a file of the mission folder.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
  schemaHash: 'hash-file-read-1',
};
const readTools = {
  tools: [READ_TOOL] as readonly HostToolDescriptor[],
  async callTool(req: HostToolCallRequest): Promise<HostToolResult> {
    return { ok: true, callId: req.callId, state: 'succeeded', output: { content: SECRET_OUTPUT } };
  },
};

function open(fetchImpl: typeof fetch, host: Partial<RemoteSessionHost>) {
  const session = fakeSession();
  const dialect = createChatgptPlanDialect(createProviderContext({ oauthSession: session }).provider.runtime, {
    fetch: fetchImpl, session, backgroundConsent: false, isBackgroundTurn: () => false,
  });
  return dialect.openSession({
    spawn: {
      agentName: 'tester', systemPrompt: 'Be brief.', message: '', resumeSession: null,
      cfg: { model: CHATGPT_PLAN_MODELS[0]! }, missionId: 'mission-measure',
    },
    host: {
      emit: () => {}, requestPermission: async () => ({ allow: false }), end: () => {},
      saveResume: () => { throw new Error('no resume state'); },
      ...host,
    },
    env: {},
    profileId: 'chatgpt-plan',
  });
}

const script = () => [
  () => toolRound('call_1', '{"path":"a.txt"}'),
  () => textRound('done'),
  () => textRound('second answer'),
];

async function conversation(host: Partial<RemoteSessionHost>) {
  const { calls, fetchImpl } = scriptedFetch(script());
  const driver = open(fetchImpl, { ...readTools, ...host });
  await driver.start();
  assert.equal((await driver.prompt(SECRET_TEXT)).stopReason, 'end_turn');
  assert.equal((await driver.prompt('next')).stopReason, 'end_turn');
  driver.close();
  return calls;
}

test('shadow sends the same bytes as off (wrong: measuring touches the body, headers or request count)', async () => {
  const off = await conversation({});
  const measured: RemoteRequestMeasure[] = [];
  const shadow = await conversation({ measureRequest: (m) => { measured.push(m); } });
  assert.equal(shadow.length, off.length);
  for (let i = 0; i < off.length; i += 1) {
    assert.equal(shadow[i]!.url, off[i]!.url);
    assert.equal(shadow[i]!.init.body, off[i]!.init.body, `request ${i} body`);
    assert.deepEqual(shadow[i]!.init.headers, off[i]!.init.headers);
    assert.equal(shadow[i]!.init.method, off[i]!.init.method);
  }
  assert.equal(measured.length, 3);
});

test('one measurement per request with turn, round, components and usage (wrong: per turn, summed, or no round key)', async () => {
  const measured: RemoteRequestMeasure[] = [];
  const calls = await conversation({ measureRequest: (m) => { measured.push(m); } });
  assert.deepEqual(measured.map((m) => [m.turn, m.round, m.outcome]), [[1, 0, 'ok'], [1, 1, 'ok'], [2, 0, 'ok']]);
  const sessionIds = new Set(measured.map((m) => m.sessionId));
  assert.equal(sessionIds.size, 1);
  for (let i = 0; i < calls.length; i += 1) {
    const raw = String(calls[i]!.init.body);
    const body = JSON.parse(raw) as { input: unknown[]; tools: unknown };
    const m = measured[i]!;
    const b = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
    assert.equal(m.requestBytes, Buffer.byteLength(raw), 'request bytes = wire bytes');
    assert.equal(m.instructionsBytes, b(body.input[0]));
    assert.equal(m.toolsBytes, b(body.tools));
    assert.equal(m.toolCount, 1);
    assert.deepEqual(m.usage, { inputTokens: 100, cachedInputTokens: 64, outputTokens: 7, reasoningTokens: 2 });
    assert.match(m.prefixHash, /^[0-9a-f]{16}$/);
  }
  // Turn 1 round 0: no history, the user message, no tool items.
  assert.deepEqual([measured[0]!.historyItems, measured[0]!.turnItems], [0, 0]);
  assert.equal(measured[0]!.inputBytes, Buffer.byteLength(JSON.stringify({ role: 'user', content: SECRET_TEXT })));
  // Turn 1 round 1: the function_call and its output are this turn's items.
  assert.equal(measured[1]!.turnItems, 2);
  assert.ok(measured[1]!.turnItemsBytes > Buffer.byteLength(SECRET_OUTPUT));
  // Turn 2: the whole first turn is history (user, call, output, assistant).
  assert.equal(measured[2]!.historyItems, 4);
  assert.equal(measured[2]!.turnItems, 0);
  // Same developer + tools all along: one prefix hash.
  assert.equal(new Set(measured.map((m) => m.prefixHash)).size, 1);
});

test('shared prefix: null first, then tools + every unchanged leading item (wrong: only the hash, or counting the changed tail)', async () => {
  const measured: RemoteRequestMeasure[] = [];
  const calls = await conversation({ measureRequest: (m) => { measured.push(m); } });
  assert.equal(measured[0]!.sharedPrefixBytes, null);
  assert.equal(measured[0]!.sharedPrefixItems, null);
  const items = (i: number) => (JSON.parse(String(calls[i]!.init.body)) as { input: unknown[] }).input;
  const b = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
  // Request 1 repeats developer + user of request 0, then appends.
  assert.equal(measured[1]!.sharedPrefixItems, 2);
  assert.equal(measured[1]!.sharedPrefixBytes, measured[1]!.toolsBytes + b(items(0)[0]) + b(items(0)[1]));
  // Request 2 repeats all 4 items of request 1 (developer, user, call, output); the assistant text and new user message follow.
  assert.equal(measured[2]!.sharedPrefixItems, items(1).length);
});

test('nothing of the content reaches a measurement (wrong: text, arguments or outputs copied in)', async () => {
  const measured: RemoteRequestMeasure[] = [];
  await conversation({ measureRequest: (m) => { measured.push(m); } });
  const all = JSON.stringify(measured);
  for (const needle of [SECRET_TEXT, SECRET_OUTPUT, 'a.txt', 'Be brief', 'file_read', 'call_1', 'done']) {
    assert.equal(all.includes(needle), false, needle);
  }
  for (const m of measured) {
    for (const [k, v] of Object.entries(m)) {
      if (k === 'usage') continue;
      assert.ok(typeof v === 'number' || v === null || (typeof v === 'string' && /^[0-9a-zA-Z_-]+$/.test(v)), `${k}=${String(v)}`);
    }
  }
});

test('a failed request is measured with usage missing, the turn still fails as before (wrong: skip failures, or sum them)', async () => {
  const measured: RemoteRequestMeasure[] = [];
  const { fetchImpl } = scriptedFetch([() => new Response(JSON.stringify({ error: { code: 'server_error' } }), { status: 500 })]);
  const driver = open(fetchImpl, { measureRequest: (m) => { measured.push(m); } });
  await driver.start();
  assert.equal((await driver.prompt('x')).stopReason, 'error');
  assert.equal(measured.length, 1);
  assert.equal(measured[0]!.outcome, 'error');
  assert.equal(measured[0]!.usage, null);
  driver.close();
});

test('a request whose provider reports no usage is measured with usage null (wrong: zeros)', async () => {
  const measured: RemoteRequestMeasure[] = [];
  const { fetchImpl } = scriptedFetch([() => textRound('hi', null)]);
  const driver = open(fetchImpl, { measureRequest: (m) => { measured.push(m); } });
  await driver.start();
  assert.equal((await driver.prompt('x')).stopReason, 'end_turn');
  assert.deepEqual(measured[0]!.usage, { inputTokens: null, cachedInputTokens: null, outputTokens: null, reasoningTokens: null });
  driver.close();
});

test('a cancelled request is measured as cancelled (wrong: dropped)', async () => {
  const measured: RemoteRequestMeasure[] = [];
  let driverRef: { cancel(): Promise<void> } | null = null;
  const { fetchImpl } = scriptedFetch([async () => { await driverRef!.cancel(); return textRound('late'); }]);
  const driver = open(fetchImpl, { measureRequest: (m) => { measured.push(m); } });
  driverRef = driver;
  await driver.start();
  assert.equal((await driver.prompt('x')).stopReason, 'cancelled');
  assert.deepEqual(measured.map((m) => m.outcome), ['cancelled']);
  driver.close();
});

test('a throwing measureRequest never breaks the turn (wrong: the shadow mode fails a person\'s chat)', async () => {
  const { calls, fetchImpl } = scriptedFetch([() => textRound('hi')]);
  const driver = open(fetchImpl, { measureRequest: () => { throw new Error('store down'); } });
  await driver.start();
  assert.equal((await driver.prompt('x')).stopReason, 'end_turn');
  assert.equal(calls.length, 1);
  driver.close();
});

test('meter: changed tools or model reset the shared prefix to 0 (wrong: compare items only)', () => {
  const meter = createRequestMeter();
  const body = (model: string, tools: unknown) => ({ model, store: false, stream: true, input: [{ role: 'developer', content: 'd' }, { role: 'user', content: 'u' }], tools });
  const a = meter.snapshot(body('m1', [{ n: 1 }]), { turnStart: 0 });
  assert.equal(a.sharedPrefixBytes, null);
  const b = meter.snapshot(body('m1', [{ n: 2 }]), { turnStart: 0 });
  assert.deepEqual([b.sharedPrefixBytes, b.sharedPrefixItems], [0, 0]);
  const c = meter.snapshot(body('m2', [{ n: 2 }]), { turnStart: 0 });
  assert.deepEqual([c.sharedPrefixBytes, c.sharedPrefixItems], [0, 0]);
  const d = meter.snapshot(body('m2', [{ n: 2 }]), { turnStart: 0 });
  assert.equal(d.sharedPrefixItems, 2);
  assert.notEqual(a.prefixHash, b.prefixHash);
});
