/**
 * Which projects were really worked on lately, for the thinking jobs that must not wait for a
 * revenue score nobody has set. Read-only: nothing is scored, nothing in a project changes.
 *
 * A project counts when, in the last 7 days, one of these ended:
 *  - a completed mission of the main agent, or one a person wrote into, that started in the project
 *    (`missions.memory_project`, the project whose memory the mission has);
 *  - a completed conversation with the General that is linked to the project (`project_conversations`);
 *  - a conversation with the General linked to the project whose last finished turn (event `result`,
 *    not an error, not one a steer cut) lies in the window, whatever the mission's status: the General's
 *    chat is one long mission that is never `completed` (`running`, or `failed`/`terminated` after a stop);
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

/**
 * The newest `result` events of one mission, newest first. Walks `idx_events_mission` (mission_id, id)
 * backwards from the end and the caller stops at the first row older than the window, so the read never
 * goes further back than the newest turn end; the database may be on a slow disk and a mission has up
 * to some 100 000 events. `recent-project-work.test.ts` checks the query plan.
 */
export const LAST_RESULTS_SQL =
  `SELECT timestamp, payload FROM events WHERE mission_id = ? AND type = 'result' ORDER BY id DESC LIMIT 10`;

/** Candidates: linked conversations that are not `completed` and had an event in the window. A mission
 *  whose statistics are not folded in yet (`ready = 0`) cannot say, so it stays a candidate. */
const LINKED_OPEN_SQL =
  `SELECT pc.project AS slug, pc.mission_id AS mission_id
     FROM project_conversations pc
     JOIN missions m ON m.id = pc.mission_id
     LEFT JOIN mission_stats st ON st.mission_id = m.id
    WHERE m.status <> 'completed'
      AND (st.mission_id IS NULL OR st.ready <> 1 OR st.last_event_at >= @since)`;

/** A turn that counts as work: it ended without an error and no steer stopped it. */
function turnCounts(payload: string): boolean {
  try {
    const p = JSON.parse(payload) as Record<string, unknown> | null;
    if (!p || typeof p !== 'object') return false;
    return p.is_error !== true && p.subtype !== 'error' && p.timon_steered !== true && p.timon_not_sent !== true;
  } catch {
    return false;
  }
}

/** When the mission's last good turn ended, if that is inside the window. */
function lastGoodTurnAt(missionId: string, since: number): number | null {
  for (const row of lastResultsStmt().iterate(missionId) as Iterable<{ timestamp: number; payload: string }>) {
    if (row.timestamp < since) return null; // older rows only get older
    if (turnCounts(row.payload)) return row.timestamp;
  }
  return null;
}

let lastResultsPrepared: ReturnType<typeof db.prepare> | undefined;
function lastResultsStmt() { return (lastResultsPrepared ??= db.prepare(LAST_RESULTS_SQL)); }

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

  const chats = db.prepare(LINKED_OPEN_SQL).all({ since }) as Array<{ slug: string; mission_id: string }>;
  if (chats.length === 0) return rows;
  const active = new Set((db.prepare(`SELECT slug FROM projects WHERE status = 'active'`).all() as Array<{ slug: string }>)
    .map((r) => r.slug));
  const best = new Map(rows.map((r) => [r.slug, r.at]));
  for (const chat of chats) {
    if (!active.has(chat.slug)) continue;
    const at = lastGoodTurnAt(chat.mission_id, since);
    if (at !== null && at > (best.get(chat.slug) ?? 0)) best.set(chat.slug, at);
  }
  return [...best].map(([slug, at]) => ({ slug, at }))
    .sort((a, b) => b.at - a.at || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}
