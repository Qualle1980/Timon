/**
 * P22 S0 — deterministic jitter on every retry wait (VISION-024).
 *
 * Without it, every task that died in the same minute is replayed in the same
 * minute, and every task a quota stopped leaves on the same second once it
 * reopens: a herd that hits the provider again all at once.
 *
 * The jitter is a hash of a seed (task or mission id + attempt), never
 * `Math.random()`: the five places that recompute a task's requeue backoff must
 * all see the same number, or planning and the due check drift apart.
 *
 * `npx tsx --test src/retry-jitter.test.ts`
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { jitteredMs, jitterUnit, setRetryJitterGate } from './retry-jitter.js';
import {
  QUOTA_REOPEN_JITTER_MS, QUOTA_REOPEN_MARGIN_MS, REQUEUE_BACKOFF_BASE_MS, REQUEUE_BACKOFF_MAX_MS,
  quotaReopenAt, requeueBackoffMs,
} from './interruption.js';
import { turnRetryDelayMs } from './turn-retry.js';

const ids = Array.from({ length: 50 }, () => randomUUID());

// The jitter is off by default (TIMON_RETRY_JITTER): these cases switch it on.
setRetryJitterGate(() => true);

test('off (the default): a seed changes nothing, every wait is the old exact number', () => {
  setRetryJitterGate(() => false);
  try {
    const id = ids[0];
    assert.deepEqual([1, 2, 3, 50].map((n) => requeueBackoffMs(n, id)), [1, 2, 3, 50].map((n) => requeueBackoffMs(n)));
    assert.equal(turnRetryDelayMs(1, 30_000, 45_000, id), 45_000);
    assert.equal(turnRetryDelayMs(2, 30_000, null, id), 60_000);
    assert.equal(quotaReopenAt(1_000_000, id), 1_000_000 + QUOTA_REOPEN_MARGIN_MS);
    setRetryJitterGate(() => { throw new Error('no database yet'); });
    assert.equal(requeueBackoffMs(1, id), REQUEUE_BACKOFF_BASE_MS, 'a gate that throws is off');
  } finally {
    setRetryJitterGate(() => true);
  }
});

test('the jitter unit is a pure function of its seed, inside [0, 1)', () => {
  // Catches `Math.random()`: the same seed must give the same unit, every time.
  for (const id of ids) {
    const u = jitterUnit(id);
    assert.equal(jitterUnit(id), u);
    assert.ok(u >= 0 && u < 1, `${u} out of [0, 1)`);
  }
  // Catches a constant (or a hash that ignores its input).
  assert.ok(new Set(ids.map(jitterUnit)).size > 40);
});

test('jitteredMs only ever stretches the nominal wait, by at most the spread', () => {
  // Catches a symmetric ±spread: a requeue may never leave before its nominal
  // backoff (the first retry waits at least the base delay, requeue-backoff.test).
  for (const id of ids) {
    const ms = jitteredMs(60_000, id);
    assert.ok(ms >= 60_000 && ms <= 72_000, `${ms} out of [60 s, 72 s]`);
    assert.equal(Number.isInteger(ms), true);
  }
  assert.equal(jitteredMs(0, 'x'), 0);
  assert.equal(jitteredMs(60_000, 'x', 0), 60_000);
});

test('(1) two tasks on the same attempt wait different times', () => {
  // Red before S0: every task waited exactly 2 min, then 4, then 8.
  for (const attempt of [1, 2, 3]) {
    const waits = new Set(ids.map((id) => requeueBackoffMs(attempt, id)));
    assert.ok(waits.size > 40, `attempt ${attempt}: only ${waits.size} distinct waits for 50 tasks`);
  }
});

test('(2) the same task on the same attempt always gets the same wait', () => {
  // Catches a random draw per call: planning (db.ts) and the due check
  // (dispatcher.ts) recompute the backoff and must agree.
  for (const id of ids) {
    for (const attempt of [1, 2, 3, 4]) assert.equal(requeueBackoffMs(attempt, id), requeueBackoffMs(attempt, id));
  }
  // The attempt is part of the seed: attempt 2 is not attempt 1 doubled.
  const ratios = new Set(ids.map((id) => requeueBackoffMs(2, id) / requeueBackoffMs(1, id)));
  assert.ok(ratios.size > 1);
});

test('without a seed, the requeue backoff and the turn replay are the old exact numbers', () => {
  assert.deepEqual([1, 2, 3, 50].map((n) => requeueBackoffMs(n)),
    [REQUEUE_BACKOFF_BASE_MS, 2 * REQUEUE_BACKOFF_BASE_MS, 4 * REQUEUE_BACKOFF_BASE_MS, REQUEUE_BACKOFF_MAX_MS]);
  assert.deepEqual([1, 2, 3].map((n) => turnRetryDelayMs(n, 30_000)), [30_000, 60_000, 120_000]);
});

test('(3) a turn replay never undercuts the wait the provider announced', () => {
  for (const id of ids) {
    const dominated = turnRetryDelayMs(1, 30_000, 90_000, id);
    assert.ok(dominated >= 90_000 && dominated <= 108_000, `${dominated}`);
    const own = turnRetryDelayMs(2, 30_000, null, id);
    assert.ok(own >= 60_000 && own <= 72_000, `${own}`);
    // A provider wait shorter than ours does not shorten ours either.
    assert.equal(turnRetryDelayMs(2, 30_000, 1_000, id), own);
  }
  assert.ok(new Set(ids.map((id) => turnRetryDelayMs(1, 30_000, null, id))).size > 40,
    'two missions replaying the same attempt do not wait the same time');
  // Codex p22s0codex1 #6: missions handed the same 90 s by the provider used to
  // replay on the same second. The spread applies after the max().
  assert.ok(new Set(ids.map((id) => turnRetryDelayMs(1, 30_000, 90_000, id))).size > 40,
    'a provider-dominated wait is still the same second for every mission');
});

test('(4) a requeue backoff never exceeds the 15 min ceiling and never undercuts its nominal', () => {
  for (const id of ids) {
    for (const attempt of [1, 2, 3, 4, 5, 50, 1e9]) {
      const ms = requeueBackoffMs(attempt, id);
      assert.ok(ms <= REQUEUE_BACKOFF_MAX_MS, `attempt ${attempt}: ${ms} over the ceiling`);
      assert.ok(ms >= requeueBackoffMs(attempt), `attempt ${attempt}: ${ms} under the nominal`);
    }
  }
});

test('(5) a quota reopening never sends a task before reset + margin, and spreads them over 3 min', () => {
  const reset = Date.UTC(2026, 10, 1, 3, 50);
  const leaves = ids.map((id) => quotaReopenAt(reset, id));
  for (const at of leaves) {
    assert.ok(at >= reset + QUOTA_REOPEN_MARGIN_MS, 'left before the reopening plus its margin');
    assert.ok(at <= reset + QUOTA_REOPEN_MARGIN_MS + QUOTA_REOPEN_JITTER_MS, 'spread beyond 3 min');
  }
  assert.equal(QUOTA_REOPEN_JITTER_MS, 3 * 60_000);
  // Red before S0: every task left at reset + 2 min exactly.
  assert.ok(new Set(leaves).size > 40, 'the herd still leaves on the same second');
  assert.equal(quotaReopenAt(reset, ids[0]!), quotaReopenAt(reset, ids[0]!));
});
