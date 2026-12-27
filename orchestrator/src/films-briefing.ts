/**
 * The films' part of the daily briefing: how the videos that were posted are doing. Whoever collects the numbers
 * (an assistant, a script) leaves them in `film-numbers.json` in the Timon home; the briefing only reads that file,
 * asks no platform and calls no model. No file: nobody collects numbers, and the part is left out.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { TIMON_HOME } from './paths.js';

export const FILM_NUMBERS_FILE = 'film-numbers.json';
/** Collected once a day: older than this, the numbers would pass for yesterday's. */
export const FILM_NUMBERS_MAX_AGE_MS = 36 * 60 * 60 * 1000;

const schema = z.object({
  updatedAt: z.string().refine((s) => Number.isFinite(Date.parse(s)), 'not a date'),
  /** One finished sentence per film, in the person's language. */
  lines: z.array(z.string().trim().min(1).max(400)).max(50),
});

/** Null without a file; throws when it cannot be used, so that the briefing says so instead of showing nothing. */
export function filmsBriefing(now: number, home: string = TIMON_HOME): string[] | null {
  let raw: string;
  try {
    raw = readFileSync(join(home, FILM_NUMBERS_FILE), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let json: unknown;
  try { json = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { throw new Error(`${FILM_NUMBERS_FILE} is not valid JSON`); }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new Error(`${FILM_NUMBERS_FILE} does not have the expected form`);
  const { updatedAt, lines } = parsed.data;
  if (now - Date.parse(updatedAt) > FILM_NUMBERS_MAX_AGE_MS) throw new Error(`no new numbers since ${updatedAt}`);
  return lines;
}
