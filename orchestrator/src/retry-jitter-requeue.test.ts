/**
 * P22 S0 — the backend requeue with the retry jitter switched on, and off.
 *
 * `backend-blocked-requeue.test.ts` and `quota-reopening.test.ts` pin the
 * default (jitter off: the exact waits as before). Here the same requeue runs
 * with `TIMON_RETRY_JITTER` on: the growing delay of a limit that left no
 * exclusion is the task's seeded number, and a later exact reset the provider
 * announced becomes the task's own reopening, so the spread counts from it
 * (Codex p22s0codex1 #5). Off, the task keeps the reset it had.
 *
 * `npx tsx --test src/retry-jitter-requeue.test.ts`
 */
import '../tests/helpers/all-backends.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-jitter-requeue-test-'));
process.env.TIMON_FALLBACK_ENABLED = '1';
process.env.TIMON_FALLBACK_BACKEND = '';
process.env.TIMON_FALLBACK_MODEL = '';

const { dbApi } = await import('./db.js');
const { mountOfficialProviders, stubCliBinaries } = await import('../tests/helpers/official-providers.js');
await stubCliBinaries('grok', 'codex');
await mountOfficialProviders();
const { clearBackendCooldown } = await import('./backend-fallback.js');
const { requeueBackendBlockedTasks, resetBackendRequeues } = await import('./dispatcher.js');
const { REQUEUE_BACKOFF_BASE_MS, quotaReopenAt, requeueBackoffMs } = await import('./interruption.js');
const { setRetryJitterGate } = await import('./retry-jitter.js');

const HOUR = 3600_000;

function blockedTask(): string {
  const id = randomUUID();
  dbApi.createTask(id, 'task rate_limit', 'p.coder', {
    type: 'code',
    backendOverride: 'grok',
    modelOverride: 'grok-4.6',
    fallbackBackendOverride: 'none',
  });
  dbApi.setTaskInterrupted(id, 'rate_limit', 'Mission interrupted (rate_limit)');
  assert.equal(dbApi.getTask(id)?.status, 'BLOCKED');
  return id;
}

function reset(jitter: boolean): void {
  setRetryJitterGate(() => jitter);
  resetBackendRequeues();
  clearBackendCooldown('grok');
  clearBackendCooldown('codex');
  for (const t of dbApi.listTasks('BLOCKED')) dbApi.updateTaskStatus(t.id, 'DONE', {});
}

test('on: a limit that left no exclusion waits the task\'s own stretched backoff', () => {
  reset(true);
  const id = blockedTask();
  const blockedAt = dbApi.getTask(id)!.updated_at;
  const first = requeueBackoffMs(1, id);
  assert.ok(first >= REQUEUE_BACKOFF_BASE_MS && first <= REQUEUE_BACKOFF_BASE_MS * 1.2);

  assert.equal(requeueBackendBlockedTasks(blockedAt + first - 1), 0);
  assert.equal(requeueBackendBlockedTasks(blockedAt + first), 1);

  dbApi.setTaskInterrupted(id, 'rate_limit', 'Mission interrupted (rate_limit)');
  const again = dbApi.getTask(id)!.updated_at;
  assert.equal(requeueBackendBlockedTasks(again + requeueBackoffMs(2, id) - 1), 0);
  assert.equal(requeueBackendBlockedTasks(again + requeueBackoffMs(2, id)), 1);
});

test('on: a later exact reset the provider announced becomes the task\'s reopening', () => {
  reset(true);
  const id = blockedTask();
  const first = Date.now() + HOUR;
  const later = first + 3 * HOUR;
  dbApi.setTaskQuotaResetsAt(id, first);
  dbApi.setBackendCooldown('grok', later, 'seven_day', true, 'rate_limit');

  assert.equal(requeueBackendBlockedTasks(quotaReopenAt(first, id)), 0);
  assert.equal(dbApi.getTask(id)?.status, 'BLOCKED');
  assert.equal(dbApi.getTask(id)?.quota_resets_at, later, 'the spread now counts from the later reset');
});

test('off (the default): the task keeps the reset it had, and waits the bare backoff', () => {
  reset(false);
  const id = blockedTask();
  const first = Date.now() + HOUR;
  dbApi.setTaskQuotaResetsAt(id, first);
  dbApi.setBackendCooldown('grok', first + 3 * HOUR, 'seven_day', true, 'rate_limit');
  assert.equal(requeueBackendBlockedTasks(quotaReopenAt(first, id)), 0);
  assert.equal(dbApi.getTask(id)?.quota_resets_at, first);

  reset(false);
  const bare = blockedTask();
  const blockedAt = dbApi.getTask(bare)!.updated_at;
  assert.equal(requeueBackoffMs(1, bare), REQUEUE_BACKOFF_BASE_MS);
  assert.equal(requeueBackendBlockedTasks(blockedAt + REQUEUE_BACKOFF_BASE_MS - 1), 0);
  assert.equal(requeueBackendBlockedTasks(blockedAt + REQUEUE_BACKOFF_BASE_MS), 1);
});
