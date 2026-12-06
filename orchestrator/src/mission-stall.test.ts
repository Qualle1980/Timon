/**
 * The stalled-worker rule (plan after app test 8, phase 4.2), with a fake clock:
 * a worker silent mid-turn for the limit is marked from its last sign of life,
 * and the mark goes away with the next one. Never the General, never a wake-up.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STALL_NOTICE_DEFAULT_MS, stalledSince, type StallFacts } from './mission-stall.js';

const MIN = 60_000;
const T0 = 1_800_000_000_000;
const worker = (over: Partial<StallFacts> = {}): StallFacts => ({
  worker: true, general: false, wake: false, turnActive: true, lastActivityAt: T0, waitsOnPermission: () => false, ...over,
});

test('the default limit is 10 minutes', () => {
  assert.equal(STALL_NOTICE_DEFAULT_MS, 10 * MIN);
});

test('silent 9 min is not stalled; 10 min is, from its last sign of life (wrong: marked too early)', () => {
  assert.equal(stalledSince(worker(), T0 + 9 * MIN, 10 * MIN), null);
  assert.equal(stalledSince(worker(), T0 + 10 * MIN - 1, 10 * MIN), null);
  assert.equal(stalledSince(worker(), T0 + 10 * MIN, 10 * MIN), T0);
  assert.equal(stalledSince(worker(), T0 + 40 * MIN, 10 * MIN), T0);
});

test('new activity clears the mark at once (wrong: still yellow after it moved)', () => {
  const now = T0 + 15 * MIN;
  assert.equal(stalledSince(worker(), now, 10 * MIN), T0);
  assert.equal(stalledSince(worker({ lastActivityAt: now - 1000 }), now, 10 * MIN), null);
});

test('never the General, an inbox wake-up, a non-worker, a turn that ended, or a permission wait (wrong: false alarm)', () => {
  const now = T0 + 30 * MIN;
  assert.equal(stalledSince(worker({ general: true }), now, 10 * MIN), null);
  assert.equal(stalledSince(worker({ wake: true }), now, 10 * MIN), null);
  assert.equal(stalledSince(worker({ worker: false }), now, 10 * MIN), null);
  assert.equal(stalledSince(worker({ turnActive: false }), now, 10 * MIN), null);
  assert.equal(stalledSince(worker({ waitsOnPermission: () => true }), now, 10 * MIN), null);
});

test('the permission table is read only for a mission past the limit, and a limit of 0 turns the rule off', () => {
  let reads = 0;
  const counted = worker({ waitsOnPermission: () => { reads++; return false; } });
  stalledSince(counted, T0 + MIN, 10 * MIN);
  assert.equal(reads, 0);
  stalledSince(counted, T0 + 11 * MIN, 10 * MIN);
  assert.equal(reads, 1);
  assert.equal(stalledSince(worker(), T0 + 60 * MIN, 0), null);
});
