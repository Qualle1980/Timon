/**
 * Which projects were really worked on lately, for the thinking jobs that must not wait for a
 * revenue score nobody has set. Read-only: nothing is scored, nothing in a project changes.
 *
 * A project counts when, in the last 7 days, one of these ended:
 *  - a completed mission of the main agent, or one a person wrote into, that started in the project
 *    (`missions.memory_project`, the project whose memory the mission has);
 *  - a completed conversation with the General that is linked to the project (`project_conversations`);
 *  - a task of the project that reached DONE (`tasks.project`).
 * Only active projects are listed, the newest work first.
 *
 * Why these and not `projects.last_activity`: that column is touched for every finished mission of any
 * agent whose config or folder names the project (helpers, routines, tests included) and it is also
 * seeded from old learnings, so it says "something happened" rather than "someone worked here".
 */
import { db } from './db.js';
import { mainAgentName } from './main-agent.js';

export const RECENT_WORK_DAYS = 7;

export type RecentWork = { slug: string; at: number };

export function recentlyWorkedProjects(
  now: number = Date.now(),
  days: number = RECENT_WORK_DAYS,
  mainAgent: string | null = mainAgentName(),
): RecentWork[] {
  const since = now - days * 86_400_000;
  const rows = db.prepare(
    `SELECT w.slug AS slug, MAX(w.at) AS at FROM (
       SELECT m.memory_project AS slug, m.ended_at AS at
         FROM missions m
        WHERE m.status = 'completed' AND m.ended_at >= @since AND m.memory_project <> ''
          AND (m.user_engaged = 1 OR LOWER(m.agent_name) = @main)
       UNION ALL
       SELECT pc.project, m.ended_at
         FROM project_conversations pc JOIN missions m ON m.id = pc.mission_id
        WHERE m.status = 'completed' AND m.ended_at >= @since
       UNION ALL
       SELECT t.project, t.updated_at
         FROM tasks t
        WHERE t.status = 'DONE' AND t.updated_at >= @since AND t.project <> ''
     ) w JOIN projects p ON p.slug = w.slug AND p.status = 'active'
     WHERE w.slug IS NOT NULL
     GROUP BY w.slug ORDER BY at DESC, w.slug`,
  ).all({ since, main: (mainAgent ?? '').toLowerCase() }) as RecentWork[];
  return rows;
}
