/**
 * Plan step graph: validation, topological order, acceptance-gated deps (Kap. 3.3 / §0.1).
 */

import type { PlanStep } from './types.js';

export class PlanGraphError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanGraphError';
  }
}

/**
 * Step rules (§0.1): unique ids, acceptance ≥ 10 chars, repo + targetBranch for code,
 * deps exist, no cycle.
 */
export function validateSteps(steps: readonly PlanStep[]): void {
  const ids = new Set<string>();
  for (const step of steps) {
    if (ids.has(step.id)) {
      throw new PlanGraphError(`duplicate step id: ${step.id}`);
    }
    ids.add(step.id);

    if (typeof step.acceptance !== 'string' || step.acceptance.trim().length < 10) {
      throw new PlanGraphError(
        `acceptance must be at least 10 characters (step ${step.id})`,
      );
    }

    if (step.kind === 'code') {
      if (!step.repo) {
        throw new PlanGraphError(`code step requires repo (step ${step.id})`);
      }
      if (!step.targetBranch) {
        throw new PlanGraphError(`code step requires targetBranch (step ${step.id})`);
      }
    }
  }

  for (const step of steps) {
    for (const dep of step.dependsOn) {
      if (!ids.has(dep)) {
        throw new PlanGraphError(`unknown dependency ${dep} (step ${step.id})`);
      }
    }
  }

  // Cycle detection via DFS color marks.
  const byId = new Map(steps.map((s) => [s.id, s]));
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>(steps.map((s) => [s.id, WHITE]));

  const visit = (id: string): void => {
    color.set(id, GRAY);
    const step = byId.get(id);
    if (!step) return;
    for (const dep of step.dependsOn) {
      const c = color.get(dep) ?? WHITE;
      if (c === GRAY) {
        throw new PlanGraphError(`cycle detected at ${dep}`);
      }
      if (c === WHITE) visit(dep);
    }
    color.set(id, BLACK);
  };

  for (const step of steps) {
    if ((color.get(step.id) ?? WHITE) === WHITE) visit(step.id);
  }
}

/**
 * Topological order of step ids (dependencies before dependents).
 * Throws if the graph is invalid (same rules as validateSteps).
 */
export function topoOrder(steps: readonly PlanStep[]): string[] {
  validateSteps(steps);
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const step of steps) {
    indegree.set(step.id, step.dependsOn.length);
    for (const dep of step.dependsOn) {
      const list = dependents.get(dep) ?? [];
      list.push(step.id);
      dependents.set(dep, list);
    }
  }

  // Stable among equals: preserve input order for zero-indegree seeds.
  const queue: string[] = [];
  for (const step of steps) {
    if ((indegree.get(step.id) ?? 0) === 0) queue.push(step.id);
  }

  const ordered: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    ordered.push(id);
    for (const next of dependents.get(id) ?? []) {
      const nextDeg = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }

  if (ordered.length !== steps.length) {
    throw new PlanGraphError('cycle detected during topoOrder');
  }

  return ordered;
}

/**
 * Dependency counts only with accepted output (§3.3 / §0.1 depsAccepted).
 * `accepted(stepId)` is supplied by the caller (DONE+check pass, merge, etc.).
 */
export function depsAccepted(
  step: PlanStep,
  accepted: (stepId: string) => boolean,
): boolean {
  return step.dependsOn.every((id) => accepted(id) === true);
}
