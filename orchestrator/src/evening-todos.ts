/**
 * Open items whose work is already merged: which the evening adviser may be asked about, and the
 * only way one is closed. The code, not the model, holds the guards: an item waiting for the
 * person's test, part of a plan, paused, or of a paused project is never offered, and a close counts
 * only with a commit of that very list, made after the item.
 */
import { db, dbApi, type ProjectTodoRow } from './db.js';
import { execFileHost } from './host/index.js';
import { seatOwner } from './jobs-briefing.js';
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

/** The main lines, in the order they are believed: the remote's before a local one. */
const MAIN_LINES = ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master'];

/** What is merged: one main line only. The checked out branch may be work nobody has taken over yet. */
async function mergedCommits(cwd: string, since: number): Promise<Commit[]> {
  const git = async (args: string[]): Promise<string> => (await execFileHost('git', ['-C', cwd, ...args], { timeout: 20_000 })).stdout;
  let main: string | null = null;
  for (const ref of MAIN_LINES) {
    try { await git(['rev-parse', '--verify', '-q', `${ref}^{commit}`]); main = ref; break; } catch { /* this repository has none */ }
  }
  if (!main) return [];
  const log = await git(['log', `--since=${new Date(since).toISOString()}`, `-n${COMMITS_MAX}`, '--format=%h%x09%ct%x09%s', main, '--']);
  return log.split('\n').flatMap((line) => {
    const [hash, at, ...subject] = line.split('\t');
    return hash && at ? [{ hash, at: Number(at) * 1000, subject: subject.join(' ').trim() }] : [];
  });
}

/**
 * The one account whose items the evening looks at, besides the items of nobody: the operator of the
 * install, or without one the only account that owns an item. Two accounts are never mixed.
 */
function oneOwner(todos: readonly ProjectTodoRow[]): string | null {
  const seat = seatOwner();
  if (seat) return seat;
  const owners = new Set(todos.flatMap((t) => t.owner_user_id ?? []));
  return owners.size === 1 ? [...owners][0]! : null;
}

export async function todoBatches(): Promise<TodoBatch[]> {
  const paused = pausedProjects();
  const rows = new Map(dbApi.listProjectRows().map((p) => [p.slug, p]));
  const byProject = new Map<string, ProjectTodoRow[]>();
  const open = dbApi.listProjectTodo({ status: 'open', limit: 1000 });
  const owner = oneOwner(open);
  for (const t of open) {
    if (!t.project || (t.owner_user_id ?? owner) !== owner || t.plan_id || t.progress === 'to_test') continue;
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
    before: { status: todo.status, progress: todo.progress, notes: todo.notes, done_at: todo.done_at, owner_user_id: todo.owner_user_id ?? null } });
}

/** The runs that only report what they would close, before the evening closes by itself. */
export const REPORT_ONLY_RUNS = 2;
const REPORTS_KEY = 'evening.todo_close_reports';
const REPORTED_AT_KEY = 'evening.todo_close_reported_at';
/** Runs closer together than this are the same evening, also across midnight. */
const SAME_EVENING_MS = 12 * 3_600_000;

const reportsSoFar = (): number => Number(dbApi.getAllSettings()[REPORTS_KEY] ?? 0) || 0;

const reportedThisEvening = (now: number): boolean =>
  now - (Number(dbApi.getAllSettings()[REPORTED_AT_KEY] ?? 0) || 0) < SAME_EVENING_MS;

/** Also true for a later run of an evening that reported: the person has not seen that report yet. */
export function reportOnly(now: number): boolean {
  return reportsSoFar() < REPORT_ONLY_RUNS || reportedThisEvening(now);
}

/** One evening that reported something counts once, however many runs and items it had. */
export function countReportRun(now: number): void {
  if (reportedThisEvening(now)) return;
  dbApi.setSetting(REPORTS_KEY, String(reportsSoFar() + 1));
  dbApi.setSetting(REPORTED_AT_KEY, String(now));
}

/** What a run in the reporting phase would have closed: written down, nothing changed. */
export function reportTodo(todo: ProjectTodoRow, commit: Commit, now: number): void {
  logFinish({ at: now, kind: 'would_close', subject: String(todo.id), label: todo.text, project: todo.project,
    reason: `commit ${commit.hash} "${commit.subject}"`, before: { owner_user_id: todo.owner_user_id ?? null } });
}
