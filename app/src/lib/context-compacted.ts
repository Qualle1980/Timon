/**
 * The General's conversation was compacted in place (same mission, same session):
 * the daemon writes a thread event `context_compacted` with before/after sizes.
 * The chat shows a notice line and updates the context ring; it never navigates.
 */
import { formatTokens } from './agent-injections';

/** The thread event of an in-place compaction (daemon contract: do not rename). */
export const CONTEXT_COMPACTED_EVENT = 'context_compacted';

export type ContextCompactedReason = 'handoff_threshold' | 'new_project' | 'auto_compact' | 'person';

export type ContextCompactedPayload = {
  reason: ContextCompactedReason;
  before_tokens: number;
  after_tokens: number | null;
  handoff: string | null;
};

const REASONS: ReadonlySet<string> = new Set(['handoff_threshold', 'new_project', 'auto_compact', 'person']);

/** The payload of a `context_compacted` event, or null when it is not one. */
export function parseContextCompacted(payload: unknown): ContextCompactedPayload | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;
  if (typeof p.before_tokens !== 'number' || !Number.isFinite(p.before_tokens) || p.before_tokens < 0) {
    return null;
  }
  const reason = typeof p.reason === 'string' && REASONS.has(p.reason)
    ? (p.reason as ContextCompactedReason)
    : 'auto_compact';
  const after = p.after_tokens;
  const after_tokens = typeof after === 'number' && Number.isFinite(after) && after >= 0 ? after : null;
  const handoff = typeof p.handoff === 'string' ? p.handoff : null;
  return { reason, before_tokens: p.before_tokens, after_tokens, handoff };
}

/**
 * Short token counts for the notice line ("121k", "24k"). `after` is null when
 * the daemon has not said the size after compaction yet.
 */
export function formatCompactedNotice(payload: unknown): { before: string; after: string | null } | null {
  const parsed = parseContextCompacted(payload);
  if (!parsed) return null;
  return {
    before: formatTokens(Math.floor(parsed.before_tokens)),
    after: parsed.after_tokens === null ? null : formatTokens(Math.floor(parsed.after_tokens)),
  };
}

/** The context ring's new used count after an in-place compaction, or null to leave it. */
export function compactedContextTokens(payload: unknown): number | null {
  const parsed = parseContextCompacted(payload);
  if (!parsed || parsed.after_tokens === null) return null;
  return Math.floor(parsed.after_tokens);
}

export type GeneralHandoffLive = 'coming' | 'running' | 'failed';

/**
 * After in-place compaction the handoff is done: clear any reported status so
 * the context ring stops spinning (`handoffStatus === 'running'`).
 * Same rule as `CONVERSATION_MOVED` / `context_fresh_session`.
 */
export function liveStatsAfterContextCompacted<S extends {
  generalHandoff?: GeneralHandoffLive;
  lastContextTokens?: number;
}>(stats: S, afterTokens: number | null): S {
  const cleared = stats.generalHandoff === undefined
    ? stats
    : { ...stats, generalHandoff: undefined };
  if (afterTokens === null) return cleared;
  return { ...cleared, lastContextTokens: afterTokens };
}
