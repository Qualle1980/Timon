/**
 * The General's context limit on the Claude CLI, and the fresh session that follows a compaction.
 *
 * The CLI compacts its own context once it reaches the auto-compact window. Left to its default,
 * that is the whole model window (up to 1M tokens on Opus): the General then works on a summary of a
 * summary, and an instruction read early is gone. Two parts fix that, as the maintainers' own
 * sessions run:
 *   - the window is Timon's setting, handed to the CLI as `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (the
 *     documented override that wins over every settings file);
 *   - after an automatic compaction the General writes its handoff (its own SessionStart hook asks
 *     for it), and once that turn is over Timon starts its next turn on a fresh session whose first
 *     message asks it to read that handoff. The CLI offers no `/clear` in stream-json mode, and no
 *     hook can trigger one: a launch without `--resume` is the documented fresh session.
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

/** Whether `backend` (an account instance `claude@<id>` included) is the Claude CLI. */
export function isClaudeBackend(backend: string): boolean {
  return baseBackendId(backend) === 'claude';
}

/** What the launch of a General turn on the Claude CLI adds to its environment; nothing otherwise. */
export function generalContextWindowEnv(input: {
  readonly backend: string;
  readonly general: boolean;
  readonly window?: number;
}): Record<string, string> {
  if (!input.general || !isClaudeBackend(input.backend)) return {};
  return { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(input.window ?? generalContextWindowTokens()) };
}

/** The `system` event the Claude CLI emits once it compacted on its own (not a person's `/compact`). */
export function isAutoCompactBoundary(type: string, payload: unknown): boolean {
  if (type !== 'system' || !payload || typeof payload !== 'object') return false;
  const p = payload as { subtype?: unknown; compact_metadata?: unknown };
  if (p.subtype !== 'compact_boundary') return false;
  const meta = p.compact_metadata;
  return !!meta && typeof meta === 'object' && (meta as { trigger?: unknown }).trigger === 'auto';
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

/** First message of the fresh session: where the handoff is, and what to do before anything else. */
export function freshSessionKickoff(handoffPath: string | null): string {
  const where = handoffPath
    ? `Read your handoff first: ${handoffPath}`
    : 'Read the newest handoff you wrote first (your instructions say where you keep them).';
  return [
    'Your context reached its limit and was compacted; you wrote your handoff. This is a fresh session: nothing of the earlier one is in your context any more.',
    where,
    'Then re-check the state it describes (Git branch and status, running workers, open plans) and carry on with the next open step. Do not repeat work the handoff marks as done.',
  ].join('\n');
}
