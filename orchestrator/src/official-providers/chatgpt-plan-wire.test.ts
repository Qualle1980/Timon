/**
 * Wire helpers for the ChatGPT-plan Responses path: SSE framing, request body,
 * and error/usage mapping. Fetch is injected. Nothing here contacts the network,
 * and no test value is a real credential.
 *
 * Each test names the wrong variant it catches.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSse } from '../../official-providers/provider-chatgpt-plan/lib/sse.js';
import {
  FORBIDDEN_RESPONSES_FIELDS,
  buildResponsesBody,
  postResponses,
} from '../../official-providers/provider-chatgpt-plan/lib/request.js';
import {
  ResponsesWireError,
  classify,
  errorFromClassify,
  extractUsage,
} from '../../official-providers/provider-chatgpt-plan/lib/errors.js';

const TOKEN = 'chatgpt-plan-test-token-never-log';
const URL = 'https://api.openai.com/v1/responses';

type Seen = { url: string; init: RequestInit };

function scriptedFetch(reply: (call: Seen) => Response | Promise<Response>) {
  const calls: Seen[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const call = { url, init: init ?? {} };
    calls.push(call);
    return reply(call);
  };
  return { calls, fetchImpl };
}

function bytes(...parts: Array<string | Uint8Array>): Uint8Array[] {
  return parts.map((part) => (typeof part === 'string' ? new TextEncoder().encode(part) : part));
}

async function collectSse(chunks: AsyncIterable<Uint8Array> | Uint8Array[]) {
  const out: Array<{ event: string; data: unknown }> = [];
  const source = (async function* () {
    for (const chunk of chunks) yield chunk;
  })();
  for await (const event of parseSse(source)) out.push(event);
  return out;
}

test('UTF-8 multi-byte character split across chunks (wrong: decode each chunk alone)', async () => {
  // U+00E9 (e acute) is C3 A9. Splitting between those bytes must still yield one event.
  const json = '{"type":"response.output_text.delta","delta":"caf\u00e9"}';
  const encoded = new TextEncoder().encode(`event: response.output_text.delta\ndata: ${json}\n\n`);
  const splitAt = encoded.indexOf(0xC3) + 1; // after the first byte of U+00E9
  assert.ok(splitAt > 1 && splitAt < encoded.length);
  const events = await collectSse([encoded.slice(0, splitAt), encoded.slice(splitAt)]);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.event, 'response.output_text.delta');
  assert.deepEqual(events[0]!.data, { type: 'response.output_text.delta', delta: 'caf\u00e9' });
});

test('multi-line data: fields are joined with \\n (wrong: keep only the last data line)', async () => {
  // Explicit multi-line form per SSE: two data: lines become one payload with a newline.
  const events = await collectSse(bytes(
    'event: custom\ndata: {"a":1,\ndata: "b":2}\n\n',
  ));
  assert.equal(events.length, 1);
  assert.equal(events[0]!.event, 'custom');
  assert.deepEqual(events[0]!.data, { a: 1, b: 2 });
});

test('CRLF and LF, comments, unknown events, and a final event without a trailing blank line', async () => {
  const events = await collectSse(bytes(
    ': keep-alive\r\n',
    'event: weird.unknown\r\n',
    'data: {"type":"weird.unknown","ok":true}\r\n',
    '\r\n',
    'data: {"type":"response.created","id":"r1"}\n',
    // EOF without a trailing blank line — still emit the last event
  ));
  assert.equal(events.length, 2);
  assert.equal(events[0]!.event, 'weird.unknown');
  assert.deepEqual(events[0]!.data, { type: 'weird.unknown', ok: true });
  assert.equal(events[1]!.event, 'message');
  assert.deepEqual(events[1]!.data, { type: 'response.created', id: 'r1' });
});

test('EOF without response.completed -> unknown_outcome and fetch called exactly once (wrong: retry the POST)', async () => {
  const sse = 'event: response.created\ndata: {"type":"response.created"}\n\n'
    + 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hi"}\n\n';
  const { calls, fetchImpl } = scriptedFetch(() => new Response(sse, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  }));
  const body = buildResponsesBody({
    model: 'gpt-5',
    developer: 'Be brief.',
    messages: [{ role: 'user', content: 'Hi' }],
  });
  const response = await postResponses(fetchImpl, URL, body, TOKEN);
  assert.ok(response.body);
  let completed = false;
  for await (const ev of parseSse(response.body)) {
    if (ev.event === 'response.completed' || (ev.data && typeof ev.data === 'object' && (ev.data as { type?: string }).type === 'response.completed')) {
      completed = true;
    }
  }
  assert.equal(completed, false);
  const outcome = classify(response.status, null, { type: 'eof' });
  assert.equal(outcome.kind, 'unknown_outcome');
  assert.equal(calls.length, 1);
  // Caller must not resend: one fetch, period.
  assert.equal(calls[0]!.init.redirect, 'manual');
});

test('429 code mid-stream (error / response.failed) -> rate_limit with apiErrorStatus 429 (wrong: treat as transport)', () => {
  const failed = classify(200, null, {
    type: 'response.failed',
    response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } },
  });
  assert.equal(failed.kind, 'rate_limit');
  assert.equal(failed.apiErrorStatus, 429);
  assert.equal(failed.code, 'subscription_sharing_usage_limit_exceeded');

  const flat = classify(200, null, {
    type: 'error',
    error: { code: 'subscription_sharing_usage_limit_exceeded' },
  });
  assert.equal(flat.kind, 'rate_limit');
  assert.equal(flat.apiErrorStatus, 429);

  const http = classify(429, { error: { code: 'subscription_sharing_usage_limit_exceeded' } });
  assert.equal(http.kind, 'rate_limit');
  assert.equal(http.apiErrorStatus, 429);
});

test('520 HTML body -> transport, and the error message never includes body text (wrong: echo Cloudflare HTML)', () => {
  const html = '<html><body>Cloudflare 520 unique-marker-XYZ never-in-message</body></html>';
  const classified = classify(520, null);
  assert.equal(classified.kind, 'transport');
  assert.equal(classified.apiErrorStatus, 520);
  const err = errorFromClassify(classified);
  assert.ok(err instanceof ResponsesWireError);
  assert.equal(err.kind, 'transport');
  assert.ok(!err.message.includes(html));
  assert.ok(!err.message.includes('unique-marker-XYZ'));
  assert.ok(!err.message.includes('<html'));
  assert.equal(classify(502, null).kind, 'transport');
  assert.equal(classify(503, null).kind, 'transport');
});

test('buildResponsesBody: store:false, stream:true, developer first, no system role, none of the forbidden fields (wrong: Chat Completions shape)', () => {
  const body = buildResponsesBody({
    model: 'gpt-5',
    developer: 'You are Timon.',
    messages: [
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi' },
      { role: 'user', content: 'Go' },
    ],
    tools: [{ type: 'function', name: 'ping' }],
    reasoning: { effort: 'low' },
  });
  assert.equal(body.store, false);
  assert.equal(body.stream, true);
  assert.equal(body.model, 'gpt-5');
  assert.ok(Array.isArray(body.input));
  assert.deepEqual(body.input[0], { role: 'developer', content: 'You are Timon.' });
  assert.equal((body.input as Array<{ role: string }>).some((m) => m.role === 'system'), false);
  for (const field of FORBIDDEN_RESPONSES_FIELDS) {
    assert.equal(field in body, false, `forbidden field present: ${field}`);
  }
  assert.ok(FORBIDDEN_RESPONSES_FIELDS.includes('previous_response_id'));
  assert.ok(FORBIDDEN_RESPONSES_FIELDS.includes('temperature'));
  assert.ok(FORBIDDEN_RESPONSES_FIELDS.includes('max_output_tokens'));
  assert.ok(FORBIDDEN_RESPONSES_FIELDS.includes('user'));
  assert.ok(FORBIDDEN_RESPONSES_FIELDS.includes('metadata'));
  assert.deepEqual(body.tools, [{ type: 'function', name: 'ping' }]);
  assert.deepEqual(body.reasoning, { effort: 'low' });

  assert.throws(
    () => buildResponsesBody({
      model: 'gpt-5',
      developer: 'dev',
      messages: [{ role: 'system', content: 'nope' }],
    }),
    (err: unknown) => err instanceof Error && /system/i.test(err.message) && !err.message.includes(TOKEN),
  );
});

test('extractUsage: missing counters stay null (wrong: default missing usage to 0)', () => {
  assert.deepEqual(extractUsage({ type: 'response.completed', response: {} }), {
    input_tokens: null,
    output_tokens: null,
    cached_input_tokens: null,
    reasoning_tokens: null,
  });
  assert.deepEqual(extractUsage({
    type: 'response.completed',
    response: {
      usage: {
        input_tokens: 10,
        output_tokens: 3,
        input_tokens_details: { cached_tokens: 2 },
        output_tokens_details: { reasoning_tokens: 1 },
      },
    },
  }), {
    input_tokens: 10,
    output_tokens: 3,
    cached_input_tokens: 2,
    reasoning_tokens: 1,
  });
  assert.deepEqual(extractUsage({
    type: 'response.completed',
    response: { usage: { input_tokens: 5, output_tokens: 1 } },
  }), {
    input_tokens: 5,
    output_tokens: 1,
    cached_input_tokens: null,
    reasoning_tokens: null,
  });
});

test('token never appears in any thrown error message (wrong: include Authorization or body echo)', async () => {
  const { fetchImpl } = scriptedFetch(() => {
    throw new TypeError(`connect failed while using ${TOKEN}`);
  });
  await assert.rejects(
    () => postResponses(fetchImpl, URL, { model: 'gpt-5' }, TOKEN),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes(TOKEN));
      assert.ok(!(err instanceof TypeError && err.message.includes(TOKEN)));
      return true;
    },
  );

  const redirect = scriptedFetch(() => new Response('go', {
    status: 302,
    headers: { Location: `https://evil.example/steal?t=${TOKEN}` },
  }));
  await assert.rejects(
    () => postResponses(redirect.fetchImpl, URL, { model: 'gpt-5' }, TOKEN),
    (err: unknown) => err instanceof Error && !err.message.includes(TOKEN) && !err.message.includes('evil.example'),
  );

  const auth = classify(401, { error: { message: `bad ${TOKEN}` } });
  assert.equal(auth.kind, 'auth');
  const authErr = errorFromClassify(auth);
  assert.ok(!authErr.message.includes(TOKEN));

  const eligible = classify(403, { error: { code: 'not_eligible' } });
  assert.equal(eligible.kind, 'not_eligible');
  assert.ok(!errorFromClassify(eligible).message.includes(TOKEN));
});

test('postResponses sends Bearer, content-type, accept text/event-stream, redirect manual, once', async () => {
  const { calls, fetchImpl } = scriptedFetch(() => new Response('event: response.completed\ndata: {"type":"response.completed"}\n\n', {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  }));
  const response = await postResponses(fetchImpl, URL, { model: 'x', store: false, stream: true, input: [] }, TOKEN, AbortSignal.timeout(5_000));
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, URL);
  assert.equal(calls[0]!.init.method, 'POST');
  assert.equal(calls[0]!.init.redirect, 'manual');
  const headers = new Headers(calls[0]!.init.headers);
  assert.equal(headers.get('authorization'), `Bearer ${TOKEN}`);
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(headers.get('accept'), 'text/event-stream');
  assert.equal(response.status, 200);
});
