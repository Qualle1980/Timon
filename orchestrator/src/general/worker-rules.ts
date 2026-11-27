/**
 * P13 General S0 — worker choice (design Kap. 5, §0.1; Kap. 11.3 thresholds).
 *
 * Pure: quota readings, usability, P15 review routes and incident counts come in as
 * function parameters. No clock (`now` is a parameter), no DB, no settings, no P15 import.
 */
import type { AccountUsage } from '../backends/types.js';
import type { ChoiceSource, ProducerRun, QuotaReading, QuotaState, ReviewRoute, StepKind, WorkerChoice } from './types.js';

/** Kap. 5: readings older than this are `unknown`. */
export const QUOTA_MAX_AGE_MS = 15 * 60_000;
/** Kap. 11.3 decision 4: 70 / 90 / 100 %. */
export const TIGHT_AT = 70;
export const RESERVE_AT = 90;
export const DRY_AT = 100;

/** What a choice is made for: plan step kinds plus review, chain merge and R0 question kinds. */
export type WorkKind = StepKind | 'review' | 'merge' | 'answer' | 'lookup';

export interface RuleRow {
  readonly id: 'R0' | 'R1' | 'R2' | 'R3' | 'R4' | 'R5' | 'R6' | 'R7';
  /** Kinds the row applies to; `all` = every kind. */
  readonly kinds: readonly WorkKind[] | 'all';
  readonly result: string;
}

/** Kap. 5 rule table as data; the first matching row wins (R6/R7 apply across rows). */
export const RULES: readonly RuleRow[] = Object.freeze([
  { id: 'R0', kinds: ['answer', 'lookup'], result: 'no worker, no task: the General answers in its own turn' },
  { id: 'R1', kinds: 'all', result: 'person override; only dry -> redirect through the table, then final check; otherwise hold for the person' },
  { id: 'R2', kinds: ['review'], result: 'first admissible independent candidate (P15 over all builders)' },
  { id: 'R3', kinds: ['code'], result: 'first admissible builder' },
  { id: 'R4', kinds: ['research', 'doc'], result: 'first admissible (ChatGPT plan allowed)' },
  { id: 'R5', kinds: ['chore', 'merge'], result: 'normal agent unchanged; dry -> wait, never another provider' },
  { id: 'R6', kinds: 'all', result: 'all candidates dry or inadmissible -> wait (TODO with hold reason), never BLOCKED' },
  { id: 'R7', kinds: 'all', result: 'open GA-1 incident -> one tier back, never blocked' },
] as const);

// --- quotaState ---

export type QuotaVerdict =
  | { usable: false; reason: 'signed_out' }
  | ({ usable: true } & Omit<QuotaReading, 'backend' | 'accountId'>);

/**
 * Quota state of one resolved account (Kap. 5): the fullest window whose reset lies in the
 * future decides. Signed out = not usable (not `unknown`, Kap. 12.3 M3). Never 0 % by default.
 */
export function quotaState(
  usage: AccountUsage | null,
  observedAt: number | null,
  now: number,
  coolingDown: boolean,
  signedIn: boolean,
): QuotaVerdict {
  if (!signedIn) return { usable: false, reason: 'signed_out' };

  let best: { name: string; utilization: number; resetsAt: string } | null = null;
  for (const [name, w] of Object.entries(usage?.windows ?? {})) {
    if (!w) continue;
    const u = w.utilization;
    if (typeof u !== 'number' || !Number.isFinite(u) || u < 0) continue;
    const reset = Date.parse(w.resets_at);
    if (!Number.isFinite(reset) || reset <= now) continue;
    if (best === null || u > best.utilization) best = { name, utilization: u, resetsAt: w.resets_at };
  }
  const base = {
    maxUtilization: best?.utilization ?? null,
    window: best?.name ?? null,
    resetsAt: best?.resetsAt ?? null,
    observedAt,
  };

  if (coolingDown) return { usable: true, state: 'dry', ...base };
  const fresh = observedAt !== null && now - observedAt <= QUOTA_MAX_AGE_MS;
  if (!fresh || best === null) return { usable: true, state: 'unknown', ...base };
  const u = best.utilization;
  const state: QuotaState = u >= DRY_AT ? 'dry' : u >= RESERVE_AT ? 'reserve' : u >= TIGHT_AT ? 'tight' : 'open';
  return { usable: true, state, ...base };
}

// --- overrideSource ---

/**
 * Kap. 5 origin: `user` only when the task override equals the recorded person choice
 * (`general_task_links.user_override`). A daemon-written override (overload fallback) is `general`.
 */
export function overrideSource(
  taskOverride: ProducerRun | null,
  recorded: ProducerRun | null,
): ChoiceSource {
  if (taskOverride === null || recorded === null) return 'general';
  return taskOverride.backend === recorded.backend && (taskOverride.model ?? null) === (recorded.model ?? null)
    ? 'user'
    : 'general';
}

// --- chooseWorker ---

export interface ChooseContext {
  readonly priority: number;
  /** Person override, already confirmed by `overrideSource` (null otherwise). */
  readonly userOverride: ProducerRun | null;
  /** Candidates in product/team order for this kind. */
  readonly candidates: readonly string[];
  readonly quota: (backend: string) => QuotaReading;
  /** Signed in, installed, enabled (signed out = false). */
  readonly usable: (backend: string) => boolean;
  readonly allowedFor: (backend: string, kind: StepKind | 'review') => boolean;
  /** P15 `independentReviewRoute`, handed in. */
  readonly reviewRoute: (backend: string, model: string | null, producers: readonly ProducerRun[]) => ReviewRoute;
  /** Open GA-1 incidents of a provider (R7). */
  readonly incidents: (backend: string) => number;
  /** Review only: producer runs of the step/chain; null or [] = no evidence (fail closed, Kap. 5). */
  readonly producers?: readonly ProducerRun[] | null;
}

export type ChooseResult =
  | WorkerChoice
  | { wait: string; until: string | null; rule: 'R1' | 'R5' | 'R6' }
  | { none: true; rule: 'R0'; reason: string };

const TIER: Readonly<Record<QuotaState, number>> = { open: 0, tight: 1, unknown: 2, reserve: 3, dry: 99 };

function earliestReset(readings: readonly QuotaReading[]): string | null {
  let best: { at: number; iso: string } | null = null;
  for (const r of readings) {
    if (r.state !== 'dry' || r.resetsAt === null) continue;
    const at = Date.parse(r.resetsAt);
    if (Number.isFinite(at) && (best === null || at < best.at)) best = { at, iso: r.resetsAt };
  }
  return best?.iso ?? null;
}

function waitResult(rule: 'R5' | 'R6', reason: string, readings: readonly QuotaReading[]) {
  const until = earliestReset(readings);
  return { wait: until ? `${reason}; no quota until ${until}` : reason, until, rule };
}

function hintFor(state: QuotaState): string {
  return state === 'reserve' || state === 'unknown' ? ` (quota ${state})` : '';
}

/** Review independence of a planned backend: ok only when P15 keeps that very backend. */
function reviewIndependent(
  backend: string,
  model: string | null,
  ctx: ChooseContext,
): { ok: true } | { ok: false; fatal: string | null } {
  const producers = ctx.producers;
  // `[]` proves nothing about the builder: missing evidence, same as null.
  if (producers == null || producers.length === 0) return { ok: false, fatal: 'review without producer evidence is not independent (fail closed)' };
  const route = ctx.reviewRoute(backend, model, producers);
  if (!route.ok) return { ok: false, fatal: route.reason };
  return route.backend === backend && !route.switched ? { ok: true } : { ok: false, fatal: null };
}

/**
 * Kap. 5 rule table. Returns the choice, a wait (R5/R6, never BLOCKED) or R0 (no worker).
 * Quota tiers: open > tight > unknown > reserve (priority 1 only); dry is out; R7 moves one tier back.
 */
export function chooseWorker(step: { readonly kind: WorkKind }, ctx: ChooseContext): ChooseResult {
  const kind = step.kind;
  // R0
  if (kind === 'answer' || kind === 'lookup') {
    return { none: true, rule: 'R0', reason: 'question/lookup: the General answers itself, no task' };
  }
  const policyKind: StepKind | 'review' = kind === 'merge' ? 'chore' : kind;

  // Review without producer evidence waits before anything else, override or not (fail closed).
  if (kind === 'review' && (ctx.producers == null || ctx.producers.length === 0)) {
    return waitResult('R6', 'review without producer evidence is not independent (fail closed)', []);
  }

  // R1: only `dry` redirects the person's choice; any other obstacle holds for the person.
  let excluded: string | null = null;
  let r1Note = '';
  const ov = ctx.userOverride;
  if (ov !== null) {
    const q = ctx.quota(ov.backend);
    const independent = kind === 'review' ? reviewIndependent(ov.backend, ov.model, ctx) : null;
    const hold = !ctx.usable(ov.backend)
      ? `${ov.backend} is not usable (signed out, not installed or disabled)`
      : !ctx.allowedFor(ov.backend, policyKind)
        ? `${ov.backend} is not allowed for ${policyKind}`
        : independent !== null && !independent.ok
          ? `${ov.backend} is not independent of the builder${independent.fatal ? ` (${independent.fatal})` : ''}`
          : null;
    if (hold !== null) return { wait: `person's choice not usable: ${hold}; the person decides`, until: null, rule: 'R1' };
    if (q.state !== 'dry') {
      return {
        backend: ov.backend,
        model: ov.model,
        rule: 'R1',
        reason: `person override${hintFor(q.state)}`,
        source: 'user',
        quota: q,
        independent: kind === 'review' ? true : null,
      };
    }
    excluded = ov.backend;
    r1Note = `R1: person override ${ov.backend} is dry, redirected; `;
  }

  // R5: chore / chain merge keep their normal agent; dry -> wait.
  if (kind === 'chore' || kind === 'merge') {
    const own = ctx.candidates[0];
    if (own === undefined) return waitResult('R5', `${r1Note}no agent backend`, []);
    const q = ctx.quota(own);
    if (q.state === 'dry' || !ctx.usable(own)) return waitResult('R5', `${r1Note}${own} unavailable, waiting (no other provider)`, [q]);
    return { backend: own, model: null, rule: 'R5', reason: `${r1Note}normal agent unchanged${hintFor(q.state)}`, source: 'general', quota: q, independent: null };
  }

  const rule = kind === 'review' ? 'R2' : kind === 'code' ? 'R3' : 'R4';
  const readings: QuotaReading[] = [];
  const admissible: { backend: string; q: QuotaReading; order: number; incident: boolean }[] = [];
  let fatal: string | null = null;
  ctx.candidates.forEach((backend, order) => {
    if (backend === excluded) return;
    const q = ctx.quota(backend);
    readings.push(q);
    if (!ctx.usable(backend) || !ctx.allowedFor(backend, policyKind)) return;
    if (q.state === 'dry') return;
    if (q.state === 'reserve' && ctx.priority !== 1) return;
    if (kind === 'review') {
      const ind = reviewIndependent(backend, null, ctx);
      if (!ind.ok) {
        if (ind.fatal !== null) fatal ??= ind.fatal;
        return;
      }
    }
    admissible.push({ backend, q, order, incident: ctx.incidents(backend) > 0 });
  });

  // Review: no independent route at all -> wait (R6), never the same family.
  if (fatal !== null) return waitResult('R6', `${r1Note}${fatal}`, readings);
  if (admissible.length === 0) return waitResult('R6', `${r1Note}all candidates dry or inadmissible`, readings);

  // R7: an open incident moves a candidate one tier back; ties: incident-free first, then product order.
  admissible.sort(
    (a, b) =>
      TIER[a.q.state] + (a.incident ? 1 : 0) - (TIER[b.q.state] + (b.incident ? 1 : 0)) ||
      Number(a.incident) - Number(b.incident) ||
      a.order - b.order,
  );
  const first = admissible[0]!;
  const allUnknown = admissible.every((c) => c.q.state === 'unknown');
  const reason =
    `${r1Note}first admissible (${first.q.state})` +
    (allUnknown ? '; all candidates unknown: first runs (provisional, decision 5)' : '') +
    (first.incident ? '; open GA-1 incident (R7)' : '');
  return {
    backend: first.backend,
    model: null,
    rule,
    reason,
    source: 'general',
    quota: first.q,
    independent: kind === 'review' ? true : null,
  };
}

// --- checkFinalRoute ---

export interface FinalRouteContext {
  readonly kind: StepKind | 'review';
  readonly priority: number;
  /** Origin of the route: a person's override may use reserve (R1). */
  readonly source: ChoiceSource;
  /** Reading of the FINAL resolved account (after quota and P15 redirects). */
  readonly quota: (backend: string) => QuotaReading;
  readonly usable: (backend: string) => boolean;
  readonly allowedFor: (backend: string, kind: StepKind | 'review') => boolean;
  /** TIMON_DENIED_BACKENDS and the person's own account. */
  readonly accountAllowed: (backend: string) => boolean;
  readonly reviewRoute: (backend: string, model: string | null, producers: readonly ProducerRun[]) => ReviewRoute;
  /** Review only: producer runs; null or [] = no evidence (fail closed). */
  readonly producers: readonly ProducerRun[] | null;
  /** Code only: realpath of the agent's cwd and the step's repoPath (caller resolves realpath). */
  readonly agentCwd: string | null;
  readonly repoPath: string | null;
}

export type FinalRouteRefusal =
  | 'not_usable'
  | 'account_denied'
  | 'kind_not_allowed'
  | 'no_quota'
  | 'reserve_priority_only'
  | 'review_no_producer_evidence'
  | 'review_not_independent'
  | 'repo_agent_mismatch';

/**
 * Kap. 5 final check on the FINAL backend and account, run before `redirectTaskSpawn` and again
 * right before spawn. Capability is checked by the dispatcher itself (`blockIfBackendCannot`).
 */
export function checkFinalRoute(
  final: { readonly backend: string; readonly model: string | null },
  ctx: FinalRouteContext,
): { ok: true } | { ok: false; reason: FinalRouteRefusal } {
  const no = (reason: FinalRouteRefusal) => ({ ok: false as const, reason });
  const b = final.backend;
  if (!ctx.usable(b)) return no('not_usable');
  if (!ctx.accountAllowed(b)) return no('account_denied');
  if (!ctx.allowedFor(b, ctx.kind)) return no('kind_not_allowed');
  const q = ctx.quota(b);
  if (q.state === 'dry') return no('no_quota');
  if (q.state === 'reserve' && ctx.priority !== 1 && ctx.source !== 'user') return no('reserve_priority_only');
  if (ctx.kind === 'review') {
    if (ctx.producers === null || ctx.producers.length === 0) return no('review_no_producer_evidence');
    const route = ctx.reviewRoute(b, final.model, ctx.producers);
    if (!route.ok || route.switched || route.backend !== b) return no('review_not_independent');
  }
  if (ctx.kind === 'code') {
    if (ctx.agentCwd === null || ctx.repoPath === null || ctx.agentCwd !== ctx.repoPath) return no('repo_agent_mismatch');
  }
  return { ok: true };
}
