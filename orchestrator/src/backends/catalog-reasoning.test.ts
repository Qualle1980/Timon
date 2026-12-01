/**
 * The thinking controls the catalogue serves per model: where they come from
 * (declared, agent, models.dev) and what they never touch.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeHomeOnExit } from '../../tests/helpers/test-home.js';

const TMP_HOME = mkdtempSync(join(tmpdir(), 'timon-catalog-reasoning-'));
process.env.TIMON_HOME = TMP_HOME;
process.env.TIMON_DENIED_BACKENDS = '';
removeHomeOnExit(TMP_HOME);

const { reloadLocalBackends, NO_KEY_PLACEHOLDER } = await import('./local-profiles.js');
const { activeProfiles } = await import('./registry.js');
const { catalogBackend } = await import('./catalog.js');
const { refreshModels } = await import('./model-discovery.js');

const DIR = join(TMP_HOME, 'backends');
mkdirSync(DIR, { recursive: true });

function dropBai(): void {
  writeFileSync(join(DIR, 'bai.json'), JSON.stringify({
    id: 'bai',
    dialect: 'claude',
    label: 'B.AI',
    env: { ANTHROPIC_BASE_URL: 'https://api.b.ai', ANTHROPIC_AUTH_TOKEN: NO_KEY_PLACEHOLDER },
    defaultModel: 'qwen3.8-max',
    models: [
      { slug: 'qwen3.8-max', label: 'Qwen max' },
      { slug: 'claude-sonnet-4.6', label: 'Sonnet', supportedReasoningLevels: ['low', 'high'] },
      { slug: 'house-model', label: 'House' },
    ],
  }));
  reloadLocalBackends();
}

{
  const { mountOfficialProviders } = await import('../../tests/helpers/official-providers.js');
  await mountOfficialProviders();
}

test('a custom provider gets the catalogue controls, without a slider', () => {
  dropBai();
  const models = catalogBackend('bai')!.models;
  const qwen = models.find((m) => m.slug === 'qwen3.8-max')!;
  assert.equal(qwen.reasoning?.source, 'catalog');
  assert.equal(qwen.reasoning?.catalogEntry, 'alibaba/qwen3.8-max');
  assert.deepEqual(qwen.reasoning?.controls.map((c) => c.type), ['toggle', 'levels', 'budget']);
  assert.equal(qwen.supportedReasoningLevels, undefined, 'the catalogue never feeds the slider field');
  assert.equal(models.find((m) => m.slug === 'house-model')!.reasoning, undefined);
});

test('declared levels are kept and win over the catalogue', () => {
  dropBai();
  const sonnet = catalogBackend('bai')!.models.find((m) => m.slug === 'claude-sonnet-4.6')!;
  assert.deepEqual(sonnet.supportedReasoningLevels, ['low', 'high']);
  assert.deepEqual(sonnet.reasoning, { source: 'declared', thinks: true, controls: [{ type: 'levels', values: ['low', 'high'] }] });
});

test('levels that only the agent reported are marked as such', async () => {
  dropBai();
  const profile = activeProfiles().find(({ profile: p }) => p.id === 'bai')!.profile;
  await refreshModels(profile, true, async () => [
    { slug: 'qwen3.8-max', supportedReasoningLevels: ['on'] },
    { slug: 'claude-sonnet-4.6', supportedReasoningLevels: ['max'] },
    { slug: 'agent-only', supportedReasoningLevels: ['low', 'high'] },
  ]);
  const models = catalogBackend('bai')!.models;
  assert.deepEqual(models.find((m) => m.slug === 'qwen3.8-max')!.reasoning, { source: 'agent', thinks: true, controls: [{ type: 'levels', values: ['on'] }] });
  assert.equal(models.find((m) => m.slug === 'agent-only')!.reasoning?.source, 'agent');
  assert.equal(models.find((m) => m.slug === 'claude-sonnet-4.6')!.reasoning?.source, 'declared', 'the profile still wins');
});

test('an endpoint that reported no level is not overridden by the catalogue', () => {
  writeFileSync(join(DIR, 'reported-none.json'), JSON.stringify({
    id: 'reported-none',
    dialect: 'claude',
    label: 'Reported none',
    env: { ANTHROPIC_BASE_URL: 'https://api.b.ai', ANTHROPIC_AUTH_TOKEN: NO_KEY_PLACEHOLDER },
    defaultModel: 'claude-opus-5.5',
    models: [
      { slug: 'claude-opus-5.5', label: 'Opus', reportedReasoningLevels: [] },
      { slug: 'claude-sonnet-4.6', label: 'Sonnet', supportedReasoningLevels: [], reportedReasoningLevels: ['max'] },
      { slug: 'qwen3.8-max', label: 'Qwen', supportedReasoningLevels: [] },
    ],
  }));
  const loaded = reloadLocalBackends().find((entry) => entry.id === 'reported-none');
  assert.equal(loaded?.issue, null, loaded?.issue ?? undefined);
  const models = catalogBackend('reported-none')!.models;
  const of = (slug: string) => models.find((m) => m.slug === slug)!;
  assert.deepEqual(of('claude-opus-5.5').reasoning, { source: 'agent', thinks: true, controls: [] });
  assert.equal(of('claude-opus-5.5').supportedReasoningLevels, undefined);
  assert.deepEqual(of('claude-sonnet-4.6').reasoning, { source: 'agent', thinks: true, controls: [{ type: 'levels', values: ['max'] }] },
    'an emptied declaration is no declaration, and not the agent\'s either');
  assert.equal(of('qwen3.8-max').reasoning?.source, 'catalog');
});

test('a first-party backend never consults the catalogue', () => {
  const claude = catalogBackend('claude');
  if (!claude) return; // not installed on this machine: nothing to check
  for (const model of claude.models) assert.notEqual(model.reasoning?.source, 'catalog', model.slug);
});

function writeCodexCache(body: string): string {
  const home = mkdtempSync(join(tmpdir(), 'timon-codex-home-'));
  writeFileSync(join(home, 'models_cache.json'), body);
  process.env['CODEX_HOME'] = home;
  return home;
}

const ACCOUNT_CACHE = JSON.stringify({
  models: [
    { slug: 'gpt-5.6-terra', default_reasoning_level: 'medium',
      supported_reasoning_levels: ['low', 'medium', 'high'].map((effort) => ({ effort })) },
    { slug: 'gpt-5.6-luna', supported_reasoning_levels: [] },
  ],
});

test('the Codex account cache replaces the frozen levels, slider and resolution alike', () => {
  const home = writeCodexCache(ACCOUNT_CACHE);
  try {
    const models = catalogBackend('codex')!.models;
    const terra = models.find((m) => m.slug === 'gpt-5.6-terra')!;
    assert.deepEqual(terra.supportedReasoningLevels, ['low', 'medium', 'high']);
    assert.deepEqual(terra.reasoning, { source: 'agent', thinks: true, controls: [{ type: 'levels', values: ['low', 'medium', 'high'] }] });
    const luna = models.find((m) => m.slug === 'gpt-5.6-luna')!;
    assert.deepEqual(luna.supportedReasoningLevels, ['low', 'medium', 'high', 'xhigh', 'max'], 'listed without levels: the frozen list stays');
    assert.equal(luna.reasoning?.source, 'declared');
  } finally {
    rmSync(home, { recursive: true, force: true });
    delete process.env['CODEX_HOME'];
  }
});

test('an absent or corrupt Codex cache falls back to the frozen levels', () => {
  for (const body of [null, '{"models": [', JSON.stringify({ models: [{ slug: 'gpt-5.6-terra', supported_reasoning_levels: 'max' }] })]) {
    const home = writeCodexCache(body ?? '');
    if (body === null) rmSync(join(home, 'models_cache.json'));
    try {
      const terra = catalogBackend('codex')!.models.find((m) => m.slug === 'gpt-5.6-terra')!;
      assert.deepEqual(terra.supportedReasoningLevels, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], String(body));
      assert.equal(terra.reasoning?.source, 'declared');
    } finally {
      rmSync(home, { recursive: true, force: true });
      delete process.env['CODEX_HOME'];
    }
  }
});

test('a custom openai-responses provider never takes the Codex account levels', () => {
  writeFileSync(join(DIR, 'resp.json'), JSON.stringify({
    id: 'resp',
    dialect: 'codex',
    label: 'Responses gateway',
    env: { BACKEND_RESP_KEY: NO_KEY_PLACEHOLDER },
    providerConfig: { id: 'timon-resp', name: 'Responses gateway', baseUrl: 'https://gateway.example/v1', envKey: 'BACKEND_RESP_KEY', wireApi: 'responses' },
    defaultModel: 'gpt-5.5',
    models: [{ slug: 'gpt-5.5', label: 'gpt-5.5' }],
  }));
  const loaded = reloadLocalBackends().find((entry) => entry.id === 'resp');
  assert.equal(loaded?.issue, null, loaded?.issue ?? undefined);
  const home = writeCodexCache(ACCOUNT_CACHE);
  try {
    const gpt55 = catalogBackend('resp')!.models.find((m) => m.slug === 'gpt-5.5')!;
    assert.equal(gpt55.supportedReasoningLevels, undefined);
    assert.equal(gpt55.reasoning?.source, 'catalog', 'the catalogue answers, not the account');
  } finally {
    rmSync(home, { recursive: true, force: true });
    delete process.env['CODEX_HOME'];
  }
});

test('levels discovery reported win over the models.dev snapshot, and a saved local label still wins (wrong: the snapshot, or saving the list, hides what the account reported)', async (t) => {
  t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network'); });
  const { registerProfile } = await import('./registry.js');
  const { saveBackendOverlay } = await import('./overlays.js');
  const { db } = await import('../db.js');
  // A custom plugin profile, as ChatGPT Plan is: the snapshot is consulted for it.
  const release = registerProfile('reasoning-pin', {
    id: 'pin-plan', dialect: 'claude', label: 'Pin plan', custom: true,
    models: [{ slug: 'qwen3.8-max', label: 'qwen3.8-max' }], defaultModel: 'qwen3.8-max',
  });
  try {
    const of = (slug: string) => catalogBackend('pin-plan')!.models.find((m) => m.slug === slug);
    assert.equal(of('qwen3.8-max')?.reasoning?.source, 'catalog', 'before discovery, the snapshot is all there is');
    const profile = activeProfiles().find(({ profile: p }) => p.id === 'pin-plan')!.profile;
    await refreshModels(profile, true, async () => [
      { slug: 'qwen3.8-max', supportedReasoningLevels: ['low', 'high'] },
      { slug: 'claude-sonnet-4.6', supportedReasoningLevels: ['low', 'medium', 'xhigh'] },
    ]);
    // The person renames both: one the profile lists, one only discovery found (a local addition).
    saveBackendOverlay('pin-plan', { models: [{ slug: 'qwen3.8-max', label: 'Qwen mine' }, { slug: 'claude-sonnet-4.6', label: 'Sonnet mine' }] });
    for (const [slug, label, levels] of [
      ['qwen3.8-max', 'Qwen mine', ['low', 'high']],
      ['claude-sonnet-4.6', 'Sonnet mine', ['low', 'medium', 'xhigh']],
    ] as const) {
      const model = of(slug)!;
      assert.equal(model.label, label, `${slug}: the local label wins`);
      assert.deepEqual(model.supportedReasoningLevels, levels, `${slug}: the discovered levels feed the slider`);
      assert.deepEqual(model.reasoning, { source: 'agent', thinks: true, controls: [{ type: 'levels', values: [...levels] }] },
        `${slug}: discovery, not the snapshot`);
    }
  } finally {
    release();
    db.prepare('DELETE FROM backend_overlays').run();
  }
});
