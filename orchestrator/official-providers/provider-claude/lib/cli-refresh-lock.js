import { mkdirSync, rmdirSync, statSync, utimesSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Claude Code's own OAuth refresh lock: a folder it creates with `mkdir` inside its config folder
 * and holds across the token exchange (seen with strace on Claude Code 2.1.340). A CLI that finds
 * it taken waits about nine seconds, then sends no refresh at all. The refresh token rotates on
 * every exchange, and a token sent twice makes the server revoke the whole sign-in: whoever renews
 * an account's pair from outside the CLI holds this same lock, or two exchanges may cross.
 * It lives inside the account's folder, which a fenced mission may write, unlike the folder's
 * sibling `<configDir>.lock` the CLI also tries (and goes on without when refused).
 */
export const CLI_REFRESH_LOCK = '.oauth_refresh.lock';

/** The CLI judges a lock by its folder's age: kept fresh while held, so it is never taken over. */
const TOUCH_MS = 2_000;

export function cliRefreshLockPath(configDir) {
  return join(configDir, CLI_REFRESH_LOCK);
}

/**
 * Takes the lock, or returns null when a CLI (or anything else) holds it, or when it cannot be
 * made: no refresh is safe without it. The returned function releases it, once.
 */
export function tryHoldCliRefreshLock(configDir) {
  const path = cliRefreshLockPath(configDir);
  try {
    mkdirSync(path);
  } catch {
    return null;
  }
  const touch = setInterval(() => {
    const now = new Date();
    try { utimesSync(path, now, now); } catch { /* released or removed meanwhile */ }
  }, TOUCH_MS);
  touch.unref?.();
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    clearInterval(touch);
    try { rmdirSync(path); } catch { /* already gone */ }
  };
}

/** How long ago the lock was last touched, or null when nobody holds it. */
export function cliRefreshLockAgeMs(configDir, now = Date.now()) {
  try {
    return Math.max(0, now - statSync(cliRefreshLockPath(configDir)).mtimeMs);
  } catch {
    return null;
  }
}
