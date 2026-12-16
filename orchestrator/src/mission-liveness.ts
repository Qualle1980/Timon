/**
 * Fine state of a mission, for the clients.
 *
 * `missions.status = 'running'` only says the row is open. With a persistent
 * backend the process outlives the turn until the idle reap, so "running" was
 * read as "the agent is working" while the turn had ended minutes before — and
 * a mission killed or cut by a quota looked the same as one thinking. This
 * collapses the four facts the API already carries (process alive, turn in
 * progress, turn ended, interruption cause) into one label, so no client has
 * to re-derive it and two screens cannot disagree.
 *
 *   working      process alive, a turn is in progress
 *   turn_done    process alive, the last turn ended — waiting for the next message
 *   open         row still `running`, but nothing is going on: no process (waiting
 *                for a resume), or alive without a finished turn yet
 *   interrupted  cut by the system or by hand — `interrupted_reason` says why
 *   ended        finished with no interruption cause
 *
 * An interruption cause wins over a live process: `interrupted_reason` is
 * cleared when a later turn succeeds (agent.ts), so a cause still standing on
 * an open mission means its last turn did not complete.
 */
import { toInterruptionReason, type InterruptionReason } from './interruption.js';

export type MissionLiveness = 'working' | 'turn_done' | 'open' | 'interrupted' | 'ended';

export type MissionLivenessInput = {
  status: string;
  /** The orchestrator holds the process in memory. */
  process_alive: boolean;
  turn_active: boolean;
  turn_complete: boolean;
  interrupted_reason: string | null;
  /** The idle reap ended the process after a clean last turn (`missions.released_after_turn`). */
  released_after_turn?: boolean;
  /** The task this mission ran for is DONE (`deliveredItsTask`). */
  task_done?: boolean;
};

/**
 * Whether a mission Timon ended had closed its task first. Asked only of an ended
 * `killed` row, so a long list looks up a task for those and for no other.
 */
export function deliveredItsTask(
  m: { id: string; status: string; interrupted_reason: string | null },
  taskOf: (missionId: string) => { status: string } | undefined,
): boolean {
  return m.status !== 'running' && m.interrupted_reason === 'killed' && taskOf(m.id)?.status === 'DONE';
}

export function missionLiveness(m: MissionLivenessInput): { liveness: MissionLiveness; interrupted_reason: InterruptionReason | null } {
  const reason = toInterruptionReason(m.interrupted_reason);
  // Only the process was given back once the work was delivered (its turn had ended, or
  // its task was closed and the worker stopped): that is an end, not a cut. A cause the
  // stream itself observed (a quota, say) still wins.
  if (m.status !== 'running' && (m.released_after_turn || m.task_done) && reason === 'killed') {
    return { liveness: 'ended', interrupted_reason: null };
  }
  if (m.status !== 'running') {
    return { liveness: reason ? 'interrupted' : 'ended', interrupted_reason: reason };
  }
  if (reason && !m.turn_active) return { liveness: 'interrupted', interrupted_reason: reason };
  if (!m.process_alive) return { liveness: 'open', interrupted_reason: reason };
  if (m.turn_active) return { liveness: 'working', interrupted_reason: reason };
  return { liveness: m.turn_complete ? 'turn_done' : 'open', interrupted_reason: reason };
}
