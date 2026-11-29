/**
 * The "Blocked" widget's rows, as a pure function: the Kanban tasks an agent
 * stopped with a reason, the oldest block first.
 *
 * The daemon filters the list by status (`/api/ui/tasks?status=BLOCKED`), not
 * by project: the project is applied here, by the Kanban's own rule
 * (`taskProject`): the task's project when it was created with one, else its
 * agent's.
 *
 * A task carries no "blocked at" time; `updated_at` is when it last changed,
 * which for a blocked task is when it was blocked unless it was edited since.
 */
import { ALL_FILTER, taskProject } from './kanban-filters';

export type BlockedTask = {
  id: string;
  title: string;
  agent_name: string;
  status?: string;
  project?: string | null;
  updated_at: number;
  blocked_reason?: string | null;
  /** JSON code of a reason the daemon wrote, read in the reader's language. */
  blocked_reason_code?: string | null;
};

export type BlockerRow = {
  taskId: string;
  title: string;
  agent: string;
  /** Never empty: the fallback stands in for a block without a reason. */
  reason: string;
  /** When the task last changed (ms): the block, for a task left as it is. */
  since: number;
};

export type BlockerText = {
  /** Shown for a block whose reason is empty. */
  fallback: string;
  /** Reads a stored reason with its code (`daemonMessageText`); the stored text as it is by default. */
  readReason?: (code: string | null | undefined, text: string) => string;
};

/**
 * `slug` is the project to keep; `ALL_FILTER` (or null) keeps everything. An
 * agent absent from `projectByAgent` belongs to no project, so its tasks
 * without a project of their own are hidden while a project is selected.
 */
export function blockerRows(
  tasks: readonly BlockedTask[],
  projectByAgent: ReadonlyMap<string, string | null>,
  slug: string | null,
  text: BlockerText,
): BlockerRow[] {
  const read = text.readReason ?? ((_code, stored) => stored);
  const all = !slug || slug === ALL_FILTER;
  return tasks
    .filter((task) => (task.status ?? 'BLOCKED') === 'BLOCKED')
    .filter((task) => all || taskProject(task, projectByAgent) === slug)
    .map((task) => {
      const reason = read(task.blocked_reason_code, task.blocked_reason ?? '').trim();
      return { taskId: task.id, title: task.title, agent: task.agent_name, reason: reason || text.fallback, since: task.updated_at };
    })
    .sort((a, b) => a.since - b.since || a.taskId.localeCompare(b.taskId));
}

const TASK_PARAM = 'task';

/** The board opened on one task's window: the address the missions and pipelines pages already link to. */
export function taskHref(id: string): string {
  return `/kanban?${TASK_PARAM}=${encodeURIComponent(id)}`;
}

/** The task named in the board's address (`?task=`), or null. */
export function taskIdFromSearch(search: string): string | null {
  return new URLSearchParams(search).get(TASK_PARAM)?.trim() || null;
}
