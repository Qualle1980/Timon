/** The hard filters of the job search, in code and without a model: what never reaches the person or the points. */
import { languageOf, mentionsRemote, remoteOf, textHas, titleHas } from './text.js';
import type { Listing, Profile, Remote } from './types.js';

/** Boards keep old adverts online for months; a job nobody filled in that time is rarely a real offer. */
export const MAX_AGE_MS = 45 * 24 * 60 * 60 * 1000;

const countryNames = new Intl.DisplayNames(['en'], { type: 'region' });
function nameOf(code: string): string {
  try { return (countryNames.of(code) ?? code).toLowerCase(); } catch { return code.toLowerCase(); }
}

/** Whether someone living in one of `countries` may take the job. No limit on either side admits it. */
export function countryFits(limits: readonly string[], countries: readonly string[]): boolean {
  if (limits.length === 0 || countries.length === 0) return true;
  const allowed = new Set(limits.map((l) => l.toLowerCase()));
  return countries.some((code) => allowed.has(code.toLowerCase()) || allowed.has(nameOf(code)));
}

/** What the list entry alone already rules out; everything else waits for the text. */
export function ruledOutByEntry(l: Listing, p: Profile, now: number): boolean {
  if (l.postedAt !== null && l.postedAt < now - MAX_AGE_MS) return true;
  if (l.expiresAt !== null && l.expiresAt < now) return true;
  if (!countryFits(l.countries, p.countries)) return true;
  if (p.workTime === 'full' && l.workTime === 'part') return true;
  if (p.workTime === 'part' && l.workTime === 'full') return true;
  if (p.excludeTerms.some((term) => titleHas(l.title, term) || textHas(l.company, term))) return true;
  // Without a text the board's own mark is all there is, and asking for every advert's text would be many requests.
  return p.remoteOnly && l.text === null && l.remoteHint === 'none' && !mentionsRemote(l.title, '');
}

/** How many search terms the title carries: decides who is read first when there is too much. */
export function titleHits(title: string, terms: readonly string[]): number {
  return terms.filter((term) => titleHas(title, term)).length;
}

/** The verdict on an advert whose text is known: how much is remote, or null when it is left out. */
export function judgeText(l: Listing, p: Profile): Remote | null {
  const text = l.text ?? '';
  // Boards find by similarity: "Prompt Engineer" also returns adverts that merely ask for a prompt answer.
  if (!p.searchTerms.some((term) => titleHas(l.title, term) || textHas(text, term))) return null;
  const language = languageOf(`${l.title}\n${text}`);
  if (language && p.languages.length > 0 && !p.languages.includes(language)) return null;
  const remote = remoteOf(l.title, text, l.remoteHint === 'all');
  if (p.remoteOnly) {
    if (remote === 'partial') return null;
    // Unclear stays in and says so, unless nothing at all speaks of working from home.
    if (remote === 'unknown' && l.remoteHint === 'none' && !mentionsRemote(l.title, text)) return null;
  }
  return remote;
}
