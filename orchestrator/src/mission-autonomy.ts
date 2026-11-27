/**
 * The one rule for "nobody is behind this mission". It lives in its own
 * module so both agent.ts (idle reap) and resources.ts (fence refusal) can
 * import it without an import cycle; two copies of the channel list would
 * drift and let an autonomous launch run unfenced.
 */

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
