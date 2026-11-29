/**
 * Which backends draw on the same usage quota, and what a usage limit forbids
 * (OpenAI terms audit of 2026-11-28, R1 and R3).
 *
 * R1. A usage limit is never got around by moving to another account of the
 * same provider: the providers' terms forbid "rotating accounts, or otherwise
 * bypassing usage limits". The accounts of one provider share its name
 * (`claude`, `claude@k3f9…`), and a profile that measures its quota on another
 * backend (`usageFrom`: chatgpt-plan on codex, the same ChatGPT pool) counts as
 * that backend. Another provider stays a fair fallback, and so does a stop.
 *
 * R3. On the ChatGPT pool, no real model call is made to find out whether a
 * limit is over ("Pause new requests … Do not … infer a reset time from this
 * code alone"): only the usage reading, which calls no model, or a person's own
 * gesture may release it (`backendStillDry`).
 */
import { catalogBackend } from './catalog.js';
import { splitBackendInstance } from './instance-id.js';

/** Shared pools known even before the catalogue is loaded (profile.js `usageFrom`). */
const KNOWN_SHARED_POOLS: Readonly<Record<string, string>> = { 'chatgpt-plan': 'codex' };

/**
 * The backend whose usage reading is this name's own (`usageFrom`: chatgpt-plan
 * reads the Codex gauge). Null when the name declares none, or is an account
 * instance (an @account reads its own sign-in, never another one's).
 */
export function usageReadingFrom(name: string): string | null {
  const { backend, accountId } = splitBackendInstance(name);
  if (accountId) return null;
  let shared: string | undefined;
  try {
    shared = catalogBackend(backend)?.usageFrom;
  } catch {
    shared = undefined;
  }
  return shared ?? KNOWN_SHARED_POOLS[backend] ?? null;
}

/** Pools on which no trial spawn tests a usage limit (R3). */
const NO_TRIAL_SPAWN_POOLS: ReadonlySet<string> = new Set(['codex']);

/** The quota pool a backend or account instance draws on: its provider, or
 *  the backend its quota is measured on. Null for no name. */
export function quotaPool(name: string | null | undefined): string | null {
  if (!name) return null;
  const { backend } = splitBackendInstance(name);
  let shared: string | undefined;
  try {
    shared = catalogBackend(backend)?.usageFrom;
  } catch {
    shared = undefined;
  }
  shared ??= KNOWN_SHARED_POOLS[backend];
  return shared ? splitBackendInstance(shared).backend : backend;
}

/** Whether two names draw on one quota pool (two accounts of one provider, codex and chatgpt-plan). */
export function sameQuotaPool(a: string | null | undefined, b: string | null | undefined): boolean {
  const pa = quotaPool(a);
  return pa !== null && pa === quotaPool(b);
}

/** A cooldown that records a usage limit: a full quota window, or no credit left.
 *  A circuit-breaker outage (`unavailable`) is not one. */
export function isUsageLimitKind(kind: string | null | undefined): boolean {
  return kind === 'rate_limit' || kind === 'exhausted';
}

/** Whether a usage limit on this backend may be tested by a real spawn (R3). */
export function trialSpawnAllowedAfterLimit(name: string | null | undefined): boolean {
  const pool = quotaPool(name);
  return pool === null || !NO_TRIAL_SPAWN_POOLS.has(pool);
}

/** The fields of a `backend_cooldowns` row the hold rule reads. */
export type CooldownLike = { backend: string; until: number; exact: number; kind: string };

/**
 * Whether Timon's own ESTIMATE of a reset is not allowed to end this limit
 * (TICKET 1 of R3): a usage limit on the ChatGPT pool that the provider gave no
 * reset time for (`exact = 0`). It stays until the usage reading says the quota
 * is open, or a person sends again; `until` is then only an estimate to show.
 */
export function estimateCannotRelease(row: CooldownLike): boolean {
  return row.exact !== 1 && isUsageLimitKind(row.kind) && !trialSpawnAllowedAfterLimit(row.backend);
}

/**
 * Whether `row` is an estimate that cannot release it (`estimateCannotRelease`)
 * and whose estimate has passed: the half-open state of PR A round 5. One
 * unattended test request may go out (`backendStillDry`); its success lifts the
 * hold, a new limit records it again with a doubled estimate (`nextEstimateMs`).
 */
export function estimateLapsed(row: CooldownLike, now = Date.now()): boolean {
  return estimateCannotRelease(row) && row.until <= now;
}

/** Upper bound of a doubled estimate (it never goes below the base duration). */
export const MAX_DOUBLED_ESTIMATE_MS = 24 * 3_600_000;

/**
 * Length of the estimate a new limit records: `baseMs`, or, when the half-open
 * test request of a lapsed estimate met the limit again, twice the previous
 * estimate, capped at `MAX_DOUBLED_ESTIMATE_MS` (or `baseMs` if that is longer).
 */
export function nextEstimateMs(
  known: (CooldownLike & { noted_at: number }) | undefined,
  baseMs: number,
  now = Date.now(),
): number {
  if (!known || !estimateLapsed(known, now)) return baseMs;
  const previous = Math.max(0, known.until - known.noted_at);
  return Math.min(Math.max(baseMs, 2 * previous), Math.max(baseMs, MAX_DOUBLED_ESTIMATE_MS));
}

/** Whether a cooldown row still sidelines its backend at `now`: before its
 *  `until`, or past an estimate that cannot release it. */
export function cooldownHeld(row: CooldownLike, now = Date.now()): boolean {
  return row.until > now || estimateCannotRelease(row);
}

/**
 * Whether a usage-limit hold recorded on `heldBackend` also blocks `requested`.
 * ChatGPT pool only (codex, chatgpt-plan and their @accounts): pool-wide.
 * Every other backend: exact name only (claude@A held leaves claude@B open).
 */
export function usageLimitHoldApplies(requested: string, heldBackend: string): boolean {
  if (requested === heldBackend) return true;
  const pool = quotaPool(requested);
  return pool !== null && NO_TRIAL_SPAWN_POOLS.has(pool) && sameQuotaPool(requested, heldBackend);
}

/**
 * The held usage-limit rows recorded on OTHER members of `name`'s pool: they
 * only ever block `name`; a reading of `name`'s own account says nothing about
 * them (PR A round 3). Empty outside the ChatGPT pool.
 */
export function foreignPoolHolds<T extends CooldownLike>(name: string, rows: readonly T[], now = Date.now()): T[] {
  return rows.filter((row) => row.backend !== name && isUsageLimitKind(row.kind) && cooldownHeld(row, now)
    && usageLimitHoldApplies(name, row.backend));
}

/** Whether usage limits held on OTHER names can block `name`: the ChatGPT pool only. */
export function holdsArePoolWide(name: string): boolean {
  return !trialSpawnAllowedAfterLimit(name);
}

/**
 * `findHeldUsageLimit` read from the registry. The other rows are listed only
 * for a ChatGPT-pool backend; every other one asks for its own row alone.
 */
export function heldUsageLimitFor<T extends CooldownLike>(
  name: string,
  registry: { getBackendCooldown(name: string): T | undefined; listBackendCooldowns(): T[] },
  now = Date.now(),
): T | undefined {
  if (holdsArePoolWide(name)) return findHeldUsageLimit(name, registry.listBackendCooldowns(), now);
  const own = registry.getBackendCooldown(name);
  return own && isUsageLimitKind(own.kind) && cooldownHeld(own, now) ? own : undefined;
}

/**
 * The held usage-limit cooldown that blocks `name`, if any.
 * Shared by one-shot refusal (`summary.ts`) and spawn/live-send (`backendStillDry`).
 */
export function findHeldUsageLimit<T extends CooldownLike>(
  name: string,
  rows: readonly T[],
  now = Date.now(),
): T | undefined {
  return rows.find(
    (row) => isUsageLimitKind(row.kind) && cooldownHeld(row, now) && usageLimitHoldApplies(name, row.backend),
  );
}
