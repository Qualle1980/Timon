import assert from 'node:assert/strict';
import test from 'node:test';
import { boardActivity } from './board-activity';
import type { WorkerJobMission } from './worker-jobs';

const NOW = 10 * 60_000;
const m = (p: Partial<WorkerJobMission> & Pick<WorkerJobMission, 'id' | 'agent_name' | 'started_at'>): WorkerJobMission => ({ status: 'running', ...p });

test('nothing running reads as idle', () => {
  assert.deepEqual(boardActivity([], NOW), { kind: 'idle' });
  assert.deepEqual(boardActivity([m({ id: 'a', agent_name: 'x', started_at: 0, status: 'completed' })], NOW), { kind: 'idle' });
});

test('a mission running a helper wins, with the helper\'s step and its own minutes', () => {
  const act = boardActivity([
    m({ id: 'w', agent_name: 'worker-1', started_at: 9 * 60_000, title: 'Build stage 2' }),
    m({
      id: 'g', agent_name: 'Jarvis', started_at: 0, title: 'Check tres',
      helpers: [{ task_id: 'h', subagent_type: 'frontend-pruefer', description: 'Check tres', started_at: 4 * 60_000, step: 'Bash' }],
    }),
  ], NOW);
  assert.equal(act.kind, 'busy');
  if (act.kind !== 'busy') return;
  assert.equal(act.agent, 'Jarvis');
  assert.deepEqual(act.helper, { role: 'frontend-pruefer', step: 'Bash', description: 'Check tres' });
  assert.equal(act.minutes, 6);
  assert.equal(act.more, 1);
});

test('without helpers the most recent mission is shown with its title', () => {
  const act = boardActivity([
    m({ id: 'old', agent_name: 'worker-1', started_at: 0, title: 'Old' }),
    m({ id: 'new', agent_name: 'worker-2', started_at: 8 * 60_000, title: 'New one' }),
  ], NOW);
  assert.equal(act.kind, 'busy');
  if (act.kind !== 'busy') return;
  assert.equal(act.agent, 'worker-2');
  assert.equal(act.helper, null);
  assert.equal(act.title, 'New one');
  assert.equal(act.minutes, 2);
});
