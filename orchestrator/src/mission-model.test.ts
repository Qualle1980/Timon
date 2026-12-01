/**
 * The model a mission's turn runs (`missionModel`). Hard test 2026-12-01: a General started Codex
 * with no model; the agent's `sonnet` went to Codex, which refused every turn. Each test names the
 * wrong variant it catches.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeHomeOnExit } from '../tests/helpers/test-home.js';

const TMP_HOME = mkdtempSync(join(tmpdir(), 'timon-mission-model-'));
process.env.TIMON_HOME = TMP_HOME;
process.env.TIMON_DENIED_BACKENDS = '';
delete process.env.CODEX_HOME;
removeHomeOnExit(TMP_HOME);

const { mountOfficialProviders } = await import('../tests/helpers/official-providers.js');
await mountOfficialProviders();
const { missionModel } = await import('./agent.js');

const claudeAgent = { backend: 'claude' as const, model: 'sonnet' };

test('a mission moved to Codex without a model runs Codex\'s default, not the agent\'s Claude model (wrong: `sonnet` reaches Codex)', () => {
  assert.equal(missionModel({ backend_override: 'codex', model_override: null }, claudeAgent), null);
  assert.equal(missionModel({ backend_override: 'grok', model_override: null }, claudeAgent), null);
});

test('the agent\'s model stays on its own backend, alias included (wrong: `sonnet` is dropped because the catalogue does not list the alias)', () => {
  assert.equal(missionModel({ backend_override: null, model_override: null }, claudeAgent), 'sonnet');
  assert.equal(missionModel({ backend_override: 'claude', model_override: null }, claudeAgent), 'sonnet');
});

test('a model the mission names wins, and an agent model the other backend serves is kept (wrong: an explicit choice is overridden)', () => {
  assert.equal(missionModel({ backend_override: 'codex', model_override: 'gpt-6-luna' }, claudeAgent), 'gpt-6-luna');
  assert.equal(missionModel({ backend_override: 'codex', model_override: null }, { backend: 'claude', model: 'gpt-6.2-sol' }), 'gpt-6.2-sol');
});
