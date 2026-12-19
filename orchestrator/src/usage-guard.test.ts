/**
 * The opt-in ceilings: tool calls per turn and tokens per mission. Off at 0, warned at 80 %, stopped at the limit.
 *
 * `npm test -- src/usage-guard.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearUsage, noteSteps, noteTokens, usageWarning, type UsageTrip } from './usage-guard.js';
import { describeInterruption, isInterruptionReason, isRequeueableInterruption } from './interruption.js';

const call = (n = 1) => ({ message: { content: Array.from({ length: n }, () => ({ type: 'tool_use', id: 'x', name: 'Bash', input: {} })) } });
const text = { message: { content: [{ type: 'text', text: 'hi' }] } };

test('steps: 0 is off, whatever the count', () => {
  for (let i = 0; i < 50; i++) assert.equal(noteSteps('m-off', 'assistant', call(), 0), null);
  clearUsage('m-off');
});

test('steps: warned at 80 %, stopped at the limit, once each', () => {
  const m = 'm-steps';
  const trips: (UsageTrip | null)[] = [];
  for (let i = 0; i < 10; i++) trips.push(noteSteps(m, 'assistant', call(), 10));
  assert.equal(trips.findIndex((t) => t !== null), 7, 'warned on the 8th call');
  assert.equal(trips[7]?.verdict, 'warn');
  assert.equal(trips[8], null, 'one warning only');
  assert.equal(trips[9]?.verdict, 'stop');
  assert.equal(trips[9]?.kind, 'steps');
  assert.match(usageWarning(trips[7]!), /8 of the 10 tool calls/);
  clearUsage(m);
});

test('steps: text turns do not count, a result starts the count again', () => {
  const m = 'm-steps-reset';
  for (let i = 0; i < 20; i++) assert.equal(noteSteps(m, 'assistant', text, 5), null);
  for (let i = 0; i < 3; i++) noteSteps(m, 'assistant', call(), 5);
  noteSteps(m, 'result', {}, 5);
  for (let i = 0; i < 3; i++) assert.equal(noteSteps(m, 'assistant', call(), 5), null, 'a new turn');
  clearUsage(m);
});

test('steps: several calls in one event and a limit of 1 stop at once', () => {
  assert.equal(noteSteps('m-many', 'assistant', call(6), 5)?.verdict, 'stop');
  assert.equal(noteSteps('m-one', 'assistant', call(), 1)?.verdict, 'stop');
  clearUsage('m-many'); clearUsage('m-one');
});

test('tokens: per-turn usage is added turn after turn, warned at 80 % then stopped', () => {
  const m = 'm-tok';
  assert.equal(noteTokens(m, { input_tokens: 300, output_tokens: 100 }, 1000), null);
  assert.equal(noteTokens(m, { input_tokens: 250, output_tokens: 100 }, 1000), null);
  const warn = noteTokens(m, { input_tokens: 50, output_tokens: 50 }, 1000);
  assert.equal(warn?.verdict, 'warn');
  assert.equal(warn?.used, 850);
  assert.equal(noteTokens(m, { input_tokens: 40, output_tokens: 0 }, 1000), null, 'one warning only');
  assert.equal(noteTokens(m, { input_tokens: 110, output_tokens: 0 }, 1000)?.verdict, 'stop');
  clearUsage(m);
});

test('tokens: 0 is off, an unknown figure counts as nothing, and the new causes read well', () => {
  assert.equal(noteTokens('m-zero', { input_tokens: 9e9, output_tokens: 9e9 }, 0), null);
  assert.equal(noteTokens('m-null', { input_tokens: null, output_tokens: undefined }, 10), null);
  clearUsage('m-zero'); clearUsage('m-null');
  for (const reason of ['step_limit', 'token_budget'] as const) {
    assert.ok(isInterruptionReason(reason));
    assert.equal(isRequeueableInterruption(reason), false);
  }
  assert.match(describeInterruption('step_limit'), /TIMON_MAX_STEPS_PER_TURN/);
  assert.match(describeInterruption('token_budget'), /TIMON_MISSION_TOKEN_BUDGET/);
});
