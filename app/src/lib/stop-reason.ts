/**
 * Honest stop labels for missions the person or the General ended.
 *
 * The daemon writes the English phrase into `blocked_reason` ("stopped by the
 * General" / "stopped by the person") while `blocked_reason_code` stays the
 * generic `user_stop` interruption. Translating the code alone would say
 * "stopped by hand" and lose who stopped it; inventing "killed" would be
 * worse. Prefer the specific English phrase when it is present.
 */

import { t } from '@/lib/i18n';

const BY_GENERAL = 'stopped by the General';
const BY_PERSON = 'stopped by the person';

/** Locale key for a known stop phrase, or null when the text is something else. */
export function stopReasonKey(english: string | null | undefined): 'missionStop.byGeneral' | 'missionStop.byPerson' | null {
  const text = (english ?? '').trim();
  if (text === BY_GENERAL) return 'missionStop.byGeneral';
  if (text === BY_PERSON) return 'missionStop.byPerson';
  return null;
}

/** Translated stop reason, or null when `english` is not a known stop phrase. */
export function stopReasonText(english: string | null | undefined): string | null {
  const key = stopReasonKey(english);
  return key ? t(key) : null;
}

/**
 * Prefer a specific stop phrase over a coded interruption that only says
 * "stopped by hand". Falls back to `coded` (already translated) when the
 * English is not one of the known stop sentences.
 */
export function preferStopReason(english: string | null | undefined, coded: string): string {
  return stopReasonText(english) ?? coded;
}
