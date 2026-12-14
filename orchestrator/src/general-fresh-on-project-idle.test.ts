/**
 * Idle General + new project: arm a fresh start immediately so the next chat
 * cannot resume the old session (wrong: the old conversation is resumed).
 *
 * `npm test -- src/general-fresh-on-project-idle.test.ts`
 */
import './test-home.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

process.env.TIMON_RESOURCE_GUARD_ENABLED = '0';

const { upsertAgent, requestGeneralFreshOnProject } = await import('./agent.js');
const { dbApi } = await import('./db.js');
const { setMainAgentName } = await import('./main-agent.js');
const { clearFreshOnProjectForTest, projectFreshAlreadyFired } = await import('./general-fresh-on-project.js');

const AGENT = `fresh-idle-${randomUUID().slice(0, 8)}`;

beforeEach(() => {
  clearFreshOnProjectForTest();
});

upsertAgent({
  name: AGENT,
  system_prompt: 'You are a witness.',
  config: {
    role: 'orchestrator',
    backend: 'claude',
    cwd: tmpdir(),
    skills: [],
    mcp_servers: [],
    memory_scope: 'NONE',
    permission_mode: 'default',
  },
});
setMainAgentName(AGENT);

test('requestGeneralFreshOnProject with no live General fences the main agent (wrong: the old conversation is resumed)', () => {
  const project = `idle-${randomUUID().slice(0, 8)}`;
  // An old finished conversation with a session, as after an idle release.
  const oldId = randomUUID();
  dbApi.createMission(oldId, AGENT, 'morning mission', undefined, null);
  dbApi.setMissionSession(oldId, `session-old-${oldId.slice(0, 8)}`);
  dbApi.finishMission(oldId, 'completed', 0, 'killed');

  assert.equal(dbApi.getLatestSessionForAgent(AGENT), `session-old-${oldId.slice(0, 8)}`, 'precondition: latest session is the old one');
  assert.equal(requestGeneralFreshOnProject(project), true);
  assert.equal(projectFreshAlreadyFired(project), true);
  assert.equal(
    dbApi.getLatestSessionForAgent(AGENT),
    null,
    'wrong: the old conversation is resumed — latest session must be fenced',
  );
  // Once per project.
  assert.equal(requestGeneralFreshOnProject(project), false);
});
