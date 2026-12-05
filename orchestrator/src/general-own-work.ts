/**
 * What the General still has out in the world: the facts its auto-release reads
 * (`places.ts`, `generalReleaseDue`). A General waiting on workers is not idle, even for an
 * hour: their reports wake it in the same process, so its slot must stay its own.
 */
import { db } from './db.js';

// Every running mission below it, at any depth: a worker's own helper is still the General's work.
const liveDescendantsStmt = db.prepare(`
  WITH RECURSIVE tree(id) AS (
    SELECT id FROM missions WHERE parent_mission_id = @m
    UNION
    SELECT c.id FROM missions c JOIN tree t ON c.parent_mission_id = t.id
  )
  SELECT COUNT(*) AS n FROM missions WHERE id IN (SELECT id FROM tree) AND status = 'running'`);

// A task it created (the token header, `creator_mission_id`), of the series it pilots, or of a
// plan of its General instance (P13 `general_task_links`), queued or running. BLOCKED waits on
// a person, not on the General: it holds nothing. The one exception is a correction round held
// for the General's own decision (`review_findings_for_general`): that waits on the General itself.
const openTasksStmt = db.prepare(`
  SELECT COUNT(*) AS n FROM tasks t
  WHERE (t.status IN ('PENDING', 'IN_PROGRESS')
      OR (t.status = 'BLOCKED' AND t.blocked_reason_code LIKE '%review_findings_for_general%'))
    AND (t.creator_mission_id = @m OR t.series_id = @m OR t.id IN (
      SELECT l.task_id FROM general_task_links l
      JOIN general_plans p ON p.id = l.plan_id
      JOIN general_missions gm ON gm.general_id = p.general_id
      WHERE gm.mission_id = @m))`);

export type GeneralOwnWork = { liveChildren: number; openTasks: number };

export function generalOwnWork(missionId: string): GeneralOwnWork {
  const children = liveDescendantsStmt.get({ m: missionId }) as { n: number } | undefined;
  const tasks = openTasksStmt.get({ m: missionId }) as { n: number } | undefined;
  return { liveChildren: children?.n ?? 0, openTasks: tasks?.n ?? 0 };
}
