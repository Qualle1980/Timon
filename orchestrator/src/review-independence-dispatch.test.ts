/**
 * P15 wiring: the dispatcher reads the builders of a review from the missions of its code
 * chain, and moves or BLOCKS the review on the product's real profiles.
 */
import '../tests/helpers/all-backends.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-review-independence-dispatch-'));
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
await import('../tests/helpers/paid-license.js');

const { mountOfficialProviders, stubCliBinaries } = await import('../tests/helpers/official-providers.js');
await stubCliBinaries('claude', 'grok');
await mountOfficialProviders();
const { db, dbApi } = await import('./db.js');
const { routeReviewIndependently } = await import('./dispatcher.js');
const { clearBackendCooldown, noteBackendRateLimit } = await import('./backend-fallback.js');
const { installedProfiles } = await import('./backends/registry.js');

/** A code task one mission wrote on `backend`, and the review that judges it. */
function chain(backend: string, model: string | null = null) {
  const codeId = randomUUID();
  dbApi.createTask(codeId, 'code', 'coder', { type: 'code' });
  dbApi.setTaskVerificationMeta(codeId, 1, codeId);
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'coder', 'write it');
  db.prepare('UPDATE missions SET task_id = ?, backend_override = ?, model_override = ? WHERE id = ?').run(codeId, backend, model, missionId);
  const reviewId = randomUUID();
  dbApi.createTask(reviewId, 'review', 'reviewer', { type: 'review', deps: [codeId] });
  dbApi.setTaskVerificationMeta(reviewId, 1, codeId);
  return dbApi.getTask(reviewId)!;
}

test('code written on claude, review planned on claude: it moves to grok', () => {
  const route = routeReviewIndependently(chain('claude'), 'claude', 'sonnet');
  assert.deepEqual(route, { ok: true, backend: 'grok', model: null, switched: true });
});

test('code written on grok, review planned on claude: it stays', () => {
  const route = routeReviewIndependently(chain('grok'), 'claude', null);
  assert.deepEqual(route, { ok: true, backend: 'claude', model: null, switched: false });
});

test('a claude model run through a router still counts as Anthropic (wrong: the router name decides)', () => {
  const route = routeReviewIndependently(chain('copilot', 'claude-sonnet-4.5'), 'claude', null);
  assert.equal(route?.ok && route.backend, 'grok');
});

test('grok sidelined: the next vendor in the product order takes the review', () => {
  noteBackendRateLimit('grok', { resetsAt: Date.now() + 3_600_000 } as never);
  try {
    const route = routeReviewIndependently(chain('claude'), 'claude', null);
    assert.ok(route?.ok && route.switched && route.backend !== 'claude' && route.backend !== 'grok');
  } finally {
    clearBackendCooldown('grok');
  }
});

test('no other vendor available: the review is BLOCKED with the reason, not run on claude', () => {
  const others = installedProfiles().map((profile) => profile.id).filter((id) => id !== 'claude');
  for (const id of others) noteBackendRateLimit(id, { resetsAt: Date.now() + 3_600_000 } as never);
  try {
    const review = chain('claude');
    assert.equal(routeReviewIndependently(review, 'claude', null), null);
    const after = dbApi.getTask(review.id)!;
    assert.equal(after.status, 'BLOCKED');
    assert.match(after.blocked_reason ?? '', /No independent review can run/);
    assert.match(after.blocked_reason_code ?? '', /review_not_independent/);
  } finally {
    for (const id of others) clearBackendCooldown(id);
  }
});

test('a code task is not a review: its route is never touched', () => {
  const review = chain('claude');
  const code = dbApi.getTask(JSON.parse(review.deps)[0])!;
  assert.deepEqual(routeReviewIndependently(code, 'claude', null), { ok: true, backend: 'claude', model: null, switched: false });
});
