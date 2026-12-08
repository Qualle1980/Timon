/**
 * Live test F5 (04/12/2026): the main agent's conversation that leads a job is
 * found even when it is a fresh one (a wake mission of the main agent), not only
 * a mission linked as the General's. Only the lookup runs here: nothing is
 * queued, so no wake is scheduled for the main agent that exists on disk.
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
import { leadingMainMission } from './wake.js';

const MAIN = 'leadmain';
mkdirSync(agentDir(MAIN), { recursive: true });
writeFileSync(join(agentDir(MAIN), 'config.json'), JSON.stringify({ role: 'orchestrator', backend: 'claude' }));
writeFileSync(join(agentDir(MAIN), 'system-prompt.md'), MAIN);
setMainAgentName(MAIN);

function task(opts: { creator?: string | null; parent?: string; type?: 'code' | 'review' | 'merge' } = {}): string {
  const id = randomUUID();
  dbApi.createTask(id, `task ${id.slice(0, 8)}`, 'leadworker', {
    type: opts.type ?? 'code',
    ...(opts.creator ? { creatorMissionId: opts.creator } : {}),
    ...(opts.parent ? { parentTaskId: opts.parent } : {}),
  });
  return id;
}

test('a task created by a fresh mission of the main agent is led by that mission, in any case of its name (wrong: a recap to nobody)', () => {
  const fresh = randomUUID();
  // A real wake mission (channel `wake`): a person's conversation that is not their current one
  // leads nothing any more (way B, `wake-current-general.test.ts`).
  dbApi.createMission(fresh, 'LeadMain', 'wake mission', { channel: 'wake' });
  const code = task({ creator: fresh });
  assert.equal(leadingMainMission(dbApi.getTask(code)!)?.id, fresh);
  const merge = task({ type: 'merge', parent: task({ type: 'review', parent: code }) });
  assert.equal(leadingMainMission(dbApi.getTask(merge)!)?.id, fresh, 'climbed from the merge to the code task');
});

test('another orchestrator\'s task, or one whose creator is gone, has no leading main mission (wrong: a recap into a foreign conversation)', () => {
  const other = randomUUID();
  dbApi.createMission(other, 'someorchestrator', 'its own chat');
  assert.equal(leadingMainMission(dbApi.getTask(task({ creator: other }))!), null);
  assert.equal(leadingMainMission(dbApi.getTask(task())!), null);
});
