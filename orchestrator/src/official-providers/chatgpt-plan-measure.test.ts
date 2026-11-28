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
import { createContextMeasureQueue, type ContextMeasureStore } from '../context/measure-store.js';
import { componentBytes, summarize } from '../context/replay.js';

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

function open(fetchImpl: typeof fetch, host: Partial<RemoteSessionHost>, extra: Record<string, unknown> = {}) {
  const session = fakeSession();
  const dialect = createChatgptPlanDialect(createProviderContext({ oauthSession: session }).provider.runtime, {
    fetch: fetchImpl, session, backgroundConsent: false, isBackgroundTurn: () => false, ...extra,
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
  const model = (i: number) => (JSON.parse(String(calls[i]!.init.body)) as { model: string }).model;
  assert.ok(model(0) === model(1), 'same model: the prefix is not reset');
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

test('meter: shared prefix bytes run into the first changed item up to its first changed byte (wrong: whole items only)', () => {
  const meter = createRequestMeter();
  const tools = [{ n: 1 }];
  const body = (text: string) => ({ model: 'm1', input: [{ role: 'developer', content: 'dev' }, { role: 'user', content: text }], tools });
  meter.snapshot(body('Summarize chapter 1'), { turnStart: 0 });
  const s = meter.snapshot(body('Summarize chapter 2'), { turnStart: 0 });
  const b = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
  const head = b(tools) + b({ role: 'developer', content: 'dev' });
  assert.equal(s.sharedPrefixItems, 1, 'the changed user item is not a shared item');
  assert.equal(s.sharedPrefixBytes, head + Buffer.byteLength('{"role":"user","content":"Summarize chapter '));
  // Multi-byte text: counted in UTF-8 bytes up to the first differing byte.
  const m2 = createRequestMeter();
  m2.snapshot(body('Größe ä'), { turnStart: 0 }); // french-ok: UTF-8 umlauts for shared-prefix byte counting
  const t = m2.snapshot(body('Größe ö'), { turnStart: 0 }); // french-ok: UTF-8 umlauts for shared-prefix byte counting
  // a-umlaut = c3 a4, o-umlaut = c3 b6: the lead byte is shared.
  assert.equal(t.sharedPrefixBytes, head + Buffer.byteLength('{"role":"user","content":"Größe ') + 1); // french-ok: UTF-8 umlauts for shared-prefix byte counting
});

test('meter: a byte-identical request shares 100 % (wrong: component bytes over full POST bytes)', () => {
  const meter = createRequestMeter();
  const body = () => ({ model: 'm1', store: false, input: [{ role: 'developer', content: 'dev' }, { role: 'user', content: 'same prompt ü' }], tools: [{ n: 1 }] }); // french-ok: UTF-8 umlaut for identical-request byte share
  const first = meter.snapshot(body(), { turnStart: 0 });
  const again = meter.snapshot(body(), { turnStart: 0 });
  assert.equal(JSON.stringify(body()), JSON.stringify(body()));
  const total = componentBytes(again as unknown as RemoteRequestMeasure);
  assert.equal(again.sharedPrefixBytes, total);
  assert.ok(again.requestBytes > total, 'the POST adds framing the prefix does not count');
  const row = (m: typeof first) => ({ ...m, sessionId: 's', turn: 1, round: 0, outcome: 'ok', usage: null }) as RemoteRequestMeasure;
  assert.equal(summarize([row(first), row(again)]).sharedPrefixShare, 1);
});

test('meter: request bytes and item sizes stay exact when earlier items come from the cache (wrong: stale or re-serialized history)', () => {
  const meter = createRequestMeter();
  const messages: Array<Record<string, unknown>> = [{ role: 'user', content: 'one' }];
  const body = () => ({
    model: 'm', store: false, input: [{ role: 'developer', content: 'd' }, ...messages.map((m) => ({ ...m }))],
    tools: [{ a: 1 }], parallel_tool_calls: false,
  });
  for (let i = 0; i < 4; i += 1) {
    const bd = body();
    const s = meter.snapshot(bd, { turnStart: messages.length - 1, source: messages });
    assert.equal(s.requestBytes, Buffer.byteLength(JSON.stringify(bd)));
    assert.equal(s.inputBytes, Buffer.byteLength(JSON.stringify(bd.input.at(-1))));
    assert.equal(s.historyBytes, bd.input.slice(1, -1).reduce((n, it) => n + Buffer.byteLength(JSON.stringify(it)), 0));
    messages.push({ role: 'assistant', content: `answer ${i}` }, { role: 'user', content: `q${i} ü` }); // french-ok: UTF-8 umlaut in cached history byte sizes
  }
});

test('a snapshot that throws drops the measurement, the request is still sent (wrong: measuring fails the turn before the POST)', async () => {
  const measured: RemoteRequestMeasure[] = [];
  const { calls, fetchImpl } = scriptedFetch([() => textRound('hi')]);
  const driver = open(fetchImpl, { measureRequest: (m) => { measured.push(m); } }, {
    createRequestMeter: () => ({ snapshot: () => { throw new Error('meter broke'); } }),
  });
  await driver.start();
  assert.equal((await driver.prompt('x')).stopReason, 'end_turn');
  assert.equal(calls.length, 1);
  assert.equal(measured.length, 0);
  driver.close();
});

test('response.incomplete with usage: the measurement keeps that usage (wrong: usage null on an output limit)', async () => {
  const measured: RemoteRequestMeasure[] = [];
  const { fetchImpl } = scriptedFetch([() => sse([
    { type: 'response.created' },
    { type: 'response.output_text.delta', delta: 'part' },
    { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: USAGE } },
  ])]);
  const driver = open(fetchImpl, { measureRequest: (m) => { measured.push(m); } });
  await driver.start();
  await driver.prompt('x');
  assert.equal(measured.length, 1);
  assert.equal(measured[0]!.outcome, 'error');
  assert.deepEqual(measured[0]!.usage, { inputTokens: 100, cachedInputTokens: 64, outputTokens: 7, reasoningTokens: 2 });
  driver.close();
});

test('the store write never runs inside the turn: deferred past the tool dispatch, a slow one only takes its own time (wrong: the write runs inside measureRequest or the turn waits for it)', async () => {
  // Real asynchronous delays (a tool waiting on I/O, a late next response): the
  // queued batch may then run while the turn waits, and a slow one delays the next
  // step by its own duration; it never runs synchronously in measureRequest, never
  // before the tool dispatch, and a locked database throws at once (busy timeout 0)
  // instead of waiting. A throwing store still lets the turn finish.
  const io = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  for (const mode of ['slow', 'throws'] as const) {
    const order: string[] = [];
    let writes = 0;
    const store: ContextMeasureStore = {
      record: () => true,
      recordBatch: (items) => {
        writes += 1;
        order.push('write');
        if (mode === 'throws') throw new Error('database is locked');
        const until = Date.now() + 40;
        while (Date.now() < until) { /* a short synchronous write */ }
        return items.length;
      },
      list: () => [],
    };
    const queue = createContextMeasureQueue(store, { warn: () => {} });
    const steps = script();
    const { fetchImpl } = scriptedFetch(steps.map((step) => async () => { await io(15); return step(); }));
    const driver = open(fetchImpl, {
      tools: readTools.tools,
      callTool: async (req) => { order.push('tool'); await io(25); return readTools.callTool(req); },
      emit: (ev: unknown) => { if ((ev as { type?: string }).type === 'result') order.push('result'); },
      measureRequest: (m) => {
        const before = writes;
        queue.push({ ...m, missionId: 'm1', backend: 'chatgpt-plan', turnKey: null, ts: Date.now() });
        assert.equal(writes, before, 'push never writes synchronously');
      },
    });
    await driver.start();
    assert.equal((await driver.prompt('x')).stopReason, 'end_turn');
    driver.close();
    await new Promise<void>((r) => setImmediate(r));
    assert.ok(writes > 0 && order.indexOf('tool') < order.indexOf('write'), `${mode}: ${order.join(',')}`);
    assert.equal(queue.pending(), 0, `${mode}: every queued row was handed to the store`);
  }
});
