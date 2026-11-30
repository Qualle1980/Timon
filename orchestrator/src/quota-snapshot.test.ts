/**
 * P22 S3 — quota readings for run limits (parse unknown, freshness, spent delta).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseGrokUsage } from '../official-providers/provider-grok/lib/usage.js';
import { QUOTA_MAX_AGE_MS } from './general/worker-rules.js';
import {
  isFresh,
  readingState,
  spentSince,
  type AccountQuotaReading,
} from './quota-snapshot.js';

const NOW = Date.parse('2026-09-04T12:00:00Z');
const PERIOD_A = '2026-09-08T00:00:00.000Z';
const PERIOD_B = '2026-09-15T00:00:00.000Z';

function reading(over: Partial<AccountQuotaReading> = {}): AccountQuotaReading {
  return {
    provider: 'grok',
    account: 'acct-1',
    usedPercent: 40,
    periodEnd: PERIOD_A,
    observedAt: NOW,
    ...over,
  };
}

test('Grok without creditUsagePercent -> unknown (not 0 %)', () => {
  // Catches: missing percent reported as 0, which would look like an empty pool.
  const parsed = parseGrokUsage({
    config: {
      currentPeriod: {
        type: 'USAGE_PERIOD_TYPE_WEEKLY',
        start: '2026-09-01T00:00:00Z',
        end: '2026-09-08T00:00:00Z',
      },
    },
  }, NOW);
  assert.ok(parsed);
  assert.equal(parsed.usedPercent, null);
  assert.equal(parsed.periodEnd, PERIOD_A);

  const state = readingState(
    reading({ usedPercent: parsed.usedPercent, periodEnd: parsed.periodEnd, observedAt: NOW }),
    NOW,
  );
  assert.equal(state.usable, true);
  if (state.usable) assert.equal(state.state, 'unknown');
});

test('reading older than 15 min -> unknown', () => {
  // Catches: stale gauges treated as still open/tight.
  const stale = reading({ usedPercent: 20, observedAt: NOW - QUOTA_MAX_AGE_MS - 1 });
  assert.equal(isFresh(stale, NOW), false);
  const state = readingState(stale, NOW);
  assert.equal(state.usable, true);
  if (state.usable) assert.equal(state.state, 'unknown');
});

test('spentSince: delta within one window', () => {
  // Catches: absolute percent used as the run delta.
  assert.equal(
    spentSince(reading({ usedPercent: 40 }), reading({ usedPercent: 55 })),
    15,
  );
});

test('spentSince: window change during run counts anew and is not negative', () => {
  // Catches: now - start across a reset (e.g. 10 - 90 = -80).
  const start = reading({ usedPercent: 90, periodEnd: PERIOD_A });
  const lastOld = reading({ usedPercent: 95, periodEnd: PERIOD_A, observedAt: NOW + 1_000 });
  const afterReset = reading({ usedPercent: 10, periodEnd: PERIOD_B, observedAt: NOW + 2_000 });

  // Old window delta since start, then new window counted from 0.
  const oldSpent = spentSince(start, lastOld);
  const newSpent = spentSince(
    reading({ usedPercent: 0, periodEnd: PERIOD_B, observedAt: lastOld.observedAt }),
    afterReset,
  );
  assert.equal(oldSpent, 5);
  assert.equal(newSpent, 10);
  assert.equal((oldSpent ?? 0) + (newSpent ?? 0), 15);

  // Direct start→after-reset (no last-old reading): count anew from 0 of the new window only.
  assert.equal(spentSince(start, afterReset), 10);
  assert.ok((spentSince(start, afterReset) ?? -1) >= 0);
});

test('spentSince: unknown start -> null', () => {
  // Catches: missing percent coerced to 0 spent.
  assert.equal(
    spentSince(reading({ usedPercent: null }), reading({ usedPercent: 55 })),
    null,
  );
  assert.equal(
    spentSince(reading({ usedPercent: 40 }), reading({ usedPercent: null })),
    null,
  );
});

test('spentSince: never negative within one window', () => {
  assert.equal(
    spentSince(reading({ usedPercent: 55 }), reading({ usedPercent: 50 })),
    0,
  );
});

test('isFresh: edge at QUOTA_MAX_AGE_MS is still fresh', () => {
  assert.equal(isFresh(reading({ observedAt: NOW - QUOTA_MAX_AGE_MS }), NOW), true);
});

test('spentSince: another provider or account is not comparable -> null (wrong: 80 - 40 charged)', () => {
  assert.equal(spentSince(reading({ usedPercent: 40 }), reading({ usedPercent: 80, account: 'other' })), null);
  assert.equal(spentSince(reading({ usedPercent: 40 }), reading({ usedPercent: 80, provider: 'other' })), null);
});

test('spentSince: unknown window end on either side -> null (wrong: treated as a reset)', () => {
  assert.equal(spentSince(reading({ usedPercent: 40, periodEnd: null }), reading({ usedPercent: 55 })), null);
  assert.equal(spentSince(reading({ usedPercent: 40 }), reading({ usedPercent: 55, periodEnd: null })), null);
});
