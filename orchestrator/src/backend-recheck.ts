/**
 * Live re-check of a sidelined backend, BEFORE a spawn is refused.
 *
 * WHY (tester incident, macOS, 0.1.5-rc.8, 2026-10-18). A codex turn ended on a
 * usage-limit sentence at 15:26; `backend_cooldowns` estimated the reopening at
 * "now + 5 h" (a textual hit carries no time) and every spawn until 20:26 was
 * refused — while the LLM Quota widget, which asks the provider, showed the
 * account green after its real reset. The registry was being trusted as the
 * truth; it is only a record of the last failure.
 *
 * Rule (decision of 2026-10-18): a recorded exclusion never decides on its own
 * whether an LLM call may start. Before each spawn the backend is re-tested:
 *
 *   1. for a QUOTA exclusion, the account's usage probe (`getBackendUsage`, the
 *      same one the widget reads) decides — a full window keeps the refusal and
 *      replaces the estimate with the provider's reset time; no full window
 *      lifts the exclusion;
 *   2. with no answer to read (no probe for this backend, probe down, not
 *      signed in) and for the two other families (402 without credit, circuit
 *      breaker), the spawn itself is the test: ONE attempt per backend per
 *      `RECHECK_INTERVAL_MS`. A turn that succeeds lifts the exclusion
 *      (`clearBackendCooldown` in agent.ts), a new failure records it again;
 *   3. EXCEPT a usage limit on the ChatGPT pool (codex, chatgpt-plan and their
 *      accounts; OpenAI terms audit of 2026-11-28, R3): no real model call
 *      tests it. Only the usage reading above (no model call), the provider's
 *      reset time it records, or a person's own gesture (their send, inside
 *      their request) releases it. A 429 alone never yields a reset time, so
 *      an ESTIMATED `until` does not end it either (`cooldownHeld`): only an
 *      exact provider time does; the estimate is kept for display.
 *      Once that estimate has passed with nothing measured (chatgpt-plan has
 *      no gauge of its own), the hold goes half-open (PR A round 5): exactly
 *      ONE unattended request may test it, never two at once. Its success
 *      lifts the hold; a new 429/402 records it again with twice the estimate
 *      (capped at 24 h, `nextEstimateMs`).
 *
 * The interval is also how long the failure that recorded the exclusion stays
 * the freshest evidence there is: probes cache their answer (up to 2 min for
 * copilot), so a reading taken in that window may predate the failure itself.
 * Without that bound, the night of 2026-08-22 (36 turns into a dry backend in a
 * row) would come back, one spawn per minute.
 */
import { dbApi } from './db.js';
import { asBackendName, getBackend, type BackendName } from './backends/index.js';
import type { AccountUsage } from './backends/types.js';
import { getBackendUsage } from './usage.js';
import { messageTime } from './message-dates.js';
import { cooldownHeld, estimateLapsed, foreignPoolHolds, holdsArePoolWide, isUsageLimitKind, quotaPool, trialSpawnAllowedAfterLimit } from './backends/quota-pool.js';
import { insidePersonRequest } from './mission-autonomy.js';

/** Minimum gap between two real tests of the same sidelined backend. */
export const RECHECK_INTERVAL_MS = 2 * 60_000;

/** A probe slower than this answers nothing: the spawn path must not hang on
 *  a provider endpoint (copilot spawns its CLI to answer). */
const PROBE_TIMEOUT_MS = 10_000;

/** Last trial spawn allowed per backend, in ms epoch. In memory on purpose: a
 *  restart that forgets it costs one extra attempt, nothing more. */
const lastTrial = new Map<string, number>();

/** Probe running per backend: a spawn and the sweep asking at the same moment
 *  share one request instead of hitting the provider twice. */
const inflight = new Map<string, Promise<UsageVerdict | null>>();

/** Last probe started per backend, whoever asked. Only the sweep reads it: a
 *  spawn keeps its own rule (a probe with no answer leaves room for a trial). */
const lastProbe = new Map<string, number>();

/**
 * The half-open test request in flight per quota POOL (PR A round 5, one per
 * pool since round 6): the backend that carries it, the rows it tests and when
 * it was let through. While one runs, no second one goes out on any member of
 * the pool. It ends with the carrier's turn (`endHalfOpenProbe`), or after
 * `HALF_OPEN_LEASE_MS` if that turn never reports back.
 */
type TestedRow = { backend: string; noted_at: number };
const halfOpen = new Map<string, { carrier: string; rows: TestedRow[]; at: number }>();

/** Last half-open test request let through per pool: the next one, on any
 *  member, waits `RECHECK_INTERVAL_MS`. */
const lastPoolTest = new Map<string, number>();

/** The key of `name`'s pool in `halfOpen`. */
function poolKey(name: string): string {
  return quotaPool(name) ?? name;
}

/** How long a half-open test request holds its slot if its turn never ends. */
export const HALF_OPEN_LEASE_MS = 30 * 60_000;

export type UsageVerdict =
  | { state: 'open' }
  | { state: 'dry'; resetsAt: number; window: string };

/**
 * What a usage reading says about the quota, or null when it says nothing
 * (no window reported). A window counts as full at 100 % with a reset still
 * ahead; the latest such reset is when the account reopens.
 */
export function usageVerdict(usage: AccountUsage, now = Date.now()): UsageVerdict | null {
  let known = false;
  let dry: { resetsAt: number; window: string } | null = null;
  for (const [window, w] of Object.entries(usage.windows)) {
    if (!w) continue;
    known = true;
    const resetsAt = Date.parse(w.resets_at);
    if (w.utilization < 100 || !Number.isFinite(resetsAt) || resetsAt <= now) continue;
    if (!dry || resetsAt > dry.resetsAt) dry = { resetsAt, window };
  }
  if (dry) return { state: 'dry', ...dry };
  return known ? { state: 'open' } : null;
}

type Probe = (backend: BackendName) => Promise<UsageVerdict | null>;

async function probeUsage(backend: BackendName): Promise<UsageVerdict | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), PROBE_TIMEOUT_MS);
    timer.unref();
  });
  try {
    const report = await Promise.race([getBackendUsage(backend), timeout]);
    if (!report || !report.supported || !report.connected) return null;
    return usageVerdict(report.usage);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

let probe: Probe = probeUsage;

/** The backend whose usage probe may release a hold on `name`: only its own.
 *  `usageFrom` (chatgpt-plan shows the Codex gauge) is for display only: Plan
 *  runs on Timon's OAuth session, the gauge on the Codex CLI sign-in, and the
 *  two can be different ChatGPT accounts, so that reading never lifts a hold. */
function probeTarget(name: BackendName): BackendName | null {
  return ownUsageProbe(name) ? name : null;
}

function probeOnce(target: BackendName): Promise<UsageVerdict | null> {
  // No probe of its own (chatgpt-plan): nothing may release its hold by a reading.
  const name = probeTarget(target);
  if (name === null) return Promise.resolve(null);
  const running = inflight.get(name);
  if (running) return running;
  lastProbe.set(name, Date.now());
  const pending = probe(name).catch(() => null).finally(() => inflight.delete(name));
  inflight.set(name, pending);
  return pending;
}

/** Test seam: replaces the usage probe; `null` restores the real one. */
export function setUsageProbeForTest(fn: Probe | null): void {
  probe = fn ?? probeUsage;
  lastTrial.clear();
  lastProbe.clear();
  inflight.clear();
  halfOpen.clear();
  lastPoolTest.clear();
}

/**
 * The turn that carried the pool's half-open test request on `backend` ended,
 * however it ended: the slot is free again (the next one still waits
 * `RECHECK_INTERVAL_MS`). `succeeded`: the turn proved the quota open, so the
 * other ESTIMATED holds it tested go too (its own row is cleared by the turn,
 * agent.ts); a row re-recorded meanwhile is a later state and stays. An exact
 * provider time ends by its own clock.
 */
export function endHalfOpenProbe(backend: string | null | undefined, opts: { succeeded?: boolean } = {}): void {
  const name = asBackendName(backend);
  if (!name) return;
  const key = poolKey(name);
  const slot = halfOpen.get(key);
  if (!slot || slot.carrier !== name) return;
  halfOpen.delete(key);
  if (!opts.succeeded) return;
  for (const tested of slot.rows) {
    const row = dbApi.getBackendCooldown(tested.backend);
    if (row && row.noted_at === tested.noted_at && row.exact !== 1 && isUsageLimitKind(row.kind)) {
      dbApi.clearBackendCooldownRow(row);
    }
  }
}

/**
 * True when `backend` must NOT be spawned right now — the only question a
 * spawn path may ask about a sidelined backend.
 *
 * `claimTrial`: the caller is the spawn itself (`spawnTurn`, a message to a
 * live session) and takes the trial slot when it goes ahead without a probe
 * answer. An upstream router (dispatcher, wake) passes false: it only decides
 * whether to redirect, and the spawn it leads to claims the slot.
 */
export async function backendStillDry(
  backend: string | null | undefined,
  opts: { claimTrial: boolean },
): Promise<boolean> {
  const name = asBackendName(backend);
  if (!name) return false;
  // PR A round 3. Every hold that applies to `name`: its own row (usage limit
  // or breaker), and the usage limits held on other members of its ChatGPT
  // pool. A foreign row only ever BLOCKS: nothing read on `name`'s account may
  // clear or move it (codex@B's probe reads B's sign-in, never A's). Only the
  // own row goes through the probe and the trial below, and `name` is admitted
  // only when no hold at all remains.
  // Only the ChatGPT pool has foreign holds: any other backend reads its own row alone.
  const poolWide = holdsArePoolWide(name);
  const foreignRows = () => (poolWide ? foreignPoolHolds(name, dbApi.listBackendCooldowns()) : []);
  const foreignHeld = (): boolean => foreignRows().length > 0;
  const own = await ownRowStillDry(name, foreignHeld, opts);
  if (own === true) return true;
  const foreign = foreignRows();
  if (own === false && foreign.length === 0) return false;
  // PR A round 6: what remains are usage limits of the ChatGPT pool that one
  // test request for the WHOLE pool may settle (own lapsed estimate, foreign
  // holds, a person sending again). Per backend, two estimated holds refused
  // each other's test forever.
  const ownRow = own === 'test' ? dbApi.getBackendCooldown(name) : undefined;
  return poolTestRefused(name, ownRow ? [ownRow, ...foreign] : foreign, opts);
}

/**
 * Whether the pool's single test request may NOT go out on `name` now (see
 * `backendStillDry`). Unattended: every hold it would test must be an estimate
 * that has passed (`estimateLapsed`), no other test runs on the pool and the
 * last one is `RECHECK_INTERVAL_MS` old. A person sending again is always that
 * test. Either way, past the re-check interval of the newest limit (a 429 a
 * second old is not asked again). The spawn (`claimTrial`) takes the slot with the rows it tests.
 */
function poolTestRefused(
  name: BackendName,
  rows: readonly { backend: string; noted_at: number; until: number; exact: number; kind: string }[],
  opts: { claimTrial: boolean },
): boolean {
  const now = Date.now();
  const key = poolKey(name);
  const person = insidePersonRequest();
  for (const row of rows) {
    if (now - row.noted_at < RECHECK_INTERVAL_MS || (!person && !estimateLapsed(row, now))) return true;
  }
  if (!person) {
    const running = halfOpen.get(key);
    if (running && now - running.at < HALF_OPEN_LEASE_MS) return true;
    if (now - (lastPoolTest.get(key) ?? 0) < RECHECK_INTERVAL_MS) return true;
  }
  if (!opts.claimTrial) return false;
  halfOpen.set(key, { carrier: name, rows: rows.map((row) => ({ backend: row.backend, noted_at: row.noted_at })), at: now });
  lastPoolTest.set(key, now);
  lastTrial.set(name, now);
  console.log(`[fallback] backend ${name}: ${person ? 'a person sends again' : 'estimated usage limit passed, nothing measured'} — one test request for the pool goes out`);
  return false;
}

/**
 * Whether a task held on `backend` may leave now as the pool's half-open test
 * request (PR A round 6): the answer the launch guard gives an unattended spawn
 * (`poolTestRefused`), read without re-testing anything. The dispatcher asks it
 * for a blocked task with nowhere else to go, which otherwise never reaches
 * that guard (chatgpt-plan has no gauge for the sweep to read).
 */
export function halfOpenTestAvailable(backend: string | null | undefined): boolean {
  const name = asBackendName(backend);
  if (!name || !holdsArePoolWide(name)) return false;
  const now = Date.now();
  const row = dbApi.getBackendCooldown(name);
  const own = row && cooldownHeld(row, now) ? row : undefined;
  if (own && now - Math.max(own.noted_at, lastTrial.get(name) ?? 0) < RECHECK_INTERVAL_MS) return false;
  const rows = [...(own ? [own] : []), ...foreignPoolHolds(name, dbApi.listBackendCooldowns(), now)];
  if (rows.length === 0 || rows.some((held) => !estimateLapsed(held, now) || now - held.noted_at < RECHECK_INTERVAL_MS)) return false;
  const key = poolKey(name);
  const running = halfOpen.get(key);
  if (running && now - running.at < HALF_OPEN_LEASE_MS) return false;
  return now - (lastPoolTest.get(key) ?? 0) >= RECHECK_INTERVAL_MS;
}

/**
 * Whether a hold that refuses `backend` was recorded after `since`: its own
 * row (any kind), or a usage limit on another member of its ChatGPT pool. What
 * a launch asks again once its preparation awaited (agent.ts): a hold the
 * first check already saw, and let through as a trial, is not one.
 */
export function holdNotedSince(backend: string | null | undefined, since: number): boolean {
  const name = asBackendName(backend);
  if (!name) return false;
  const own = dbApi.getBackendCooldown(name);
  if (own && own.noted_at > since && cooldownHeld(own)) return true;
  return holdsArePoolWide(name) && foreignPoolHolds(name, dbApi.listBackendCooldowns()).some((row) => row.noted_at > since);
}

/** The re-test of `name`'s OWN row (see `backendStillDry`). `foreignHeld`
 *  keeps a trial slot from being spent on a turn another hold refuses anyway.
 *  `'test'`: a ChatGPT-pool usage limit only the pool's test request may settle. */
async function ownRowStillDry(
  name: BackendName,
  foreignHeld: () => boolean,
  opts: { claimTrial: boolean },
): Promise<boolean | 'test'> {
  const row = dbApi.getBackendCooldown(name);
  if (!row) return false;
  const now = Date.now();
  if (!cooldownHeld(row, now)) {
    dbApi.clearBackendCooldownRow(row);
    return false;
  }
  if (now - Math.max(row.noted_at, lastTrial.get(name) ?? 0) < RECHECK_INTERVAL_MS) return true;

  if (row.kind === 'rate_limit') {
    const verdict = await probeOnce(name);
    // The registry may have moved while the probe ran: a turn that succeeded
    // cleared it, or a fresh failure re-recorded it. Its newest state wins, and
    // the probe acts only on the very row it was asked about.
    const current = dbApi.getBackendCooldown(name);
    if (!current) return false;
    if (!sameRow(current, row)) return cooldownHeld(current);
    if (verdict?.state === 'open') {
      if (dbApi.clearBackendCooldownRow(current)) {
        console.log(`[fallback] backend ${name}: usage probe shows its quota open — exclusion lifted`);
        return false;
      }
      return Boolean(dbApi.getBackendCooldown(name));
    }
    if (verdict?.state === 'dry') {
      // Kept for display: the provider's reset time replaces the estimate.
      dbApi.updateBackendCooldownRow(current, verdict.resetsAt, verdict.window, true);
      console.warn(
        `[fallback] backend ${name}: usage probe confirms ${verdict.window} full ` +
        `— sidelined until ${messageTime(verdict.resetsAt)}`,
      );
      return true;
    }
  }

  // R3: on the ChatGPT pool a usage limit is never tested by a model call the
  // daemon starts on its own. A person sending again is a gesture of their own.
  if (isUsageLimitKind(row.kind) && !trialSpawnAllowedAfterLimit(name)) {
    // PR A round 5: past an estimate nothing could measure, ONE test request
    // may go out (half-open), one for the whole pool (`poolTestRefused`). Its
    // success lifts the hold (agent.ts), a new limit records it again with a
    // doubled estimate (`nextEstimateMs`). A person sending again is that test too.
    if (estimateLapsed(row) || insidePersonRequest()) return 'test';
    if (opts.claimTrial) {
      console.log(`[fallback] backend ${name}: usage limit and no usage reading — no trial spawn, waiting for the reset or a person`);
    }
    return true;
  }

  if (opts.claimTrial && !foreignHeld()) {
    lastTrial.set(name, Date.now());
    console.log(`[fallback] backend ${name}: sidelined as ${row.kind}, nothing to ask — this spawn is the test`);
  }
  return false;
}

/** One row, by every field a re-record changes (not `noted_at` alone: two
 *  failures can land in the same millisecond). */
function sameRow(
  a: { backend: string; kind: string; noted_at: number; until: number; exact: number },
  b: { backend: string; kind: string; noted_at: number; until: number; exact: number },
): boolean {
  return a.backend === b.backend && a.kind === b.kind && a.noted_at === b.noted_at && a.until === b.until && a.exact === b.exact;
}

/** Gap between two sweeps of the quota exclusions. */
export const SWEEP_INTERVAL_MS = 3 * 60_000;

/** Probes run at once by a sweep: twenty accounts out of quota must not open
 *  twenty provider requests (copilot spawns its CLI to answer). */
const SWEEP_CONCURRENCY = 2;

/** Whether `name` has a usage probe to ask. Without one, only a spawn can test
 *  the backend, and the sweep has no spawn to offer. */
function ownUsageProbe(name: BackendName): boolean {
  try {
    return typeof getBackend(name).accountUsage === 'function';
  } catch {
    return false;
  }
}

/** Own probe, or the one its quota is measured on (`usageFrom`). */
function hasUsageProbe(name: BackendName): boolean {
  return probeTarget(name) !== null;
}

let sweeping: Promise<void> | null = null;

/**
 * Re-tests every quota exclusion against its usage probe, with no spawn
 * needed (TIM-0122). The re-check above only runs when something is about to
 * start on the backend: an account nobody picks — precisely because it shows
 * "Out of quota" — kept its estimated 5 h exclusion while the quota widget,
 * reading the same probe, showed it open.
 *
 * Only `rate_limit` rows: a 402 or an open breaker are not settled by a usage
 * window (cf. `backendStillDry`). A sweep that is still running when the next
 * one is due is joined, not doubled.
 */
export function sweepQuotaCooldowns(): Promise<void> {
  sweeping ??= runSweep().finally(() => { sweeping = null; });
  return sweeping;
}

async function runSweep(): Promise<void> {
  const now = Date.now();
  const due: BackendName[] = [];
  for (const row of dbApi.listBackendCooldowns()) {
    if (row.kind !== 'rate_limit' || !cooldownHeld(row, now)) continue;
    const name = asBackendName(row.backend);
    if (!name || !hasUsageProbe(name)) continue;
    if (now - Math.max(row.noted_at, lastProbe.get(name) ?? 0) < RECHECK_INTERVAL_MS) continue;
    due.push(name);
  }
  const worker = async (): Promise<void> => {
    for (let name = due.shift(); name; name = due.shift()) {
      try {
        await backendStillDry(name, { claimTrial: false });
      } catch (err) {
        console.warn(`[fallback] backend ${name}: quota re-check failed: ${(err as Error).message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SWEEP_CONCURRENCY, due.length) }, worker));
}

/** Starts the periodic sweep; returns its stop. Owned by `@timon/backends`. */
export function startQuotaRecheckSweep(intervalMs = SWEEP_INTERVAL_MS): () => void {
  const timer = setInterval(() => { void sweepQuotaCooldowns(); }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
