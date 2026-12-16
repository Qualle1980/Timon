import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEventLoopStallLog, STALL_MAX_LINES } from './event-loop-stall.js';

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

test('a synchronous step that clears its own mark is still named (Wrong: a stall without a name)', async () => {
  const lines: string[] = [];
  const stall = startEventLoopStallLog({
    thresholdMs: 40,
    intervalMs: 10,
    log: (line) => { lines.push(line); },
  });
  await new Promise((r) => setTimeout(r, 30));
  stall.mark('agent-trash:purge');
  const busyUntil = Date.now() + 120;
  while (Date.now() < busyUntil) { /* hold the loop */ }
  stall.mark(null);
  await new Promise((r) => setTimeout(r, 40));
  stall.stop();
  assert.ok(lines.some((l) => l.includes('step=agent-trash:purge')), lines.join('\n'));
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

test('the log stops after the listen window and caps its lines', async () => {
  const lines: string[] = [];
  const stall = startEventLoopStallLog({
    thresholdMs: 20,
    intervalMs: 15,
    listenWindowMs: 80,
    maxLines: 3,
    log: (line) => { lines.push(line); },
  });
  stall.listening();
  stall.mark('reconcile:orphaned-tasks');
  for (let i = 0; i < 6; i++) {
    const busyUntil = Date.now() + 40;
    while (Date.now() < busyUntil) { /* stall */ }
    await new Promise((r) => setTimeout(r, 25));
  }
  stall.stop();
  const stalls = lines.filter((l) => l.includes('event-loop stall ms='));
  assert.ok(stalls.length <= 3, `expected at most 3 stall lines, got ${stalls.length}: ${lines.join('\n')}`);
  assert.ok(lines.some((l) => l.includes('capped')) || stalls.length <= STALL_MAX_LINES);
});
