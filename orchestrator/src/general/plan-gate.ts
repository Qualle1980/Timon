/**
 * PlanGate (Kap. 4, §0.1 plan-gate.ts): presence and binding of evidence, not quality.
 * Pure: `now` and `headSha` are parameters; no clock, no DB, no I/O.
 *
 * Binding rules (Kap. 4 "Bindung an Umfang und Version"):
 * - memory / upstream: scopeDigest === plan.scopeDigest.
 * - inventory: one per repo entry in scope (repo + targetBranch + paths) with HEAD === headSha(repo, targetBranch).
 * Per subject only "is there one valid record" counts: older, aged-out or other-HEAD records of a
 * subject that has a valid one are ignored; `stale` names ids only of subjects with no valid record.
 * - license: every dependency covered by a compatible entry; noForeignCode only when dependencies are empty.
 * Evidence of an earlier version with the same binding counts (explicit carry-over);
 * evidence of another plan or a later version never counts.
 */

import { validateSteps, PlanGraphError } from './plan-graph.js';
import { evidenceSetId } from './scope.js';
import type { Evidence, GateRefusal, GateResult, Plan } from './types.js';

/** Decision 4: evidence older than 7 days is stale (checked at gate and approval time). */
export const DEFAULT_EVIDENCE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// --- payload shapes the daemon writes (Kap. 4 table) ---

/** inventory payload: binds the repo evidence to branch and paths. */
export interface InventoryPayload {
  readonly targetBranch: string;
  readonly paths: readonly string[];
}

/**
 * upstream payload. `search` = daemon-run search (counts); `check` = fetched URL and
 * `attestation` = model verdict (both do not count as a search); `{none, reason}` counts.
 */
export type UpstreamPayload =
  | { readonly mode: 'search' | 'check' | 'attestation' }
  | { readonly none: true; readonly reason: string };

/** license payload: one entry per dependency (subject = dependency), or noForeignCode. */
export type LicensePayload =
  | { readonly spdx: string; readonly compatible: boolean; readonly provenanceRequired: boolean }
  | { readonly noForeignCode: true };

type Missing = GateRefusal['missing'][number];

function obj(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const x of sa) if (!sb.has(x)) return false;
  return true;
}

/**
 * The format of an inventory record whose every search completed (Codex p13s4codex2 Nr. 2): the
 * daemon writing it refuses a search the timeout, a signal, the output cap or the git guard
 * stopped. An older record may hold such a search as zero hits with nothing to tell it apart, so
 * it never passes: the General runs the inventory again.
 */
export const INVENTORY_FORMAT = 2;

/**
 * An inventory counts only in the current format, and never with a failed search on it (records
 * of an earlier daemon carry `grepError: true` on the failed query).
 */
function completedInventory(payload: unknown): boolean {
  const p = obj(payload);
  if (p?.format !== INVENTORY_FORMAT) return false;
  const searches = p.searches;
  return !Array.isArray(searches) || !searches.some((s) => obj(s)?.grepError === true);
}

function countsAsUpstream(payload: unknown): boolean {
  const p = obj(payload);
  if (!p) return false;
  if (p.mode === 'search') return true;
  return p.none === true && typeof p.reason === 'string' && p.reason.trim().length > 0;
}

export function planGate(
  plan: Plan,
  evidence: readonly Evidence[],
  now: number,
  headSha: (repo: string, targetBranch: string) => string | null,
  opts?: { maxAgeMs?: number },
): GateResult {
  const maxAgeMs = opts?.maxAgeMs ?? DEFAULT_EVIDENCE_MAX_AGE_MS;
  const missing: Missing[] = [];
  const uncovered: string[] = [];
  const stale = new Set<string>();
  const details: string[] = [];
  const used = new Set<string>();

  const own = evidence.filter((e) => e.planId === plan.id && e.planVersion <= plan.version);
  const fresh = (e: Evidence): boolean => now - e.createdAt <= maxAgeMs;

  /**
   * Valid records of ONE subject. When none is valid, every bound record of that subject is
   * stale; when one is, the invalid ones are superseded and ignored (never block).
   */
  const validOf = (bound: readonly Evidence[], valid: (e: Evidence) => boolean = fresh): Evidence[] => {
    const ok = bound.filter(valid);
    if (ok.length === 0) for (const e of bound) stale.add(e.id);
    return ok;
  };

  // memory + upstream: bound by scope digest.
  for (const kind of ['memory', 'upstream'] as const) {
    const bound = own.filter(
      (e) =>
        e.kind === kind &&
        e.scopeDigest === plan.scopeDigest &&
        (kind === 'memory' || countsAsUpstream(e.payload)),
    );
    if (bound.length === 0) {
      missing.push(kind);
      if (kind === 'upstream') details.push('upstream needs a daemon search or {none, reason}');
      continue;
    }
    const ok = validOf(bound);
    if (ok.length === 0) details.push(`${kind} evidence stale`);
    for (const e of ok) used.add(e.id);
  }

  // inventory: one per repo entry in scope, bound to branch + paths + HEAD now.
  const inventories = own.filter((e) => e.kind === 'inventory' && completedInventory(e.payload));
  // A stored step naming a repo without its branch (saved before the pairing check) is outside the
  // scope, so no inventory could cover it: the plan needs a revision first.
  const unpaired = [...new Set(plan.steps.filter((s) => !s.repo !== !s.targetBranch)
    .map((s) => `${s.repo || '(no repo)'}@${s.targetBranch || '(no branch)'}`))];
  if ((plan.scope.repos.length > 0 && inventories.length === 0) || unpaired.length > 0) missing.push('inventory');
  for (const label of unpaired) {
    uncovered.push(label);
    details.push(`step ${label}: repo and targetBranch go together; revise the plan`);
  }
  for (const entry of plan.scope.repos) {
    const label = `${entry.repo}@${entry.targetBranch}`;
    const bound = inventories.filter((e) => {
      const p = obj(e.payload);
      return (
        e.subject === entry.repo &&
        p !== null &&
        p.targetBranch === entry.targetBranch &&
        Array.isArray(p.paths) &&
        sameSet(p.paths as string[], entry.paths)
      );
    });
    if (bound.length === 0) {
      uncovered.push(label);
      continue;
    }
    const head = headSha(entry.repo, entry.targetBranch);
    const ok = validOf(bound, (e) => fresh(e) && head !== null && e.headSha === head);
    if (ok.length === 0) details.push(`inventory ${label} stale (HEAD ${head ?? 'unknown'})`);
    for (const e of ok) used.add(e.id);
  }

  // license: every dependency covered; noForeignCode only for an empty dependency list.
  const licenses = own.filter((e) => e.kind === 'license');
  const deps = plan.scope.dependencies;
  if (licenses.length === 0) {
    missing.push('license');
    uncovered.push(...deps);
  } else if (deps.length === 0) {
    const ok = validOf(licenses.filter((e) => obj(e.payload)?.noForeignCode === true));
    if (ok.length === 0 && !licenses.some((e) => stale.has(e.id))) {
      missing.push('license');
      details.push('license: no noForeignCode record');
    }
    for (const e of ok) used.add(e.id);
  } else {
    let incompatible = false;
    for (const dep of deps) {
      const bound = licenses.filter((e) => e.subject === dep && typeof obj(e.payload)?.compatible === 'boolean');
      if (bound.length === 0) {
        uncovered.push(dep);
        continue;
      }
      const ok = validOf(bound);
      if (ok.length === 0) continue;
      // The latest fresh entry is the current verdict for this dependency.
      const latest = ok.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
      if (obj(latest.payload)?.compatible !== true) {
        incompatible = true;
        details.push(`license incompatible: ${dep}`);
        continue;
      }
      used.add(latest.id);
    }
    if (incompatible) missing.push('license');
  }

  // Plan itself: every step has acceptance; graph valid (no cycle).
  if (plan.steps.length === 0) {
    missing.push('acceptance');
    details.push('plan has no steps');
  } else if (plan.steps.some((s) => typeof s.acceptance !== 'string' || s.acceptance.trim().length < 10)) {
    missing.push('acceptance');
  }
  let graphError: string | null = null;
  try {
    // Check the graph on acceptance-neutral copies so a cycle is reported even
    // when an acceptance is also missing.
    validateSteps(plan.steps.map((s) => ({ ...s, acceptance: 'acceptance-checked-above' })));
  } catch (err) {
    if (!(err instanceof PlanGraphError)) throw err;
    graphError = err.message;
    details.push(`invalid plan graph: ${err.message}`);
  }

  if (missing.length === 0 && uncovered.length === 0 && stale.size === 0 && graphError === null) {
    const evidenceIds = [...used].sort();
    return { ok: true, evidenceIds, evidenceSetId: evidenceSetId(evidenceIds) };
  }

  const order: Missing[] = ['memory', 'inventory', 'upstream', 'license', 'acceptance'];
  const missingSorted = order.filter((k) => missing.includes(k));
  if (missingSorted.length > 0) details.unshift(`missing: ${missingSorted.join(', ')}`);
  if (uncovered.length > 0) details.push(`uncovered: ${uncovered.join(', ')}`);
  if (stale.size > 0) details.push(`stale: ${[...stale].sort().join(', ')}`);
  return {
    ok: false,
    missing: missingSorted,
    uncovered,
    stale: [...stale].sort(),
    detail: details.join('; '),
  };
}
