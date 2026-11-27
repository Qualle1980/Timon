// @ts-check
/**
 * Pure helpers for the ChatGPT Plan sign-in section (browser half).
 * Importable from node:test without React or `@timon/ui`.
 */

/** Poll while a login window is open. */
export const LOGIN_POLL_INTERVAL_MS = 3_000;

/** Give up on an open login after this long. */
export const LOGIN_POLL_MAX_MS = 10 * 60 * 1_000;

/**
 * OAuth session states the status route reports (never a token).
 * @typedef {'active' | 'pending' | 'exchanging' | 'needs_login' | 'revoked'} OAuthState
 */

/**
 * UI status kinds for the status line.
 * @typedef {'signed_out' | 'signed_in' | 'needs_login' | 'pending'} StatusKind
 */

/**
 * Map a durable OAuth session state to the status line kind.
 * @param {string | null | undefined} state
 * @returns {StatusKind}
 */
export function statusKind(state) {
  if (state === 'active') return 'signed_in';
  if (state === 'pending' || state === 'exchanging') return 'pending';
  if (state === 'needs_login') return 'needs_login';
  // revoked, missing, or unknown → signed out
  return 'signed_out';
}

/**
 * Whether an open-login poll should stop.
 *
 * - `active` — signed in
 * - `needs_login` — attempt finished back at needs sign-in (after progress, or
 *   when `requireProgress` is false for the unit rule)
 * - elapsed ≥ 10 minutes — safety stop
 *
 * While a fresh login is still waiting for the callback, durable status often
 * stays `needs_login`; pass `{ requireProgress: true, seenProgress }` so the
 * UI keeps polling until pending/exchanging was seen (or the timeout).
 *
 * @param {string | null | undefined} state
 * @param {number} elapsedMs
 * @param {{ requireProgress?: boolean; seenProgress?: boolean; maxMs?: number }} [options]
 * @returns {boolean}
 */
export function shouldStopLoginPoll(state, elapsedMs, options = {}) {
  const maxMs = typeof options.maxMs === 'number' ? options.maxMs : LOGIN_POLL_MAX_MS;
  if (typeof elapsedMs === 'number' && elapsedMs >= maxMs) return true;
  if (state === 'active') return true;
  if (state === 'needs_login') {
    if (options.requireProgress === true) return options.seenProgress === true;
    return true;
  }
  return false;
}

/**
 * True when the status shows a login/refresh still in flight.
 * @param {string | null | undefined} state
 * @returns {boolean}
 */
export function isLoginInFlight(state) {
  return state === 'pending' || state === 'exchanging';
}

/**
 * Read a declared plugin setting from `ctx.settings.get()`'s payload.
 * The platform returns `{ settings: [{ key, value, default, … }] }`; the SDK
 * type also allows a flat record.
 *
 * @param {unknown} payload
 * @param {string} key
 * @param {unknown} [fallback]
 * @returns {unknown}
 */
export function settingValue(payload, key, fallback = undefined) {
  if (!payload || typeof payload !== 'object') return fallback;
  const record = /** @type {Record<string, unknown>} */ (payload);
  if (Array.isArray(record.settings)) {
    const row = record.settings.find((entry) => entry && typeof entry === 'object' && /** @type {{ key?: unknown }} */ (entry).key === key);
    if (!row || typeof row !== 'object') return fallback;
    const item = /** @type {{ value?: unknown; default?: unknown }} */ (row);
    if (item.value !== undefined && item.value !== null) return item.value;
    if (item.default !== undefined) return item.default;
    return fallback;
  }
  return key in record ? record[key] : fallback;
}
