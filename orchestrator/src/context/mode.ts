/**
 * P14 context switch: `off` (nothing measured, nothing changed), `shadow` (each
 * remote request is measured, content-free; the wire stays byte-identical) and
 * `on` (S2: shadow plus budget, rebase and seeded recovery). Any other value reads `off`.
 */
import { settingBool, settingStr } from '../settings.js';

export const CONTEXT_MODE_SETTING = 'TIMON_CONTEXT_MODE';
/**
 * P14 S1: keep tool result texts (result store). Separate from the mode on purpose:
 * `shadow` stays content-free, this one stores text and says so. Off by default.
 */
export const CONTEXT_RESULTS_SETTING = 'TIMON_CONTEXT_RESULTS';

export function contextResultsEnabled(): boolean {
  try { return settingBool(CONTEXT_RESULTS_SETTING) === true; } catch { return false; }
}

/** `on` (P14 S2): measured as in shadow, plus the request budget, the boundary rebase and the
 *  seeded recovery of a ChatGPT-plan session (`turn-context.ts`). */
export type ContextMode = 'off' | 'shadow' | 'on';

export function contextMode(): ContextMode {
  let raw: unknown;
  try { raw = settingStr(CONTEXT_MODE_SETTING); } catch { return 'off'; }
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return v === 'shadow' || v === 'on' ? v : 'off';
}
