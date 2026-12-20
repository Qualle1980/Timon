/** The all-day watch of the event loop: a real freeze is measured, a computer that slept is not one. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { stallBetween, startStallWatch } from './stall-watch.js';

test('only the time the second thread saw as well is a stall', () => {
  assert.equal(stallBetween(1_000, 1), 0, 'an ordinary beat');
  assert.equal(stallBetween(55_000, 54), 54_000, 'frozen for 54 seconds, counted all along');
  assert.ok(stallBetween(8 * 3_600_000, 1) <= 1_000, 'asleep for the night: both stood still');
  assert.equal(stallBetween(8 * 3_600_000 + 20_000, 20), 20_000, 'a freeze of 20 seconds around a sleep stays one');
});

test('a blocked loop is reported once, a running one never, and a stopped watch says so', { timeout: 30_000 }, async () => {
  const stalls: number[] = [];
  const watch = startStallWatch({ onStall: (ms) => stalls.push(ms), beatMs: 50, noteMs: 400 });
  // The timers of the watch do not keep the process alive on their own.
  for (let i = 0; i < 200 && watch.since() === null; i += 1) await wait(50);
  assert.ok(watch.since() !== null, 'the second thread counts');
  await wait(300);
  const until = performance.now() + 1_500;
  while (performance.now() < until) { /* the freeze */ }
  await wait(300);
  watch.stop();
  assert.equal(watch.since(), null);
  const long = stalls.filter((ms) => ms > 900);
  assert.equal(long.length, 1, JSON.stringify(stalls));
  assert.ok(long[0]! < 5_000);
});
