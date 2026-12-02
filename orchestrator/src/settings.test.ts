import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = mkdtempSync(join(tmpdir(), 'timon-settings-test-'));
process.env.TIMON_HOME = HOME;

// The witness key is set in timon.config.json BEFORE the first import:
// the registry reads the config on first access.
writeFileSync(
  join(HOME, 'timon.config.json'),
  JSON.stringify({ settings: { TIMON_MAX_PARALLEL: 3, TIMON_MAX_LIVE_MISSIONS: 7 } }),
);

const { resolve, settingInt, invalidateSettingsCache } = await import('./settings.js');
const { dbApi } = await import('./db.js');

test('config gagne contre la table settings', () => {
  dbApi.setSetting('TIMON_MAX_PARALLEL', '5');
  invalidateSettingsCache();
  const r = resolve('TIMON_MAX_PARALLEL');
  assert.equal(r?.value, 3);
  assert.equal(r?.source, 'config');
  assert.equal(r?.dbValue, '5', 'the database value stays visible to the UI');
});

test('config loses against the environment', () => {
  process.env.TIMON_MAX_LIVE_MISSIONS = '99';
  invalidateSettingsCache();
  const r = resolve('TIMON_MAX_LIVE_MISSIONS');
  assert.equal(r?.value, 99);
  assert.equal(r?.source, 'env');
  delete process.env.TIMON_MAX_LIVE_MISSIONS;
  invalidateSettingsCache();
  assert.equal(settingInt('TIMON_MAX_LIVE_MISSIONS'), 7);
});

test('the context threshold refuses a value under the largest seed (wrong: min 1, a rebase every turn)', async () => {
  const { setSetting } = await import('./settings.js');
  const refused = setSetting('TIMON_CONTEXT_THRESHOLD_TOKENS', '1');
  assert.equal(refused.ok, false);
  assert.equal(setSetting('TIMON_CONTEXT_THRESHOLD_TOKENS', '16000').ok, true);
  setSetting('TIMON_CONTEXT_THRESHOLD_TOKENS', null);
});

test('a setting with choices refuses any other value (Gemini voice "Orbit", 2026-12-02)', async () => {
  const { setSetting } = await import('./settings.js');
  const refused = setSetting('TIMON_GEMINI_LIVE_VOICE', 'Orbit');
  assert.equal(refused.ok, false);
  assert.match(refused.ok ? '' : refused.error, /must be one of: Puck, Charon, Kore/);
  assert.equal(setSetting('TIMON_GEMINI_LIVE_VOICE', 'Kore').ok, true);
  // Empty is the "no choice": Google's default voice.
  assert.equal(setSetting('TIMON_GEMINI_LIVE_VOICE', '').ok, true);
  setSetting('TIMON_GEMINI_LIVE_VOICE', null);
});

test('a key missing from the config keeps its usual source', () => {
  invalidateSettingsCache();
  const r = resolve('TIMON_LOAD_THRESHOLD');
  assert.equal(r?.source, 'default');
});

test('every setting owner is a bundled plugin of the catalog', async () => {
  const { SETTINGS } = await import('./settings.js');
  const { CATALOG } = await import('./kernel/catalog.js');
  const ids = new Set(CATALOG.map((m) => m.id));
  const owners = SETTINGS.flatMap((d) => (d.owner ? [d.owner] : []));
  assert.ok(owners.length > 0);
  for (const owner of owners) assert.ok(ids.has(owner), `unknown owner ${owner}`);
});

test('a hidden setting is read from the env only, never written nor listed for the interface', async () => {
  const { setSetting, settingBool, settingGroups, SETTINGS } = await import('./settings.js');
  const key = 'TIMON_INTEGRATION_CLEANUP_ENABLED';
  assert.equal(SETTINGS.find((d) => d.key === key)?.hidden, true);
  assert.equal(setSetting(key, 'true').ok, false, 'the settings API refuses it');
  dbApi.setSetting(key, 'true');
  invalidateSettingsCache();
  assert.equal(settingBool(key), false, 'a value stored in the database is ignored');
  process.env[key] = '1';
  invalidateSettingsCache();
  assert.equal(settingBool(key), true, 'the environment turns it on');
  delete process.env[key];
  dbApi.deleteSetting(key);
  invalidateSettingsCache();
  const groups = settingGroups();
  assert.ok(groups.includes('Worktrees'), 'its group stays for the settings that are shown');
});
