/**
 * P14 context switch. S0 knows two modes: `off` (nothing measured, nothing
 * changed) and `shadow` (each remote request is measured, content-free; the
 * wire stays byte-identical). Any other value reads `off`.
 */
import { settingStr } from '../settings.js';

export const CONTEXT_MODE_SETTING = 'TIMON_CONTEXT_MODE';

export type ContextMode = 'off' | 'shadow';

export function contextMode(): ContextMode {
  let raw: unknown;
  try { raw = settingStr(CONTEXT_MODE_SETTING); } catch { return 'off'; }
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'shadow' ? 'shadow' : 'off';
}
