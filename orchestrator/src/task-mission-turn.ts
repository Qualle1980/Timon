/**
 * Whether a new turn may still go to a task's mission.
 *
 * A message to a mission between turns relaunches it in its worktree (or its
 * worker slot). Once its task has moved on to another mission, that relaunch
 * runs a second agent on the same task beside the current one: on 2026-12-04
 * a `mission_send` to an old mission relaunched it, and its late submission
 * was read against the current mission's slot. The same holds while the
 * mission's own submitted result is being landed. The sender is told why and
 * which mission to write to instead, so no message is dropped unseen.
 */
import { dbApi } from './db.js';
import { landingOf } from './task-landings.js';

export type TaskMissionTurnRefusal =
  /** `currentMissionId` holds the task now: the message belongs there. */
  | { code: 'mission_task_moved_on'; message: string; currentMissionId: string }
  | { code: 'mission_result_submitted'; message: string };

const short = (id: string): string => id.slice(0, 8);

/** Null when the mission may take a turn; the reason otherwise. */
export function taskMissionTurnRefusal(mission: { id: string; task_id: string | null }): TaskMissionTurnRefusal | null {
  if (!mission.task_id) return null;
  const task = dbApi.getTask(mission.task_id);
  if (!task) return null;
  if (task.mission_id && task.mission_id !== mission.id) {
    return {
      code: 'mission_task_moved_on',
      message: `mission ${short(mission.id)} no longer runs task ${short(task.id)}: mission ${short(task.mission_id)} holds it now. `
        + `Send the message to mission ${task.mission_id} instead.`,
      currentMissionId: task.mission_id,
    };
  }
  const landing = landingOf(task.id);
  if (landing && landing.mission_id === mission.id && landing.result_sha
    && (landing.state === 'result_submitted' || landing.state === 'imported')) {
    return {
      code: 'mission_result_submitted',
      message: `mission ${short(mission.id)} has submitted its result ${landing.result_sha.slice(0, 12)} for task ${short(task.id)}, `
        + 'which is being landed: a new turn would change its slot meanwhile. Wait for the landing; a rework goes to the task\'s next mission.',
    };
  }
  return null;
}
