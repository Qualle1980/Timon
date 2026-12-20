/**
 * arbeitnow.com: jobs in Germany, a free public feed that asks for a link back. The feed has no search, so the
 * newest pages are read and the search terms are applied here.
 */
import { z } from 'zod';
import { cleanLine, plainText } from '../text.js';
import type { Listing, WorkTime } from '../types.js';
import { getJson, httpsUrl, pageGone, readAll, readRows, type JobSource } from './http.js';

const BASE = 'https://www.arbeitnow.com/api/job-board-api';
/** 300 adverts a page, newest first: three pages are more than a day. */
const PAGES = 3;

const Job = z.looseObject({
  slug: z.string().min(1).max(400),
  title: z.string().min(1),
  company_name: z.string().nullish(),
  location: z.string().nullish(),
  remote: z.boolean().nullish(),
  created_at: z.number().nullish(),
  url: z.string(),
  description: z.string().nullish(),
  job_types: z.array(z.string()).nullish(),
});
const Answer = z.looseObject({ data: z.array(z.unknown()) });

function workTimeOf(types: readonly string[]): WorkTime {
  const full = types.some((type) => /full|vollzeit/i.test(type));
  const part = types.some((type) => /part|teilzeit/i.test(type));
  if (full) return part ? 'both' : 'full';
  return part ? 'part' : 'unknown';
}

function toListing(raw: unknown): Listing | null {
  const parsed = Job.safeParse(raw);
  const url = parsed.success ? httpsUrl(parsed.data.url) : null;
  if (!parsed.success || !url) return null;
  const j = parsed.data;
  return {
    source: 'arbeitnow',
    sourceId: j.slug,
    title: cleanLine(j.title, 200),
    company: cleanLine(j.company_name ?? '', 160),
    location: cleanLine(j.location ?? '', 200),
    countries: ['DE'],
    remoteHint: j.remote ? 'some' : 'none',
    workTime: workTimeOf(j.job_types ?? []),
    url,
    text: plainText(j.description ?? ''),
    postedAt: j.created_at ? j.created_at * 1000 : null,
    expiresAt: null,
  };
}

export const arbeitnow: JobSource = {
  id: 'arbeitnow',
  async search(profile, net) {
    if (profile.countries.length > 0 && !profile.countries.includes('DE')) return null;
    const urls = Array.from({ length: PAGES }, (_, i) => `${BASE}?page=${i + 1}`);
    return readAll(urls, net, async (url) => {
      const answer = Answer.safeParse(await getJson(net, url));
      if (!answer.success) throw new Error('the answer has an unknown shape');
      return readRows(answer.data.data, toListing);
    });
  },
  gone: (job, net) => pageGone(net, job.url),
};
