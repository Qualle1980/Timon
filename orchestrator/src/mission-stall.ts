/**
 * Stalled worker (plan after app test 8, phase 4.2): a worker mission whose turn
 * is still running but from which nothing came for a while (no output, no tool
 * progress, no event). It is only marked and reported, never stopped: the hung
 * reap (`TIMON_REAP_HUNG_MS`, 45 min) keeps that role.
 *
 * Derived, never stored: the mark is the mission's last sign of life once the
 * silence has lasted `TIMON_STALL_NOTICE_MS`, so it disappears by itself with
 * the next sign of life. The same rule feeds the missions API (`stalled_since`),
 * the place board, and the wake loop's notice to the General.
 */
import { settingNum } from './settings.js';

/** Default of `TIMON_STALL_NOTICE_MS`: well under the hung reap, so the General can still help. */
export const STALL_NOTICE_DEFAULT_MS = 10 * 60_000;

/** The silence after which a worker counts as stalled; 0 or less turns the mark and the notice off. */
export function stallNoticeMs(): number {
  const v = settingNum('TIMON_STALL_NOTICE_MS');
  return typeof v === 'number' && Number.isFinite(v) ? v : STALL_NOTICE_DEFAULT_MS;
}

/** What the rule reads of one live mission. */
export type StallFacts = {
  /** A worker: a task, a helper the General or an agent spawned, a dispatched job. */
  readonly worker: boolean;
  /** The General's own conversation (or the main agent's): never marked. */
  readonly general: boolean;
  /** Started by the wake loop to read an inbox: never marked. */
  readonly wake: boolean;
  readonly turnActive: boolean;
  /** Last sign of life: turn boundary, any CLI line, any event. */
  readonly lastActivityAt: number;
  /** A permission card is open on it: that wait is not a stall. Read last, only when needed. */
  readonly waitsOnPermission: () => boolean;
};

/**
 * When the stalled worker went silent, or null when it is not stalled: not a
 * worker, the General, a wake mission, between turns, still within the limit,
 * or waiting on a permission.
 */
export function stalledSince(facts: StallFacts, now: number, limitMs: number = stallNoticeMs()): number | null {
  if (limitMs <= 0) return null;
  if (!facts.worker || facts.general || facts.wake || !facts.turnActive) return null;
  if (now - facts.lastActivityAt < limitMs) return null;
  if (facts.waitsOnPermission()) return null;
  return facts.lastActivityAt;
}
