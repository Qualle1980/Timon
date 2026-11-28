/**
 * P14 S2: `SessionDriver.rebase` and the request budget in the ChatGPT-plan dialect. Fetch, the
 * OAuth session and the host tools are fakes. Each test names the wrong variant it catches.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createProviderContext } from '../../../packages/sdk/src/testing/index.js';
import type {
  HostToolCallRequest, HostToolDescriptor, HostToolResult, NormalizedEvent, ProviderOAuthSession, RemoteSessionHost, SessionSeed,
} from '../../../packages/sdk/src/provider.js';
import { createChatgptPlanDialect, TOOL_NAMESPACE } from '../../official-providers/provider-chatgpt-plan/lib/dialect.js';
import { CHATGPT_PLAN_MODELS } from '../../official-providers/provider-chatgpt-plan/lib/profile.js';

type Seen = { url: string; init: RequestInit };
const USAGE = { input_tokens: 100, output_tokens: 7, input_tokens_details: { cached_tokens: 64 } };

function sse(events: Array<Record<string, unknown>>): Response {
  return new Response(events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
    status: 200, headers: { 'Content-Type': 'text/event-stream' },
  });
}
const completed = { type: 'response.completed', response: { usage: USAGE } };
function toolRound(callId: string): Response {
  const item = { type: 'function_call', id: 'fc_0', status: 'completed', call_id: callId, namespace: TOOL_NAMESPACE, name: 'file_read', arguments: '{"path":"a.txt"}' };
  return sse([
    { type: 'response.created' },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
    { type: 'response.output_item.done', output_index: 0, item },
    completed,
  ]);
}
const textRound = (text: string) => sse([{ type: 'response.created' }, { type: 'response.output_text.delta', delta: text }, completed]);

function scriptedFetch(replies: Array<() => Response | Promise<Response>>) {
  const calls: Seen[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} });
    return replies[Math.min(calls.length - 1, replies.length - 1)]!();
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
function readTools(content = 'small') {
  return {
    tools: [READ_TOOL] as readonly HostToolDescriptor[],
    async callTool(req: HostToolCallRequest): Promise<HostToolResult> {
      return { ok: true, callId: req.callId, state: 'succeeded', output: { content } };
    },
  };
}

function open(fetchImpl: typeof fetch, host: Partial<RemoteSessionHost> = {}) {
  const session = fakeSession();
  const dialect = createChatgptPlanDialect(createProviderContext({ oauthSession: session }).provider.runtime, {
    fetch: fetchImpl, session, backgroundConsent: false, isBackgroundTurn: () => false,
  });
  const events: NormalizedEvent[] = [];
  const driver = dialect.openSession({
    spawn: {
      agentName: 'tester', systemPrompt: 'Be brief.', message: '', resumeSession: null,
      cfg: { model: CHATGPT_PLAN_MODELS[0]! }, missionId: 'mission-rebase',
    },
    host: {
      emit: (ev) => { events.push(ev); }, requestPermission: async () => ({ allow: false }), end: () => {},
      saveResume: () => { throw new Error('no resume state'); },
      ...readTools(),
      ...host,
    },
    env: {},
    profileId: 'chatgpt-plan',
  });
  return { driver, events };
}

type Body = { input: Array<Record<string, unknown>>; tools: unknown; model: string };
const body = (c: Seen): Body => JSON.parse(String(c.init.body)) as Body;
const prefixHash = (b: Body) => createHash('sha256').update(JSON.stringify([b.model, b.input[0], b.tools])).digest('hex');
const SEED: SessionSeed = { items: [{ role: 'user', content: 'Timon context: goal G, step 2 open.' }], throughEventId: 41 };

test('rebase while idle: the next request carries the seed, then the new message; prefix byte-identical (wrong: history kept, prefix rebuilt)', async () => {
  const { calls, fetchImpl } = scriptedFetch([() => toolRound('call_1'), () => textRound('one'), () => textRound('two')]);
  const { driver } = open(fetchImpl);
  assert.equal(typeof driver.rebase, 'function');
  await driver.start();
  assert.equal((await driver.prompt('first')).stopReason, 'end_turn');
  assert.equal(await driver.rebase!(SEED), true);
  assert.equal((await driver.prompt('second')).stopReason, 'end_turn');
  const last = body(calls[2]!);
  assert.deepEqual(last.input.slice(1), [{ role: 'user', content: SEED.items[0]!.content }, { role: 'user', content: 'second' }]);
  assert.equal(prefixHash(last), prefixHash(body(calls[0]!)));
  driver.close();
});

test('rebase keeps function_call / output pairs by call_id and refuses an orphan (wrong: half a pair on the wire)', async () => {
  const { calls, fetchImpl } = scriptedFetch([() => textRound('ok')]);
  const { driver } = open(fetchImpl);
  await driver.start();
  const call = { type: 'function_call' as const, call_id: 'c1', name: 'file_read', namespace: TOOL_NAMESPACE, arguments: '{}' };
  const out = { type: 'function_call_output' as const, call_id: 'c1', output: '{"ok":true}' };
  assert.equal(await driver.rebase!({ items: [call], throughEventId: 1 }), false, 'call without output');
  assert.equal(await driver.rebase!({ items: [out], throughEventId: 1 }), false, 'output without call');
  assert.equal(await driver.rebase!({ items: [out, call], throughEventId: 1 }), false, 'output before its call');
  assert.equal(await driver.rebase!({ items: [call, out, call, out], throughEventId: 1 }), false, 'call id twice');
  assert.equal(await driver.rebase!({ items: [{ role: 'system' as 'user', content: 'x' }], throughEventId: 1 }), false, 'system role');
  assert.equal(await driver.rebase!({ items: [call, out], throughEventId: 1 }), true);
  await driver.prompt('go');
  assert.deepEqual(body(calls[0]!).input.slice(1), [call, out, { role: 'user', content: 'go' }]);
  driver.close();
});

test('rebase is refused before start, during a turn and after close; the history stays (wrong: rebase mid-turn)', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const { calls, fetchImpl } = scriptedFetch([async () => { await gate; return textRound('one'); }, () => textRound('two')]);
  const { driver } = open(fetchImpl);
  assert.equal(await driver.rebase!(SEED), false, 'before start');
  await driver.start();
  const turn = driver.prompt('first');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await driver.rebase!(SEED), false, 'during a turn');
  release();
  await turn;
  await driver.prompt('second');
  assert.deepEqual(body(calls[1]!).input.slice(1).map((i) => i.content), ['first', 'one', 'second']);
  driver.close();
  assert.equal(await driver.rebase!(SEED), false, 'after close');
});

test('an oversized request is never sent: the turn ends context_over_budget and leaves no trace (wrong: silent cut, or sent)', async () => {
  const { calls, fetchImpl } = scriptedFetch([() => textRound('ok')]);
  const { driver, events } = open(fetchImpl, { contextBudget: { maxRequestBytes: 2_000, maxRoundOutputBytes: 1_000_000 } });
  await driver.start();
  assert.equal((await driver.prompt('x'.repeat(3_000))).stopReason, 'error');
  assert.equal(calls.length, 0);
  const err = events.find((e) => e.type === 'result');
  assert.match(JSON.stringify(err), /context_over_budget/);
  assert.equal((await driver.prompt('small')).stopReason, 'end_turn');
  assert.deepEqual(body(calls[0]!).input.slice(1), [{ role: 'user', content: 'small' }]);
  driver.close();
});

test('a long chat keeps answering once its carried history passes the budget (wrong: every later turn fails over budget)', async () => {
  const long = 'z'.repeat(1_500);
  const { calls, fetchImpl } = scriptedFetch([() => textRound(long)]);
  const { driver } = open(fetchImpl, { contextBudget: { maxRequestBytes: 3_000, maxRoundOutputBytes: 1_000_000 } });
  await driver.start();
  for (let i = 0; i < 6; i += 1) {
    assert.equal((await driver.prompt(`turn ${i}`)).stopReason, 'end_turn', `turn ${i}`);
  }
  assert.equal(calls.length, 6);
  assert.ok(Buffer.byteLength(String(calls[5]!.init.body)) > 3_000, 'the history alone is past the budget');
  driver.close();
});

test('a round whose new tool output passes the cap ends the turn before the next request (wrong: the next round sends it)', async () => {
  const { calls, fetchImpl } = scriptedFetch([() => toolRound('call_1'), () => textRound('never')]);
  const { driver, events } = open(fetchImpl, {
    ...readTools('y'.repeat(5_000)),
    contextBudget: { maxRequestBytes: 1_000_000, maxRoundOutputBytes: 4_000 },
  });
  await driver.start();
  assert.equal((await driver.prompt('read it')).stopReason, 'error');
  assert.equal(calls.length, 1);
  assert.match(JSON.stringify(events.filter((e) => e.type === 'result')), /context_over_budget/);
  driver.close();
});

test('without contextBudget a large request goes out as before (wrong: a default budget in off)', async () => {
  const { calls, fetchImpl } = scriptedFetch([() => textRound('ok')]);
  const { driver } = open(fetchImpl);
  await driver.start();
  assert.equal((await driver.prompt('x'.repeat(500_000))).stopReason, 'end_turn');
  assert.equal(calls.length, 1);
  driver.close();
});
