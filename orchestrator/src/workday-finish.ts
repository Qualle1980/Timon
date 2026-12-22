/**
 * The `finish` step of the end-of-workday run: it ends what is left over instead of counting it.
 * Only what is certainly dead is closed: blocked tasks, open plans and supervision incidents older
 * than seven days whose project was removed from Timon (the audit trail says so, and no project of
 * that name exists again) or is marked as test. In doubt nothing changes. Nothing is deleted, what
 * was there before is kept in `workday_finish_log`, and no event is published: closing here must
 * not start, land or report anything.
 */
import { join } from 'node:path';
import { db, dbApi } from './db.js';
import { pausedProjects } from './evening-todos.js';
import { gitUnsaved } from './git.js';
import { TIMON_HOME } from './paths.js';
import { snapshotProject } from './project-snapshot.js';
import { settingStr } from './settings.js';
import { listProjects } from './projects.js';
import { logFinish, type FinishKind } from './workday-finish-log.js';

export const STALE_AFTER_MS = 7 * 86_400_000;

export type ClosedItem = { kind: FinishKind; subject: string; label: string; project: string; reason: string };

const REMOVED = /^\S+ (.+?): removed from Timon/;

/** Why a project's leftovers may be closed; null when it is alive or nothing is known about it. */
function deadProjects(): (slug: string | null | undefined) => string | null {
  const rows = dbApi.listProjectRows();
  const known = new Set([...rows.map((p) => p.slug.toLowerCase()), ...listProjects().map((s) => s.toLowerCase())]);
  const test = new Set(rows.filter((p) => p.kind === 'test').map((p) => p.slug.toLowerCase()));
  const removed = new Set(
    (db.prepare(`SELECT target FROM audit_log WHERE action = 'project_delete.removed'`).all() as { target: string | null }[])
      .flatMap((r) => REMOVED.exec(r.target ?? '')?.[1]?.toLowerCase() ?? []),
  );
  return (slug) => {
    if (!slug) return null;
    const key = slug.toLowerCase();
    if (test.has(key)) return 'the project is marked as test';
    return removed.has(key) && !known.has(key) ? 'the project was removed from Timon' : null;
  };
}

type TaskLike = { id: string; title: string; project: string | null; status: string; deps: string; updated_at: number; blocked_reason: string | null; done_comment: string | null };

export function closeOld(now: number): ClosedItem[] {
  const dead = deadProjects();
  const before = now - STALE_AFTER_MS;
  const out: ClosedItem[] = [];
  const note = (reason: string): string => `Closed by the evening run: ${reason}, untouched for more than seven days.`;

  db.transaction(() => {
    const open = db.prepare(`SELECT id, title, project, status, deps, updated_at, blocked_reason, done_comment FROM tasks WHERE status != 'DONE'`).all() as TaskLike[];
    const closing = new Map<string, { task: TaskLike; reason: string }>();
    for (const t of open) {
      const reason = t.status === 'BLOCKED' && t.updated_at < before ? dead(t.project) : null;
      if (reason) closing.set(t.id, { task: t, reason });
    }
    // A task another open task waits for stays: closing it would let the other one start.
    let dropped = true;
    while (dropped) {
      dropped = false;
      for (const t of open) {
        if (closing.has(t.id)) continue;
        let deps: unknown = [];
        try { deps = JSON.parse(t.deps); } catch { /* none */ }
        for (const id of Array.isArray(deps) ? deps as string[] : []) dropped = closing.delete(id) || dropped;
      }
    }

    // Read before the tasks change: an incident names its task, and the task its project.
    const incidents = (db.prepare(`SELECT id, group_key, state FROM supervision_incidents WHERE state IN ('active', 'quiet') AND updated_at < ?`)
      .all(before) as { id: string; group_key: string; state: string }[]);

    for (const { task, reason } of closing.values()) {
      db.prepare(`UPDATE tasks SET status = 'DONE', auto_closed = 1, updated_at = ?, done_comment = ? WHERE id = ?`)
        .run(now, [task.done_comment, note(reason)].filter(Boolean).join('\n\n'), task.id);
      logFinish({ at: now, kind: 'task', subject: task.id, label: task.title, project: task.project, reason,
        before: { status: task.status, blocked_reason: task.blocked_reason, done_comment: task.done_comment } });
      out.push({ kind: 'task', subject: task.id, label: task.title, project: task.project!, reason });
    }

    const plans = db.prepare(`SELECT id, project, title, report, report_requested_at FROM plans WHERE state = 'open' AND updated_at < ?`)
      .all(before) as { id: string; project: string; title: string; report: string | null; report_requested_at: number | null }[];
    for (const p of plans) {
      const reason = dead(p.project);
      if (!reason) continue;
      // `report_requested_at` set: nobody is woken to write a closing report on a dead project.
      db.prepare(`UPDATE plans SET state = 'closed', closed_at = ?, updated_at = ?, report = COALESCE(report, ?), report_requested_at = COALESCE(report_requested_at, ?) WHERE id = ?`)
        .run(now, now, note(reason), now, p.id);
      logFinish({ at: now, kind: 'plan', subject: p.id, label: p.title, project: p.project, reason,
        before: { state: 'open', report: p.report, report_requested_at: p.report_requested_at } });
      out.push({ kind: 'plan', subject: p.id, label: p.title, project: p.project, reason });
    }

    for (const i of incidents) {
      const taskId = /^task:([^|]+)/.exec(i.group_key)?.[1];
      const task = taskId ? db.prepare('SELECT title, project FROM tasks WHERE id = ?').get(taskId) as { title: string; project: string | null } | undefined : undefined;
      const reason = dead(task?.project);
      if (!task || !reason) continue;
      db.prepare(`UPDATE supervision_incidents SET state = 'resolved', updated_at = ?, resolved_reason = ? WHERE id = ?`)
        .run(now, note(reason), i.id);
      logFinish({ at: now, kind: 'incident', subject: i.id, label: task.title, project: task.project, reason, before: { state: i.state } });
      out.push({ kind: 'incident', subject: i.id, label: task.title, project: task.project!, reason });
    }
  }).immediate();
  return out;
}

export type FinishStepResult = { state: 'done' | 'skipped' | 'failed' | 'timeout'; detail: string; done: number | null; total: number | null };

export type FinishHooks = {
  stopped: () => boolean;
  now?: () => number;
  /** Tests name the projects and the copy; the defaults are the registered projects and git. */
  projects?: () => ReadonlyArray<{ slug: string; cwd: string }>;
  sameDrive?: (a: string, b: string) => boolean;
};

export function projectBackupDir(): string {
  return settingStr('TIMON_PROJECT_BACKUP_DIR').trim() || join(TIMON_HOME, 'backup-projekte');
}

function registeredProjects(): { slug: string; cwd: string }[] {
  return listProjects().flatMap((slug) => {
    const cwd = dbApi.getProjectRow(slug)?.cwd;
    return cwd ? [{ slug, cwd }] : [];
  });
}

type Secured = { secured: number; sameDrive: number; failed: number; leftOut: number; stoppedEarly: boolean };

/** A copy of every project that holds something only this folder has. Paused projects are not opened. */
async function secureWork(now: number, hooks: FinishHooks): Promise<Secured> {
  const out: Secured = { secured: 0, sameDrive: 0, failed: 0, leftOut: 0, stoppedEarly: false };
  const paused = pausedProjects();
  const seen = new Set<string>();
  for (const { slug, cwd } of (hooks.projects ?? registeredProjects)()) {
    if (hooks.stopped()) { out.stoppedEarly = true; break; }
    if (paused.has(slug) || seen.has(cwd)) continue;
    seen.add(cwd);
    const work = await gitUnsaved(cwd).catch(() => null);
    if (!work || work.state !== 'ok' || !(work.uncommitted > 0 || (work.unpushed ?? 0) > 0 || work.noRemote)) continue;
    const r = await snapshotProject({ slug, cwd, backupDir: projectBackupDir(), now, ...(hooks.sameDrive ? { sameDrive: hooks.sameDrive } : {}) });
    const omitted = r.leftOut.length > 0 ? `; not in the copy: ${r.leftOut.join(', ')}` : '';
    out.leftOut += r.leftOut.length;
    if (r.state === 'secured') {
      out.secured += 1;
      logFinish({ at: now, kind: 'secured', subject: r.file, label: slug, project: slug, reason: `copy checked${omitted}`,
        before: { unchanged: r.unchanged, leftOut: r.leftOut } });
    } else {
      if (r.state === 'same_drive') out.sameDrive += 1; else out.failed += 1;
      const reason = 'reason' in r ? r.reason : 'copied, but only to the same drive as the project';
      logFinish({ at: now, kind: 'not_secured', subject: slug, label: slug, project: slug, reason: `${reason}${omitted}`,
        before: { leftOut: r.leftOut } });
    }
  }
  return out;
}

/** The two halves stand alone: a failure of one never costs the other. */
export async function runEveningFinish(hooks: FinishHooks): Promise<FinishStepResult> {
  const now = (hooks.now ?? Date.now)();
  const parts: string[] = [];
  const errors: string[] = [];
  try {
    const closed = closeOld(now).length;
    parts.push(closed > 0 ? `${closed} old item(s) of removed or test projects closed` : 'nothing old to close');
  } catch (err) {
    errors.push((err as Error).message);
  }
  let stoppedEarly = false;
  try {
    const s = await secureWork(now, hooks);
    stoppedEarly = s.stoppedEarly;
    if (s.secured > 0) parts.push(`${s.secured} project(s) secured`);
    if (s.sameDrive > 0) parts.push(`${s.sameDrive} project(s) copied only to the same drive`);
    if (s.failed > 0) parts.push(`${s.failed} project(s) could not be secured`);
    if (s.leftOut > 0) parts.push(`${s.leftOut} file(s) left out of the copies`);
    if (stoppedEarly) parts.push('time limit reached');
  } catch (err) {
    errors.push((err as Error).message);
  }
  const state: FinishStepResult['state'] = errors.length > 0 ? 'failed' : stoppedEarly ? 'timeout' : 'done';
  return { state, detail: [...parts, ...errors].join('; '), done: null, total: null };
}
