/**
 * A note the librarian writes with its own tools searches as `agent`; a note the person edits
 * afterwards is the person's again; notes nobody touched during the mission stay the person's;
 * only a documentation mission records anything.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';

import '../tests/helpers/all-backends.js';
const HOME = mkdtempSync(join(tmpdir(), 'timon-agent-writes-home-'));
process.env.TIMON_HOME = HOME;
await import('../tests/helpers/paid-license.js');
process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { dbApi } = await import('./db.js');
const { bus } = await import('./bus.js');
const { agentDir } = await import('./paths.js');
const { invalidateSettingsCache, setSetting } = await import('./settings.js');
const { searchVault } = await import('./vault.js');
const { recordDocMissionWrites, watchDocMissionWrites } = await import('./vault-agent-writes.js');

const WS = mkdtempSync(join(tmpdir(), 'timon-agent-writes-ws-'));
const VAULT = join(WS, 'vault');
mkdirSync(join(VAULT, 'wiki'), { recursive: true });
const root = realpathSync(VAULT);
setSetting('TIMON_VAULT_PATH', VAULT);
// These tests write notes behind Timon's back and search at once; the index catches up with such
// writes within seconds (vault-index and vault-retriever tests). Trust comes from the same record in
// both variants, so the scan keeps these checks about trust independent of that timing.
setSetting('TIMON_VAULT_SEARCH_VARIANT', 'scan');
invalidateSettingsCache();

for (const agent of ['acme.librarian', 'acme.coder']) {
  mkdirSync(agentDir(agent), { recursive: true });
  writeFileSync(join(agentDir(agent), 'system-prompt.md'), 'test');
  writeFileSync(join(agentDir(agent), 'config.json'), JSON.stringify({ cwd: VAULT, role: agent.endsWith('librarian') ? 'librarian' : 'coder' }));
}

const trustOf = (query: string, path: string) => searchVault(root, query).hits.find((hit) => hit.path === path)?.trust;

/** A task of `type` with a running mission started now. Returns the mission id. */
function startTask(type: 'doc' | 'code', agent: string): string {
  const taskId = randomUUID();
  const missionId = randomUUID();
  dbApi.createTask(taskId, `${type} task`, agent, { type });
  dbApi.createMission(missionId, agent, `${type} mission`);
  dbApi.assignTaskMission(taskId, missionId);
  return missionId;
}

/** A note last modified an hour ago: written before any mission of this test. */
function oldNote(rel: string, text: string): void {
  const abs = join(root, ...rel.split('/'));
  writeFileSync(abs, text);
  const past = new Date(Date.now() - 3_600_000);
  utimesSync(abs, past, past);
}

test('the notes a doc mission writes search as agent, untouched notes stay the person\'s', () => {
  oldNote('wiki/older.md', '# Older\n\nkiwiolder written by the person long ago\n');
  const mission = startTask('doc', 'acme.librarian');
  writeFileSync(join(root, 'wiki', 'lesson.md'), '# Lesson\n\nkiwilesson the librarian wrote this\n');

  assert.equal(trustOf('kiwilesson', 'wiki/lesson.md'), 'person', 'before the mission ends nothing is recorded');
  const recorded = recordDocMissionWrites(mission);
  assert.deepEqual(recorded, ['wiki/lesson.md']);
  assert.equal(trustOf('kiwilesson', 'wiki/lesson.md'), 'agent');
  assert.equal(trustOf('kiwiolder', 'wiki/older.md'), 'person');
});

test('a person who edits the librarian\'s note makes it theirs again', () => {
  const mission = startTask('doc', 'acme.librarian');
  const abs = join(root, 'wiki', 'edited.md');
  writeFileSync(abs, '# Edited\n\nkiwiedited first version\n');
  recordDocMissionWrites(mission);
  assert.equal(trustOf('kiwiedited', 'wiki/edited.md'), 'agent');
  writeFileSync(abs, '# Edited\n\nkiwiedited the person rewrote it\n');
  assert.equal(trustOf('kiwiedited', 'wiki/edited.md'), 'person');
});

test('a mission that is not a doc task records nothing', () => {
  const mission = startTask('code', 'acme.coder');
  writeFileSync(join(root, 'wiki', 'by-coder.md'), '# Coder\n\nkiwicoder a code task touched this\n');
  assert.deepEqual(recordDocMissionWrites(mission), []);
  assert.equal(trustOf('kiwicoder', 'wiki/by-coder.md'), 'person');
  assert.deepEqual(recordDocMissionWrites(randomUUID()), [], 'an unknown mission records nothing');
});

test('the end of a doc mission, even a failed one, records its notes through the bus', () => {
  const stop = watchDocMissionWrites();
  try {
    const mission = startTask('doc', 'acme.librarian');
    writeFileSync(join(root, 'wiki', 'failed.md'), '# Failed\n\nkiwifailed half a note\n');
    bus.publish({ kind: 'mission_complete', missionId: mission, status: 'failed', exitCode: 1, reason: 'test' });
    assert.equal(trustOf('kiwifailed', 'wiki/failed.md'), 'agent');
  } finally {
    stop();
  }
});

test('without a configured vault nothing is recorded', () => {
  setSetting('TIMON_VAULT_PATH', '');
  invalidateSettingsCache();
  try {
    const mission = startTask('doc', 'acme.librarian');
    writeFileSync(join(root, 'wiki', 'no-vault.md'), '# None\n\nkiwinovault\n');
    assert.deepEqual(recordDocMissionWrites(mission), []);
  } finally {
    setSetting('TIMON_VAULT_PATH', VAULT);
    invalidateSettingsCache();
  }
});
