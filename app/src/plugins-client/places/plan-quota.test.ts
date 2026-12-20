import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePlanQuota } from './plan-quota';

const ok = (windows: unknown) => ({ backend: 'claude', supported: true, connected: true, windows, extra: null });

test('the 5-hour window and the week come out in whole percent', () => {
  assert.deepEqual(
    parsePlanQuota(200, ok({ five_hour: { utilization: 41.6, resets_at: 'x' }, seven_day: { utilization: 0, resets_at: 'x' } })),
    { kind: 'quota', backend: 'claude', fiveHours: 42, week: 0 },
  );
});

test('a window the provider does not report stays unknown, never 0', () => {
  assert.deepEqual(
    parsePlanQuota(200, ok({ five_hour: null })),
    { kind: 'quota', backend: 'claude', fiveHours: null, week: null },
  );
  assert.deepEqual(parsePlanQuota(200, ok(undefined)), { kind: 'quota', backend: 'claude', fiveHours: null, week: null });
});

test('no quota at all is told apart from an answer that says nothing', () => {
  assert.deepEqual(parsePlanQuota(200, { backend: 'own-key', supported: false, reason: 'x' }), { kind: 'none' });
  assert.equal(parsePlanQuota(200, { backend: 'claude', supported: true, connected: false }), null);
  assert.equal(parsePlanQuota(503, { error: 'down' }), null);
  assert.equal(parsePlanQuota(200, null), null);
});
