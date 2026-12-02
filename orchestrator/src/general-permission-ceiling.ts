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

/** Whether a selector may offer `mode` on the General's conversation. */
export function generalMayRunIn(mode: string): boolean {
  return !UNASKED.has(canonicalPermissionMode(mode));
}
