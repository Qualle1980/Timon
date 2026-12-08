/**
 * P03.1: a turn that ended with is_error (and was not retried) carries
 * outcome `failed` on every event that says how the turn ended.
 *
 * `npm test -- src/turn-failed-outcome.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-turn-failed-'));

const {
  turnResultOutcome,
} = await import('./turn-outcome.js');
const { isQuotaAnswer, rateLimitFromEvent } = await import('./rate-limit.js');
const { AcpEventMapper } = await import('./backends/acp/events.js');
test('ACP stopReason error is a failed result', () => {
  const [result] = new AcpEventMapper().finishTurn({ stopReason: 'error' });
  const p = result!.payload as { is_error?: boolean; subtype?: string; stop_reason?: string };
  assert.equal(p.is_error, true, 'mapper must mark stopReason error as is_error');
  assert.equal(p.subtype, 'error');
  assert.equal(p.stop_reason, 'error');
  assert.equal(turnResultOutcome(p), 'failed');
});

test('exit 0 with is_error is a failed turn outcome', () => {
  assert.equal(turnResultOutcome({
    type: 'result', subtype: 'success', is_error: true, result: 'provider rejected the turn',
  }), 'failed');
});

test('quota text returned as an ordinary answer is not success', () => {
  const quota = 'Claude usage limit reached, try again later';
  const free = { input_tokens: 0, output_tokens: 0 };
  assert.equal(isQuotaAnswer({ result: quota, usage: free, total_cost_usd: 0 }), true);
  assert.equal(turnResultOutcome({ type: 'result', is_error: false, result: quota, usage: free }), 'failed');
  assert.equal(rateLimitFromEvent('result', { is_error: false, result: quota, usage: free })?.kind, 'rate_limit', 'same family as a structured 429');
  assert.equal(rateLimitFromEvent('result', { is_error: false, result: quota, usage: { input_tokens: 9, output_tokens: 4 } }), null);
  // A long text without consumption is a local command's report (`/context`), not a provider notice.
  assert.equal(isQuotaAnswer({ result: `${quota} ${'x'.repeat(400)}`, usage: free }), false, 'a long report is not a notice');
  assert.equal(isQuotaAnswer({ result: quota, usage: { output_tokens: 0 } }), true, 'the input may be left out');
  assert.equal(rateLimitFromEvent('result', { is_error: false, errors: [quota], usage: free })?.kind, 'rate_limit');
  assert.equal(isQuotaAnswer({ result: quota, usage: { input_tokens: 5, output_tokens: 0 } }), false);
  assert.equal(isQuotaAnswer({ result: quota, usage: { ...free, reasoning_tokens: 400 } }), false, 'a model that reasoned answered');
  // A model that writes about quotas has consumed tokens, and has answered.
  for (const result of ['The quota page now shows 429 errors.', 'Fixed the rate limit test, try again later was the bug.', 'Payment required screen done.']) {
    assert.equal(turnResultOutcome({ type: 'result', is_error: false, result, usage: { input_tokens: 900, output_tokens: 40 } }), 'completed', result);
    assert.equal(turnResultOutcome({ type: 'result', is_error: false, result }), 'completed', `no usage: ${result}`);
  }
  assert.equal(turnResultOutcome({
    type: 'result', subtype: 'success', is_error: false, result: 'The release plan is ready.',
  }), 'completed');
});

test('a retried turn is not a final failure', () => {
  assert.equal(turnResultOutcome(
    { type: 'result', is_error: true, error: 'ECONNRESET', timon_retry: { attempt: 1, max: 3, delay_ms: 1000 } },
    { replaying: true },
  ), null);
  assert.equal(turnResultOutcome(
    { type: 'result', is_error: true, error: 'ECONNRESET' },
    { echo: true },
  ), null);
});

test('a steered turn stays cancelled', () => {
  assert.equal(turnResultOutcome(
    { type: 'result', subtype: 'cancelled', is_error: false, timon_steered: true },
    { steered: true },
  ), 'cancelled');
});

