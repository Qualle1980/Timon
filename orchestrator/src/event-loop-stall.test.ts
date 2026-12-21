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

const hold = (ms: number): void => {
  const until = Date.now() + ms;
  while (Date.now() < until) { /* hold the loop */ }
};
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('the lines before the end of the window are capped', async () => {
  const lines: string[] = [];
  const stall = startEventLoopStallLog({ thresholdMs: 20, intervalMs: 10, maxLines: 3, log: (line) => { lines.push(line); } });
  for (let i = 0; i < 6; i++) { hold(60); await pause(25); }
  stall.stop();
  assert.equal(lines.filter((l) => l.includes('event-loop stall ms=')).length, 3, lines.join('\n'));
  assert.equal(lines.filter((l) => l.includes('capped')).length, 1);
});

test('after the window long stalls are still logged, capped per hour (Wrong: a hang hours later leaves no trace)', async () => {
  const lines: string[] = [];
  const stall = startEventLoopStallLog({
    thresholdMs: 20, intervalMs: 10, listenWindowMs: 30, longThresholdMs: 1_000, longLinesPerHour: 2,
    log: (line) => { lines.push(line); },
  });
  stall.listening();
  await pause(150);
  lines.length = 0;
  hold(100);
  await pause(30);
  assert.deepEqual(lines, [], 'a short stall is no longer worth a line');
  for (let i = 0; i < 3; i++) { hold(1_100); await pause(30); }
  stall.stop();
  assert.equal(lines.filter((l) => l.includes('event-loop stall ms=')).length, 2, lines.join('\n'));
  assert.ok(lines.some((l) => l.includes('for this hour')));
});
