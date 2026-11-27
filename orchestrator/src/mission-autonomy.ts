/**
 * The one rule for "nobody is behind this mission". It lives in its own
 * module so both agent.ts (idle reap) and resources.ts (fence refusal) can
 * import it without an import cycle; two copies of the channel list would
 * drift and let an autonomous launch run unfenced.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { LaunchProvenance } from './launch-boundary.js';

/** Channels of missions spawned autonomously (no human behind them).
 *  They are idle-reapable; everything else (chat) is not. */
const AUTONOMOUS_CHANNELS = new Set([
  'dispatcher', 'wake', 'recovery', 'verification', 'verification-loop',
  'pipeline', 'librarian', 'doc', 'routine',
  // `agent` = sub-mission spawned by an agent via `timon spawn`. No one
  // behind it either: without this a sub-mission stayed alive
  // indefinitely after its turn ended (incident 2026-07-27: a
  // coder held a process for 12h after delivering). The idle
  // reap only frees the SLOT: the return went out at the end of the turn
  // (`wake.ts handleMissionTurnComplete`), so the `terminated` it produces
  // notifies nothing — `missions.return_notified` has already been posted.
  'agent',
]);

export function isAutonomousMission(m: { source_channel: string | null; task_id: string | null }): boolean {
  if (m.task_id) return true; // any dispatched task mission
  return !!m.source_channel && AUTONOMOUS_CHANNELS.has(m.source_channel);
}

/** Why an unattended launch happens: a label for logs and deferrals, never a permission. */
export type UnattendedCause = Extract<LaunchProvenance, { attended: false }>['cause'];

function causeOf(m: { source_channel: string | null; task_id: string | null }): UnattendedCause {
  if (m.task_id) return 'dispatcher';
  switch (m.source_channel) {
    case 'dispatcher': return 'dispatcher';
    case 'wake': return 'wake';
    case 'recovery': return 'recovery';
    case 'workflow': return 'workflow';
    case 'agent': return 'delegation';
    case 'librarian': case 'doc': case 'routine': return 'memory-job';
    default: return 'resume';
  }
}

/**
 * Who asked for this launch or turn (P16a-2, per turn, never per mission).
 * Attended only inside the request of a person (`runAttendedByPerson`, a user
 * session in the same request) and only for the mission that person wrote to
 * or the one their request creates. The channel is a label: a chat whose next
 * turn a timer, a wake or a retry starts is unattended like any other.
 * Autonomous missions (task, dispatcher, sub-mission) stay unattended even
 * inside a request of a person: their process goes on alone.
 */
export function launchProvenance(
  m: { id: string; source_channel: string | null; task_id: string | null },
  cause?: UnattendedCause,
): LaunchProvenance {
  const unattended: LaunchProvenance = { attended: false, cause: cause ?? causeOf(m) };
  if (isAutonomousMission(m)) return unattended;
  const a = personAttending.getStore();
  if (!a || !a.open) return unattended;
  // A spawn request names no mission yet: the first one it launches is the person's.
  if (a.missionId === null) a.missionId = m.id;
  if (a.missionId !== m.id) return unattended;
  return { attended: true, userId: a.userId, via: 'ui-session', requestId: a.requestId };
}

/**
 * Whether a launch of this mission has nobody watching, so it must never fall
 * back to an unfenced launch. See `launchProvenance`.
 *
 * Decided per LAUNCH, never from a flag on the mission row: a later automated
 * turn of the same mission (a workflow report timer) runs outside that call
 * and stays unattended. Only the mission the person wrote to counts: a launch
 * of ANOTHER mission inside that context (the relaunched child's result
 * advancing a workflow to its next node, p16a1codex4) stays unattended.
 */
export function isUnattendedLaunch(m: { id: string; source_channel: string | null; task_id: string | null }): boolean {
  return !launchProvenance(m).attended;
}

type Attendance = { missionId: string | null; open: boolean; userId: string; requestId: string };

/**
 * Async context of a request where a person just wrote: launches made while
 * handling it (and the awaits under it) are attended. Work scheduled from
 * elsewhere — a timer the coordinator owns, a wake — never carries it.
 */
const personAttending = new AsyncLocalStorage<Attendance>();

/** Whether the current code runs inside the open request of a person (any mission). */
export function insidePersonRequest(): boolean {
  return personAttending.getStore()?.open === true;
}

/**
 * Runs `fn` as the handling of a person's own message to mission `missionId`
 * (see `launchProvenance`), or, with `null`, of their request creating a
 * mission (the first mission it launches). The attendance closes when `fn`
 * settles: a continuation that outlives the request (an ACP result, the wake
 * timer its turn_complete arms, p16a1codex6) still carries the context but
 * reads closed. Only daemon code that checked a user session calls it.
 */
export function runAttendedByPerson<T>(
  missionId: string | null,
  fn: () => T,
  who: { userId?: string | null; requestId?: string } = {},
): T {
  const attendance: Attendance = {
    missionId,
    open: true,
    userId: who.userId ?? 'local',
    requestId: who.requestId ?? randomUUID(),
  };
  const close = (): void => { attendance.open = false; };
  let out: T;
  try {
    out = personAttending.run(attendance, fn);
  } catch (err) {
    close();
    throw err;
  }
  if (out instanceof Promise) return out.finally(close) as T;
  close();
  return out;
}

/**
 * Runs `fn` outside any person's request. For the spawn of a mission process:
 * the fence decision above it sees the person, but the child's events (its
 * exit, the wake timer that exit schedules) are later automated work and must
 * not inherit the attendance (p16a1codex5).
 */
export function outsidePersonRequest<T>(fn: () => T): T {
  return personAttending.exit(fn);
}
