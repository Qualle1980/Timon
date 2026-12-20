/**
 * Automatic mission titles (TODO #358): a short, readable name for every
 * conversation the user opens by hand, shown by the missions list instead of
 * the truncated first message.
 *
 * Rank of the sources — see `mission-title-source.ts` —: manual > preset >
 * native > generated. This module owns the lowest one: a one-shot asked at the
 * end of the FIRST turn (`turn_complete`), on `oneShotPrompt` (`summary.ts`),
 * never a parallel mission. It is asynchronous, off the turn's path, bounded by
 * a short timeout and silent on failure (a log line, never a user error).
 *
 * What never generates: a mission the machine started — a Kanban task, a
 * routine or trigger, an agent delegating or waking up, a workflow node, the
 * daemon's own housekeeping. The exclusion is by ORIGIN (`getMissionOrigin`,
 * the list's own SQL: lineage columns and spawn channel), never by matching the
 * text of the brief, which the next prefix would break.
 *
 * Title window: a mission is titled while the human wrote at most `TITLE_WINDOW_MESSAGES` messages in it. Only what a
 * person typed counts: the `user` events that echo tool results are not messages (a mission whose first turn used
 * many tools was wrongly seen as "past its first turn" and never got a title). The migration also marks every mission
 * that predates the column as claimed: no one-shot on the next message to a 6 000-row history; the one-time
 * `mission-title-backfill.ts` gives such chats their first words as a title without a model call.
 *
 * Idempotence: `claimMissionTitleGeneration` is a conditional UPDATE taken
 * before the one-shot — a replayed turn, a second `turn_complete`, two daemons
 * racing on the same row: one generation at most. And the write of the result
 * goes through `setMissionTitleIfUnclaimed`, whose WHERE re-checks the rank:
 * a rename that lands while the one-shot runs wins the race whatever the order.
 */
import { dbApi, type MissionRow } from './db.js';
import { loadConfig, type AgentConfig } from './agent-config.js';
import { bus, type BusEvent } from './bus.js';
import { settingNum } from './settings.js';
import { resolveMissionTitleLlm } from './mission-title-model.js';
import { backgroundCallAllowed, countedOneShot, type BeforeLaunch } from './background-model-calls.js';

/** Upper bound of a generated title, in characters: a list row, not a summary. */
export const MISSION_TITLE_MAX_CHARS = 80;
/** How much of the first message the title model reads. Enough for the ask, never a whole brief. */
const PROMPT_EXCERPT_CHARS = 2_000;
/** A mission is titled while it holds at most this many messages from the human (as in the original, 0.1.17). */
export const TITLE_WINDOW_MESSAGES = 3;

export const TITLE_SYSTEM_PROMPT = `You name conversations for a list of past conversations.
Read the user's first message and answer with a title of 4 to 6 words that says what they asked for.
Write the title in the language of the message. Output the title alone: no quotes, no trailing period,
no explanation, no markdown, one line.`;

/** What the one-shot needs to know of the mission to run on its own LLM. */
export type TitleOneShot = (agentName: string, cfg: AgentConfig, userMessage: string, systemPrompt: string, timeoutMs: number, beforeLaunch?: BeforeLaunch) => Promise<string>;

export type MissionTitleDeps = {
  /** The one-shot runner; injected by the tests, `oneShotPrompt` otherwise. */
  oneShot?: TitleOneShot;
  /** Decides backend and model for a mission; `resolveMissionTitleLlm` (account choice > instance setting > auto) by default. */
  resolveLlm?: (mission: MissionRow) => { backend: string; model: string | null } | 'off';
};

/**
 * Makes one line of a model's answer: first non-empty line, surrounding quotes
 * and a trailing period dropped, whitespace collapsed, cut at the bound. Empty
 * when the model answered nothing usable (a refusal paragraph is still kept:
 * a long title is better than none, the cut bounds it).
 */
export function sanitizeTitle(raw: string): string {
  const line = raw.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  let t = line.replace(/^\s*(?:title\s*:\s*)?/i, '').replace(/\s+/g, ' ').trim();
  // french-ok: French guillemets are among the quotes a model wraps a title in
  t = t.replace(/^["'“”‘’«»`]+/, '').replace(/["'“”‘’«»`]+$/, '').trim();
  t = t.replace(/[.。]+$/, '').trim();
  if (t.length > MISSION_TITLE_MAX_CHARS) t = `${t.slice(0, MISSION_TITLE_MAX_CHARS - 1).trimEnd()}…`;
  return t;
}

/** The mission the user opened by hand — the only kind that gets a generated title. */
export function missionTitleEligible(mission: MissionRow): boolean {
  if (mission.task_id || mission.routine_id || mission.workflow_run_id || mission.parent_mission_id) return false;
  return dbApi.getMissionOrigin(mission.id) === 'user';
}

/** The excerpt of the first message the model reads. */
export function titlePromptExcerpt(firstMessage: string): string {
  const flat = firstMessage.replace(/\s+/g, ' ').trim();
  return flat.length > PROMPT_EXCERPT_CHARS ? `${flat.slice(0, PROMPT_EXCERPT_CHARS)}…` : flat;
}

async function defaultOneShot(agentName: string, cfg: AgentConfig, userMessage: string, systemPrompt: string, timeoutMs: number, beforeLaunch?: BeforeLaunch): Promise<string> {
  const { oneShotPrompt } = await import('./summary.js');
  return oneShotPrompt(agentName, cfg, userMessage, systemPrompt, undefined, timeoutMs, beforeLaunch);
}

/**
 * The text a human typed in one `user` event payload, or null: a tool result, an image alone, or a message another
 * agent or the daemon wrote (`origin` with a sender; a bare `presentation` is still the human's own text).
 */
export function humanMessageText(payload: string): string | null {
  let ev: unknown;
  try { ev = JSON.parse(payload); } catch { return null; }
  if (!ev || typeof ev !== 'object') return null;
  const { message, origin } = ev as { message?: { content?: unknown }; origin?: { kind?: unknown; from?: unknown } };
  if (origin && typeof origin.kind === 'string' && typeof origin.from === 'string' && origin.from) return null;
  const content = message?.content;
  if (typeof content === 'string') return content.trim() ? content : null;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const block of content as Array<{ type?: unknown; text?: unknown }>) {
    if (block?.type === 'tool_result') return null;
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  const text = parts.join('\n').trim();
  return text ? text : null;
}

/** A wake's kickoff is an agent's digest, even once the human wrote in the mission afterwards. */
const kickoffFromMachine = (mission: MissionRow): boolean => mission.source_channel === 'wake';

/**
 * The human's messages of a mission, oldest first, up to one past the window (enough to tell that the window is
 * over). The kickoff of a wake is skipped. A mission with no stored event yet falls back on its row's first message.
 */
export function missionHumanMessages(mission: MissionRow): string[] {
  const payloads = dbApi.listUserMessagePayloads(mission.id, 4 * (TITLE_WINDOW_MESSAGES + 1));
  if (payloads.length === 0) return kickoffFromMachine(mission) || !mission.mission.trim() ? [] : [mission.mission];
  const texts: string[] = [];
  payloads.forEach((payload, i) => {
    if (i === 0 && kickoffFromMachine(mission)) return;
    const text = humanMessageText(payload);
    // A CLI may echo the prompt it was given: the same text twice in a row is one message.
    if (text && texts[texts.length - 1] !== text) texts.push(text);
  });
  return texts.slice(0, TITLE_WINDOW_MESSAGES + 1);
}

/** Whether the mission still holds no more than `TITLE_WINDOW_MESSAGES` messages from the human. */
export function missionInTitleWindow(missionId: string): boolean {
  const mission = dbApi.getMission(missionId);
  return !!mission && missionHumanMessages(mission).length <= TITLE_WINDOW_MESSAGES;
}

/**
 * Generates and stores the title of ONE mission, once. Returns what happened:
 * `skipped` (already claimed, already titled, past its first turn, automated,
 * or generation off), `written`, `kept` (the one-shot ran but a higher-ranked
 * title had landed meanwhile, or the answer was empty) or `failed` (the
 * one-shot threw; logged).
 */
export async function generateMissionTitle(
  missionId: string,
  deps: MissionTitleDeps = {},
): Promise<'skipped' | 'written' | 'kept' | 'failed'> {
  const mission = dbApi.getMission(missionId);
  if (!mission || mission.title || mission.title_generation) return 'skipped';
  // Past the title window: nothing is claimed either. Tool results are not messages: a chat in which the General
  // used many tools in its first turn is still in its first turn.
  const messages = missionHumanMessages(mission);
  if (messages.length === 0 || messages.length > TITLE_WINDOW_MESSAGES) return 'skipped';
  if (!missionTitleEligible(mission)) return 'skipped';
  const llm = (deps.resolveLlm ?? resolveMissionTitleLlm)(mission);
  if (llm === 'off') return 'skipped';
  // The claim comes AFTER the cheap checks (an automated mission never claims,
  // so a later rule may still title it) and BEFORE the one-shot.
  if (!dbApi.claimMissionTitleGeneration(missionId)) return 'skipped';
  const excerpt = titlePromptExcerpt(messages[0]!);
  if (!excerpt) return 'kept';
  // Without a background allow, use the first words so the list never stays empty.
  if (!backgroundCallAllowed('mission_title')) {
    const fallback = sanitizeTitle(excerpt);
    if (!fallback) return 'kept';
    return dbApi.setMissionTitleIfUnclaimed(missionId, fallback, 'generated') ? 'written' : 'kept';
  }
  let cfg: AgentConfig;
  try { cfg = loadConfig(mission.agent_name); } catch { cfg = {}; }
  cfg = { ...cfg, backend: llm.backend as AgentConfig['backend'], model: llm.model ?? undefined, reasoningEffort: undefined };
  const timeoutMs = settingNum('TIMON_MISSION_TITLE_TIMEOUT_MS');
  try {
    const raw = await countedOneShot('mission_title', 'background', (beforeLaunch) =>
      (deps.oneShot ?? defaultOneShot)(mission.agent_name, cfg, excerpt, TITLE_SYSTEM_PROMPT, timeoutMs, beforeLaunch));
    const title = sanitizeTitle(raw);
    if (!title) return 'kept';
    return dbApi.setMissionTitleIfUnclaimed(missionId, title, 'generated') ? 'written' : 'kept';
  } catch (err) {
    console.warn(`[mission-titles] ${missionId}: title generation failed: ${(err as Error).message}`);
    // The list still needs a title: use the first words of the ask.
    const fallback = sanitizeTitle(excerpt);
    if (fallback && dbApi.setMissionTitleIfUnclaimed(missionId, fallback, 'generated')) return 'written';
    return 'failed';
  }
}

/**
 * Listens for the end of a turn and titles the mission if it is its first one.
 * Fire-and-forget: the turn's own handlers never wait for the model. Returns
 * the disposer; the pending generations are tracked so a test can await them.
 */
export function startMissionTitles(deps: MissionTitleDeps = {}): { stop: () => void; idle: () => Promise<void> } {
  const pending = new Set<Promise<unknown>>();
  const onBus = (ev: BusEvent): void => {
    if (ev.kind !== 'turn_complete' || ev.outcome === 'failed' || ev.outcome === 'cancelled') return;
    const run = generateMissionTitle(ev.missionId, deps)
      .catch((err) => { console.warn(`[mission-titles] ${ev.missionId}: ${(err as Error).message}`); })
      .finally(() => { pending.delete(run); });
    pending.add(run);
  };
  bus.on('event', onBus);
  return {
    stop: () => { bus.off('event', onBus); },
    idle: async () => { while (pending.size) await Promise.all([...pending]); },
  };
}
