/** The one way the job sources reach the network: polite, bounded, and never more than the search needs. */
import type { JobSourceId, Listing, Profile } from '../types.js';

/** Neutral on purpose: no name, address or install id goes to a job board. */
export const USER_AGENT = 'timon-job-search/1.0';
const TIMEOUT_MS = 25_000;
const MAX_BYTES = 12 * 1024 * 1024;

export type Net = {
  fetch: typeof fetch;
  /** The pause between two requests. */
  pause: () => Promise<void>;
  /** True when the run must end (the end-of-day run began, the daemon stops). */
  stopped: () => boolean;
  now: () => number;
};

export class HttpStatusError extends Error {
  constructor(readonly status: number) { super(`HTTP ${status}`); }
}

async function boundedText(res: Response): Promise<string> {
  if (Number(res.headers.get('content-length')) > MAX_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error('the answer is too large');
  }
  if (!res.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) throw new Error('the answer is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function getJson(net: Net, url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const res = await net.fetch(url, {
    headers: { accept: 'application/json', 'user-agent': USER_AGENT, ...headers },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new HttpStatusError(res.status);
  }
  const body = await boundedText(res);
  try { return JSON.parse(body) as unknown; } catch { throw new Error('the answer is no JSON'); }
}

/** True only when the page says the advert is gone; a refusal, a redirect or no network says nothing. */
export async function pageGone(net: Net, url: string): Promise<boolean> {
  const res = await net.fetch(url, { headers: { 'user-agent': USER_AGENT }, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
  await res.body?.cancel().catch(() => undefined);
  return res.status === 404 || res.status === 410;
}

/** One line for the person: the status or the reason, never an address or an answer's text. */
export function reasonOf(error: unknown): string {
  const e = error as Error;
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'no answer in time';
  if (e?.message === 'fetch failed') return 'not reachable';
  return (e?.message || 'unreadable').slice(0, 120);
}

export type SourceRead = { listings: Listing[]; requests: number; failures: string[] };

export type JobSource = {
  id: JobSourceId;
  /** Null when the source has nothing for this profile (another country). */
  search(profile: Profile, net: Net): Promise<SourceRead | null>;
  /** The full advert of a listing without text; null when the advert is gone. */
  detail?(listing: Listing, net: Net): Promise<Listing | null>;
  /** Whether a stored advert is gone for certain. */
  gone(job: { sourceId: string; url: string }, net: Net): Promise<boolean>;
};

/**
 * One request after the other. A failed request is noted and the next one is tried; two failures in a row end
 * the source for today (it is down or refuses us, and asking on would be impolite).
 */
export async function readAll(urls: readonly string[], net: Net, read: (url: string) => Promise<Listing[]>): Promise<SourceRead> {
  const out: SourceRead = { listings: [], requests: 0, failures: [] };
  const seen = new Set<string>();
  let inARow = 0;
  for (const url of urls) {
    if (net.stopped()) break;
    if (out.requests > 0) await net.pause();
    out.requests += 1;
    try {
      for (const listing of await read(url)) {
        if (seen.has(listing.sourceId)) continue;
        seen.add(listing.sourceId);
        out.listings.push(listing);
      }
      inARow = 0;
    } catch (error) {
      out.failures.push(reasonOf(error));
      inARow += 1;
      if (inARow >= 2) break;
    }
  }
  return out;
}

/** The adverts of one answer; an answer in which none can be read is a changed source, not an empty one. */
export function readRows(rows: readonly unknown[], toListing: (raw: unknown) => Listing | null): Listing[] {
  const listings = rows.map(toListing).filter((l): l is Listing => l !== null);
  if (rows.length > 0 && listings.length === 0) throw new Error('the adverts have an unknown shape');
  return listings;
}

/** Only an https address is ever stored or shown as a link. */
export function httpsUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try { return new URL(raw).protocol === 'https:' ? raw : null; } catch { return null; }
}
