/**
 * The briefing's "continue" section: for each project really worked on lately, what finished since the last
 * briefing, what is still open, and the next open step as it is stored. Read from the plans, the TO DO notebook
 * and the tasks, no model: a project with no stored next step says so, nothing is guessed.
 *
 * "Worked on lately" is the same signal the dreaming uses (`recent-project-work.ts`).
 */
import { db } from './db.js';
import { recentlyWorkedProjects } from './recent-project-work.js';

export type ContinueProject = {
  slug: string;
  /** Tasks done and TO DO ideas closed since the last briefing. */
  finished: number;
  /** Tasks not done yet, and ideas not started. */
  open: number;
  /** The next open step as stored (first line), null when nothing is stored. */
  next: string | null;
};

const NEXT_MAX = 160;

function firstLine(text: string | null | undefined): string | null {
  const line = (text ?? '').split(/\r?\n/, 1)[0]?.trim() ?? '';
  return line ? line.slice(0, NEXT_MAX) : null;
}

type Counter = { n: number };

export function readContinue(since: number, now: number): ContinueProject[] {
  const out: ContinueProject[] = [];
  for (const { slug } of recentlyWorkedProjects(now)) {
    const doneTasks = (db.prepare(
      `SELECT COUNT(*) AS n FROM tasks WHERE project = ? AND status = 'DONE' AND updated_at >= ?`,
    ).get(slug, since) as Counter).n;
    // An idea that became a task is counted through its task.
    const doneIdeas = (db.prepare(
      `SELECT COUNT(*) AS n FROM project_todo
        WHERE project = ? AND status = 'done' AND promoted_task_id IS NULL AND done_at >= ?`,
    ).get(slug, since) as Counter).n;
    const openTasks = (db.prepare(
      `SELECT COUNT(*) AS n FROM tasks WHERE project = ? AND status <> 'DONE'`,
    ).get(slug) as Counter).n;
    const openIdeas = (db.prepare(
      `SELECT COUNT(*) AS n FROM project_todo WHERE project = ? AND status = 'open' AND promoted_task_id IS NULL`,
    ).get(slug) as Counter).n;
    // First what an open plan says comes next, then the waiting task, then the oldest idea.
    const planned = db.prepare(
      `SELECT t.text AS text FROM project_todo t JOIN plans p ON p.id = t.plan_id
        WHERE p.project = ? AND p.state = 'open' AND t.status = 'open' AND t.promoted_task_id IS NULL
        ORDER BY p.created_at, t.plan_pos LIMIT 1`,
    ).get(slug) as { text: string } | undefined;
    const waiting = planned ? undefined : db.prepare(
      `SELECT title FROM tasks WHERE project = ? AND status = 'PENDING' ORDER BY priority, created_at LIMIT 1`,
    ).get(slug) as { title: string } | undefined;
    const idea = planned || waiting ? undefined : db.prepare(
      `SELECT text FROM project_todo WHERE project = ? AND status = 'open' AND promoted_task_id IS NULL
        ORDER BY created_at LIMIT 1`,
    ).get(slug) as { text: string } | undefined;
    out.push({
      slug,
      finished: doneTasks + doneIdeas,
      open: openTasks + openIdeas,
      next: firstLine(planned?.text ?? waiting?.title ?? idea?.text),
    });
  }
  return out;
}
