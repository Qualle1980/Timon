/**
 * The one rule for "nobody is behind this mission". It lives in its own
 * module so both agent.ts (idle reap) and resources.ts (fence refusal) can
 * import it without an import cycle; two copies of the channel list would
 * drift and let an autonomous launch run unfenced.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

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

/** Non-human origins that are not idle-reaped but still have nobody to
 *  answer: a workflow node and daemon notices. Launch rule only. */
const UNATTENDED_LAUNCH_EXTRA = new Set(['workflow', 'system']);

/**
 * Whether a launch of this mission has nobody watching, so it must never fall
 * back to an unfenced launch. Wider than isAutonomousMission, which decides
 * idle reaping and stays unchanged. // P16a-2: per-turn provenance
 *
 * A workflow or system launch caused by a person's message, inside that very
 * request (`runAttendedByPerson`), has someone watching. Decided per LAUNCH,
 * never from a flag on the mission row: a later automated turn of the same
 * mission (a workflow report timer) runs outside that call and stays
 * unattended. Only the mission the person wrote to counts: a launch of
 * ANOTHER mission inside that context (the relaunched child's result
 * advancing a workflow to its next node, p16a1codex4) stays unattended.
 * Task and autonomous missions stay unattended either way.
 */
export function isUnattendedLaunch(m: { id: string; source_channel: string | null; task_id: string | null }): boolean {
  if (isAutonomousMission(m)) return true;
  if (!m.source_channel || !UNATTENDED_LAUNCH_EXTRA.has(m.source_channel)) return false;
  const a = personAttending.getStore();
  return !(a && a.open && a.missionId === m.id);
}

/**
 * Async context of a request where a person just wrote: launches made while
 * handling it (and the awaits under it) are attended. Work scheduled from
 * elsewhere — a timer the coordinator owns, a wake — never carries it.
 */
const personAttending = new AsyncLocalStorage<{ missionId: string; open: boolean }>();

/**
 * Runs `fn` as the handling of a person's own message to mission `missionId`
 * (see `isUnattendedLaunch`). The attendance closes when `fn` settles: a
 * continuation that outlives the request (an ACP result, the wake timer its
 * turn_complete arms, p16a1codex6) still carries the context but reads closed.
 */
export function runAttendedByPerson<T>(missionId: string, fn: () => T): T {
  const attendance = { missionId, open: true };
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
