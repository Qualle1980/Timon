/**
 * Plan scope derivation and digests (Kap. 4 / §0.1).
 * sha256 over canonical sorted JSON; no clock, no I/O beyond crypto hash.
 */

import { createHash } from 'node:crypto';
import type { Plan, PlanScope, PlanStep } from './types.js';

/** Inputs needed to derive scope when the plan row is still being assembled. */
export type ScopeSource = {
  readonly goal: string;
  readonly steps: readonly PlanStep[];
  readonly dependencies?: readonly string[];
};

/**
 * Umfang = goal text, per-repo targetBranch + paths, dependencies (Kap. 4).
 * Step title/acceptance do not affect scope (test 5b).
 * A step with `paths: []` means the WHOLE repo; on the same repo+branch whole-repo wins,
 * so that entry's paths stay `[]` (never narrowed to the other steps' folders).
 */
export function deriveScope(plan: Plan | ScopeSource): PlanScope {
  const deps =
    'scope' in plan && plan.scope
      ? plan.scope.dependencies
      : ((plan as ScopeSource).dependencies ?? []);

  const byRepo = new Map<
    string,
    { repo: string; targetBranch: string; paths: Set<string>; wholeRepo: boolean }
  >();

  for (const step of plan.steps) {
    if (!step.repo || !step.targetBranch) continue;
    const key = `${step.repo}\0${step.targetBranch}`;
    let entry = byRepo.get(key);
    if (!entry) {
      entry = {
        repo: step.repo,
        targetBranch: step.targetBranch,
        paths: new Set(),
        wholeRepo: false,
      };
      byRepo.set(key, entry);
    }
    if (step.paths.length === 0) entry.wholeRepo = true;
    for (const p of step.paths) entry.paths.add(p);
  }

  const repos = [...byRepo.values()]
    .map((e) => ({
      repo: e.repo,
      targetBranch: e.targetBranch,
      paths: e.wholeRepo ? [] : [...e.paths].sort(),
    }))
    .sort((a, b) => {
      const r = a.repo.localeCompare(b.repo);
      if (r !== 0) return r;
      return a.targetBranch.localeCompare(b.targetBranch);
    });

  return {
    goal: plan.goal,
    repos,
    dependencies: [...deps].sort(),
  };
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      out[key] = sortValue(obj[key]);
    }
    return out;
  }
  return value;
}

function sha256Hex(canonical: string): string {
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** sha256 over canonical sorted JSON of the scope (Kap. 3 comment / §0.1). */
export function scopeDigest(scope: PlanScope): string {
  const normalized: PlanScope = {
    goal: scope.goal,
    repos: [...scope.repos]
      .map((r) => ({
        repo: r.repo,
        targetBranch: r.targetBranch,
        paths: [...r.paths].sort(),
      }))
      .sort((a, b) => {
        const r = a.repo.localeCompare(b.repo);
        if (r !== 0) return r;
        return a.targetBranch.localeCompare(b.targetBranch);
      }),
    dependencies: [...scope.dependencies].sort(),
  };
  return sha256Hex(canonicalJson(normalized));
}

/** sha256 over canonical sorted JSON of the evidence id set (§0.1 / test 5b). */
export function evidenceSetId(evidenceIds: readonly string[]): string {
  const sorted = [...evidenceIds].sort();
  return sha256Hex(canonicalJson(sorted));
}
