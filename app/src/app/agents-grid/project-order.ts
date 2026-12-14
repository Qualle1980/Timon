/**
 * The order of the project cards: what waits for the user first.
 *
 * "Needs action" is read from what the page already holds, never from a
 * status fetched later (git, docker): those arrive a few projects at a time,
 * and sorting on them would reshuffle the grid under the pointer.
 */
import type { ActiveState } from '@/lib/agent-state';
import { compareText } from '@/lib/intl';

/** Rising priority: what waits for a human answer comes before what is
 *  running, which comes before what has just finished. */
export const STATE_RANK: Record<ActiveState, number> = {
  needs_action: 3,
  thinking: 2,
  done: 1,
  idle: 0,
};

/**
 * A project's rank: the most urgent state of its agents, raised to "needs
 * action" when one of them asked the user to decide a command.
 */
export function projectRank(states: Iterable<ActiveState | undefined>, pendingCommands: number): number {
  let best = pendingCommands > 0 ? STATE_RANK.needs_action : 0;
  for (const s of states) if (s) best = Math.max(best, STATE_RANK[s]);
  return best;
}

export type ProjectOrderKey = {
  rank: number;
  /** Last known activity, epoch ms. */
  at: number;
  /** Shown name, the last tie-breaker so the order is stable. */
  label: string;
};

export function compareProjectOrder(a: ProjectOrderKey, b: ProjectOrderKey): number {
  return b.rank - a.rank || b.at - a.at || compareText(a.label, b.label);
}
