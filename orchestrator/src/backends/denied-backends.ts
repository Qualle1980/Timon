/**
 * Central deny list for LLM backends (`TIMON_DENIED_BACKENDS`).
 *
 * The owner can exclude a backend (default: `codex`) so it never runs —
 * automatically or by an explicit choice — through any path. Decision logic
 * stays pure here; registry resolution and the last guard before a process
 * starts both call it.
 *
 * Denying `codex` also denies every profile whose runtime dialect is `codex`
 * and would start that same local Codex process (for example `ollama-cloud`).
 * A remote dialect that only reuses the name does not inherit the denial:
 * check `official-providers/provider-ollama-cloud/lib/index.js` — its profile
 * sets `dialect: 'codex'` and runs through the Codex CLI, so it is denied
 * when `codex` is denied.
 */
import { settingStr } from '../settings.js';
import { baseBackendId } from './instance-id.js';

/** Shipped default: Codex is denied until an explicit empty value lifts it. */
export const DEFAULT_DENIED_BACKENDS = 'codex';

/** Inactive-profile / error marker shared by registry and callers. */
export const DENIED_BACKEND_REASON = 'denied by TIMON_DENIED_BACKENDS';

export type DenyDialectContext = {
  /** True when this dialect would spawn a local process for the profile. */
  readonly dialectStartsLocalProcess: boolean;
};

/**
 * Parse the setting value into a set of backend ids (lower-case).
 *
 * - Exactly `''` lifts every denial.
 * - A string that yields no id after trim/split (e.g. `"   "` or `" , "`)
 *   keeps the default denial — only the explicit empty string lifts it.
 * - `null`, `undefined`, or any non-string keeps the default denial (fail closed).
 * - Comma-separated ids are trimmed and compared case-insensitively.
 */
export function parseDeniedBackendIds(raw: unknown): ReadonlySet<string> {
  if (raw === '') return new Set();
  if (typeof raw !== 'string') return parseDeniedBackendIds(DEFAULT_DENIED_BACKENDS);
  const ids = raw.split(',').map((part) => part.trim().toLowerCase()).filter((id) => id.length > 0);
  // Whitespace / commas alone are not an explicit lift: fail closed to the default.
  if (ids.length === 0) return parseDeniedBackendIds(DEFAULT_DENIED_BACKENDS);
  return new Set(ids);
}

/** Denied ids from the live setting (environment → config → db → default). */
export function deniedBackendIds(): ReadonlySet<string> {
  return parseDeniedBackendIds(settingStr('TIMON_DENIED_BACKENDS'));
}

/**
 * Whether `backendId` (or its account-instance base) is denied, either by its
 * own id or by a denied dialect that would start that dialect's local process.
 */
export function isBackendDenied(
  backendId: string,
  dialectId: string | null | undefined,
  denied: ReadonlySet<string>,
  context: DenyDialectContext,
): boolean {
  const id = baseBackendId(backendId).toLowerCase();
  if (denied.has(id)) return true;
  if (!dialectId || !context.dialectStartsLocalProcess) return false;
  return denied.has(dialectId.trim().toLowerCase());
}

/** English error when a denied backend is about to be chosen or started. */
export function deniedBackendError(backendId: string): Error {
  const base = baseBackendId(backendId);
  return new Error(
    `Backend ${base} is denied by TIMON_DENIED_BACKENDS and cannot be started`,
  );
}

/**
 * Reason string when the profile is denied, or null when it may run.
 * Callers supply whether the dialect starts a local process (unknown → true).
 */
export function denialReasonForProfile(
  profile: { id: string; dialect: string },
  denied: ReadonlySet<string>,
  dialectStartsLocalProcess: boolean,
): string | null {
  if (isBackendDenied(profile.id, profile.dialect, denied, { dialectStartsLocalProcess })) {
    return DENIED_BACKEND_REASON;
  }
  return null;
}
