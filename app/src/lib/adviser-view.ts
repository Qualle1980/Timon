/**
 * What "Needs you" does with the memory rule proposals once the evening adviser is set up
 * (`orchestrator/src/evening-adviser.ts`): a proposal the adviser handed over (`ask`) stays a card,
 * one it still looks at tonight (`waiting`) is only counted in a calm line, and one that is not the
 * adviser's (a person's or an agent's) or that nobody looks at (no adviser, or none for days) stays a
 * card as before. The memory page lists them all either way.
 */

export type AdviserProposalView = 'ask' | 'waiting';

/** `GET /api/memory/adviser`, the part read here. A failed read is null: every proposal stays a card. */
export type AdviserRead = {
  configured: boolean;
  proposals: Record<string, AdviserProposalView>;
} | null;

export function splitByAdviser<P extends { id: number }>(
  proposals: readonly P[],
  adviser: AdviserRead,
): { shown: P[]; waiting: number } {
  if (!adviser || !adviser.configured) return { shown: [...proposals], waiting: 0 };
  const shown: P[] = [];
  let waiting = 0;
  for (const p of proposals) {
    if (adviser.proposals[String(p.id)] === 'waiting') waiting += 1;
    else shown.push(p);
  }
  return { shown, waiting };
}
