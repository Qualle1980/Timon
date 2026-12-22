import assert from 'node:assert/strict';
import test from 'node:test';
import { ALL_FILTER } from './kanban-filters';
import {
  formatWorkerJobTokens,
  missionRunStart,
  workerJobCards,
  workerJobCost,
  workerJobHelpers,
  workerJobOverdue,
  workerJobProgress,
  workerJobQuietMinutes,
  workerJobTitle,
  type WorkerJobMission,
} from './worker-jobs';

const projects = new Map<string, string | null>([
  ['coder', 'alpha'],
  ['ops', 'beta'],
  ['loose', null],
]);

function mission(partial: Partial<WorkerJobMission> & Pick<WorkerJobMission, 'id' | 'agent_name' | 'started_at'>): WorkerJobMission {
  return { status: 'running', ...partial };
}

test('workerJobCards lists running missions oldest first and skips wake', () => {
  const rows = workerJobCards(
    [
      mission({ id: 'm2', agent_name: 'coder', started_at: 200, title: 'Later' }),
      mission({ id: 'wake', agent_name: 'coder', started_at: 50, source_channel: 'wake', title: 'Wake' }),
      mission({ id: 'm1', agent_name: 'ops', started_at: 100, title: 'Earlier', backend: 'claude', model: 'claude-sonnet-4-5' }),
      mission({ id: 'done', agent_name: 'coder', started_at: 10, status: 'completed', title: 'Done' }),
    ],
    projects,
    null,
  );
  assert.deepEqual(rows.map((r) => r.missionId), ['m1', 'm2']);
  assert.equal(rows[0]?.modelLabel, 'sonnet');
  assert.equal(rows[0]?.backend, 'claude');
  assert.equal(rows[0]?.progress, null);
});

test('without a progress field the card has no percent', () => {
  const m = mission({ id: 'm1', agent_name: 'coder', started_at: 1, title: 'Ship' });
  assert.equal(workerJobProgress(m), null);
  const [card] = workerJobCards([m], projects, null);
  assert.ok(card);
  assert.equal(card.progress, null);
  assert.ok(!('pct' in (card.progress ?? {})));
});

test('progress_pct fills a percent bar; steps fill done/total', () => {
  assert.deepEqual(
    workerJobProgress(mission({ id: 'a', agent_name: 'coder', started_at: 1, progress_pct: 42.6 })),
    { kind: 'pct', pct: 43 },
  );
  assert.deepEqual(
    workerJobProgress(mission({ id: 'b', agent_name: 'coder', started_at: 1, progress_done: 2, progress_total: 8 })),
    { kind: 'steps', done: 2, total: 8, pct: 25 },
  );
  assert.deepEqual(
    workerJobProgress(mission({ id: 'c', agent_name: 'coder', started_at: 1, progress: { done: 1, total: 4 } })),
    { kind: 'steps', done: 1, total: 4, pct: 25 },
  );
  assert.equal(
    workerJobProgress(mission({ id: 'd', agent_name: 'coder', started_at: 1, progress_total: 0, progress_done: 1 })),
    null,
  );
});

test('estimated_end_at is kept only when it is a finite number', () => {
  const withEnd = workerJobCards(
    [mission({ id: 'm1', agent_name: 'coder', started_at: 1, estimated_end_at: 9_000 })],
    projects,
    null,
  );
  assert.equal(withEnd[0]?.estimatedEndAt, 9_000);
  assert.equal(withEnd[0]?.estimateSource, null);
  const without = workerJobCards(
    [mission({ id: 'm2', agent_name: 'coder', started_at: 1 })],
    projects,
    null,
  );
  assert.equal(without[0]?.estimatedEndAt, null);
});

test('estimate_source is kept only with a finite estimated_end_at', () => {
  const history = workerJobCards(
    [mission({ id: 'm1', agent_name: 'coder', started_at: 1, estimated_end_at: 9_000, estimate_source: 'history' })],
    projects,
    null,
  );
  assert.equal(history[0]?.estimateSource, 'history');
  const general = workerJobCards(
    [mission({ id: 'm2', agent_name: 'coder', started_at: 1, estimated_end_at: 9_000, estimate_source: 'general' })],
    projects,
    null,
  );
  assert.equal(general[0]?.estimateSource, 'general');
  const orphan = workerJobCards(
    [mission({ id: 'm3', agent_name: 'coder', started_at: 1, estimate_source: 'history' })],
    projects,
    null,
  );
  assert.equal(orphan[0]?.estimateSource, null);
});

test('workerJobOverdue is true only past the forecast end', () => {
  assert.equal(workerJobOverdue(null, 100), false);
  assert.equal(workerJobOverdue(100, 100), false);
  assert.equal(workerJobOverdue(100, 99), false);
  assert.equal(workerJobOverdue(100, 101), true);
});

test('the board project keeps its agents only; all keeps everything', () => {
  const missions = [
    mission({ id: 'm1', agent_name: 'coder', started_at: 1, title: 'A' }),
    mission({ id: 'm2', agent_name: 'ops', started_at: 2, title: 'B' }),
    mission({ id: 'm3', agent_name: 'loose', started_at: 3, title: 'C' }),
    mission({ id: 'm4', agent_name: 'stranger', started_at: 4, title: 'D' }),
  ];
  assert.deepEqual(workerJobCards(missions, projects, 'alpha').map((r) => r.missionId), ['m1']);
  assert.deepEqual(workerJobCards(missions, projects, 'beta').map((r) => r.missionId), ['m2']);
  assert.deepEqual(workerJobCards(missions, projects, 'gamma'), []);
  assert.equal(workerJobCards(missions, projects, ALL_FILTER).length, 4);
  assert.equal(workerJobCards(missions, projects, null).length, 4);
});

test('workerJobTitle prefers title, then task_title, then the brief', () => {
  assert.equal(workerJobTitle(mission({ id: '1', agent_name: 'coder', started_at: 1, title: 'Named' })), 'Named');
  assert.equal(workerJobTitle(mission({ id: '2', agent_name: 'coder', started_at: 1, task_title: 'Task' })), 'Task');
  assert.equal(
    workerJobTitle(mission({ id: '3', agent_name: 'coder', started_at: 1, mission: 'TASK_ID: x\n\nFix the build' })),
    'Fix the build',
  );
  assert.equal(workerJobTitle(mission({ id: '4', agent_name: 'coder', started_at: 1 })), 'coder');
});

test('without cost fields the card has no cost line', () => {
  const m = mission({ id: 'm1', agent_name: 'coder', started_at: 1, title: 'Ship' });
  assert.equal(workerJobCost(m), null);
  const [card] = workerJobCards([m], projects, null);
  assert.ok(card);
  assert.equal(card.cost, null);
});

test('cost_usd and tokens fill the cost line; subscription accounts keep tokens only', () => {
  assert.deepEqual(
    workerJobCost(mission({ id: 'a', agent_name: 'coder', started_at: 1, cost_usd: 0.42, tokens_in: 100_000, tokens_out: 20_000 })),
    { costUsd: 0.42, tokens: 120_000 },
  );
  assert.deepEqual(
    workerJobCost(mission({ id: 'b', agent_name: 'coder', started_at: 1, total_cost_usd: 1.5, input_tokens: 800 })),
    { costUsd: 1.5, tokens: 800 },
  );
  assert.deepEqual(
    workerJobCost(mission({ id: 'c', agent_name: 'coder', started_at: 1, tokens_in: 1200, tokens_out: 0 })),
    { costUsd: null, tokens: 1200 },
  );
  assert.equal(formatWorkerJobTokens(120_000), '120k');
  const [card] = workerJobCards(
    [mission({ id: 'd', agent_name: 'coder', started_at: 1, cost_usd: 0.42, tokens_in: 100_000, tokens_out: 20_000 })],
    projects,
    null,
  );
  assert.deepEqual(card?.cost, { costUsd: 0.42, tokens: 120_000 });
});

test('stalled_since marks the card; absent keeps it normal', () => {
  const stalledAt = 1_700_000_000_000;
  const [stalled] = workerJobCards(
    [mission({ id: 'm1', agent_name: 'coder', started_at: 1, stalled_since: stalledAt })],
    projects,
    null,
  );
  assert.equal(stalled?.stalledSince, stalledAt);
  assert.equal(workerJobQuietMinutes(stalledAt, stalledAt + 12 * 60_000), 12);
  assert.equal(workerJobQuietMinutes(stalledAt, stalledAt + 30_000), 1);
  const [plain] = workerJobCards(
    [mission({ id: 'm2', agent_name: 'coder', started_at: 1 })],
    projects,
    null,
  );
  assert.equal(plain?.stalledSince, null);
});

test('helpers are mapped; missing helpers are none', () => {
  assert.deepEqual(workerJobHelpers(mission({ id: 'm0', agent_name: 'coder', started_at: 1 })), []);
  assert.deepEqual(workerJobHelpers(mission({ id: 'm0b', agent_name: 'coder', started_at: 1, helpers: null })), []);
  assert.deepEqual(workerJobHelpers(mission({ id: 'm0c', agent_name: 'coder', started_at: 1, helpers: [] })), []);
  const [card] = workerJobCards(
    [mission({
      id: 'm1',
      agent_name: 'coder',
      started_at: 1,
      helpers: [
        {
          task_id: 'h2',
          subagent_type: 'helfer',
          description: 'Fix tests',
          started_at: 200,
          step: 'Running npm test',
          tokens: 900,
          model: 'claude-sonnet-5-6',
        },
        {
          task_id: 'h1',
          subagent_type: 'leser',
          description: 'Read the board',
          started_at: 100,
          step: null,
          tokens: null,
        },
        { task_id: '', subagent_type: 'x', description: 'bad', started_at: 50 },
      ],
    })],
    projects,
    null,
  );
  assert.ok(card);
  assert.equal(card.generalHelpers, false);
  assert.deepEqual(card.helpers, [
    {
      taskId: 'h1',
      role: 'leser',
      description: 'Read the board',
      startedAt: 100,
      step: null,
      tokens: null,
      model: null,
    },
    {
      taskId: 'h2',
      role: 'helfer',
      description: 'Fix tests',
      startedAt: 200,
      step: 'Running npm test',
      tokens: 900,
      model: 'Sonnet 5.6',
    },
  ]);
});

test('a projectless chat mission running helpers stays on a project board; without helpers it is hidden', () => {
  const helper = { task_id: 'h1', subagent_type: 'frontend-pruefer', description: 'Check tres', started_at: 60, step: 'Clicking' };
  const bare = workerJobCards([mission({ id: 'chat', agent_name: 'loose', started_at: 50, title: 'Chat' })], projects, 'alpha');
  assert.deepEqual(bare, []);
  const [card] = workerJobCards(
    [mission({ id: 'chat2', agent_name: 'loose', started_at: 50, title: 'Chat', helpers: [helper] })],
    projects,
    'alpha',
  );
  assert.ok(card);
  assert.equal(card.helpers.length, 1);
  assert.equal(card.helpers[0]?.role, 'frontend-pruefer');
  // An agent of ANOTHER project keeps its board, helpers or not.
  const other = workerJobCards(
    [mission({ id: 'ops1', agent_name: 'ops', started_at: 50, title: 'Ops', helpers: [helper] })],
    projects,
    'alpha',
  );
  assert.deepEqual(other, []);
});

test('a wake mission with helpers becomes a General card; without helpers it stays hidden', () => {
  const bare = workerJobCards(
    [mission({ id: 'wake', agent_name: 'coder', started_at: 50, source_channel: 'wake', title: 'Wake' })],
    projects,
    'alpha',
  );
  assert.deepEqual(bare, []);
  const [card] = workerJobCards(
    [mission({
      id: 'wake2',
      agent_name: 'coder',
      started_at: 50,
      source_channel: 'wake',
      title: 'Wake',
      helpers: [{
        task_id: 'h1',
        subagent_type: 'frontend-pruefer',
        description: 'Check the UI',
        started_at: 60,
        step: 'Clicking',
      }],
    })],
    projects,
    'gamma',
  );
  assert.ok(card);
  assert.equal(card.generalHelpers, true);
  assert.equal(card.title, 'General');
  assert.equal(card.helpers.length, 1);
  assert.equal(card.helpers[0]?.role, 'frontend-pruefer');
});

test('a board waiting for a new project lists the work of agents of no project only', () => {
  const missions = [
    mission({ id: 'm1', agent_name: 'coder', started_at: 1, title: 'A' }),
    mission({ id: 'm2', agent_name: 'ops', started_at: 2, title: 'B' }),
    mission({ id: 'm3', agent_name: 'loose', started_at: 3, title: 'C' }),
    mission({ id: 'm4', agent_name: 'stranger', started_at: 4, title: 'D' }),
  ];
  // The General's own chat (no project) stays; a project's workers and an agent the map does not know do not.
  assert.deepEqual(workerJobCards(missions, projects, null, true).map((r) => r.missionId), ['m3']);
  // Without the flag nothing changes.
  assert.equal(workerJobCards(missions, projects, null, false).length, 4);
  // Before the agent map is read, nothing is known to be project-less: nothing is shown.
  assert.deepEqual(workerJobCards(missions, new Map(), null, true), []);
});

test('a Jobs card of an old chat counts from the turn running now', () => {
  const [card] = workerJobCards([
    mission({ id: 'old', agent_name: 'coder', started_at: 1_000, turn_active: true, turn_started_at: 900_000 }),
  ], projects, ALL_FILTER);
  assert.equal(card?.startedAt, 900_000);
});

test('missionRunStart: the running turn, else the mission\'s start', () => {
  assert.equal(missionRunStart({ started_at: 1, turn_active: true, turn_started_at: 50 }), 50);
  assert.equal(missionRunStart({ started_at: 1, turn_active: false, turn_started_at: 50 }), 1, 'no turn running');
  assert.equal(missionRunStart({ started_at: 1, turn_active: true, turn_started_at: null }), 1);
  assert.equal(missionRunStart({ started_at: 1 }), 1, 'an older daemon');
});

test('a helper row names the model that answered, with its version', () => {
  const rows = workerJobHelpers(mission({ id: 'v', agent_name: 'coder', started_at: 1, helpers: [
    { task_id: 'a', subagent_type: 'bauer', description: '', started_at: 1, model: 'claude-sonnet-5-6' },
    { task_id: 'b', subagent_type: 'leser', description: '', started_at: 2, model: 'gpt-5.5' },
    { task_id: 'c', subagent_type: 'leser', description: '', started_at: 3 },
  ] }));
  assert.deepEqual(rows.map((r) => r.model), ['Sonnet 5.6', 'gpt-5.5', null]);
});
