import assert from 'node:assert/strict';
import test from 'node:test';
import { blockerRows, taskHref, taskIdFromSearch, type BlockedTask } from './blockers';
import { ALL_FILTER } from './kanban-filters';

const projects = new Map<string, string | null>([['dev', 'alpha'], ['ops', 'beta'], ['loose', null]]);
const FALLBACK = 'No reason given';

const task = (id: string, agent: string, at: number, reason: string | null = `reason ${id}`, extra: Partial<BlockedTask> = {}): BlockedTask => ({
  id, title: `Task ${id}`, agent_name: agent, status: 'BLOCKED', updated_at: at, blocked_reason: reason, ...extra,
});

test('one row per blocked task, the oldest block first, with title, agent and reason', () => {
  const rows = blockerRows([task('t1', 'dev', 300), task('t2', 'ops', 100), task('t3', 'dev', 200)], projects, null, { fallback: FALLBACK });
  assert.deepEqual(rows.map((r) => r.taskId), ['t2', 't3', 't1']);
  assert.deepEqual(rows[0], { taskId: 't2', title: 'Task t2', agent: 'ops', reason: 'reason t2', since: 100 });
});

test('an empty reason gets the fallback text', () => {
  const rows = blockerRows([task('a', 'dev', 1, null), task('b', 'dev', 2, '   '), task('c', 'dev', 3, '')], projects, null, { fallback: FALLBACK });
  assert.deepEqual(rows.map((r) => r.reason), [FALLBACK, FALLBACK, FALLBACK]);
});

test('the reason is read through the code the daemon wrote, and falls back when that reads empty', () => {
  const read = (code: unknown, text: string) => (code === 'known' ? 'translated' : code === 'blank' ? ' ' : text);
  const rows = blockerRows(
    [task('a', 'dev', 1, 'english', { blocked_reason_code: 'known' }), task('b', 'dev', 2, 'english', { blocked_reason_code: 'blank' }), task('c', 'dev', 3, 'plain')],
    projects, null, { fallback: FALLBACK, readReason: read },
  );
  assert.deepEqual(rows.map((r) => r.reason), ['translated', FALLBACK, 'plain']);
});

test('the project filter follows the task\'s own project, else its agent\'s; "all" keeps everything', () => {
  const tasks = [task('t1', 'dev', 1), task('t2', 'ops', 2), task('t3', 'loose', 3), task('t4', 'stranger', 4), task('t5', 'ops', 5, 'x', { project: 'alpha' })];
  assert.deepEqual(blockerRows(tasks, projects, 'alpha', { fallback: FALLBACK }).map((r) => r.taskId), ['t1', 't5']);
  assert.deepEqual(blockerRows(tasks, projects, 'beta', { fallback: FALLBACK }).map((r) => r.taskId), ['t2']);
  assert.deepEqual(blockerRows(tasks, projects, 'gamma', { fallback: FALLBACK }), []);
  assert.equal(blockerRows(tasks, projects, ALL_FILTER, { fallback: FALLBACK }).length, 5);
  assert.equal(blockerRows(tasks, projects, null, { fallback: FALLBACK }).length, 5);
});

test('a task the list returns in another status has no row', () => {
  const rows = blockerRows([task('t1', 'dev', 1, 'x', { status: 'PENDING' }), task('t2', 'dev', 2)], projects, null, { fallback: FALLBACK });
  assert.deepEqual(rows.map((r) => r.taskId), ['t2']);
});

test('a row opens the task on the board, and the board reads the task back from its address', () => {
  assert.equal(taskHref('abc'), '/kanban?task=abc');
  assert.equal(taskHref('a b/c'), '/kanban?task=a%20b%2Fc');
  assert.equal(taskIdFromSearch('?task=a%20b%2Fc'), 'a b/c');
  assert.equal(taskIdFromSearch('?other=1'), null);
  assert.equal(taskIdFromSearch('?task=%20'), null);
  assert.equal(taskIdFromSearch(''), null);
});
