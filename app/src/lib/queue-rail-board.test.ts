/**
 * The Tasks rail on `/general` follows the board's project choice: "All
 * projects" keeps every queue, a focus narrows it — never the rail's own
 * remembered pick.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveBoardProject, type BoardScope } from './board-project';
import { ALL_FILTER } from './kanban-filters';
import { filterQueueByProject, filterQueueForNewProject } from './queue-rail-filter';

const projectByAgent = new Map<string, string | null>([
  ['timon.coder', 'timon'],
  ['timon-test.coder', 'timon-test'],
]);
const missions = [
  { id: 'm1', agent_name: 'timon.coder' },
  { id: 'm2', agent_name: 'timon-test.coder' },
];
const tasks = [
  { id: 't1', agent_name: 'timon.coder', project: 'timon' },
  { id: 't2', agent_name: 'timon-test.coder', project: 'timon-test' },
];

function scopeSlug(chat: string | null, board: BoardScope, picked: string): string {
  return resolveBoardProject(chat, board, picked) ?? ALL_FILTER;
}

test('on /general with All projects, the rail ignores a remembered project pick', () => {
  const slug = scopeSlug(null, { kind: 'all' }, 'timon');
  assert.equal(slug, ALL_FILTER);
  const out = filterQueueByProject(missions, tasks, slug, projectByAgent);
  assert.equal(out.missions.length, 2);
  assert.equal(out.tasks.length, 2);
});

test('on /general focused on a project, only that project\'s queue shows', () => {
  const slug = scopeSlug(null, { kind: 'one', project: 'timon-test' }, 'timon');
  assert.equal(slug, 'timon-test');
  const out = filterQueueByProject(missions, tasks, slug, projectByAgent);
  assert.deepEqual(out.missions.map((m) => m.id), ['m2']);
  assert.deepEqual(out.tasks.map((t) => t.id), ['t2']);
});

test('off the board, the rail\'s own pick still stands', () => {
  assert.equal(scopeSlug(null, { kind: 'off' }, 'timon'), 'timon');
  assert.equal(scopeSlug(null, { kind: 'off' }, ALL_FILTER), ALL_FILTER);
});

test('on a board waiting for a new project the rail lists the General\'s own running work and no queued task', () => {
  const byAgent = new Map<string, string | null>([...projectByAgent, ['nova', null]]);
  const running = [...missions, { id: 'm3', agent_name: 'nova' }, { id: 'm4', agent_name: 'stranger' }];
  const queued = [...tasks, { id: 't3', agent_name: 'nova', project: null }];
  assert.equal(scopeSlug(null, { kind: 'new' }, 'timon'), ALL_FILTER, 'the rail\'s own pick does not stand');
  const out = filterQueueForNewProject(running, queued, byAgent);
  assert.deepEqual(out.missions.map((m) => m.id), ['m3']);
  assert.deepEqual(out.tasks, []);
});
