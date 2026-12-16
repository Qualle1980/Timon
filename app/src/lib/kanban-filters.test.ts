import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  ALL_FILTER,
  DEFAULT_KANBAN_FILTERS,
  KANBAN_FILTERS_KEY,
  agentOptions,
  boardTaskQuery,
  filterBoardTasks,
  filterTodoItems,
  filtersHideAllTasks,
  isFiltered,
  projectOptions,
  readKanbanFilters,
  withBoardPick,
  dropUnknownProject,
  projectHidesAllTasks,
  taskProject,
  withProject,
  writeKanbanFilters,
} from './kanban-filters';

const agents = [
  { name: 'alpha.coder', project: 'alpha' },
  { name: 'alpha.reviewer', project: 'alpha' },
  { name: 'beta.coder', project: 'beta' },
  { name: 'loose', project: null },
];
const projectByAgent = new Map(agents.map((a) => [a.name, a.project]));
const tasks = [
  { id: 'a1', agent_name: 'alpha.coder' },
  { id: 'a2', agent_name: 'alpha.reviewer' },
  { id: 'b1', agent_name: 'beta.coder' },
  // Created with --project alpha on an agent of another project.
  { id: 'pinned', agent_name: 'beta.coder', project: 'alpha' },
  { id: 'orphan', agent_name: 'loose' },
];
const ids = (rows: { id: string }[]) => rows.map((t) => t.id);

class MemoryStorage {
  values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}

test('a task\'s project is its own, else its agent\'s', () => {
  assert.equal(taskProject(tasks[0]!, projectByAgent), 'alpha');
  assert.equal(taskProject(tasks[3]!, projectByAgent), 'alpha');
  assert.equal(taskProject(tasks[4]!, projectByAgent), null);
  assert.equal(taskProject({ agent_name: 'gone' }, projectByAgent), null);
});

test('no filter keeps every task', () => {
  assert.deepEqual(ids(filterBoardTasks(tasks, DEFAULT_KANBAN_FILTERS, projectByAgent)), ids(tasks));
  assert.equal(isFiltered(DEFAULT_KANBAN_FILTERS), false);
});

test('a remembered filter that matches no task is an empty-board state with Reset filters', () => {
  const lonely = { agent: ALL_FILTER, project: 'ghost', q: '' };
  const visible = filterBoardTasks(tasks, lonely, projectByAgent);
  assert.equal(visible.length, 0);
  assert.equal(filtersHideAllTasks(lonely, visible.length), true);
  assert.equal(filtersHideAllTasks(DEFAULT_KANBAN_FILTERS, 0), false, 'an unfiltered empty board is not a filter miss');
  assert.equal(filtersHideAllTasks(lonely, 3), false, 'matching cards are not a miss');
});

test('the Kanban page keeps native columns and offers Reset filters when a filter hides every task', () => {
  const page = readFileSync(join(process.cwd(), 'src', 'plugins-client', 'kanban', 'kanban-page.tsx'), 'utf8');
  assert.match(page, /filtersHideAllTasks\(filters, filtered\.length\)/);
  assert.match(page, /data-kanban-filter-empty/);
  assert.match(page, /kanbanPage\.filterHidesAll/);
  assert.match(page, /COLUMNS\.map\(\(col\) =>/);
  assert.equal((page.match(/COLUMNS\.map/g) ?? []).length, 1, 'native columns stay one always-on map');
});

test('the project filter alone keeps that project\'s tasks, explicit project included', () => {
  const filters = { agent: ALL_FILTER, project: 'alpha', q: '' };
  assert.deepEqual(ids(filterBoardTasks(tasks, filters, projectByAgent)), ['a1', 'a2', 'pinned']);
  assert.deepEqual(ids(filterBoardTasks(tasks, { agent: ALL_FILTER, project: 'beta', q: '' }, projectByAgent)), ['b1']);
});

test('agent and project combine', () => {
  assert.deepEqual(ids(filterBoardTasks(tasks, { agent: 'alpha.coder', project: 'alpha', q: '' }, projectByAgent)), ['a1']);
  assert.deepEqual(ids(filterBoardTasks(tasks, { agent: 'beta.coder', project: 'alpha', q: '' }, projectByAgent)), ['pinned']);
  assert.deepEqual(ids(filterBoardTasks(tasks, { agent: 'beta.coder', project: ALL_FILTER, q: '' }, projectByAgent)), ['b1', 'pinned']);
});

test('the query asks the daemon for the same DONE window', () => {
  assert.equal(boardTaskQuery(20, DEFAULT_KANBAN_FILTERS), 'done_limit=20');
  assert.equal(boardTaskQuery(40, { agent: ALL_FILTER, project: 'alpha', q: '' }), 'done_limit=40&done_project=alpha');
  assert.equal(
    boardTaskQuery(20, { agent: 'alpha.coder', project: 'alpha', q: '' }),
    'done_limit=20&done_agent=alpha.coder&done_project=alpha',
  );
});

test('options: projects of agents and tasks, agents of the chosen project, current choice kept', () => {
  assert.deepEqual(projectOptions(agents, tasks, DEFAULT_KANBAN_FILTERS), ['alpha', 'beta']);
  assert.deepEqual(
    projectOptions(agents, [{ agent_name: 'loose', project: 'gamma' }], { agent: ALL_FILTER, project: 'retired', q: '' }),
    ['alpha', 'beta', 'gamma', 'retired'],
  );
  assert.deepEqual(agentOptions(agents, DEFAULT_KANBAN_FILTERS), agents.map((a) => a.name));
  assert.deepEqual(agentOptions(agents, { agent: ALL_FILTER, project: 'alpha', q: '' }), ['alpha.coder', 'alpha.reviewer']);
  assert.deepEqual(agentOptions(agents, { agent: 'deleted.agent', project: 'alpha', q: '' }), ['alpha.coder', 'alpha.reviewer', 'deleted.agent']);
});

test('choosing a project keeps an agent of that project and drops another', () => {
  assert.deepEqual(withProject({ agent: 'alpha.coder', project: ALL_FILTER, q: '' }, 'alpha', agents), { agent: 'alpha.coder', project: 'alpha', q: '' });
  assert.deepEqual(withProject({ agent: 'beta.coder', project: ALL_FILTER, q: '' }, 'alpha', agents), { agent: ALL_FILTER, project: 'alpha', q: '' });
  assert.deepEqual(withProject({ agent: 'beta.coder', project: 'alpha', q: '' }, ALL_FILTER, agents), { agent: 'beta.coder', project: ALL_FILTER, q: '' });
});

test('the choice persists, and a reset clears it', () => {
  const storage = new MemoryStorage();
  assert.deepEqual(readKanbanFilters(storage), DEFAULT_KANBAN_FILTERS);
  writeKanbanFilters(storage, { agent: 'alpha.coder', project: 'alpha', q: 'x' });
  // The project is the cockpit's pick on opening, so it is not remembered here.
  assert.deepEqual(readKanbanFilters(storage), { agent: 'alpha.coder', project: ALL_FILTER, q: 'x' });

  writeKanbanFilters(storage, { agent: ALL_FILTER, project: 'alpha', q: '' });
  assert.equal(storage.getItem(KANBAN_FILTERS_KEY), null, 'a project alone leaves nothing behind');
  writeKanbanFilters(storage, { agent: 'alpha.coder', project: ALL_FILTER, q: '' });

  writeKanbanFilters(storage, DEFAULT_KANBAN_FILTERS);
  assert.equal(storage.getItem(KANBAN_FILTERS_KEY), null, 'a reset leaves nothing behind');
  assert.deepEqual(readKanbanFilters(storage), DEFAULT_KANBAN_FILTERS);
});

test('a corrupt or refused storage means no filter', () => {
  const storage = new MemoryStorage();
  storage.setItem(KANBAN_FILTERS_KEY, '{not json');
  assert.deepEqual(readKanbanFilters(storage), DEFAULT_KANBAN_FILTERS);
  storage.setItem(KANBAN_FILTERS_KEY, JSON.stringify({ agent: 42, project: '', q: '' }));
  assert.deepEqual(readKanbanFilters(storage), DEFAULT_KANBAN_FILTERS);
  const refusing = {
    getItem(): string | null { throw new Error('SecurityError'); },
    setItem(): void { throw new Error('QuotaExceededError'); },
    removeItem(): void { throw new Error('SecurityError'); },
  };
  assert.deepEqual(readKanbanFilters(refusing), DEFAULT_KANBAN_FILTERS);
  assert.doesNotThrow(() => writeKanbanFilters(refusing, { agent: ALL_FILTER, project: 'alpha', q: '' }));
  assert.deepEqual(readKanbanFilters(null), DEFAULT_KANBAN_FILTERS);
});

test('the keyword matches id, title, agent and description, case-insensitively', () => {
  const rows = [
    { id: 'a1', agent_name: 'alpha.coder', title: 'Fix Login flow' },
    { id: 'b1', agent_name: 'beta.coder', title: 'Docs', description: 'mentions the LOGIN page' },
    { id: 'c1', agent_name: 'loose', title: 'Other' },
  ];
  const withQ = (q: string) => ({ ...DEFAULT_KANBAN_FILTERS, q });
  assert.deepEqual(ids(filterBoardTasks(rows, withQ('login'), projectByAgent)), ['a1', 'b1']);
  assert.deepEqual(ids(filterBoardTasks(rows, withQ('BETA'), projectByAgent)), ['b1']);
  assert.deepEqual(ids(filterBoardTasks(rows, withQ('c1'), projectByAgent)), ['c1']);
  assert.deepEqual(ids(filterBoardTasks(rows, withQ('  '), projectByAgent)), ids(rows));
  assert.equal(isFiltered(withQ('x')), true);
  assert.equal(isFiltered(withQ('  ')), false);
  assert.equal(boardTaskQuery(20, withQ(' login ')), 'done_limit=20&done_q=login');
  assert.deepEqual(withProject(withQ('x'), 'alpha', agents).q, 'x');
});

test('the TO DO column follows the project and keyword filters, not the agent', () => {
  const ideas = [
    { id: 1, text: 'Dark mode', project: 'alpha' },
    { id: 2, text: 'Export CSV', project: 'beta' },
    { id: 3, text: 'Loose idea', project: null },
  ];
  const tid = (r: { id: number }[]) => r.map((i) => i.id);
  assert.deepEqual(tid(filterTodoItems(ideas, DEFAULT_KANBAN_FILTERS)), [1, 2, 3]);
  assert.deepEqual(tid(filterTodoItems(ideas, { ...DEFAULT_KANBAN_FILTERS, project: 'alpha' })), [1]);
  assert.deepEqual(tid(filterTodoItems(ideas, { ...DEFAULT_KANBAN_FILTERS, agent: 'beta.coder' })), [1, 2, 3]);
  assert.deepEqual(tid(filterTodoItems(ideas, { ...DEFAULT_KANBAN_FILTERS, q: 'csv' })), [2]);
  assert.deepEqual(tid(filterTodoItems(ideas, { ...DEFAULT_KANBAN_FILTERS, q: '#3' })), [3]);
});

test('the page opens on the cockpit pick; "All projects" in the cockpit shows all', () => {
  assert.deepEqual(withBoardPick(DEFAULT_KANBAN_FILTERS, 'alpha'), { agent: ALL_FILTER, project: 'alpha', q: '' });
  assert.deepEqual(withBoardPick({ agent: ALL_FILTER, project: 'alpha', q: '' }, null), DEFAULT_KANBAN_FILTERS);
});

test('a stored filter never wins over the cockpit pick, agent and keyword stay', () => {
  const storage = new MemoryStorage();
  // Written by an older version: it carried a project.
  storage.setItem(KANBAN_FILTERS_KEY, JSON.stringify({ agent: 'alpha.coder', project: 'beta', q: 'bug' }));
  assert.deepEqual(withBoardPick(readKanbanFilters(storage), 'alpha'), { agent: 'alpha.coder', project: 'alpha', q: 'bug' });
  assert.deepEqual(withBoardPick(readKanbanFilters(storage), null), { agent: 'alpha.coder', project: ALL_FILTER, q: 'bug' });
  // Changing the project on the page does not store it.
  writeKanbanFilters(storage, { agent: 'alpha.coder', project: 'gamma', q: 'bug' });
  assert.deepEqual(JSON.parse(storage.getItem(KANBAN_FILTERS_KEY) ?? '{}'), { agent: 'alpha.coder', project: ALL_FILTER, q: 'bug' });
});

test('a pick for a project that no longer exists falls back to all projects', () => {
  const filters = { agent: ALL_FILTER, project: 'gone', q: '' };
  assert.deepEqual(dropUnknownProject(filters, new Set(['alpha', 'beta'])), DEFAULT_KANBAN_FILTERS);
  assert.equal(dropUnknownProject({ ...filters, project: 'alpha' }, new Set(['alpha'])).project, 'alpha');
  assert.equal(dropUnknownProject(DEFAULT_KANBAN_FILTERS, new Set()), DEFAULT_KANBAN_FILTERS);
});

test('a project without tasks says so only once the board has loaded', () => {
  const alpha = { agent: ALL_FILTER, project: 'alpha', q: '' };
  assert.equal(projectHidesAllTasks(alpha, true, 0), true);
  assert.equal(projectHidesAllTasks(alpha, false, 0), false, 'not before the first answer');
  assert.equal(projectHidesAllTasks(alpha, true, 2), false);
  assert.equal(projectHidesAllTasks(DEFAULT_KANBAN_FILTERS, true, 0), false);
  // Wrong: "no tasks yet" in a project whose tasks a keyword or an agent hides.
  assert.equal(projectHidesAllTasks({ ...alpha, q: 'invoice' }, true, 0), false);
  assert.equal(projectHidesAllTasks({ ...alpha, agent: 'alpha.coder' }, true, 0), false);
});

test('choosing another project on the page is a plain filter change', () => {
  const next = withProject({ agent: ALL_FILTER, project: 'alpha', q: '' }, 'beta', agents);
  assert.equal(next.project, 'beta');
  assert.equal(withProject(next, ALL_FILTER, agents).project, ALL_FILTER);
});

test('the pages wire the cockpit pick, and a project change on the page never writes it', () => {
  const read = (...p: string[]) => readFileSync(join(process.cwd(), 'src', ...p), 'utf8');
  const kanban = read('plugins-client', 'kanban', 'kanban-page.tsx');
  assert.match(kanban, /useBoardPick\(\)/);
  assert.match(kanban, /withBoardPick\(prev, board\.pick\)/);
  assert.match(kanban, /data-kanban-project-empty/);
  assert.match(kanban, /kanbanPage\.showAllProjects/);
  assert.doesNotMatch(kanban, /writeBoardFocus/, 'the cockpit keeps its own project');
  const missions = read('app', '(main)', 'missions', 'missions-client.tsx');
  assert.match(missions, /useBoardPick\(\)/);
  assert.doesNotMatch(missions, /writeBoardFocus/);
  const grid = read('app', 'agents-grid', 'agents-grid-client.tsx');
  assert.match(grid, /current=\{boardPick !== null && boardPick === g\.project\.slug\}/);
  const card = read('app', 'agents-grid', 'project-card.tsx');
  assert.match(card, /aria-current=\{current \? 'true' : undefined\}/);
  assert.match(card, /agentsGrid\.currentProject/);
});
