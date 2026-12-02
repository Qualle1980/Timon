/**
 * The highest permission level the General's own conversation runs in.
 *
 * `bypassPermissions` makes the claude CLI skip `--permission-prompt-tool`:
 * no tool use reaches Timon, so no card, no person-only rule and no remembered
 * refusal can stop it (check 0.3 of the 2026-12-02 plan; the same reason
 * `SAFE_PERMISSION_MODES` in users/privileged-overrides.ts leaves it out). The
 * General holds the widest rights on this machine, so its conversation is
 * held to `auto` whatever the mission, its agent or a selector asked for. Work
 * it delegates keeps its own level: that runs in the worker slots.
 */
import { canonicalPermissionMode } from './users/privileged-overrides.js';

export const GENERAL_MODE_CEILING = 'auto';

/** Modes in which the CLI never asks Timon. */
const UNASKED = new Set(['bypassPermissions']);

/** `mode`, or the ceiling when `mode` would run the General without asking Timon. */
export function generalPermissionMode<T extends string | null | undefined>(mode: T): T | typeof GENERAL_MODE_CEILING {
  if (typeof mode !== 'string' || mode === '') return mode;
  return UNASKED.has(canonicalPermissionMode(mode)) ? GENERAL_MODE_CEILING : mode;
}

/**
 * Channels that start work on someone's behalf rather than a conversation with
 * the user (the same list `fenced-landing.ts` routes to the worker slots).
 */
export const WORK_CHANNELS = ['dispatcher', 'agent', 'routine', 'workflow', 'wake', 'librarian', 'fork', 'system'] as const;

export type ConversationRow = {
  agent_name: string;
  parent_mission_id: string | null;
  task_id: string | null;
  routine_id: string | null;
  workflow_run_id: string | null;
  source_channel: string | null;
};

/**
 * Whether `row` is the user's own conversation with the main agent (the
 * General). Read from the row alone: importing `fenced-landing.ts` here would
 * install its Windows slot hooks in every process that loads `agent.ts`.
 */
export function mainConversationRow(row: ConversationRow | undefined | null, mainAgent: () => string | null | undefined): boolean {
  if (!row) return false;
  if (row.parent_mission_id || row.task_id || row.routine_id || row.workflow_run_id) return false;
  if (row.source_channel && (WORK_CHANNELS as readonly string[]).includes(row.source_channel)) return false;
  // Asked last and only for a conversation: resolving the main agent reads
  // every agent's config, and one unreadable config must not stop a task's
  // launch (dispatcher-admission.test.ts).
  let name: string | null | undefined;
  try { name = mainAgent(); } catch { return false; }
  return !!name && row.agent_name.toLowerCase() === name.toLowerCase();
}

/** Whether a selector may offer `mode` on the General's conversation. */
export function generalMayRunIn(mode: string): boolean {
  return !UNASKED.has(canonicalPermissionMode(mode));
}
