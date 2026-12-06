import assert from 'node:assert/strict';
import test from 'node:test';
import {
  prWorkingByMission,
  prWorkingMarks,
  type PrWorkingMission,
  type PrWorkingPull,
  type PrWorkingTask,
} from './pr-working';

const mission = (partial: Partial<PrWorkingMission> & Pick<PrWorkingMission, 'id' | 'agent_name'>): PrWorkingMission => ({
  status: 'running',
  ...partial,
});

const pull = (number: number, links: PrWorkingPull['links']): PrWorkingPull => ({ number, links });

test('a PR with no matching running mission has no mark', () => {
  const marks = prWorkingMarks(
    [pull(7, { series_id: 's1', pilot_mission_id: null })],
    [mission({ id: 'm1', agent_name: 'coder', task_id: 't-other' })],
    [{ id: 't-other', series_id: 'other', status: 'IN_PROGRESS' }],
  );
  assert.equal(marks.size, 0);
});

test('a PR with no links is never marked', () => {
  const marks = prWorkingMarks(
    [pull(3, null), pull(4, undefined)],
    [mission({ id: 'm1', agent_name: 'coder', task_id: 't1' })],
    [{ id: 't1', series_id: 's1', status: 'IN_PROGRESS' }],
  );
  assert.equal(marks.size, 0);
});

test('the running pilot mission marks its pull request', () => {
  const marks = prWorkingMarks(
    [pull(12, { series_id: 's1', pilot_mission_id: 'pilot-1' })],
    [mission({ id: 'pilot-1', agent_name: 'orch', task_id: null })],
    [],
  );
  assert.deepEqual(marks.get(12), { pullNumber: 12, agent: 'orch', missionId: 'pilot-1' });
});

test('a worker on the PR series marks the row when the pilot is idle', () => {
  const marks = prWorkingMarks(
    [pull(9, { series_id: 'series-a', pilot_mission_id: 'gone' })],
    [
      mission({ id: 'wake', agent_name: 'orch', source_channel: 'wake', task_id: 't0' }),
      mission({ id: 'm-worker', agent_name: 'alpha.coder', task_id: 't1' }),
      mission({ id: 'done', agent_name: 'alpha.coder', status: 'completed', task_id: 't1' }),
    ],
    [{ id: 't1', series_id: 'series-a', status: 'IN_PROGRESS' }],
  );
  assert.deepEqual(marks.get(9), { pullNumber: 9, agent: 'alpha.coder', missionId: 'm-worker' });
});

test('the pilot wins over another worker on the same series', () => {
  const marks = prWorkingMarks(
    [pull(1, { series_id: 's', pilot_mission_id: 'pilot' })],
    [
      mission({ id: 'pilot', agent_name: 'orch', task_id: 't-pilot' }),
      mission({ id: 'm2', agent_name: 'coder', task_id: 't2' }),
    ],
    [
      { id: 't-pilot', series_id: 's', status: 'IN_PROGRESS' },
      { id: 't2', series_id: 's', status: 'IN_PROGRESS' },
    ],
  );
  assert.equal(marks.get(1)?.missionId, 'pilot');
  assert.equal(marks.get(1)?.agent, 'orch');
});

test('an IN_PROGRESS task on another series does not mark the PR', () => {
  const tasks: PrWorkingTask[] = [{ id: 't1', series_id: 'elsewhere', status: 'IN_PROGRESS' }];
  const marks = prWorkingMarks(
    [pull(2, { series_id: 'wanted', pilot_mission_id: null })],
    [mission({ id: 'm1', agent_name: 'coder', task_id: 't1' })],
    tasks,
  );
  assert.ok(!marks.has(2));
});

test('prWorkingByMission links a Jobs card only when the PR match has a url', () => {
  const pulls: PrWorkingPull[] = [
    { number: 12, url: 'https://github.com/acme/app/pull/12', links: { series_id: 's1', pilot_mission_id: 'pilot-1' } },
    { number: 13, url: null, links: { series_id: 's2', pilot_mission_id: 'pilot-2' } },
  ];
  const byMission = prWorkingByMission(
    pulls,
    [
      mission({ id: 'pilot-1', agent_name: 'orch' }),
      mission({ id: 'pilot-2', agent_name: 'orch' }),
      mission({ id: 'other', agent_name: 'coder', task_id: 't-x' }),
    ],
    [],
  );
  assert.deepEqual(byMission.get('pilot-1'), { number: 12, url: 'https://github.com/acme/app/pull/12' });
  assert.ok(!byMission.has('pilot-2'));
  assert.ok(!byMission.has('other'));
});
