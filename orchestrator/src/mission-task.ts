/**
 * The task a mission works on, including at the mission's first launch.
 *
 * WHY. The dispatcher links a task to its mission only after `spawnAgent` returns
 * (`attachClaimedMission` and `setMissionLineage` follow it), and `spawnAgent` awaits the
 * first launch. So at that launch `missions.task_id` is still empty and the task is named by
 * the mission's source alone (`source_meta`: `{ task_id, claim }` on channel `dispatcher`).
 * Every launch decision keyed on "is this a task mission" must read it here, or the first
 * run of every task gets what only a non-task mission may have (C16: the librarian without
 * its vault reads; the task MCP confinement: account connectors a task must not inherit).
 */
import { dbApi, type TaskRow } from './db.js';

/**
 * The task a mission works on. The source is trusted only with the claim the dispatcher
 * still holds on that task: a random id posed by the daemon, which a mission launched by
 * hand with the same `source_meta` does not have.
 */
export function taskOfMission(mission: { task_id: string | null; source_channel: string | null; source_meta: string | null }): TaskRow | null {
  if (mission.task_id) return dbApi.getTask(mission.task_id) ?? null;
  if (mission.source_channel !== 'dispatcher' || !mission.source_meta) return null;
  let meta: { task_id?: unknown; claim?: unknown };
  try { meta = JSON.parse(mission.source_meta) as typeof meta; } catch { return null; }
  if (!meta || typeof meta.task_id !== 'string' || typeof meta.claim !== 'string' || !meta.claim) return null;
  const task = dbApi.getTask(meta.task_id);
  return task && task.status === 'IN_PROGRESS' && !task.mission_id && task.dispatch_claim === meta.claim ? task : null;
}
