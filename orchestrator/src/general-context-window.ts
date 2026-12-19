/**
 * The General's context limit on the Claude CLI, and the compaction that keeps it small.
 *
 * The CLI compacts its own context once it reaches the auto-compact window. Left to its default,
 * that is the whole model window (up to 1M tokens on Opus): the General then works on a summary of a
 * summary, and an instruction read early is gone. The window is Timon's setting, handed to the CLI
 * as `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (the documented override that wins over every settings file).
 *
 * That compaction is only the safety net. Before it, at the handoff threshold (a share of the
 * limit), Timon asks the General at the end of a turn to write its handoff, checks the file
 * (`general-handoff.ts`) and then compacts the General's context IN PLACE (owner decision
 * 2026-12-08): same conversation, same session, a summary that only points at the handoff file,
 * and a first turn that reads it. The General writes its handoff with its whole context still in
 * view, not after the CLI summarised it. For that, the window handed to the CLI is the emergency
 * window above the limit, not the limit itself. Either compaction is recorded in the thread as
 * `context_compacted`. A P13 General mission, launched without slash commands, starts a fresh
 * session instead (`freshSessionKickoff`).
 *
 * Only the General's conversation: a worker's context ends with its mission anyway.
 */
import { baseBackendId } from './backends/instance-id.js';
import { settingInt } from './settings.js';

export const GENERAL_CONTEXT_WINDOW_SETTING = 'TIMON_GENERAL_CONTEXT_WINDOW_TOKENS';
/** Claude Code raises a smaller window to this; Timon keeps the same floor. */
export const GENERAL_CONTEXT_WINDOW_MIN = 100_000;
export const GENERAL_CONTEXT_WINDOW_MAX = 1_000_000;
const DEFAULT_WINDOW = 400_000;

/** The configured window, clamped to what the CLI accepts (env and config skip the setting's check). */
export function generalContextWindowTokens(read: (key: string) => number = settingInt): number {
  let value: number;
  try { value = read(GENERAL_CONTEXT_WINDOW_SETTING); } catch { value = DEFAULT_WINDOW; }
  if (!Number.isFinite(value)) return DEFAULT_WINDOW;
  return Math.min(GENERAL_CONTEXT_WINDOW_MAX, Math.max(GENERAL_CONTEXT_WINDOW_MIN, Math.round(value)));
}

export const GENERAL_HANDOFF_THRESHOLD_SETTING = 'TIMON_GENERAL_HANDOFF_THRESHOLD_PCT';
export const GENERAL_HANDOFF_THRESHOLD_MIN_PCT = 50;
export const GENERAL_HANDOFF_THRESHOLD_MAX_PCT = 95;
const DEFAULT_THRESHOLD_PCT = 80;
/** The CLI compacts about 33k below its window, and the handoff turn itself costs 10-40k. */
const EMERGENCY_MARGIN_TOKENS = 80_000;

/** The configured threshold in percent, clamped to 50-95 (env and config skip the setting's check). */
export function generalHandoffThresholdPct(read: (key: string) => number = settingInt): number {
  let value: number;
  try { value = read(GENERAL_HANDOFF_THRESHOLD_SETTING); } catch { value = DEFAULT_THRESHOLD_PCT; }
  if (!Number.isFinite(value)) return DEFAULT_THRESHOLD_PCT;
  return Math.min(GENERAL_HANDOFF_THRESHOLD_MAX_PCT, Math.max(GENERAL_HANDOFF_THRESHOLD_MIN_PCT, Math.round(value)));
}

/** The context size, in tokens, from which the General is asked for its handoff. */
export function generalHandoffThresholdTokens(limit: number, pct: number = generalHandoffThresholdPct()): number {
  return Math.round(limit * pct / 100);
}

/**
 * The window handed to the CLI: the limit plus 10 %, and never closer than 80k above the threshold,
 * so that the CLI's compaction (about 33k below its window) stays above the handoff turn. Without
 * the second bound a 100k limit would compact at 77k, under its own 80k threshold.
 */
export function generalEmergencyWindowTokens(limit: number, threshold: number): number {
  return Math.min(GENERAL_CONTEXT_WINDOW_MAX, Math.max(Math.round(limit * 1.1), threshold + EMERGENCY_MARGIN_TOKENS));
}

/** Whether `backend` (an account instance `claude@<id>` included) is the Claude CLI. */
export function isClaudeBackend(backend: string): boolean {
  return baseBackendId(backend) === 'claude';
}

/**
 * Output ceilings of the General's tools (LT8 L8-6): one shell command or MCP answer once filled
 * the context with 10k characters nobody read. Claude Code's own defaults are 30000 characters
 * (`BASH_MAX_OUTPUT_LENGTH`) and 25000 tokens (`MAX_MCP_OUTPUT_TOKENS`); the General works through
 * short answers and asks again when it needs more.
 */
export const GENERAL_BASH_MAX_OUTPUT_LENGTH = 12_000;
export const GENERAL_MAX_MCP_OUTPUT_TOKENS = 6_000;

/** What the launch of a General turn on the Claude CLI adds to its environment; nothing otherwise. */
export function generalContextWindowEnv(input: {
  readonly backend: string;
  readonly general: boolean;
  readonly window?: number;
}): Record<string, string> {
  if (!input.general || !isClaudeBackend(input.backend)) return {};
  const window = input.window ?? (() => {
    const limit = generalContextWindowTokens();
    return generalEmergencyWindowTokens(limit, generalHandoffThresholdTokens(limit));
  })();
  return {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(window),
    BASH_MAX_OUTPUT_LENGTH: String(GENERAL_BASH_MAX_OUTPUT_LENGTH),
    MAX_MCP_OUTPUT_TOKENS: String(GENERAL_MAX_MCP_OUTPUT_TOKENS),
  };
}

/**
 * The size of the context the model was just given, from an `assistant` event of the Claude CLI:
 * its fresh input plus both cache figures, which together are the whole prompt of that request.
 * Only the main chain counts (a sub-agent has its own context), and never a `result`: its usage is
 * summed over every request of the turn and would read several times the real size. Null when the
 * event names no usage.
 */
export function contextTokensOfAssistant(payload: unknown): number | null {
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as { type?: unknown; parent_tool_use_id?: unknown; message?: unknown };
  if (p.type !== undefined && p.type !== 'assistant') return null;
  if (p.parent_tool_use_id !== undefined && p.parent_tool_use_id !== null && p.parent_tool_use_id !== '') return null;
  const message = p.message;
  if (!message || typeof message !== 'object') return null;
  const usage = (message as { usage?: unknown }).usage;
  if (!usage || typeof usage !== 'object') return null;
  const u = usage as Record<string, unknown>;
  const n = (key: string): number => (typeof u[key] === 'number' && Number.isFinite(u[key]) ? u[key] as number : 0);
  const total = n('input_tokens') + n('cache_read_input_tokens') + n('cache_creation_input_tokens');
  return total > 0 ? total : null;
}

/** Where a General's handoff stands; absent on the running agent means none was asked yet. */
export type HandoffState = 'handoff_requested' | 'handoff_verified' | 'handoff_failed';

/**
 * How much a session's context must have grown since its first answer before a handoff is asked.
 * A fresh session starts with the General's whole base prompt (about 55k tokens, 2026-12-06): with a
 * low limit and threshold (100k at 50 %) it starts above the threshold, and asking at once handed off
 * again and again without any work in between (live test 2026-12-06).
 */
export const HANDOFF_MIN_SESSION_GROWTH_TOKENS = 20_000;

/** Whether the General must be asked for its handoff now: nothing pending, context at the threshold,
 *  and, when the session's first context size is known, grown enough since then. */
export function handoffDue(input: {
  readonly tokens: number | null | undefined;
  readonly limit: number;
  readonly thresholdPct: number;
  readonly state: HandoffState | null | undefined;
  /** The context size at the session's first answer; unknown = no growth check. */
  readonly sessionStartTokens?: number | null;
}): boolean {
  if (input.state) return false;
  if (typeof input.tokens !== 'number' || !Number.isFinite(input.tokens) || input.tokens <= 0) return false;
  if (input.tokens < generalHandoffThresholdTokens(input.limit, input.thresholdPct)) return false;
  const start = input.sessionStartTokens;
  if (typeof start === 'number' && Number.isFinite(start) && input.tokens - start < HANDOFF_MIN_SESSION_GROWTH_TOKENS) return false;
  return true;
}

/**
 * The handoff the General names in its answer, as its instructions ask: a line `HANDOFF: <path>`,
 * a fixed keyword whatever language the General answers in. The last one wins; null when the answer
 * names none.
 */
export function handoffPathOf(text: string | null | undefined): string | null {
  if (!text) return null;
  let found: string | null = null;
  const re = /^[ \t>*_`]*HANDOFF[ \t]*:[ \t]*`?([^`\r\n]+?)`?[ \t]*$/gimu;
  for (const match of text.matchAll(re)) found = match[1]!.trim();
  return found && found.length <= 1_000 ? found : null;
}

/** Why the fresh session starts: the CLI compacted, the General handed off at the threshold, or a new project. */
export type FreshSessionReason = 'auto_compact' | 'handoff_threshold' | 'new_project';

/** The most a fresh session is given of the person's messages that came after the handoff. */
const LATE_MESSAGES_MAX_CHARS = 2_000;

/**
 * First message of the fresh session: where the handoff is, and what to do before anything else.
 * After a handoff Timon asked for, it also carries the daemon's own facts (they win where the
 * handoff disagrees) and what the person wrote after the handoff was written.
 */
export function freshSessionKickoff(handoffPath: string | null, opts: {
  readonly reason?: FreshSessionReason;
  readonly facts?: string | null;
  readonly lateMessages?: readonly string[];
} = {}): string {
  const where = handoffPath
    ? `Read your handoff first: ${handoffPath}`
    : 'Read the newest handoff you wrote first (your instructions say where you keep them).';
  const handedOff = opts.reason === 'handoff_threshold' || opts.reason === 'new_project';
  const opening = opts.reason === 'new_project'
    ? 'A new project started and your context was already large, so you wrote your handoff. This is a fresh session after your handoff: nothing of the earlier one is in your context any more.'
    : handedOff
      ? 'Your context neared its limit and you wrote your handoff. This is a fresh session after your handoff: nothing of the earlier one is in your context any more.'
      : 'Your context reached its limit and was compacted; you wrote your handoff. This is a fresh session: nothing of the earlier one is in your context any more.';
  const facts = opts.facts?.trim();
  const late = (opts.lateMessages ?? []).map((m) => m.trim()).filter(Boolean).join('\n---\n');
  const lateShown = late.length > LATE_MESSAGES_MAX_CHARS ? `${late.slice(0, LATE_MESSAGES_MAX_CHARS)} [...]` : late;
  return [
    opening,
    where,
    ...(facts ? ['', 'Facts from Timon, read from its own records (where your handoff says otherwise, these are right):', facts] : []),
    ...(lateShown ? ['', 'After your handoff, the person still wrote (answered in the earlier session, not in your handoff):', lateShown] : []),
    handedOff
      ? 'Then re-check the state it describes (Git branch and status, mission_list) and carry on with step 1 of its next steps. Do not start a worker for anything that already runs above or that the handoff says not to repeat. Do not report to the person unless they are needed.'
      : 'Then re-check the state it describes (Git branch and status, running workers, open plans) and carry on with the next open step. Do not repeat work the handoff marks as done.',
  ].join('\n');
}

/** Why the General's context was compacted in its own conversation (`context_compacted`). */
export type ContextCompactedReason = 'handoff_threshold' | 'new_project' | 'auto_compact' | 'person';

/** The `context_compacted` thread event: the app shows it as one line (keep the names). */
export type ContextCompactedPayload = {
  readonly reason: ContextCompactedReason;
  readonly before_tokens: number;
  readonly after_tokens: number | null;
  readonly handoff: string | null;
};

/** What a `compact_boundary` of the Claude CLI says: who compacted, and the context before and after. */
export type CompactBoundary = {
  readonly trigger: 'auto' | 'manual' | null;
  readonly preTokens: number | null;
  readonly postTokens: number | null;
};

/** The compaction boundary of a `system` event, null for any other event. */
export function compactBoundaryOf(type: string, payload: unknown): CompactBoundary | null {
  if (type !== 'system' || !payload || typeof payload !== 'object') return null;
  const p = payload as { subtype?: unknown; compact_metadata?: unknown };
  if (p.subtype !== 'compact_boundary') return null;
  const meta = (p.compact_metadata && typeof p.compact_metadata === 'object' ? p.compact_metadata : {}) as Record<string, unknown>;
  const count = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  const trigger = meta.trigger === 'auto' || meta.trigger === 'manual' ? meta.trigger : null;
  return { trigger, preTokens: count(meta.pre_tokens), postTokens: count(meta.post_tokens) };
}

/**
 * What the General's `/compact` keeps (owner decision 2026-12-08): the durable state lives in the
 * handoff file, so the summary is a pointer to it and nothing else. One line: the CLI reads a slash
 * command's arguments up to the end of the line.
 */
export function generalCompactInstruction(handoffPath: string): string {
  const path = handoffPath.replace(/[\r\n]+/g, ' ').trim();
  // The handoff request asked for a closing `HANDOFF: <path>` line; kept in the summary, it read
  // as a standing rule and the General wrote it under every later answer (LT8 L8-9). Claude Code's
  // `/compact [instructions]` takes these as focus instructions for the summary.
  return `Summarize ONLY: the path of the handoff file ${path}, the current job in one sentence, the very next step. No tool output, no finished items, no history. `
    + 'The handoff is done. Do not write a HANDOFF line again unless Timon asks for a new handoff.';
}

/**
 * First message after Timon compacted the General's context in place: the same conversation and
 * session go on, and the handoff file holds what the summary left out. Like the fresh session's
 * kickoff, it carries Timon's own facts and what the person wrote after the handoff.
 */
export function compactedKickoff(handoffPath: string, opts: {
  readonly facts?: string | null;
  readonly lateMessages?: readonly string[];
} = {}): string {
  const facts = opts.facts?.trim();
  const late = (opts.lateMessages ?? []).map((m) => m.trim()).filter(Boolean).join('\n---\n');
  const lateShown = late.length > LATE_MESSAGES_MAX_CHARS ? `${late.slice(0, LATE_MESSAGES_MAX_CHARS)} [...]` : late;
  return [
    'Your context neared its limit, you wrote your handoff, and Timon compacted your context in place: same conversation, only a short summary is left.',
    `Read your handoff first: ${handoffPath}`,
    ...(facts ? ['', 'Facts from Timon, read from its own records (where your handoff says otherwise, these are right):', facts] : []),
    ...(lateShown ? ['', 'After your handoff, the person or a worker still wrote (already answered, possibly missing from the summary):', lateShown] : []),
    'Then re-check the state it describes (Git branch and status, mission_list) and carry on with step 1 of its next steps. Do not start a worker for anything that already runs or that the handoff says not to repeat. Do not report to the person unless they are needed.',
  ].join('\n');
}
