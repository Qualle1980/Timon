/**
 * The main agent is the General when the General has a slot of its own (`fencedGeneralMission`):
 * a conversation the user holds with it runs in the General's slot, its delegated work in the worker
 * slots. Each test names the wrong variant it catches.
 */
import './test-home.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const { TIMON_HOME } = await import('./paths.js');
await import('../tests/helpers/claude-provider.js');
const { dbApi } = await import('./db.js');
const { config, setConfig } = await import('./config/load.js');
const { upsertAgent } = await import('./agent.js');
const { MAIN_AGENT_KEY } = await import('./main-agent.js');
const { fencedGeneralMission, forgetFencedStart, mainAgentConversation, prepareFencedStart } = await import('./fenced-landing.js');

function fence(on: boolean): void {
  const cfg = config();
  setConfig({ ...cfg, host: { ...cfg.host, isolation: { ...cfg.host.isolation, windows: { ...cfg.host.isolation.windows, enabled: on } } } });
}

upsertAgent({ name: 'Jarvis', system_prompt: 'x', config: { role: 'orchestrator', cwd: TIMON_HOME } });
upsertAgent({ name: 'coder', system_prompt: 'x', config: { cwd: TIMON_HOME } });
dbApi.setSetting(MAIN_AGENT_KEY, 'Jarvis');

function mission(agent: string, channel?: string): string {
  const id = randomUUID();
  dbApi.createMission(id, agent, 'hello', channel ? { channel } : undefined);
  return id;
}

test('a conversation with the main agent is the General: full id and request-file prefix, any case', () => {
  fence(true);
  const chat = mission('Jarvis');
  const fromApp = mission('jarvis', 'chat');
  assert.equal(fencedGeneralMission(chat), true, 'wrong variant: only P13 general_missions count');
  assert.equal(fencedGeneralMission(chat.slice(0, 8).toUpperCase()), true, 'wrong variant: the prefix is compared case-sensitively');
  assert.equal(fencedGeneralMission(fromApp), true, 'wrong variant: the agent name is compared case-sensitively');
});

test('delegated work of the main agent stays in the worker slots', () => {
  fence(true);
  const chat = mission('Jarvis');
  const child = mission('Jarvis', 'agent');
  dbApi.setMissionLineage(child, { parentMissionId: chat, parentAgent: 'Jarvis' });
  const orphanChild = mission('Jarvis');
  dbApi.setMissionLineage(orphanChild, { parentMissionId: chat, parentAgent: 'Jarvis' });
  const task = mission('Jarvis');
  dbApi.setMissionLineage(task, { taskId: 'task-1' });
  for (const channel of ['dispatcher', 'agent', 'routine', 'workflow', 'wake', 'librarian', 'fork', 'system']) {
    assert.equal(fencedGeneralMission(mission('Jarvis', channel)), false, `wrong variant: a ${channel} mission of the main agent runs in the General's slot`);
  }
  assert.equal(fencedGeneralMission(child), false, 'wrong variant: a sub-agent of the General runs in its slot');
  assert.equal(fencedGeneralMission(orphanChild), false, 'wrong variant: a child is told apart by its channel only, not its parent');
  assert.equal(fencedGeneralMission(task), false, 'wrong variant: a task mission of the main agent runs in the General\'s slot');
});

test('another agent\'s conversation is not the General, nor anything with the fence off or no main agent', () => {
  fence(true);
  assert.equal(fencedGeneralMission(mission('coder')), false, 'wrong variant: every conversation counts');
  assert.equal(mainAgentConversation(''), false, 'wrong variant: an empty prefix matches every mission');
  const chat = mission('Jarvis');
  fence(false);
  assert.equal(fencedGeneralMission(chat), false, 'wrong variant: the General hook answers with the fence off');
  fence(true);
  dbApi.deleteSetting(MAIN_AGENT_KEY);
  upsertAgent({ name: 'Other', system_prompt: 'x', config: { role: 'orchestrator', cwd: TIMON_HOME } });
  assert.equal(mainAgentConversation(chat), false, 'wrong variant: without a main agent, any orchestrator\'s chat counts');
  dbApi.setSetting(MAIN_AGENT_KEY, 'Jarvis');
});

test('a start the dispatcher prepared is a task\'s even before its row says so', async () => {
  fence(true);
  const root = mkdtempSync(join(tmpdir(), 'timon-main-general-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]): void => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'a');
  const start = await prepareFencedStart({ id: `task-${randomUUID()}` }, repo, 'main');
  // A row as a chat would have it, under the prepared id: only `pending` tells it apart.
  dbApi.createMission(start.missionId, 'Jarvis', 'work');
  assert.equal(fencedGeneralMission(start.missionId.slice(0, 8)), false, 'wrong variant: a prepared task start of the main agent runs in the General\'s slot');
  forgetFencedStart(start.missionId);
  assert.equal(fencedGeneralMission(start.missionId.slice(0, 8)), true);
});
