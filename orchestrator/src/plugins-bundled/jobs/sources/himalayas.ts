/**
 * himalayas.app: remote jobs worldwide, free to use as long as the source is named and its links stay
 * unchanged. The answer is already limited to the country asked for.
 */
import { z } from 'zod';
import { cleanLine, plainText } from '../text.js';
import type { Listing, WorkTime } from '../types.js';
import { getJson, httpsUrl, pageGone, readAll, readRows, type JobSource } from './http.js';

const BASE = 'https://himalayas.app/jobs/api/search';

const Job = z.looseObject({
  title: z.string().min(1),
  companyName: z.string().nullish(),
  locationRestrictions: z.array(z.union([z.string(), z.looseObject({ name: z.string() })])).nullish(),
  pubDate: z.number().nullish(),
  expiryDate: z.number().nullish(),
  applicationLink: z.string(),
  guid: z.string().nullish(),
  description: z.string().nullish(),
  employmentType: z.string().nullish(),
});
const Answer = z.looseObject({ jobs: z.array(z.unknown()) });

function workTimeOf(type: string | null | undefined): WorkTime {
  if (/full/i.test(type ?? '')) return 'full';
  return /part/i.test(type ?? '') ? 'part' : 'unknown';
}

function toListing(raw: unknown): Listing | null {
  const parsed = Job.safeParse(raw);
  const url = parsed.success ? httpsUrl(parsed.data.applicationLink) : null;
  if (!parsed.success || !url) return null;
  const j = parsed.data;
  const countries = (j.locationRestrictions ?? []).map((l) => cleanLine(typeof l === 'string' ? l : l.name, 80)).filter(Boolean);
  return {
    source: 'himalayas',
    sourceId: (j.guid || url).slice(0, 400),
    title: cleanLine(j.title, 200),
    company: cleanLine(j.companyName ?? '', 160),
    location: countries.slice(0, 3).join(', ') + (countries.length > 3 ? ` +${countries.length - 3}` : ''),
    countries,
    remoteHint: 'all',
    workTime: workTimeOf(j.employmentType),
    url,
    text: plainText(j.description ?? ''),
    postedAt: j.pubDate ? j.pubDate * 1000 : null,
    expiresAt: j.expiryDate ? j.expiryDate * 1000 : null,
  };
}

export const himalayas: JobSource = {
  id: 'himalayas',
  async search(profile, net) {
    const countries = profile.countries.length > 0 ? profile.countries : [''];
    const urls = profile.searchTerms.flatMap((term) => countries.map((country) =>
      `${BASE}?${new URLSearchParams({ q: term, ...(country ? { country } : {}) })}`));
    return readAll(urls, net, async (url) => {
      const answer = Answer.safeParse(await getJson(net, url));
      if (!answer.success) throw new Error('the answer has an unknown shape');
      return readRows(answer.data.jobs, toListing);
    });
  },
  gone: (job, net) => pageGone(net, job.url),
};
