import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { unknownAgents } from './agent-projects';

test('a worker created after the map was read is unknown, a known one is not', () => {
  const map = new Map<string, string | null>([['Jarvis', null], ['salon.store', 'salon']]);
  assert.deepEqual(unknownAgents(map, ['Jarvis', 'salon.store', 'salon.slots', 'salon.slots', '']), ['salon.slots']);
  assert.deepEqual(unknownAgents(map, []), []);
});

test('both project panels read the agent map through the refreshing hook, not once on mount', () => {
  // Livetest 9 (09/12/2026): the queue rail and the jobs panel read /api/ui/agents once and hid
  // every worker the General created afterwards.
  for (const file of ['../app/agents/queue-rail.tsx', '../plugins-client/kanban/worker-jobs-panel.tsx']) {
    const src = readFileSync(join(__dirname, file), 'utf8');
    assert.match(src, /useAgentProjects\(/, `${file} uses useAgentProjects`);
    assert.doesNotMatch(src, /sharedGet\('\/api\/ui\/agents'\)/, `${file} no longer reads the agents once`);
  }
});
