/**
 * The memory rule proposals of the "Waiting on you" widget, as a pure
 * function: one row per proposal still pending, the longest wait first.
 *
 * A proposal waits on a person as a permission card does; before C17 (live
 * test of 06/12/2026) it only showed on the memory page, where nobody found
 * it. The rows come from the memory overview, the list the memory page
 * decides from.
 *
 * Under a chosen project, a proposal is kept when it would reach that
 * project: its own project rules, the rules of its agents, and the global
 * and role rules, which reach every project.
 */
import { ALL_FILTER } from './kanban-filters';

/** A pending proposal as `/api/ui/memory/overview` lists it, the fields read here. */
export type PendingRuleProposal = {
  id: number;
  scope: string;
  /** Creation time, ISO. */
  ts: string;
  text: string;
  kind: string;
  slug: string | null;
  agent: string | null;
  role: string | null;
  /** The rule it changes moved on: it can only be refused. */
  stale: boolean;
};

/** Generic so a caller keeps the rest of its proposal (what accepting it does) on the row. */
export function pendingRuleProposalRows<P extends PendingRuleProposal>(
  proposals: readonly P[],
  projectByAgent: ReadonlyMap<string, string | null>,
  slug: string | null,
): (P & { since: number })[] {
  const all = !slug || slug === ALL_FILTER;
  const reaches = (p: P): boolean => {
    if (all) return true;
    if (p.scope === 'project') return p.slug === slug;
    if (p.scope === 'agent') return p.agent !== null && (projectByAgent.get(p.agent) ?? null) === slug;
    return true;
  };
  return proposals
    .filter(reaches)
    .map((p) => ({ ...p, since: Date.parse(p.ts) || 0 }))
    .sort((a, b) => a.since - b.since || a.id - b.id);
}
