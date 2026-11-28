/**
 * P14 S0: offline replay of sanitized fixtures through the real ChatGPT-plan
 * dialect (fake fetch, no provider call), and the sanitizer that turns a
 * mission's events into a fixture of sizes only. Each test names the wrong
 * variant it catches.
 */
import '../test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureFromEvents, replayFixture, type ReplayFixture } from './replay.js';

const FIXTURE: ReplayFixture = {
  version: 1,
  instructionsBytes: 4000,
  toolsBytes: 3000,
  toolCount: 5,
  turns: [
    { inputBytes: 200, rounds: [
      { calls: [{ argsBytes: 30, outputBytes: 20_000 }], usage: { inputTokens: 1800, cachedInputTokens: 0, outputTokens: 20, reasoningTokens: 0 } },
      { textBytes: 400, usage: { inputTokens: 6800, cachedInputTokens: 1792, outputTokens: 90, reasoningTokens: 0 } },
    ] },
    { inputBytes: 120, rounds: [{ textBytes: 300 }] },
  ],
};

test('replay sends what the fixture describes and measures each request (wrong: estimate without the dialect)', async () => {
  const r = await replayFixture(FIXTURE);
  assert.equal(r.wireEqual, true, 'shadow and off send the same bytes');
  assert.equal(r.rows.length, 3);
  assert.deepEqual(r.rows.map((m) => [m.turn, m.round]), [[1, 0], [1, 1], [2, 0]]);
  const near = (a: number, b: number, tol: number) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);
  near(r.rows[0]!.instructionsBytes, 4000, 2);
  near(r.rows[0]!.toolsBytes, 3000, 8);
  assert.equal(r.rows[0]!.toolCount, 5);
  near(r.rows[0]!.inputBytes, 200, 2);
  assert.ok(r.rows[1]!.turnItemsBytes >= 20_000);
  assert.equal(r.rows[2]!.historyItems, 4);
  assert.deepEqual(r.rows[1]!.usage, FIXTURE.turns[0]!.rounds[1]!.usage);
  assert.deepEqual(r.rows[2]!.usage, { inputTokens: null, cachedInputTokens: null, outputTokens: null, reasoningTokens: null });
});

test('summary keeps the max of one request apart from the sum of a turn (wrong: one figure)', async () => {
  const r = await replayFixture(FIXTURE);
  const t1 = r.summary.turns[0]!;
  assert.equal(t1.requests, 2);
  assert.equal(t1.sumRequestBytes, r.rows[0]!.requestBytes + r.rows[1]!.requestBytes);
  assert.equal(t1.maxRequestBytes, Math.max(r.rows[0]!.requestBytes, r.rows[1]!.requestBytes));
  assert.equal(r.summary.maxRequestBytes, Math.max(...r.rows.map((m) => m.requestBytes)));
  assert.equal(r.summary.totalRequestBytes, r.rows.reduce((n, m) => n + m.requestBytes, 0));
  assert.equal(r.summary.prefixHashes, 1);
  // Append-only history: every request after the first repeats all of the previous one.
  assert.ok(r.summary.sharedPrefixShare > 0.5 && r.summary.sharedPrefixShare <= 1, String(r.summary.sharedPrefixShare));
  assert.deepEqual(r.summary.usage, { requestsReported: 2, requestsMissing: 1, maxInputTokens: 6800, sumInputTokens: 8600, sumCachedInputTokens: 1792 });
});

test('sanitizer keeps sizes and structure, never content (wrong: copy texts, names or outputs)', () => {
  const SECRET = 'private: door code 4711';
  const events = [
    { type: 'system', payload: { type: 'system', subtype: 'init', session_id: 's' } },
    { type: 'user', payload: { type: 'user', message: { role: 'user', content: SECRET } } },
    { type: 'assistant', payload: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Looking.' }] } } },
    { type: 'assistant', payload: { type: 'assistant', message: { id: 'c1', role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'file_read', input: { path: 'secret/notes.md' } }] } } },
    { type: 'user', payload: { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: SECRET.repeat(10), is_error: false }] } } },
    { type: 'assistant', payload: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } } },
    { type: 'result', payload: { type: 'result', subtype: 'success', usage: { inputTokens: 50, outputTokens: 5, cacheReadInputTokens: 0, reasoningTokens: 0 } } },
    { type: 'user', payload: { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'again' }] } } },
    { type: 'assistant', payload: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } } },
    { type: 'result', payload: { type: 'result', subtype: 'success' } },
  ];
  const f = fixtureFromEvents(events, { instructionsBytes: 1000, toolsBytes: 500, toolCount: 2 });
  const json = JSON.stringify(f);
  for (const needle of ['door', 'file_read', 'notes', 'Looking', 'Done', 'again', 'c1']) assert.equal(json.includes(needle), false, needle);
  assert.equal(f.turns.length, 2);
  const b = (s: string) => Buffer.byteLength(JSON.stringify({ role: 'user', content: s }));
  assert.equal(f.turns[0]!.inputBytes, b(SECRET));
  assert.deepEqual(f.turns[0]!.rounds.map((r) => [r.textBytes ?? 0, (r.calls ?? []).length]), [[Buffer.byteLength('Looking.'), 1], [Buffer.byteLength('Done.'), 0]]);
  assert.equal(f.turns[0]!.rounds[0]!.calls![0]!.outputBytes, Buffer.byteLength(SECRET.repeat(10)));
  assert.equal(f.turns[0]!.rounds[0]!.calls![0]!.argsBytes, Buffer.byteLength(JSON.stringify({ path: 'secret/notes.md' })));
  assert.equal(f.turns[1]!.inputBytes, b('again'));
});

test('a fixture that does not fit is refused (wrong: replay garbage)', async () => {
  await assert.rejects(replayFixture({ ...FIXTURE, version: 2 as 1 }), /fixture/);
  await assert.rejects(replayFixture({ ...FIXTURE, turns: [{ inputBytes: 10, rounds: [{ calls: [{ argsBytes: 10, outputBytes: 10 }] }] }] }), /fixture/);
  await assert.rejects(replayFixture({ ...FIXTURE, instructionsBytes: -1 }), /fixture/);
});

const EARLY_TEXT: ReplayFixture = { ...FIXTURE, turns: [
  { inputBytes: 100, rounds: [{ textBytes: 10 }, { textBytes: 20 }] },
  { inputBytes: 100, rounds: [{ textBytes: 30 }] },
] };

test('a text-only round followed by another round in the same turn is refused (wrong: the next turn eats the leftover round)', async () => {
  await assert.rejects(replayFixture(EARLY_TEXT), /fixture/);
});

test('replay checks each turn used its own rounds and the fixture is used up (wrong: misattributed rounds still report wireEqual)', async () => {
  // The next turn eats the leftover round of turn 1: caught at that turn.
  await assert.rejects(replayFixture(EARLY_TEXT, { trustShape: true }), /turn 2 used a round of turn 1/);
  // The last turn ends early: only the end check sees the leftover round.
  const tail: ReplayFixture = { ...FIXTURE, turns: [{ inputBytes: 100, rounds: [{ textBytes: 10 }, { textBytes: 20 }] }] };
  await assert.rejects(replayFixture(tail, { trustShape: true }), /1 fixture round\(s\) left unused/);
});
