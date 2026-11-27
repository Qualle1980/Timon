/**
 * One quota, one reader (P12-Q): ChatGPT Plan and Codex draw on the same ChatGPT
 * pool, so the plan entry reuses the Codex probe instead of reading it a second
 * way. Nothing here contacts the network: `fetch` is a stub, the Codex sign-in a
 * file in a temporary folder. Each test names the wrong variant it catches.
 */
import '../tests/helpers/all-backends.js';
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { mountOfficialProviders } = await import('../tests/helpers/official-providers.js');
await mountOfficialProviders();
const { registerProfile } = await import('./backends/registry.js');
const { catalogBackend } = await import('./backends/catalog.js');
const { CHATGPT_PLAN_PROFILE } = await import('../official-providers/provider-chatgpt-plan/lib/profile.js');

test('the ChatGPT Plan profile reads its usage from codex (wrong: a second reader for the same pool)', () => {
  assert.equal((CHATGPT_PLAN_PROFILE as { usageFrom?: string }).usageFrom, 'codex');
});

test('a profile with usageFrom reaches the catalogue and counts as measurable (wrong: listed as "no probe")', () => {
  const release = registerProfile('usage-shared-witness', {
    id: 'shared-witness', dialect: 'claude', label: 'Shared witness', custom: true,
    usageFrom: 'codex', models: [], defaultModel: null,
  });
  const plain = registerProfile('usage-shared-witness-2', {
    id: 'plain-witness', dialect: 'claude', label: 'Plain witness', custom: true, models: [], defaultModel: null,
  });
  try {
    const shared = catalogBackend('shared-witness');
    assert.equal(shared?.usageFrom, 'codex');
    assert.equal(shared?.accountUsage, true, 'probed through its source, not "unsupported"');
    const control = catalogBackend('plain-witness');
    assert.equal(control?.usageFrom, undefined);
    assert.equal(control?.accountUsage, false, 'a custom profile without a source still has no gauge');
  } finally {
    release();
    plain();
  }
});
