/**
 * Quota usage, backend-agnostic view.
 *
 * WHY: the only usage probe that exists (Claude Code OAuth endpoint)
 * was called hard-coded by the API, so TIMON showed the usage of the Anthropic
 * account whatever mission was being viewed — a wrong figure as soon as we run
 * on another backend, and impossible to tell apart from a real 0%.
 *
 * Here, we ask the BACKEND whether it can report a usage (capability
 * `accountUsage`, see `backends/types.ts`) and we distinguish four states, never
 * confused:
 *
 *   - `supported: true, connected: true`  → real figures;
 *   - `supported: true, connected: false` → probe present, no CLI session
 *                                           (`reason: not_signed_in`). Idle,
 *                                           not an outage;
 *   - `supported: false`                  → the dialect exposes no usage,
 *                                           or not for this profile. The caller
 *                                           SHOWS NOTHING, above all not a
 *                                           gauge at zero;
 *   - throw                               → probe present but failing
 *                                           (network, 5xx). The API returns 503.
 */

import {
  backendCatalog,
  deniedUsageProbe,
  getBackend,
  isBackendName,
  type AccountUsage,
  type Backend,
  type BackendName,
  type CatalogBackend,
  type UsageProbeOptions,
} from './backends/index.js';
import { isUsageNotSignedInError, type UsageNotSignedInCode } from './backends/usage-error.js';
import { listBackendAccountsFor } from './backends/accounts.js';
import { isAccountInstanceId } from './backends/instance-id.js';
import type { DbViewer } from './users/owned.js';
import type { UsageEntry, UsageCollector } from './plugins/contract/usage.js';
export type { UsageEntry, UsageCollector } from './plugins/contract/usage.js';

export type UsageReport =
  | { backend: BackendName; supported: true; connected: true; usage: AccountUsage }
  | { backend: BackendName; supported: true; connected: false; reason: UsageNotSignedInCode }
  | { backend: BackendName; supported: false; reason: string };

/**
 * Minimum spacing between two FORCED probes of one backend. `force` comes from
 * a person's ↻, but the route that carries it is open to any plugin holding
 * `usage:read`: one that set it in a polling loop would hammer the provider's
 * usage endpoint, which answers 429 and then refuses the gauge for minutes.
 * Inside the floor the probe serves its cache, exactly as without the option.
 */
export const FORCED_PROBE_FLOOR_MS = 5_000;
const lastForcedAt = new Map<string, number>();

/** Whether a refresh asked for `backend` may skip the probe's cache now; a
 *  granted one starts the floor. Only a literal `true` counts (a plugin hands
 *  this object over unchecked). */
function forceGranted(backend: string, options: UsageProbeOptions | null | undefined): boolean {
  if (options?.force !== true) return false;
  const now = Date.now();
  const last = lastForcedAt.get(backend);
  if (last !== undefined && now - last < FORCED_PROBE_FLOOR_MS) return false;
  lastForcedAt.set(backend, now);
  return true;
}

/** Forget the floor, so a test starts from a fresh daemon. */
export function resetForcedUsageProbes(): void {
  lastForcedAt.clear();
}

/**
 * Usage for the account that serves `backend`. Throw only when the probe exists
 * and fails — "unsupported" and "not signed in" are valid responses, not
 * errors. See `UsageProbeOptions` and `FORCED_PROBE_FLOOR_MS` for `options.force`.
 */
export async function getBackendUsage(
  name: BackendName | null | undefined,
  options?: UsageProbeOptions,
): Promise<UsageReport> {
  const backend = getBackend(name);
  return probeBackend(backend, forceGranted(backend.name, options));
}

/** What a probe needs: a name and, when there is one, the probe itself. A
 *  `Backend` is one; so is the read-only probe of a denied backend. */
type UsageSource = Pick<Backend, 'name' | 'accountUsage'>;

async function probeBackend(backend: UsageSource, force: boolean): Promise<UsageReport> {
  if (!backend.accountUsage) {
    return {
      backend: backend.name,
      supported: false,
      reason: `backend "${backend.name}" exposes no account usage`,
    };
  }
  try {
    // No argument at all when not forced: a probe sees exactly the call it saw
    // before the option existed.
    const usage = await (force ? backend.accountUsage({ force: true }) : backend.accountUsage());
    if (!usage) {
      return {
        backend: backend.name,
        supported: false,
        reason: `usage probe not applicable to profile "${backend.name}"`,
      };
    }
    return { backend: backend.name, supported: true, connected: true, usage };
  } catch (error) {
    if (isUsageNotSignedInError(error)) {
      return { backend: backend.name, supported: true, connected: false, reason: error.code };
    }
    throw error;
  }
}

type RegisteredCollector = { owner: string; collect: UsageCollector };

/**
 * Plugin-supplied probes, by backend id. They are consulted only when the
 * dialect exposes none: a plugin extends the product, it does not overwrite a
 * first-party measurement with its own.
 */
const collectors = new Map<string, RegisteredCollector>();

export function registerUsageCollector(owner: string, backend: string, collect: UsageCollector): () => void {
  const existing = collectors.get(backend);
  if (existing) {
    throw new Error(
      `usage collector for backend \`${backend}\` already registered by \`${existing.owner}\` — `
      + 'two probes would report two different truths for the same account',
    );
  }
  collectors.set(backend, { owner, collect });
  return () => {
    if (collectors.get(backend)?.owner !== owner) return;
    collectors.delete(backend);
    // A probe of the unloaded collector (hung or not) never answers for its
    // replacement; the probes of the other backends go on untouched.
    dropBulkUsage(backend);
  };
}

/** Backends a plugin currently supplies a probe for. */
export function usageCollectorBackends(): string[] {
  return [...collectors.keys()];
}

function entryOf(item: CatalogBackend): Omit<UsageEntry, 'available' | 'usage'> {
  return {
    backend: item.id,
    label: item.label,
    vendor: item.vendor ?? item.label,
    brand: item.brand ?? null,
  };
}

/** The source of a shared entry, or null when it cannot be read right now
 *  (uninstalled, switched off, no credentials): never the default backend
 *  instead. A backend denied for work (`TIMON_DENIED_BACKENDS`) is still read
 *  through its usage probe alone: the gauge starts nothing, and the denied
 *  backend stays out of the registry, so no mission can reach it this way. */
function usageSource(source: string): UsageSource | null {
  if (isBackendName(source)) {
    try {
      return getBackend(source);
    } catch {
      return null;
    }
  }
  const probe = deniedUsageProbe(source);
  return probe ? { name: source, accountUsage: probe } : null;
}

/** Whether `viewer` may see `source` itself: a subscription account they may
 *  not use does not exist for them, through a shared entry neither. */
function sourceVisible(source: string, visible: ReadonlySet<string>): boolean {
  const entry = backendCatalog().find((candidate) => candidate.id === source);
  // An account instance that is not in the catalogue right now (its backend
  // off or denied) has no owner to check against: treated as not visible, so
  // its id never leaks.
  if (!entry) return !isAccountInstanceId(source);
  return !entry.account || visible.has(entry.account.id);
}

/**
 * Usage of an entry that draws on another backend's quota (`usageFrom`, set by
 * the catalogue only when the entry has no probe of its own): the SOURCE's
 * probe, through the same path as the source's own entry, so its cache (Codex:
 * 60 s per sign-in) serves both and the pool is read once. The figures keep
 * this entry's identity, with `sharedWith` naming whose they are.
 */
async function sharedUsageFor(item: CatalogBackend, source: string, force: boolean): Promise<UsageEntry> {
  const base = { ...entryOf(item), sharedWith: source };
  const backend = usageSource(source);
  // No `connected: false`: no sign-in would bring this source back, and a
  // disconnected entry stops the monitor's polling of every other entry.
  if (!backend) return { ...base, available: false, usage: null, reason: USAGE_SOURCE_UNAVAILABLE };
  try {
    const report = await probeBackend(backend, force);
    if (!report.supported) return { ...base, available: false, usage: null };
    if (!report.connected) return { ...base, available: false, usage: null, connected: false, reason: report.reason };
    // The time of the underlying reading (a cached one included); a probe that
    // keeps no record of it was read just now.
    const readAt = report.usage.read_at ?? new Date().toISOString();
    return { ...base, available: true, usage: report.usage, connected: true, readAt };
  } catch (error) {
    return { ...base, available: false, usage: null, error: errorText(error) };
  }
}

/** The message of whatever a probe rejected with: a plugin may reject with
 *  null or a string, and that must not throw again and fail the whole list. */
function errorText(error: unknown): string {
  try {
    if (error instanceof Error) return typeof error.message === 'string' ? error.message : 'usage probe failed';
    return error == null ? 'usage probe failed' : String(error);
  } catch {
    return 'usage probe failed'; // an object that cannot even be turned into text
  }
}

/** `UsageEntry.reason` of a shared entry whose source backend is not active. */
export const USAGE_SOURCE_UNAVAILABLE = 'usage_source_unavailable';

/**
 * Usage of one catalogue entry. Exported for the tests, and because it states
 * the precedence in one place: the dialect probe FIRST, a plugin collector
 * only when the product cannot measure this profile itself. A plugin extends
 * the catalogue (a provider it registered, §10.15), it never overwrites a
 * first-party measurement — nor does it get a second chance when that
 * measurement is temporarily failing, which would silently swap a real outage
 * for a third party's numbers.
 */
export async function collectUsageFor(
  item: CatalogBackend,
  options?: UsageProbeOptions,
  visible: ReadonlySet<string> = new Set(),
): Promise<UsageEntry> {
  const base = entryOf(item);
  // A source the viewer may not see: no figures and no name of it, the same
  // answer as an entry without any probe. Checked BEFORE the floor, so such a
  // viewer cannot use up the refresh of someone who may see it.
  if (item.usageFrom && !sourceVisible(item.usageFrom, visible)) return { ...base, available: false, usage: null };
  // Decided once: the dialect probe and the collector below are two ways of
  // measuring the same entry, not two refreshes. The floor belongs to what is
  // probed: a shared entry and its source hit one endpoint, so they share it.
  const force = forceGranted(item.usageFrom ?? item.id, options);
  if (item.usageFrom) return sharedUsageFor(item, item.usageFrom, force);
  try {
    if (item.accountUsage) {
      const report = await probeBackend(getBackend(item.id as BackendName), force);
      if (report.supported) {
        if (!report.connected) {
          return {
            ...base,
            available: false,
            usage: null,
            connected: false,
            reason: report.reason,
          };
        }
        return { ...base, available: true, usage: report.usage, connected: true };
      }
    }
    const collector = collectors.get(item.id);
    if (!collector) return { ...base, available: false, usage: null };
    const usage = await (force ? collector.collect({ force: true }) : collector.collect());
    return usage
      ? { ...base, available: true, usage }
      : { ...base, available: false, usage: null };
  } catch (error) {
    if (isUsageNotSignedInError(error)) {
      return { ...base, available: false, usage: null, connected: false, reason: error.code };
    }
    return { ...base, available: false, usage: null, error: errorText(error) };
  }
}

/**
 * Ids of the subscription accounts `viewer` may use. No viewer (a plugin job,
 * an anonymous first-run request) is no account at all: an account one may
 * not use does not exist for them, its name and its figures included.
 */
function visibleAccounts(viewer: DbViewer | null | undefined): Set<string> {
  return new Set(viewer ? listBackendAccountsFor(viewer).map((row) => row.id) : []);
}

/**
 * Snapshot of every active backend, one broken provider never hiding the
 * others: each probe is isolated, so a 401 on one account still lets the rest
 * report.
 *
 * Subscription accounts (TODO #330) are measured on their own sign-in, and
 * only those `viewer` may use are listed. An account is listed only when it
 * has a figure or a failing probe (an expired token shows as stale): one that
 * is not signed in is left out — the settings already tell its state, and a
 * gauge would have nothing to say.
 */
export async function collectUsage(viewer: DbViewer | null = null, options?: UsageProbeOptions): Promise<UsageEntry[]> {
  const visible = visibleAccounts(viewer);
  const items = backendCatalog().filter((entry) => !entry.account || visible.has(entry.account.id));
  const entries = await Promise.all(items.map((item) => bulkProbe(item, options, visible, USAGE_BULK_WAIT_MS, viewer?.id ?? null)));
  return entries.filter((entry, index) => !items[index]!.account || entry.available || entry.error !== undefined
    || entry.reason === USAGE_STILL_MEASURING);
}

/** How long the bulk list waits for one slow probe. A probe still running then
 *  answers `USAGE_STILL_MEASURING` and goes on filling its cache, so one slow
 *  account never holds back the figures every other backend already has. */
export const USAGE_BULK_WAIT_MS = 5_000;
/** `UsageEntry.reason` of an entry whose probe outlasted `USAGE_BULK_WAIT_MS`. */
export const USAGE_STILL_MEASURING = 'usage_still_measuring';

/** How long a late answer stands in for a probe that outlasts the bulk wait again. */
const LATE_ENTRY_TTL_MS = 2 * 60_000;
/** Bulk probes still running, joined by the next bulk list instead of started
 *  again; and the last answer each one gave after its list had gone out. A
 *  probe with no cache of its own (a plugin collector may have none) that
 *  always outlasts the wait still shows its figures: the next list serves the
 *  late answer. Keyed by what decides the answer: entry, source visibility, force. */
const bulkInflight = new Map<string, { probe: Promise<UsageEntry>; at: number }>();
/** A probe running longer than this is not joined any more: one that never
 *  settles must not hold every later list (and a replacement collector) back. */
const BULK_JOIN_MAX_MS = 60_000;
const lateEntries = new Map<string, { entry: UsageEntry; at: number; startedAt: number }>();
/** Bumped when a backend's collector unloads: an answer of a probe started before never lands. */
const bulkEpoch = new Map<string, number>();

/** One entry of the bulk list (exported for the tests, which shorten `waitMs`). */
export function bulkProbe(
  item: CatalogBackend, options: UsageProbeOptions | undefined, visible: ReadonlySet<string>, waitMs = USAGE_BULK_WAIT_MS,
  viewerId: string | null = null,
): Promise<UsageEntry> {
  // Everything that decides whose figures the answer carries is in the key: a
  // row re-registered under the same id with another source or account never
  // joins (or inherits the late answer of) a probe of the old one. The viewer
  // too: a collector may measure with the credentials of whoever asked, so one
  // user never joins (or inherits the late answer of) another user's probe.
  const key = JSON.stringify([
    item.id, viewerId, item.account?.id ?? null, item.usageFrom ?? null,
    item.usageFrom ? sourceVisible(item.usageFrom, visible) : null, options?.force === true,
  ]);
  const running = bulkInflight.get(key);
  let probe = running && Date.now() - running.at < BULK_JOIN_MAX_MS ? running.probe : undefined;
  if (!probe) {
    // Never rejects: whatever one probe throws stays an error on its own row,
    // so the bulk list (and /all) always answers for every other gauge.
    const started = collectUsageFor(item, options, visible)
      .catch((error: unknown): UsageEntry => ({ ...entryOf(item), available: false, usage: null, error: errorText(error) }));
    const own = { probe: started, at: Date.now(), epoch: bulkEpoch.get(item.id) ?? 0 };
    probe = started;
    bulkInflight.set(key, own);
    started.then(
      // Kept even when a later probe replaced this one (it ran past the join
      // limit): a probe that always takes longer than that still shows its
      // figures. Never over the answer of a probe that started later.
      (entry) => {
        if ((bulkEpoch.get(item.id) ?? 0) !== own.epoch) return;
        const kept = lateEntries.get(key);
        if (!kept || kept.startedAt <= own.at) lateEntries.set(key, { entry, at: Date.now(), startedAt: own.at });
      },
      () => { if (bulkInflight.get(key) === own) lateEntries.delete(key); },
    ).finally(() => { if (bulkInflight.get(key) === own) bulkInflight.delete(key); });
  }
  // An expired late answer is dropped, not kept: rows of deleted accounts
  // never pile up in a long-running daemon.
  const now = Date.now();
  for (const [lateKey, value] of lateEntries) if (now - value.at >= LATE_ENTRY_TTL_MS) lateEntries.delete(lateKey);
  const late = lateEntries.get(key);
  // The stand-in says when it was read: a reader that stores the last reading
  // never lets it overwrite a newer one taken meanwhile.
  // The reading's own time first (a collector answering from its cache), else
  // when its probe STARTED: the sample is at least that old, and a reading a
  // later probe stored meanwhile is newer.
  // Only figures stand in: an old "not signed in" or error would stop the
  // widget polling right after the owner signed in; "still measuring" keeps it.
  const fallback = late && late.entry.available
    ? { ...late.entry, readAt: late.entry.readAt ?? late.entry.usage?.read_at ?? new Date(late.startedAt).toISOString() }
    : undefined;
  // Said while it is still measured too: without it, a slow probe shows the same pool as a second gauge.
  const sharedWith = item.usageFrom && sourceVisible(item.usageFrom, visible) ? item.usageFrom : undefined;
  return withinBulkWait(probe, item, waitMs, fallback, sharedWith);
}

/** Drops the bulk list's memory of one backend row. */
function dropBulkUsage(backend: string): void {
  bulkEpoch.set(backend, (bulkEpoch.get(backend) ?? 0) + 1);
  for (const map of [bulkInflight, lateEntries]) {
    for (const key of [...map.keys()]) if ((JSON.parse(key) as unknown[])[0] === backend) map.delete(key);
  }
}

/** Drops the bulk list's memory (tests). */
export function resetBulkUsage(): void {
  bulkInflight.clear();
  lateEntries.clear();
}

/** `probe`, or after `ms` the last late answer `fallback` when there is one,
 *  else the entry `USAGE_STILL_MEASURING` (exported for the tests). */
export function withinBulkWait(probe: Promise<UsageEntry>, item: CatalogBackend, ms = USAGE_BULK_WAIT_MS, fallback?: UsageEntry, sharedWith?: string): Promise<UsageEntry> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<UsageEntry>((resolve) => {
    timer = setTimeout(() => resolve(fallback
      ?? { ...entryOf(item), ...(sharedWith ? { sharedWith } : {}), available: false, usage: null, reason: USAGE_STILL_MEASURING }), ms);
    timer.unref?.();
  });
  return Promise.race([probe, pending]).finally(() => clearTimeout(timer));
}

/** Usage of a single backend, or `null` when that backend does not exist for
 *  `viewer` (an account they may not use included). */
export async function collectBackendUsage(
  backend: string,
  viewer: DbViewer | null = null,
  options?: UsageProbeOptions,
): Promise<UsageEntry | null> {
  const item = backendCatalog().find((candidate) => candidate.id === backend);
  const visible = visibleAccounts(viewer);
  if (!item || (item.account && !visible.has(item.account.id))) return null;
  return collectUsageFor(item, options, visible);
}
