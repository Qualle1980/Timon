import type { DictationErrorCode } from '@/lib/dictation/contract';
import { getLocale } from '@/lib/i18n';
import { regionalTag } from '@/lib/intl';

import { DictationStartError } from './engine';

/** The daemon's refusals, as the contract names them; any other is a network failure. */
const REFUSALS: Record<string, DictationErrorCode> = {
  gemini_live_disabled: 'unavailable',
  gemini_live_no_key: 'unavailable',
  gemini_live_bad_key: 'unavailable',
  gemini_live_rate_limited: 'busy',
};

/** `de` as Google lists it, `de-DE`, when it is the interface's language; another subtag as it is. */
export function dictationTag(language: string | null): string | undefined {
  if (!language) return undefined;
  const locale = getLocale();
  return language === locale ? regionalTag(locale) : language;
}

export async function readDictationToken(language: string | null, signal: AbortSignal): Promise<{ token: string; setup: object }> {
  const tag = dictationTag(language);
  const res = await fetch('/api/ui/gemini-live/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'dictation', ...(tag ? { language: tag } : {}) }),
    signal,
  });
  const body = (await res.json().catch(() => ({}))) as { token?: unknown; setup?: unknown; code?: unknown };
  if (!res.ok || typeof body.token !== 'string' || body.setup === null || typeof body.setup !== 'object') {
    const code = typeof body.code === 'string' ? body.code : '';
    throw new DictationStartError(REFUSALS[code] ?? 'network', code || `HTTP ${res.status}`);
  }
  return { token: body.token, setup: body.setup };
}
