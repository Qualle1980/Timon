/**
 * Whether the daemon has finished the work that must run before the first
 * cockpit view can load its project and conversation without sitting on
 * "Reading…". The desktop gate reads this through `/api/health` (`workspace`).
 *
 * Set once the listen port is open and the boot reconciliation pass has
 * returned (or failed): that pass used to race the first HTTP answers and
 * leave `/api/health` silent for tens of seconds on a USB home.
 */

let workspaceReady = false;

export function markWorkspaceReady(): void {
  workspaceReady = true;
}

export function isWorkspaceReady(): boolean {
  return workspaceReady;
}

/** Tests only: a fresh boot must start unreadied. */
export function resetWorkspaceReadyForTests(): void {
  workspaceReady = false;
}
