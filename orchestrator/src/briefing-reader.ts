/**
 * Who last looked at the briefing, and in which language. The daemon knows neither by itself, and
 * needs both to make the briefing's read-aloud ahead of the next click exactly as that person's
 * window would ask for it.
 */
import { dbApi } from './db.js';

export const BRIEFING_READER_KEY = 'briefing.reader';

export type BriefingReader = { userId: string; locale: string };

export function rememberBriefingReader(userId: string, locale: unknown): void {
  if (typeof locale !== 'string' || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(locale)) return;
  const value = JSON.stringify({ userId, locale });
  if (dbApi.getAllSettings()[BRIEFING_READER_KEY] !== value) dbApi.setSetting(BRIEFING_READER_KEY, value);
}

export function briefingReader(): BriefingReader | null {
  try {
    const parsed = JSON.parse(dbApi.getAllSettings()[BRIEFING_READER_KEY] ?? '') as BriefingReader;
    return typeof parsed?.userId === 'string' && typeof parsed.locale === 'string' ? parsed : null;
  } catch {
    return null;
  }
}
