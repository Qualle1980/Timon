/**
 * P16a "Entscheidung Uebergang": an unattended mission that starts without a
 * fence under `TIMON_WINDOWS_UNATTENDED=warn` carries the label UNGESCHUETZT
 * in its own thread, so the person reading it sees it ran unprotected. One
 * `launch_unprotected` event per cause: a relaunch for the same reason (every
 * wake, every retry) adds nothing, a new cause is said again.
 */
import { bus } from './bus.js';
import { db, dbApi } from './db.js';
import { WINDOWS_UNPROTECTED_LABEL } from './launch-boundary.js';

export const LAUNCH_UNPROTECTED_EVENT = 'launch_unprotected';

export type LaunchUnprotectedPayload = { type: typeof LAUNCH_UNPROTECTED_EVENT; label: typeof WINDOWS_UNPROTECTED_LABEL; reason: string };

type Fence = { state: string; warning?: string | null; label?: string } | null | undefined;

/** Writes the event when `fence` is a labelled unfenced launch; true when it wrote one. Never throws. */
export function noteUnprotectedLaunch(missionId: string, fence: Fence): boolean {
  if (!fence || fence.state !== 'unfenced' || fence.label !== WINDOWS_UNPROTECTED_LABEL) return false;
  const reason = fence.warning?.trim() || `${WINDOWS_UNPROTECTED_LABEL}: this unattended run has no fence.`;
  try {
    const last = db.prepare(`SELECT payload FROM events WHERE mission_id = ? AND type = ? ORDER BY id DESC LIMIT 1`)
      .get(missionId, LAUNCH_UNPROTECTED_EVENT) as { payload: string } | undefined;
    if (last) {
      try {
        if ((JSON.parse(last.payload) as { reason?: unknown }).reason === reason) return false;
      } catch { /* an unreadable payload is written again */ }
    }
    const body: LaunchUnprotectedPayload = { type: LAUNCH_UNPROTECTED_EVENT, label: WINDOWS_UNPROTECTED_LABEL, reason };
    const row = dbApi.insertEvent(missionId, LAUNCH_UNPROTECTED_EVENT, body);
    bus.publish({ kind: 'event', missionId, type: LAUNCH_UNPROTECTED_EVENT, timestamp: row.timestamp, payload: body });
    return true;
  } catch (err) {
    console.warn(`[launch] UNGESCHUETZT event of mission ${missionId.slice(0, 8)} not written: ${(err as Error).message}`);
    return false;
  }
}
