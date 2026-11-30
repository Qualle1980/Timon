/**
 * P22 S0 — every place that recomputes a task's requeue backoff seeds it with
 * the task id, so they all see the same jittered number.
 *
 * Catches the call site somebody forgets: planning (`db.ts`) would schedule the
 * task at its jittered time while the agent requeue (`crash-loop.ts`) or the
 * boot requeue (`wake.ts`) still used the bare number — the herd comes back
 * through the one door left open.
 *
 * `npx tsx --test src/requeue-jitter-sites.test.ts`
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const { dbApi, MAX_SYSTEM_REQUEUES } = await import('./db.js');
const { requeueBackoffMs, describeInterruption } = await import('./interruption.js');
const { agentRequeueDelayMs } = await import('./crash-loop.js');
const { requeueRecentSystemDeaths } = await import('./wake.js');

const { setRetryJitterGate } = await import('./retry-jitter.js');

// Off by default (TIMON_RETRY_JITTER): switched on, so the sites differ from the bare number.
setRetryJitterGate(() => true);

const SRC = dirname(fileURLToPath(import.meta.url));

test('no production call of requeueBackoffMs / quota reopening is left unseeded', () => {
  const bare: string[] = [];
  for (const file of readdirSync(SRC)) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
    const lines = readFileSync(join(SRC, file), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (/export function requeueBackoffMs/.test(line)) return;
      // A call with a single argument: `requeueBackoffMs(x)` with no comma at depth 1.
      for (const m of line.matchAll(/requeueBackoffMs\(/g)) {
        let depth = 1; let comma = false;
        for (let j = m.index! + m[0].length; j < line.length && depth > 0; j++) {
          const ch = line[j];
          if (ch === '(') depth++;
          else if (ch === ')') depth--;
          else if (ch === ',' && depth === 1) comma = true;
        }
        if (!comma) bare.push(`${file}:${i + 1}: ${line.trim()}`);
      }
      // The announced reopening must go through quotaReopenAt, never `+ margin` by hand.
      if (/\+\s*QUOTA_REOPEN_MARGIN_MS/.test(line) && file !== 'interruption.ts') bare.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(bare, []);
});

function killedTask(): string {
  const id = randomUUID();
  dbApi.createTask(id, 'jitter site', 'jitter.worker', { type: 'code' });
  return id;
}

function dieOnce(id: string): void {
  if (dbApi.getTask(id)?.status === 'BLOCKED') dbApi.updateTaskStatus(id, 'PENDING');
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'jitter.worker', 'jitter site');
  dbApi.assignTaskMission(id, missionId);
  dbApi.finishMission(missionId, 'terminated', null);
  dbApi.setTaskInterrupted(id, 'crash', describeInterruption('crash'));
}

test('planning (db.ts) schedules the seeded backoff of the attempt it plans', () => {
  for (const attempt of [1, 2, 3]) {
    const id = killedTask();
    for (let i = 1; i < attempt; i++) dieOnce(id);
    // Earlier requeues left a shorter scheduled_at (backoff grows): the max keeps this one.
    dbApi.updateTaskStatus(id, 'PENDING');
    const before = Date.now();
    dieOnce(id);
    const after = Date.now();
    const task = dbApi.getTask(id)!;
    assert.equal(task.requeue_count, attempt);
    const expected = requeueBackoffMs(attempt, id);
    const planned = task.scheduled_at!;
    assert.ok(planned >= before + expected && planned <= after + expected,
      `attempt ${attempt}: db planned ${planned - before} ms, the seeded backoff is ${expected} ms`);
  }
});

test('the agent requeue (crash-loop.ts) reads the same number as planning', () => {
  for (const deaths of [1, 2, 3]) {
    const id = randomUUID();
    const task = { id, status: 'BLOCKED' as const, interrupted_reason: 'crash', requeue_count: deaths };
    assert.equal(agentRequeueDelayMs(task), requeueBackoffMs(deaths, id), `deaths ${deaths}`);
  }
});

test('the boot requeue (wake.ts) defers by the seeded backoff of the death count', () => {
  const id = killedTask();
  for (let i = 0; i <= MAX_SYSTEM_REQUEUES; i++) dieOnce(id);
  const blocked = dbApi.getTask(id)!;
  assert.equal(blocked.status, 'BLOCKED');
  const deaths = blocked.requeue_count ?? 0;
  const now = Date.now() + 60 * 60_000; // past every earlier scheduled_at
  requeueRecentSystemDeaths(now);
  const replayed = dbApi.getTask(id)!;
  assert.equal(replayed.status, 'PENDING');
  assert.equal(replayed.scheduled_at, now + requeueBackoffMs(deaths, id));
});
