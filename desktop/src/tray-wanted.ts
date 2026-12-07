/**
 * Whether this shell should own a tray icon.
 *
 * An external watcher (outside the Electron app) may already show one tray for
 * start/stop/open. Exact `TIMON_DESKTOP_TRAY=off` skips ours so the OS tray
 * has a single Timon icon. Default stays with a tray on every platform.
 *
 * Without a tray the last window close already quits the shell (`main` closed
 * handler when `tray` is null). Quitting still runs `before-quit`, so an
 * embedded daemon this shell started is stopped rather than left orphaned; a
 * foreign daemon (service or external watcher) keeps running.
 */
export function trayWanted(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TIMON_DESKTOP_TRAY !== 'off';
}
