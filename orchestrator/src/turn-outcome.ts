/**
 * How a turn ended, for every event and row that says so.
 *
 * A `result` with `is_error` (or an ACP stopReason that means failure), or a
 * provider quota/limit sentence returned as the ordinary answer, is `failed`
 * once Timon is not replaying that turn. Readers (wake, dispatcher, missions,
 * notifications, app types) treat missing outcome as completed historically;
 * producers must therefore set `failed` explicitly.
 */
import { isQuotaAnswer } from './rate-limit.js';
import { isFailedResult } from './turn-retry.js';

export type TurnEndOutcome = 'completed' | 'failed' | 'cancelled';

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
