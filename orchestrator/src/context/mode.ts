/**
 * P14 context switch. S0 knows two modes: `off` (nothing measured, nothing
 * changed) and `shadow` (each remote request is measured, content-free; the
 * wire stays byte-identical). Any other value reads `off`.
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

export type ContextMode = 'off' | 'shadow';

export function contextMode(): ContextMode {
  let raw: unknown;
  try { raw = settingStr(CONTEXT_MODE_SETTING); } catch { return 'off'; }
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'shadow' ? 'shadow' : 'off';
}
