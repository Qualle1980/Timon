/**
 * External helpers use the cockpit line and the Jobs cards that already
 * exist. The wire state is translated here; a path, a prompt or a command
 * on the helper object does not reach the card.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { boardActivity } from './board-activity';
import { workerJobCards, workerJobChatMission, workerJobHelpers, type WorkerJobMission } from './worker-jobs';

const NOW = 10 * 60_000;

function mission(helpers: WorkerJobMission['helpers'], status = 'running'): WorkerJobMission {
  return {
    id: 'external-helpers',
    agent_name: 'Jarvis',
    status,
    source_channel: 'wake',
    started_at: NOW - 4 * 60_000,
    helpers,
  };
}

test('a working external helper is one job on the line and a General card in Jobs', () => {
  const row = mission([{
    task_id: 'live',
    subagent_type: 'RUNNING',
    description: 'alpha-widget',
    started_at: NOW - 4 * 60_000,
    worktree: 'LEAK-PATH',
    prompt: 'LEAK-PROMPT',
    command: 'LEAK-CMD',
  } as WorkerJobMission['helpers'] extends readonly (infer H)[] | null | undefined ? H : never]);
  const act = boardActivity([row], NOW);
  assert.equal(act.kind, 'busy');
  if (act.kind !== 'busy') return;
  assert.equal(act.total, 1);
  assert.equal(act.latest.kind, 'helper');
  assert.equal(act.latest.role, 'Running');
  assert.equal(act.latest.text, 'alpha-widget');
  assert.equal(act.latest.agent, 'Jarvis');
  assert.equal(act.minutes, 4);
  assert.equal(JSON.stringify(act).includes('LEAK'), false);

  const cards = workerJobCards([row], new Map(), 'alpha');
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.generalHelpers, true);
  assert.equal(cards[0]?.helpers[0]?.role, 'Running');
  assert.equal(cards[0]?.helpers[0]?.description, 'alpha-widget');
  assert.equal(cards[0]?.helpers[0]?.tokens, null);
  assert.equal(cards[0]?.helpers[0]?.step, null);
  assert.equal(JSON.stringify(cards).includes('LEAK'), false);
  // The row is no stored mission: its card opens the agent's chat, not a 404.
  assert.equal(workerJobChatMission(cards[0]!), null);
  assert.equal(workerJobChatMission({ missionId: 'm-1' }), 'm-1');

  assert.equal(workerJobHelpers(mission([{ task_id: 'c', subagent_type: 'TESTING', description: 'checks', started_at: 1 }]))[0]?.role, 'Checking');
  assert.equal(workerJobHelpers(mission([{ task_id: 'r', subagent_type: 'REVISING', description: 'fixes', started_at: 1 }]))[0]?.role, 'Revising');
});

test('a finished mission and an empty list leave the line idle', () => {
  const done = mission(
    [{ task_id: 'live', subagent_type: 'RUNNING', description: 'alpha-widget', started_at: NOW }],
    'completed',
  );
  assert.deepEqual(boardActivity([], NOW), { kind: 'idle' });
  assert.deepEqual(boardActivity([done], NOW), { kind: 'idle' });
  assert.deepEqual(workerJobCards([done], new Map(), null), []);
});
