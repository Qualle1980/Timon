/**
 * P22 S0 (E2) — one line per failure class, with the consequence it must have.
 *
 * No new logic: `classifyTurnFailure` (transient/fatal) and `rateLimitFromEvent`
 * (rate_limit/exhausted) already decide. What this table pins down is the
 * CONTRACT, so a change of one regex cannot silently move a class: a 429 that
 * became "transient" would be replayed into the quota wall three times.
 *
 * `npx tsx --test src/turn-retry-classes.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyTurnFailure, turnRetryDelayMs, type TurnFailureInput } from './turn-retry.js';
import { rateLimitFromEvent } from './rate-limit.js';
import { isRequeueableInterruption, triggersBackendFallback } from './interruption.js';

const base: TurnFailureInput = {
  error: '', providerRetries: 0, rateLimited: false, authFailed: false, interrupted: false,
};

type Row = {
  cls: string;
  /** What must follow: replay (Timon replays), fallback (switch backend, no replay), card (person signs in), fatal. */
  then: 'replay' | 'fallback' | 'card' | 'fatal';
  cases: Partial<TurnFailureInput>[];
};

const TABLE: Row[] = [
  { cls: 'transient', then: 'replay', cases: [
    { apiErrorStatus: 503 }, { apiErrorStatus: 500 }, { apiErrorStatus: 408 },
    { error: 'read ECONNRESET' }, { error: 'stream disconnected before completion' },
  ] },
  { cls: 'rate_limit', then: 'fallback', cases: [
    { apiErrorStatus: 429 }, { rateLimited: true, error: 'stream disconnected' },
  ] },
  { cls: 'exhausted', then: 'fallback', cases: [{ apiErrorStatus: 402 }, { error: 'HTTP 402 payment required' }] },
  { cls: 'auth', then: 'card', cases: [
    { apiErrorStatus: 401 }, { apiErrorStatus: 403 }, { authFailed: true, error: 'ECONNRESET' },
    { error: 'Not logged in. Please log in.' },
  ] },
  { cls: 'request', then: 'fatal', cases: [
    { apiErrorStatus: 400 }, { apiErrorStatus: 413 }, { apiErrorStatus: 422 },
    { error: 'prompt is too long: 250000 tokens' }, { error: 'maximum context length exceeded' },
  ] },
  { cls: 'interrupted', then: 'fatal', cases: [
    // Our own stop wins over any transport word: a replay would undo the stop.
    { interrupted: true, apiErrorStatus: 503 }, { interrupted: true, error: 'ECONNRESET', providerRetries: 4 },
  ] },
  { cls: 'unknown', then: 'fatal', cases: [{ error: 'turn failed' }, { error: '' }] },
];

for (const row of TABLE) {
  test(`class ${row.cls} -> ${row.then}`, () => {
    for (const c of row.cases) {
      const verdict = classifyTurnFailure({ ...base, ...c });
      assert.equal(verdict, row.then === 'replay' ? 'transient' : 'fatal', `${row.cls}: ${JSON.stringify(c)}`);
    }
    if (row.then === 'replay') {
      // A replay waits the jittered base: never less than the base, at most +20 %.
      const ms = turnRetryDelayMs(1, 30_000, null, 'mission-x');
      assert.ok(ms >= 30_000 && ms <= 36_000, `${ms}`);
    }
  });
}

test('rate_limit and exhausted belong to the fallback, as two families (exhausted = long cooldown)', () => {
  assert.equal(rateLimitFromEvent('result', { is_error: true, api_error_status: 429 })?.kind, 'rate_limit');
  assert.equal(rateLimitFromEvent('result', { is_error: true, api_error_status: 402 })?.kind, 'exhausted');
  for (const reason of ['rate_limit', 'exhausted'] as const) {
    assert.equal(triggersBackendFallback(reason), true, reason);
    // Not a system death: no blind requeue, the task waits for the fallback or the reopening.
    assert.equal(isRequeueableInterruption(reason), false, `${reason}: replayed blindly into the wall`);
  }
});

test('unknown stays fatal unless the provider itself had been retrying', () => {
  assert.equal(classifyTurnFailure({ ...base, error: 'turn failed' }), 'fatal');
  assert.equal(classifyTurnFailure({ ...base, error: 'turn failed', providerRetries: 3 }), 'transient');
});
