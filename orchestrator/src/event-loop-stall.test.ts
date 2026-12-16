import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEventLoopStallLog } from './event-loop-stall.js';

test('a stall longer than the threshold is logged with the marked step', async () => {
  const lines: string[] = [];
  const stall = startEventLoopStallLog({
    thresholdMs: 30,
    intervalMs: 20,
    log: (line) => { lines.push(line); },
  });
  stall.mark('recovery');
  const busyUntil = Date.now() + 80;
  while (Date.now() < busyUntil) { /* hold the loop so the interval fires late */ }
  await new Promise((r) => setTimeout(r, 50));
  stall.stop();
  assert.ok(lines.some((l) => /event-loop stall ms=\d+ step=recovery/.test(l)), lines.join('\n'));
});

test('a quiet loop stays silent', async () => {
  const lines: string[] = [];
  const stall = startEventLoopStallLog({
    thresholdMs: 200,
    intervalMs: 30,
    log: (line) => { lines.push(line); },
  });
  stall.mark('plugins');
  await new Promise((r) => setTimeout(r, 100));
  stall.stop();
  assert.deepEqual(lines, []);
});
