/**
 * Strip state for one running mission on GET /api/agents/active.
 * Helpers (Claude Code sub-agents) count as work after the parent's turn ends.
 */

export type ActiveAgentStripState = 'thinking' | 'needs_action' | 'idle';

export function activeAgentStripState(input: {
  hasPending: boolean;
  turnActive: boolean;
  /** Live helpers on this mission; ended or lost helpers must be 0. */
  helpers: number;
}): ActiveAgentStripState {
  if (input.hasPending) return 'needs_action';
  if (input.turnActive || input.helpers > 0) return 'thinking';
  return 'idle';
}
