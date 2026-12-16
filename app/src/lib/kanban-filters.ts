/**
 * The Kanban board's filters — agent and project — as pure functions, so the
 * page only wires them to its Selects and the tests need no DOM.
 *
 * A task's project is its own `project` when it was created with one, else its
 * agent's: the rule the daemon applies to the DONE window (`done_project`,
 * `doneTaskFilter` in the kanban routes). Both sides must agree, or the DONE
 * column would count cards the board then hides.
 */

/** "No filter" in a Select. Neither an agent name nor a project slug can hold `*`. */
export const ALL_FILTER = '*';

/** `q` is a case-insensitive keyword over id, title, agent and description; '' = none. */
export type KanbanFilters = { agent: string; project: string; q: string };

export const DEFAULT_KANBAN_FILTERS: KanbanFilters = { agent: ALL_FILTER, project: ALL_FILTER, q: '' };

/** Per browser, like the Project TO DO widget's choice. */
export const KANBAN_FILTERS_KEY = 'timon.kanban.filters';

type FilterableTask = {
  agent_name: string;
  project?: string | null;
  id?: string;
  title?: string;
  description?: string | null;
};
type FilterableAgent = { name: string; project?: string | null };

export function taskProject(
  task: FilterableTask,
  projectByAgent: ReadonlyMap<string, string | null>,
): string | null {
  return task.project || projectByAgent.get(task.agent_name) || null;
}

/**
 * An agent the map KNOWS to hold no project (the General, a free agent). An agent the map does not
 * hold yet is unknown, not project-less: a view that keeps only project-less work must not show
 * a stranger's before the map has been read.
 */
export function isProjectlessAgent(projectByAgent: ReadonlyMap<string, string | null>, agent: string): boolean {
  return projectByAgent.has(agent) && !projectByAgent.get(agent);
}

export function isFiltered(filters: KanbanFilters): boolean {
  return filters.agent !== ALL_FILTER || filters.project !== ALL_FILTER || filters.q.trim() !== '';
}

/**
 * A remembered or active filter left the board with no task card. The native
 * columns stay painted; the page should say so and offer Reset filters.
 */
export function filtersHideAllTasks(filters: KanbanFilters, visibleTaskCount: number): boolean {
  return isFiltered(filters) && visibleTaskCount === 0;
}

export function filterBoardTasks<T extends FilterableTask>(
  tasks: readonly T[],
  filters: KanbanFilters,
  projectByAgent: ReadonlyMap<string, string | null>,
): T[] {
  if (!isFiltered(filters)) return [...tasks];
  return tasks.filter((t) =>
    (filters.agent === ALL_FILTER || t.agent_name === filters.agent)
    && (filters.project === ALL_FILTER || taskProject(t, projectByAgent) === filters.project)
    && matchesQuery([t.id, t.title, t.agent_name, t.description], filters.q));
}

function matchesQuery(fields: readonly (string | null | undefined)[], q: string): boolean {
  const needle = q.trim().toLowerCase();
  return !needle || fields.some((f) => f?.toLowerCase().includes(needle));
}

/** The TO DO column: ideas carry a project but no agent, so the project
 *  and keyword filters narrow them — the agent filter leaves the column whole. */
export function filterTodoItems<T extends { id: number; text: string; project?: string | null }>(
  items: readonly T[],
  filters: KanbanFilters,
): T[] {
  return items.filter((i) =>
    (filters.project === ALL_FILTER || i.project === filters.project)
    && matchesQuery([`#${i.id}`, i.text], filters.q));
}

/** Query of the board's list: `done_limit` first, then the filters the daemon
 *  windows DONE tasks with. */
export function boardTaskQuery(doneLimit: number, filters: KanbanFilters): string {
  const query = new URLSearchParams({ done_limit: String(doneLimit) });
  if (filters.agent !== ALL_FILTER) query.set('done_agent', filters.agent);
  if (filters.project !== ALL_FILTER) query.set('done_project', filters.project);
  if (filters.q.trim()) query.set('done_q', filters.q.trim());
  return query.toString();
}

/** Projects offered: those of the agents and of the loaded tasks, plus the
 *  current choice — a stored project nobody uses any more stays visible, so
 *  the user can see why the board is empty and clear it. */
export function projectOptions(
  agents: readonly FilterableAgent[],
  tasks: readonly FilterableTask[],
  filters: KanbanFilters,
): string[] {
  const slugs = new Set<string>();
  for (const a of agents) if (a.project) slugs.add(a.project);
  for (const t of tasks) if (t.project) slugs.add(t.project);
  if (filters.project !== ALL_FILTER) slugs.add(filters.project);
  return [...slugs].sort((a, b) => a.localeCompare(b));
}

/** Agents offered: those of the chosen project, plus the current choice. */
export function agentOptions(agents: readonly FilterableAgent[], filters: KanbanFilters): string[] {
  const names = agents
    .filter((a) => filters.project === ALL_FILTER || a.project === filters.project)
    .map((a) => a.name);
  if (filters.agent !== ALL_FILTER && !names.includes(filters.agent)) names.push(filters.agent);
  return names;
}

/** Choosing a project drops an agent that belongs to another one: the pair
 *  would leave the board empty for a reason the user no longer sees. */
export function withProject(
  filters: KanbanFilters,
  project: string,
  agents: readonly FilterableAgent[],
): KanbanFilters {
  if (project === ALL_FILTER || filters.agent === ALL_FILTER) return { ...filters, project };
  const agent = agents.find((a) => a.name === filters.agent);
  return { ...filters, project, agent: agent && agent.project === project ? filters.agent : ALL_FILTER };
}

/**
 * The filters the page opens with: the stored agent and keyword, and the cockpit's project
 * (null = all projects). A project stored by an older version never wins over the cockpit's.
 */
export function withBoardPick(filters: KanbanFilters, pick: string | null): KanbanFilters {
  const project = pick || ALL_FILTER;
  return filters.project === project ? filters : { ...filters, project };
}

/** The same filters, or with "all projects" when the chosen project is not among `known`. */
export function dropUnknownProject(filters: KanbanFilters, known: ReadonlySet<string>): KanbanFilters {
  return filters.project === ALL_FILTER || known.has(filters.project) ? filters : { ...filters, project: ALL_FILTER };
}

/**
 * A project is chosen and the loaded board holds none of its tasks: say so, with a way out. With an agent
 * or a keyword set as well, those may be what hides them: the filter sentence then stands instead.
 */
export function projectHidesAllTasks(filters: KanbanFilters, loaded: boolean, visibleTaskCount: number): boolean {
  return loaded && filters.project !== ALL_FILTER && visibleTaskCount === 0
    && !isFiltered({ ...filters, project: ALL_FILTER });
}

export function readKanbanFilters(storage: Pick<Storage, 'getItem'> | null): KanbanFilters {
  try {
    const raw = storage?.getItem(KANBAN_FILTERS_KEY);
    if (!raw) return DEFAULT_KANBAN_FILTERS;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return DEFAULT_KANBAN_FILTERS;
    const { agent, project, q } = parsed as Record<string, unknown>;
    return {
      agent: typeof agent === 'string' && agent ? agent : ALL_FILTER,
      project: typeof project === 'string' && project ? project : ALL_FILTER,
      q: typeof q === 'string' ? q : '',
    };
  } catch {
    // Corrupt value or storage refused (private browsing): no filter.
    return DEFAULT_KANBAN_FILTERS;
  }
}

/**
 * Only the agent and the keyword are remembered. The project is the cockpit's pick on opening
 * (`useBoardPick`): a project stored here would win over it on the next visit.
 */
export function writeKanbanFilters(
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null,
  filters: KanbanFilters,
): void {
  try {
    const kept: KanbanFilters = { ...filters, project: ALL_FILTER };
    if (!isFiltered(kept)) storage?.removeItem(KANBAN_FILTERS_KEY);
    else storage?.setItem(KANBAN_FILTERS_KEY, JSON.stringify(kept));
  } catch {
    // The choice simply won't survive a reload.
  }
}
