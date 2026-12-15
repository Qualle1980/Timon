import assert from 'node:assert/strict';
import test from 'node:test';
import { boardActivity, workerSeats } from './board-activity';
import type { Place, PlaceBoard } from './places';
import type { WorkerJobMission } from './worker-jobs';

const NOW = 10 * 60_000;
const m = (p: Partial<WorkerJobMission> & Pick<WorkerJobMission, 'id' | 'agent_name' | 'started_at'>): WorkerJobMission => ({ status: 'running', ...p });
const helper = (id: string, startedAt: number, extra: Record<string, unknown> = {}) => ({
  task_id: id, subagent_type: 'sonnet', description: `Job ${id}`, started_at: startedAt, ...extra,
});

test('nothing running reads as idle', () => {
  assert.deepEqual(boardActivity([], NOW), { kind: 'idle' });
  assert.deepEqual(boardActivity([m({ id: 'a', agent_name: 'x', started_at: 0, status: 'completed' })], NOW), { kind: 'idle' });
});

test('one helper counts once and the line describes it with its own minutes', () => {
  const act = boardActivity([
    m({ id: 'g', agent_name: 'Jarvis', started_at: 0, helpers: [helper('h', 4 * 60_000, { subagent_type: 'frontend-pruefer', step: 'Bash' })] }),
  ], NOW);
  assert.equal(act.kind, 'busy');
  if (act.kind !== 'busy') return;
  assert.equal(act.total, 1);
  assert.equal(act.latest.role, 'frontend-pruefer');
  assert.equal(act.latest.text, 'Bash');
  assert.equal(act.latest.agent, 'Jarvis');
  assert.equal(act.minutes, 6);
});

test('three helpers of one mission are three jobs, newest first, the mission not counted again', () => {
  const act = boardActivity([
    m({ id: 'g', agent_name: 'Jarvis', started_at: 0, helpers: [helper('a', 1 * 60_000), helper('b', 5 * 60_000), helper('c', 3 * 60_000)] }),
  ], NOW);
  assert.equal(act.kind, 'busy');
  if (act.kind !== 'busy') return;
  assert.equal(act.total, 3);
  assert.deepEqual(act.items.map((i) => i.key), ['helper:b', 'helper:c', 'helper:a']);
  assert.equal(act.latest.text, 'Job b');
  assert.equal(act.minutes, 5);
});

test('helpers plus a worker mission without helpers add up', () => {
  const act = boardActivity([
    m({ id: 'g', agent_name: 'Jarvis', started_at: 0, helpers: [helper('a', 2 * 60_000), helper('b', 4 * 60_000)] }),
    m({ id: 'w', agent_name: 'worker-1', started_at: 8 * 60_000, title: 'Build stage 2' }),
  ], NOW);
  assert.equal(act.kind, 'busy');
  if (act.kind !== 'busy') return;
  assert.equal(act.total, 3);
  assert.equal(act.latest.kind, 'mission');
  assert.equal(act.latest.text, 'Build stage 2');
  assert.equal(act.minutes, 2);
});

test('a wake mission without helpers is no job, a finished mission neither', () => {
  const act = boardActivity([
    m({ id: 'wake', agent_name: 'Jarvis', started_at: 0, source_channel: 'wake' }),
    m({ id: 'done', agent_name: 'x', started_at: 0, status: 'completed' }),
  ], NOW);
  assert.deepEqual(act, { kind: 'idle' });
});

const place = (id: Place['id'], state: Place['state'], lock: Place['lock'] = null): Place => ({
  id, kind: id === 'g' ? 'general' : 'worker', state, since: null, lock, mission: null, hidden: false,
});
const board = (places: Place[]): PlaceBoard => ({ mode: 'count', computedAt: 0, generalIdleLimitMs: 0, places });

test('worker places: 0 of 3 taken is shown as 0/3, the General place is left out', () => {
  assert.deepEqual(workerSeats(board([place('g', 'working'), place('w1', 'free'), place('w2', 'free'), place('w3', 'free')])), { used: 0, total: 3 });
});

test('worker places: 2 of 3 taken, working and idle both hold a place', () => {
  assert.deepEqual(workerSeats(board([place('g', 'free'), place('w1', 'working'), place('w2', 'idle'), place('w3', 'free')])), { used: 2, total: 3 });
});

test('worker places: the total follows the daemon, places past the ceiling are not offered', () => {
  const locked = (cause: 'over_limit' | 'not_configured') => place('w3', 'locked', { cause, reason: null });
  assert.deepEqual(workerSeats(board([place('w1', 'working'), place('w2', 'free'), locked('over_limit')])), { used: 1, total: 2 });
  assert.deepEqual(workerSeats(board([place('w1', 'free'), locked('not_configured')])), { used: 0, total: 1 });
  // A broker-locked place is still offered, only not taken.
  assert.deepEqual(workerSeats(board([place('w1', 'locked', { cause: 'locked', reason: 'x' }), place('w2', 'free')])), { used: 0, total: 2 });
});

test('worker places: unknown is null, never 0', () => {
  assert.equal(workerSeats(null), null);
  assert.equal(workerSeats(board([place('g', 'free')])), null);
});
