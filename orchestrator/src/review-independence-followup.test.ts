/**
 * P15 follow-up (Codex pr71codex-merge): the dispatcher judges a review on the model its launch
 * really runs, and only moves it to a candidate the launch could really use.
 */
import '../tests/helpers/all-backends.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.TIMON_HOME = mkdtempSync(join(tmpdir(), 'timon-review-independence-followup-'));
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';
await import('../tests/helpers/paid-license.js');

const { mountOfficialProviders, stubCliBinaries } = await import('../tests/helpers/official-providers.js');
await stubCliBinaries('claude', 'grok', 'copilot');
await mountOfficialProviders();
const { db, dbApi } = await import('./db.js');
const { routeReviewIndependently, reviewLaunchModel, reviewCandidateUsable } = await import('./dispatcher.js');
const { setProviderSignInForTest, resetProviderSignInForTest } = await import('./backends/sign-in-state.js');
const { saveTaskAttachment } = await import('./attachments.js');
const { installedProfiles, registerProfile } = await import('./backends/registry.js');

// A provider of its own vendor that cannot open files on this host (a remote one).
const grokDialect = installedProfiles().find((profile) => profile.id === 'grok')!.dialect;
registerProfile('review-independence-followup', {
  id: 'remote-reviewer', dialect: grokDialect, label: 'Remote reviewer', vendor: 'Test', custom: true, brand: 'xai',
  capabilities: { attachments: false }, defaultModel: 'grok-4.6', models: [{ slug: 'grok-4.6', label: 'Grok' }],
} as never);

/** A code task one mission wrote on `backend` running `model`, and the review that judges it. */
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

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);

test('backend override without a model: the review is judged on the agent model the launch runs (wrong: null blocks a gateway)', () => {
  // Code by Anthropic; the review is pinned to the copilot gateway, the agent runs an OpenAI model there.
  const review = chain('claude');
  const model = reviewLaunchModel('copilot', null, 'gpt-5.5');
  assert.equal(model, 'gpt-5.5', 'the launch keeps the agent model on the overridden backend');
  assert.deepEqual(routeReviewIndependently(review, 'copilot', model), { ok: true, backend: 'copilot', model: 'gpt-5.5', switched: false });
});

test('backend override, no model anywhere: the backend default model is the one judged', () => {
  // grok declares no medium-tier model: its default stays.
  assert.equal(reviewLaunchModel('grok', null, null), 'grok-4.6');
  // claude declares sonnet as `mid`: a review nobody named a model for runs there, not on the flagship.
  assert.equal(reviewLaunchModel('claude', null, null), 'sonnet');
  assert.equal(reviewLaunchModel('claude', null, 'opus'), 'opus');
  assert.equal(reviewLaunchModel('claude', 'haiku', 'opus'), 'haiku');
});

test('a candidate the owner is signed out of is not usable: the review does not move onto it', () => {
  setProviderSignInForTest('grok', false);
  try {
    const review = chain('claude');
    assert.equal(reviewCandidateUsable(review, 'grok'), false);
    const route = routeReviewIndependently(review, 'claude', null);
    assert.notEqual(route?.ok && route.backend, 'grok', 'never onto a provider nobody is signed in to');
  } finally {
    resetProviderSignInForTest();
  }
});

test('a candidate that cannot read the task attachments is not usable (inherited ones count)', () => {
  const review = chain('claude');
  assert.equal(reviewCandidateUsable(review, 'remote-reviewer'), true, 'usable while nothing is attached');
  // The attachment sits on the verification root: the review inherits it.
  saveTaskAttachment(review.verification_root_id!, { name: 'mockup.png', data: PNG.toString('base64'), mime: 'image/png' });
  const withFile = dbApi.getTask(review.id)!;
  assert.equal(reviewCandidateUsable(withFile, 'remote-reviewer'), false, 'it declares no attachments capability');
  assert.equal(reviewCandidateUsable(withFile, 'grok'), true);
});
