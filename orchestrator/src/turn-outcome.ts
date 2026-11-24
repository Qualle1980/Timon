/**
 * How a turn ended, for every event and row that says so.
 *
 * A `result` with `is_error` (or an ACP stopReason that means failure), or a
 * provider quota/limit sentence returned as the ordinary answer, is `failed`
 * once Timon is not replaying that turn. Readers (wake, dispatcher, missions,
 * notifications, app types) treat missing outcome as completed historically;
 * producers must therefore set `failed` explicitly.
 */
import { isExhaustedText, isRateLimitText } from './rate-limit.js';
import { isFailedResult } from './turn-retry.js';

export type TurnEndOutcome = 'completed' | 'failed' | 'cancelled';

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * A quota or credit sentence the CLI put in the answer itself, without is_error.
 * The detectors of rate-limit.ts are broad on purpose (they are read on dead
 * missions), and an ordinary report may well speak of a quota. Only a turn that
 * reports its usage and consumed nothing was not answered by a model.
 */
export function isQuotaAnswer(payload: unknown): boolean {
  const p = record(payload);
  const usage = record(p?.usage);
  if (!p || !usage) return false;
  const spent = [usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens, p.total_cost_usd]
    .some((n) => typeof n === 'number' && n > 0);
  if (spent || typeof usage.output_tokens !== 'number') return false;
  const text = resultAnswerText(payload);
  return isRateLimitText(text) || isExhaustedText(text);
}

/**
 * Words of a `result` that count as its answer: `result`, else `error`, else
 * joined `errors`. Used only to recognise a quota sentence returned as the
 * ordinary reply (is_error false).
 */
export function resultAnswerText(payload: unknown): string {
  const p = record(payload);
  if (!p) return '';
  if (typeof p.result === 'string' && p.result.trim()) return p.result.trim();
  if (typeof p.error === 'string' && p.error.trim()) return p.error.trim();
  if (Array.isArray(p.errors)) {
    return p.errors
      .filter((e): e is string => typeof e === 'string' && e.trim() !== '')
      .join('; ')
      .trim();
  }
  return '';
}

/**
 * Outcome of a finished turn from its `result` payload.
 *
 * `replaying` / `echo`: a transient failure Timon is still retrying — not a
 * final failure (no `turn_complete` should be published for those).
 * `steered`: the turn a steer stopped — `cancelled`.
 */
export function turnResultOutcome(
  payload: unknown,
  opts: { steered?: boolean; replaying?: boolean; echo?: boolean } = {},
): TurnEndOutcome | null {
  if (opts.steered) return 'cancelled';
  // A replay in flight is not the end of the turn.
  if (opts.replaying || opts.echo) return null;
  if (isFailedResult(payload)) return 'failed';
  if (isQuotaAnswer(payload)) return 'failed';
  return 'completed';
}
