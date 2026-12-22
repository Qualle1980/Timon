/**
 * Open items whose work is already merged: which the evening adviser may be asked about, and the
 * only way one is closed. The code, not the model, holds the guards: an item waiting for the
 * person's test, part of a plan, paused, or of a paused project is never offered, and a close counts
 * only with a commit of that very list, made after the item.
 */
import { db, dbApi, type ProjectTodoRow } from './db.js';
import { execFileHost } from './host/index.js';
import { logFinish } from './workday-finish-log.js';

/** Words that say the person put something on hold. */
export const PAUSE_WORDS = /pausiert|pausieren|paused|on hold/i; // french-ok: German words the owner writes into an item

const COMMITS_MAX = 80;

export type Commit = { hash: string; at: number; subject: string };
export type TodoBatch = { project: string; todos: ProjectTodoRow[]; commits: Commit[] };

/** Projects nothing is touched in: not active, or one of their open items says it is paused. */
export function pausedProjects(): Set<string> {
  return new Set([
    ...dbApi.listProjectRows().filter((p) => p.status !== 'active').map((p) => p.slug),
    ...dbApi.listProjectTodo({ status: 'open', limit: 1000 })
      .filter((t) => t.project && PAUSE_WORDS.test(t.text)).map((t) => t.project!),
  ]);
}

/** What is merged: the checked out branch and the remote's main lines, never a feature branch. */
async function mergedCommits(cwd: string, since: number): Promise<Commit[]> {
  const git = async (args: string[]): Promise<string> => (await execFileHost('git', ['-C', cwd, ...args], { timeout: 20_000 })).stdout;
  const refs: string[] = [];
  for (const ref of ['HEAD', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']) {
    try { await git(['rev-parse', '--verify', '-q', `${ref}^{commit}`]); refs.push(ref); } catch { /* this repository has none */ }
  }
  if (refs.length === 0) return [];
  const log = await git(['log', `--since=${new Date(since).toISOString()}`, `-n${COMMITS_MAX}`, '--format=%h%x09%ct%x09%s', ...refs, '--']);
  return log.split('\n').flatMap((line) => {
    const [hash, at, ...subject] = line.split('\t');
    return hash && at ? [{ hash, at: Number(at) * 1000, subject: subject.join(' ').trim() }] : [];
  });
}

export async function todoBatches(): Promise<TodoBatch[]> {
  const paused = pausedProjects();
  const rows = new Map(dbApi.listProjectRows().map((p) => [p.slug, p]));
  const byProject = new Map<string, ProjectTodoRow[]>();
  for (const t of dbApi.listProjectTodo({ status: 'open', limit: 1000 })) {
    if (!t.project || (t.owner_user_id ?? null) !== null || t.plan_id || t.progress === 'to_test') continue;
    if (paused.has(t.project) || PAUSE_WORDS.test(`${t.text}\n${t.notes ?? ''}`) || !rows.get(t.project)?.cwd) continue;
    byProject.set(t.project, [...(byProject.get(t.project) ?? []), t]);
  }
  const out: TodoBatch[] = [];
  for (const [project, todos] of byProject) {
    try {
      const commits = await mergedCommits(rows.get(project)!.cwd!, Math.min(...todos.map((t) => t.created_at)));
      if (commits.length > 0) out.push({ project, todos, commits });
    } catch (err) {
      console.warn(`[adviser] the commits of ${project} could not be read (${(err as Error).message})`);
    }
  }
  return out;
}

/** The offered commit a named hash means; null for anything else, and for one older than the item. */
export function evidenceFor(todo: ProjectTodoRow, commits: readonly Commit[], named: string | undefined): Commit | null {
  const hash = (named ?? '').trim().toLowerCase();
  if (hash.length < 7) return null;
  const found = commits.filter((c) => c.hash.startsWith(hash) || hash.startsWith(c.hash));
  // Commit times are whole seconds.
  return found.length === 1 && found[0]!.at >= todo.created_at - 1000 ? found[0]! : null;
}

/**
 * Marks an item done with its evidence. Written directly: the events of a person's tick could reach
 * outside (an external issue), and the evening publishes nothing.
 */
export function closeTodo(todo: ProjectTodoRow, commit: Commit, now: number): void {
  const reason = `commit ${commit.hash} "${commit.subject}"`;
  const notes = [todo.notes, `Closed by the evening run: ${reason}.`].filter(Boolean).join('\n\n');
  const changed = db.prepare(`UPDATE project_todo SET status = 'done', progress = 'done', done_at = ?, updated_at = ?, notes = ? WHERE id = ? AND status = 'open'`)
    .run(now, now, notes, todo.id).changes;
  if (!changed) return;
  logFinish({ at: now, kind: 'todo', subject: String(todo.id), label: todo.text, project: todo.project, reason,
    before: { status: todo.status, progress: todo.progress, notes: todo.notes, done_at: todo.done_at } });
}
