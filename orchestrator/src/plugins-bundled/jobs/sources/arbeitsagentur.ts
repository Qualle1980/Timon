/**
 * The job board of the German employment agency. The key below is the public one its own website sends
 * (documented by the bundesAPI project), not a secret.
 */
import { z } from 'zod';
import { cleanLine, plainText } from '../text.js';
import type { Listing, WorkTime } from '../types.js';
import { getJson, HttpStatusError, httpsUrl, readAll, readRows, type JobSource } from './http.js';

const BASE = 'https://rest.arbeitsagentur.de/jobboerse/jobsuche-service/pc';
const HEADERS = { 'X-API-Key': 'jobboerse-jobsuche' };
const PAGE_SIZE = 100;
const PUBLISHED_WITHIN_DAYS = 30;

const Offer = z.looseObject({
  referenznummer: z.string().min(1).max(100),
  stellenangebotsTitel: z.string().min(1),
  firma: z.string().nullish(),
  homeofficemoeglich: z.boolean().nullish(),
  arbeitszeitVollzeit: z.boolean().nullish(),
  datumErsteVeroeffentlichung: z.string().nullish(),
  externeURL: z.string().nullish(),
  stellenlokationen: z.array(z.looseObject({ adresse: z.looseObject({ ort: z.string().nullish() }).nullish() })).nullish(),
  stellenangebotsBeschreibung: z.string().nullish(),
});
const Answer = z.looseObject({ ergebnisliste: z.array(z.unknown()).nullish(), maxErgebnisse: z.number() });

function workTimeOf(offer: z.infer<typeof Offer>): WorkTime {
  const part = Object.entries(offer).some(([key, value]) => key.startsWith('arbeitszeitTeilzeit') && value === true);
  if (offer.arbeitszeitVollzeit) return part ? 'both' : 'full';
  return part ? 'part' : 'unknown';
}

function toListing(raw: unknown): Listing | null {
  const parsed = Offer.safeParse(raw);
  if (!parsed.success) return null;
  const o = parsed.data;
  const places = [...new Set((o.stellenlokationen ?? []).map((l) => l.adresse?.ort?.trim()).filter((p): p is string => !!p))];
  const posted = o.datumErsteVeroeffentlichung ? Date.parse(o.datumErsteVeroeffentlichung) : NaN;
  return {
    source: 'arbeitsagentur',
    sourceId: o.referenznummer,
    title: cleanLine(o.stellenangebotsTitel, 200),
    company: cleanLine(o.firma ?? '', 160),
    location: cleanLine(places.slice(0, 4).join(', ') + (places.length > 4 ? ` +${places.length - 4}` : ''), 200),
    countries: ['DE'],
    remoteHint: o.homeofficemoeglich ? 'some' : 'none',
    workTime: workTimeOf(o),
    url: `https://www.arbeitsagentur.de/jobsuche/jobdetail/${encodeURIComponent(o.referenznummer)}`,
    text: null,
    postedAt: Number.isFinite(posted) ? posted : null,
    expiresAt: null,
  };
}

const detailUrl = (id: string): string => `${BASE}/v4/jobdetails/${encodeURIComponent(Buffer.from(id, 'utf8').toString('base64'))}`;

export const arbeitsagentur: JobSource = {
  id: 'arbeitsagentur',
  async search(profile, net) {
    if (profile.countries.length > 0 && !profile.countries.includes('DE')) return null;
    const urls = profile.searchTerms.map((term) => `${BASE}/v6/jobs?${new URLSearchParams({
      was: term, size: String(PAGE_SIZE), page: '1', angebotsart: '1', zeitarbeit: 'false', veroeffentlichtseit: String(PUBLISHED_WITHIN_DAYS),
    })}`);
    return readAll(urls, net, async (url) => {
      const answer = Answer.safeParse(await getJson(net, url, HEADERS));
      if (!answer.success) throw new Error('the answer has an unknown shape');
      return readRows(answer.data.ergebnisliste ?? [], toListing);
    });
  },
  async detail(listing, net) {
    let raw: unknown;
    try { raw = await getJson(net, detailUrl(listing.sourceId), HEADERS); } catch (error) {
      if (error instanceof HttpStatusError && error.status === 404) return null;
      throw error;
    }
    const full = Offer.safeParse(raw);
    if (!full.success) throw new Error('the advert has an unknown shape');
    const text = plainText(full.data.stellenangebotsBeschreibung ?? '');
    // Some adverts live on a partner's site only: their text stays empty here, and the link is the partner's.
    const external = httpsUrl(full.data.externeURL);
    return { ...listing, text, ...(!text && external ? { url: external } : {}) };
  },
  async gone(job, net) {
    try { await getJson(net, detailUrl(job.sourceId), HEADERS); return false; } catch (error) {
      if (error instanceof HttpStatusError) return error.status === 404;
      throw error;
    }
  },
};
