/**
 * Two optional ceilings on a mission that burns more than it should. The reaper's turn budget
 * (`TIMON_REAP_TURN_MAX_MS`) only counts time: a model that loops on varied calls, quickly, spends tokens
 * for hours before it trips.
 *
 *  - `TIMON_MAX_STEPS_PER_TURN`: tool calls in one turn. The count starts again at each `result`.
 *  - `TIMON_MISSION_TOKEN_BUDGET`: input plus output tokens of the whole mission, across its turns.
 *
 * Both are off at 0 (behaviour unchanged). At 80 % of a ceiling the agent is warned (steps: in the running
 * turn), at 100 % the mission is stopped by `agent.ts` with the cause `step_limit` / `token_budget`. State is
 * in memory, per mission: a daemon restart starts the step count and the token total at zero.
 *
 * The token figures are the per-turn ones the daemon already books (`turn-usage.ts`: a backend that counts
 * its session cumulatively is turned into per-turn deltas there), so they are added as they come.
 * This is a safeguard, not the task budget (`task-budget.ts`): that one is per root task and not enforced
 * while a mission runs.
 */

/** Share of the ceiling at which the agent is warned. */
export const USAGE_WARN_RATIO = 0.8;

type UsageState = { steps: number; stepsWarned: boolean; tokens: number; tokensWarned: boolean };

const states = new Map<string, UsageState>();

function stateOf(missionId: string): UsageState {
  let st = states.get(missionId);
  if (!st) {
    st = { steps: 0, stepsWarned: false, tokens: 0, tokensWarned: false };
    states.set(missionId, st);
  }
  return st;
}

export type UsageTrip = {
  verdict: 'warn' | 'stop';
  kind: 'steps' | 'tokens';
  /** Steps of the turn, or tokens of the mission, so far. */
  used: number;
  limit: number;
};

function trip(kind: UsageTrip['kind'], used: number, limit: number, warned: boolean): { trip: UsageTrip | null; warned: boolean } {
  if (limit <= 0) return { trip: null, warned };
  if (used >= limit) return { trip: { verdict: 'stop', kind, used, limit }, warned };
  // A ceiling of 1 has no room for a warning: it stops.
  const warnAt = Math.max(1, Math.min(Math.ceil(limit * USAGE_WARN_RATIO), limit - 1));
  if (!warned && used >= warnAt) return { trip: { verdict: 'warn', kind, used, limit }, warned: true };
  return { trip: null, warned };
}

/**
 * Counts the tool calls of an `assistant` event against the turn's ceiling; a `result` ends the turn and
 * starts the count again. Returns the trip this event caused, null otherwise.
 */
export function noteSteps(missionId: string, type: string, payload: unknown, limit: number): UsageTrip | null {
  if (type === 'result') {
    const st = states.get(missionId);
    if (st) { st.steps = 0; st.stepsWarned = false; }
    return null;
  }
  if (type !== 'assistant' || limit <= 0) return null;
  const content = (payload as { message?: { content?: unknown } } | null)?.message?.content;
  if (!Array.isArray(content)) return null;
  const calls = content.filter((b) => b !== null && typeof b === 'object' && (b as { type?: unknown }).type === 'tool_use').length;
  if (calls === 0) return null;
  const st = stateOf(missionId);
  st.steps += calls;
  const out = trip('steps', st.steps, limit, st.stepsWarned);
  st.stepsWarned = out.warned;
  return out.trip;
}

export type TokenUsage = { input_tokens?: unknown; output_tokens?: unknown };

function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/** Adds the per-turn usage a `result` reports to the mission's total. An unknown figure counts as 0. */
export function noteTokens(missionId: string, usage: TokenUsage | null | undefined, limit: number): UsageTrip | null {
  if (!usage || limit <= 0) return null;
  const st = stateOf(missionId);
  st.tokens += count(usage.input_tokens) + count(usage.output_tokens);
  const out = trip('tokens', st.tokens, limit, st.tokensWarned);
  st.tokensWarned = out.warned;
  return out.trip;
}

/** What the agent reads in its running turn when it trips a warning. */
export function usageWarning(t: UsageTrip): string {
  const what = t.kind === 'steps'
    ? `${t.used} of the ${t.limit} tool calls allowed in one turn`
    : `${t.used} of the ${t.limit} tokens allowed for this mission`;
  return [
    `Timon: you have used ${what}.`,
    t.kind === 'steps'
      ? 'Wrap this turn up: give your answer, or close your task as blocked with what is missing.'
      : 'Wrap the mission up: give your answer, or close your task as blocked with what is missing.',
    'At the limit, Timon stops this mission.',
  ].join(' ');
}

/** The mission is over: its counts go with it. */
export function clearUsage(missionId: string): void {
  states.delete(missionId);
}
