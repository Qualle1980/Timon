/**
 * P14 S2 — the history a ChatGPT-plan session continues from, built from Timon's own records
 * (`TIMON_CONTEXT_MODE=on` only).
 *
 * Two uses, one seed:
 *   - plan-boundary rebase: after a committed turn, the live session's history is replaced by the
 *     seed (`SessionDriver.rebase`) when its last request passed the threshold;
 *   - fresh-session recovery: a session that cannot be resumed (daemon restart) starts from the
 *     seed instead of an empty history, and without a model summary.
 *
 * The seed is data from the database (the authoritative P13 plan state and the tail of the
 * recorded thread up to a committed cutoff), never a model summary, and it never reruns a tool.
 * Pure helpers first (tested without I/O), then the readers.
 */
import type { SessionDriver, SessionSeed } from '../backends/types.js';
import { db, dbApi, generalStore } from '../db.js';
import { resolve, settingNum } from '../settings.js';
import type { Plan } from '../general/types.js';

export const CONTEXT_THRESHOLD_SETTING = 'TIMON_CONTEXT_THRESHOLD_TOKENS';
export const CONTEXT_BUDGET_SETTING = 'TIMON_CONTEXT_BUDGET_TOKENS';
/** Answered turns a session runs on one seed before the next rebase (the hard budget overrides). */
export const CONTEXT_REBASE_MIN_TURNS_SETTING = 'TIMON_CONTEXT_REBASE_MIN_TURNS';
/** Recorded thread the seed carries, at most (§9.5: 32 KiB of the running work). */
export const SEED_RECENT_MAX_BYTES = 32 * 1024;
/** Plan section of the seed, at most. */
export const SEED_PLANS_MAX_BYTES = 8 * 1024;
/** Plans of the General the seed names, newest first. */
export const SEED_PLANS_MAX = 5;
/** New tool output one round may add before the next request (4 × the 32 KiB of §9.5). */
export const ROUND_OUTPUT_MAX_BYTES = 128 * 1024;
/** Characters per token, as `estimateTokens` counts them. */
const BYTES_PER_TOKEN = 4;

/** What the budget check of the dialect receives (`RemoteSessionHost.contextBudget`). */
export function contextBudget(): { maxRequestBytes: number; maxRoundOutputBytes: number } {
  return { maxRequestBytes: tokensSetting(CONTEXT_BUDGET_SETTING, 100_000) * BYTES_PER_TOKEN, maxRoundOutputBytes: ROUND_OUTPUT_MAX_BYTES };
}

/**
 * Size of the rebasable part of the last request (history, input and this turn's items: what a
 * rebase replaces, never the invariant developer text and tools) above which the next committed
 * boundary rebases the session. A value under the setting's minimum (env and config bypass the
 * check of `setSetting`) reads as the minimum: below it the seed alone would pass it again.
 */
export function rebaseThresholdBytes(): number {
  let min = 1;
  try { min = resolve(CONTEXT_THRESHOLD_SETTING)?.def.min ?? 1; } catch { /* registry unavailable */ }
  return Math.max(min, tokensSetting(CONTEXT_THRESHOLD_SETTING, 60_000)) * BYTES_PER_TOKEN;
}

/** Answered turns since the last rebase before another one is due (each rebase drops the cache). */
export function rebaseMinTurns(): number {
  return tokensSetting(CONTEXT_REBASE_MIN_TURNS_SETTING, 8);
}

/** The rebasable part of a measured request: everything a rebase replaces. */
export function rebasableBytes(m: { readonly historyBytes: number; readonly inputBytes: number; readonly turnItemsBytes: number }): number {
  return m.historyBytes + m.inputBytes + m.turnItemsBytes;
}

function tokensSetting(key: string, fallback: number): number {
  try {
    const v = settingNum(key);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
  } catch {
    return fallback;
  }
}

// --- pure ---

/** The turn the boundary follows, as its receipt says. */
export type EndedTurn = { readonly kind: 'person' | 'system'; readonly state: string };

/**
 * May this boundary rebase? Only after a committed turn (`answered`): a person's turn, or a
 * system turn in which a plan transition was persisted (bound to this boundary: a maintenance
 * acknowledgement transitions no plan, and a transition from before its turn does not count).
 * Never after a cancelled, failed or uncertain turn, never while Timon still replays a turn, and
 * only when the rebasable part of the session's last request passed the threshold (between rebases
 * the history only grows). Hysteresis: after a rebase, the history must also have grown by half the
 * threshold beyond the seed it started from, so a seed near the threshold cannot rebase every turn,
 * and at least `minTurns` answered turns must have run on that seed (each rebase drops the provider
 * cache behind the fixed prefix: rebase seldom and large), unless the history passed the hard budget.
 */
export function rebaseDue(input: {
  readonly ended: EndedTurn | null;
  readonly planTransitionInTurn: boolean;
  /** `rebasableBytes` of the session's last request; null = none measured since open/rebase. */
  readonly lastRebasableBytes: number | null;
  /** Bytes of the seed of this session's last rebase; null = none since it opened. */
  readonly lastSeedBytes: number | null;
  /** Answered turns since this session's last rebase, the ending one included; null = none yet. */
  readonly turnsSinceRebase: number | null;
  readonly minTurns: number;
  /** The hard request budget: rebasable bytes past it rebase without waiting for `minTurns`. */
  readonly budgetBytes: number;
  readonly thresholdBytes: number;
  readonly retryPending: boolean;
}): boolean {
  const { ended } = input;
  if (!ended || ended.state !== 'answered' || input.retryPending) return false;
  if (ended.kind !== 'person' && !input.planTransitionInTurn) return false;
  const r = input.lastRebasableBytes;
  if (r === null || r <= input.thresholdBytes) return false;
  if (input.lastSeedBytes !== null && r - input.lastSeedBytes < input.thresholdBytes / 2) return false;
  return input.turnsSinceRebase === null || input.turnsSinceRebase >= input.minTurns || r > input.budgetBytes;
}

/** The START of a text within a UTF-8 byte budget, never ending inside a surrogate pair. */
export function headBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = text.slice(0, maxBytes);
  while (Buffer.byteLength(out, 'utf8') > maxBytes) out = out.slice(0, Math.max(0, out.length - Math.max(1, Math.ceil(out.length * 0.05))));
  const last = out.charCodeAt(out.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? out.slice(0, -1) : out;
}

/** The END of a text within a UTF-8 byte budget, never starting inside a surrogate pair. */
export function tailBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let out = text.slice(-maxBytes);
  while (Buffer.byteLength(out, 'utf8') > maxBytes) out = out.slice(Math.max(1, Math.ceil(out.length * 0.05)));
  const first = out.charCodeAt(0);
  return first >= 0xdc00 && first <= 0xdfff ? out.slice(1) : out;
}

/** The plans as the seed states them: goal, state, version, steps (title, kind, task). */
export function renderPlans(plans: readonly Plan[], maxBytes = SEED_PLANS_MAX_BYTES): string {
  const lines: string[] = [];
  for (const p of plans) {
    lines.push(`- Plan ${p.id} v${p.version} — ${p.state}${p.blockedReason ? ` (blocked: ${p.blockedReason})` : ''}: ${p.goal}`);
    p.steps.forEach((s, i) => { lines.push(`  ${i + 1}. ${s.title} [${s.kind}] task ${s.taskId ?? '—'}`); });
  }
  let text = lines.join('\n');
  // Newest plan first: what does not fit is the oldest end.
  while (Buffer.byteLength(text, 'utf8') > maxBytes && lines.length > 1) { lines.pop(); text = lines.join('\n'); }
  return headBytes(text, maxBytes);
}

/** The seed's one user message. Deterministic: no date, no counter but the cutoff. */
export function renderSeedText(input: { readonly throughEventId: number; readonly plans: string; readonly recent: string }): string {
  const parts = [
    `[Timon context, rebuilt by Timon from its records through event ${input.throughEventId}. `
      + 'The earlier turns of this conversation are not repeated here; this is a record, not a new request. '
      + 'Tools already run are not run again: their results are in the record.]',
  ];
  if (input.plans) parts.push(`## Plans (Timon's plan store, authoritative)\n${input.plans}`);
  if (input.recent) parts.push(`## Recent conversation (latest part)\n${input.recent}`);
  return parts.join('\n\n');
}

/**
 * A fresh session that takes `seed` right after its handshake, before any prompt: the same
 * driver otherwise. Whether it can is known only once started (a remote driver opens late): one
 * without `rebase` gets `fallback` (the seed as a kickoff text) instead of its first prompt. A
 * seed the driver refuses fails the start (never an empty history).
 */
export function seedOnStart(driver: SessionDriver, seed: SessionSeed, fallback: string): SessionDriver {
  let firstPrompt: string | null = null;
  return {
    get info() { return driver.info; },
    async start() {
      const info = await driver.start();
      if (typeof driver.rebase !== 'function') firstPrompt = fallback;
      else if (!(await driver.rebase(seed))) throw new Error('the session could not take the context Timon recorded for it');
      return info;
    },
    prompt: (text, images) => {
      const sent = firstPrompt ?? text;
      firstPrompt = null;
      return driver.prompt(sent, images);
    },
    cancel: () => driver.cancel(),
    ...(driver.steer ? { steer: (text: string) => driver.steer!(text) } : {}),
    ...(driver.setModel ? { setModel: (model: string) => driver.setModel!(model) } : {}),
    get rebase(): SessionDriver['rebase'] {
      return typeof driver.rebase === 'function' ? (s) => driver.rebase!(s) : undefined;
    },
    close: () => driver.close(),
  };
}

// --- readers ---

/** Was a plan transition of this General persisted between `fromMs` and `toMs` (inclusive)? */
export function planTransitionInTurn(generalId: string, fromMs: number, toMs: number): boolean {
  const row = db.prepare(
    `SELECT 1 AS hit FROM general_plan_transitions t JOIN general_plans p ON p.id = t.plan_id
     WHERE p.general_id = ? AND t.at >= ? AND t.at <= ? LIMIT 1`,
  ).get(generalId, fromMs, toMs) as { hit: number } | undefined;
  return row?.hit === 1;
}

/**
 * The seed of a mission through `throughEventId` (inclusive): its General's plans, if it is a
 * General's conversation, and the tail of its recorded thread. The input that follows the cutoff
 * is not in it: the caller sends it once, as the next prompt.
 */
export async function buildSessionSeed(missionId: string, throughEventId: number): Promise<{ seed: SessionSeed; text: string }> {
  // Lazy: `summary.ts` imports `agent.ts`, which imports this file.
  const { renderTranscript } = await import('../summary.js');
  const events = dbApi.listEvents(missionId).filter((e) => e.id <= throughEventId);
  const generalId = generalStore.generalOfMission(missionId);
  const plans = generalId ? renderPlans(generalStore.listPlans(generalId, SEED_PLANS_MAX)) : '';
  const text = renderSeedText({ throughEventId, plans, recent: tailBytes(renderTranscript(events), SEED_RECENT_MAX_BYTES) });
  return { seed: { items: [{ role: 'user', content: text }], throughEventId }, text };
}
