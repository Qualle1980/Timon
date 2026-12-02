/**
 * The General's own conversation never runs in bypassPermissions (PR B,
 * 2026-12-02): the claude CLI then stops asking Timon, so no card and no
 * person-only rule could stop a tool use. Isolated TIMON_HOME.
 */
import '../tests/helpers/all-backends.js';
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dbApi } from './db.js';
import { agentDir } from './paths.js';
import { setMainAgentName } from './main-agent.js';
import { missionPermissionState } from './mission-permission-mode.js';
import type { OverrideAuthority } from './users/privileged-overrides.js';
import { GENERAL_MODE_CEILING, generalMayRunIn, generalPermissionMode } from './general-permission-ceiling.js';

const MAIN = 'ceilingmain';
const WORKER = 'ceilingworker';
for (const [name, role] of [[MAIN, 'orchestrator'], [WORKER, 'coder']] as const) {
  mkdirSync(agentDir(name), { recursive: true });
  writeFileSync(join(agentDir(name), 'config.json'), JSON.stringify({ role, backend: 'claude', permission_mode: 'bypassPermissions' }));
  writeFileSync(join(agentDir(name), 'system-prompt.md'), name);
}
setMainAgentName(MAIN);
const authority: OverrideAuthority = { relaxed: true, ceiling: null };

test('bypassPermissions and its alias are held to auto; every other level passes', () => {
  assert.equal(generalPermissionMode('bypassPermissions'), GENERAL_MODE_CEILING);
  assert.equal(generalPermissionMode('danger-full-access'), GENERAL_MODE_CEILING);
  for (const mode of ['plan', 'default', 'acceptEdits', 'auto', 'dontAsk']) assert.equal(generalPermissionMode(mode), mode);
  assert.equal(generalPermissionMode(undefined), undefined);
  assert.equal(generalMayRunIn('bypassPermissions'), false);
  assert.equal(generalMayRunIn('auto'), true);
});

test('the General\'s conversation shows auto and offers no bypass, whatever its agent asks for', () => {
  const id = randomUUID();
  dbApi.createMission(id, MAIN, 'talk to the General', { channel: 'web' });
  const state = missionPermissionState(id, authority);
  assert.equal(state?.configured, 'bypassPermissions', 'the written level stays readable');
  assert.equal(state?.mode, 'auto');
  assert.ok(state && !state.choices.includes('bypassPermissions'));
  assert.ok(state?.choices.includes('auto'));

  dbApi.setMissionPermissionModeOverride(id, 'bypassPermissions');
  assert.equal(missionPermissionState(id, authority)?.mode, 'auto', 'a mission override cannot lift it either');
});

test('work the General delegates and other agents keep their own level', () => {
  const delegated = randomUUID();
  dbApi.createMission(delegated, MAIN, 'delegated', { channel: 'dispatcher' });
  assert.equal(missionPermissionState(delegated, authority)?.mode, 'bypassPermissions');
  assert.ok(missionPermissionState(delegated, authority)?.choices.includes('bypassPermissions'));

  const worker = randomUUID();
  dbApi.createMission(worker, WORKER, 'worker', { channel: 'web' });
  assert.equal(missionPermissionState(worker, authority)?.mode, 'bypassPermissions');
});
