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
await stubCliBinaries('claude', 'grok', 'copilot');
await mountOfficialProviders();
const { db, dbApi } = await import('./db.js');
const { routeReviewIndependently } = await import('./dispatcher.js');
const { reviewIndependenceRefusal } = await import('./review-independence-chain.js');
const { clearBackendCooldown, noteBackendRateLimit } = await import('./backend-fallback.js');
const { installedProfiles } = await import('./backends/registry.js');

/** A code task one mission wrote on `backend` (frozen override, or only its recorded turn), and the review that judges it. */
function chain(backend: string | null, model: string | null = null, turnOn: string | null = null) {
  const codeId = randomUUID();
  dbApi.createTask(codeId, 'code', 'coder', { type: 'code' });
  dbApi.setTaskVerificationMeta(codeId, 1, codeId);
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'coder', 'write it');
  db.prepare('UPDATE missions SET task_id = ?, backend_override = ?, model_override = ? WHERE id = ?').run(codeId, backend, model, missionId);
  if (turnOn) {
    const row = dbApi.insertEvent(missionId, 'result', {});
    dbApi.recordTurnUsage({
      missionId, turnKey: `event:${row.id}`, eventId: row.id, ts: row.timestamp, backend: turnOn, requestedModel: null,
      usage: {
        input_tokens: 1, cached_read_tokens: null, cache_write_tokens: null, output_tokens: 1, reasoning_tokens: null,
        cost_usd: null, reported_cost_usd: null, reported_input_tokens: null, reported_output_tokens: null, used_model: null, status: 'reported',
      } as never,
    });
  }
  const reviewId = randomUUID();
  dbApi.createTask(reviewId, 'review', 'reviewer', { type: 'review', deps: [codeId] });
  dbApi.setTaskVerificationMeta(reviewId, 1, codeId);
  return dbApi.getTask(reviewId)!;
}

test('code written on claude, review planned on claude: it moves to grok', () => {
  const route = routeReviewIndependently(chain('claude'), 'claude', 'sonnet');
  assert.ok(route?.ok && route.switched && route.backend === 'grok' && route.model !== null, "moved to grok with grok's own model named");
});

test('a moved review is told to its pilot once, with the reason (LT8 L8-10)', () => {
  const notices = () => db.prepare(`SELECT to_agent, payload FROM agent_messages WHERE kind = 'notification' ORDER BY rowid`).all() as Array<{ to_agent: string; payload: string }>;
  const review = chain('claude');
  const pilotMission = randomUUID();
  dbApi.createMission(pilotMission, 'Jarvis', 'drive the plan');
  db.prepare('UPDATE tasks SET creator_mission_id = ? WHERE id = ?').run(pilotMission, review.id);
  const task = dbApi.getTask(review.id)!;
  const before = notices().length;
  assert.ok(routeReviewIndependently(task, 'claude', 'sonnet')?.ok);
  // The next tick routes it again (a later check may hold it): no second notice.
  routeReviewIndependently(task, 'claude', 'sonnet');
  const sent = notices().slice(before);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.to_agent, 'Jarvis');
  const payload = JSON.parse(sent[0]!.payload) as { title: string; body: string; task_id: string; kind: string };
  assert.equal(payload.title, `Reviewer moved from claude to grok: ${task.title}`);
  assert.match(payload.body, /same vendor as the code it judges \(rule P15\)/);
  assert.equal(payload.task_id, task.id);
  assert.equal(payload.kind, 'report');
});

test('the recorded turn names the builder, not the agent config of today (wrong: a repointed agent hides who wrote it)', () => {
  // No frozen override: the agent "coder" may point anywhere now; the turn says claude ran it.
  const route = routeReviewIndependently(chain(null, null, 'claude'), 'claude', null);
  assert.equal(route?.ok && route.backend, 'grok');
});

test('a builder mission with no recorded turn and no frozen backend: BLOCKED, vendor unknown', () => {
  const review = chain(null);
  assert.equal(routeReviewIndependently(review, 'grok', null), null);
  assert.match(dbApi.getTask(review.id)!.blocked_reason ?? '', /cannot be told/);
});

test('a live review mission may not fall back onto the builder vendor (follow-up quota fallback)', () => {
  const review = chain('claude');
  assert.match(reviewIndependenceRefusal(review, 'claude', null) ?? '', /would not keep the review independent/);
  assert.equal(reviewIndependenceRefusal(review, 'grok', null), null);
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

test('switchMissionBackend refuses to move a review mission onto the builder vendor (wake, picker, fallback)', async () => {
  const { switchMissionBackend } = await import('./agent.js');
  const review = chain('claude');
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'reviewer', 'review it');
  db.prepare('UPDATE missions SET task_id = ?, backend_override = ? WHERE id = ?').run(review.id, 'grok', missionId);
  await assert.rejects(() => switchMissionBackend(missionId, { backend: 'claude', cause: 'fallback' } as never), /would not keep the review independent/);
});

test('setMissionModel refuses a model of the builder vendor on a review mission (gateway picker)', async () => {
  const { setMissionModel } = await import('./agent.js');
  const review = chain('claude');
  const missionId = randomUUID();
  dbApi.createMission(missionId, 'reviewer', 'review it');
  db.prepare('UPDATE missions SET task_id = ?, backend_override = ? WHERE id = ?').run(review.id, 'copilot', missionId);
  await assert.rejects(() => setMissionModel(missionId, 'claude-sonnet-4.6'), /would not keep the review independent/);
});
