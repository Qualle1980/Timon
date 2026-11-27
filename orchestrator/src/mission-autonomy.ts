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

/** Non-human origins that are not idle-reaped but still have nobody to
 *  answer: a workflow node and daemon notices. Launch rule only. */
const UNATTENDED_LAUNCH_EXTRA = new Set(['workflow', 'system']);

/**
 * Whether a launch of this mission has nobody watching, so it must never fall
 * back to an unfenced launch. Wider than isAutonomousMission, which decides
 * idle reaping and stays unchanged. // P16a-2: per-turn provenance
 *
 * A workflow or system conversation a person wrote in (`user_engaged`) has
 * someone watching: their follow-up launches attended. Task and autonomous
 * missions stay unattended whoever wrote in once — the next dispatch of the
 * same mission has nobody at the screen.
 */
export function isUnattendedLaunch(
  m: { source_channel: string | null; task_id: string | null; user_engaged?: number | null },
): boolean {
  if (isAutonomousMission(m)) return true;
  if (!m.source_channel || !UNATTENDED_LAUNCH_EXTRA.has(m.source_channel)) return false;
  return !m.user_engaged;
}
