/**
 * One job search: read the sources, filter in code, store what is new, then at most one model call for the points.
 * And its daily beat: once a day for every account that switched the search on, some minutes after the start, never
 * during the end-of-day run.
 */
import { whenBootWorkAllowed } from '../../deferred-boot.js';
import { isWorkdayEndDispatchHeld } from '../../workday-end-hold.js';
import { judgeText, ruledOutByEntry, titleHits } from './filter.js';
import { scoreNewJobs, type Ask } from './match.js';
import { SOURCES } from './sources/index.js';
import { reasonOf, type JobSource, type Net } from './sources/http.js';
import {
  addJob, closeInterruptedRuns, dayOf, dueForCheck, endRun, expireByDate, getProfile, knownIds, lastRun, leaveOut, listingKey,
  markChecked, markExpired, ownersWithSearchOn, startRun,
} from './store.js';
import type { JobSourceId, Listing, Profile, RunResult, RunState } from './types.js';

/** Adverts whose text is fetched one by one per run; the rest waits for the next day, best titles first. */
export const DETAILS_PER_RUN = 60;
const CHECKS_PER_RUN = 15;
/** An open advert is asked for again after this long. */
const CHECK_AFTER_MS = 3 * 24 * 60 * 60 * 1000;
/** A run ends by itself; what was read until then stays. */
const RUN_LIMIT_MS = 12 * 60_000;
const PAUSE_MS = 700;

export type RunDeps = {
  sources: readonly JobSource[];
  fetch: typeof fetch;
  pause: () => Promise<void>;
  now: () => number;
  /** True while the end-of-day run goes: the search stops at the next request. */
  held: () => boolean;
  ask?: Ask;
};
export const defaultRunDeps: RunDeps = {
  sources: SOURCES,
  fetch: (input, init) => fetch(input, init),
  pause: () => new Promise((resolve) => { setTimeout(resolve, PAUSE_MS); }),
  now: () => Date.now(),
  held: isWorkdayEndDispatchHeld,
};

async function readSources(profile: Profile, sources: readonly JobSource[], net: Net): Promise<{ listings: Listing[]; outcomes: RunResult['sources'] }> {
  const listings: Listing[] = [];
  const outcomes: RunResult['sources'] = [];
  for (const source of sources) {
    if (net.stopped()) break;
    try {
      const read = await source.search(profile, net);
      if (!read) { outcomes.push({ id: source.id, state: 'skipped', found: 0 }); continue; }
      listings.push(...read.listings);
      const failed = read.failures.length;
      outcomes.push({
        id: source.id, found: read.listings.length,
        state: failed === 0 ? 'ok' : failed >= read.requests ? 'failed' : 'partial',
        ...(failed ? { error: [...new Set(read.failures)].join(', ') } : {}),
      });
    } catch (error) {
      outcomes.push({ id: source.id, state: 'failed', found: 0, error: reasonOf(error) });
    }
  }
  return { listings, outcomes };
}

async function search(owner: string, profile: Profile, deps: RunDeps, net: Net): Promise<RunResult> {
  const result: RunResult = { sources: [], added: 0, filtered: 0, deferred: 0, expired: 0, scoring: { state: 'stopped', scored: 0 } };
  const { listings, outcomes } = await readSources(profile, deps.sources, net);
  result.sources = outcomes;

  const known = knownIds(owner);
  const keep = (listing: Listing): void => {
    const remote = judgeText(listing, profile);
    if (remote === null) { leaveOut(owner, listing, net.now()); result.filtered += 1; return; }
    addJob(owner, listing, remote, net.now());
    result.added += 1;
  };
  const withoutText: Listing[] = [];
  for (const listing of listings) {
    if (known.has(listingKey(listing))) continue;
    if (ruledOutByEntry(listing, profile, net.now())) { result.filtered += 1; continue; }
    if (listing.text === null) withoutText.push(listing); else keep(listing);
  }

  withoutText.sort((a, b) => titleHits(b.title, profile.searchTerms) - titleHits(a.title, profile.searchTerms) || (b.postedAt ?? 0) - (a.postedAt ?? 0));
  const byId = new Map<JobSourceId, JobSource>(deps.sources.map((s) => [s.id, s]));
  const note = (id: JobSourceId, error: unknown): void => {
    const outcome = result.sources.find((s) => s.id === id);
    if (outcome && outcome.state === 'ok') { outcome.state = 'partial'; outcome.error = reasonOf(error); }
  };
  let read = 0;
  let failures = 0;
  for (const listing of withoutText.slice(0, DETAILS_PER_RUN)) {
    if (net.stopped() || failures >= 3) break;
    await net.pause();
    try {
      const full = await byId.get(listing.source)?.detail?.(listing, net);
      failures = 0;
      read += 1;
      if (full) keep(full); else { leaveOut(owner, listing, net.now()); result.filtered += 1; }
    } catch (error) {
      failures += 1;
      note(listing.source, error);
    }
  }
  result.deferred = withoutText.length - read;

  result.expired = expireByDate(owner, net.now());
  for (const job of dueForCheck(owner, net.now() - CHECK_AFTER_MS, CHECKS_PER_RUN)) {
    if (net.stopped()) break;
    await net.pause();
    try {
      if (await byId.get(job.source)?.gone({ sourceId: job.source_id, url: job.url }, net)) {
        markExpired(owner, job.id, net.now());
        result.expired += 1;
      } else markChecked(owner, job.id, net.now());
    } catch { /* no answer proves nothing: asked again in the next run */ }
  }

  result.scoring = await scoreNewJobs(owner, profile, { ask: deps.ask, stopped: net.stopped, now: net.now });
  return result;
}

export type SearchEngine = {
  /** Starts a search; false when one is already running (for any account: the boards see one visitor). */
  start(owner: string, kind: 'auto' | 'manual'): { started: boolean; done: Promise<void> };
  runningFor(owner: string): boolean;
  /** One beat of the clock: the search of the day for the accounts that still lack it. */
  tick(): Promise<void>;
  dispose(): void;
};

export function createEngine(deps: RunDeps = defaultRunDeps, onDone: (owner: string) => void = () => undefined): SearchEngine {
  let current: string | null = null;
  let disposed = false;

  async function run(owner: string, kind: 'auto' | 'manual'): Promise<void> {
    const started = deps.now();
    const id = startRun(owner, kind, started);
    const halted = (): boolean => disposed || deps.held();
    const net: Net = {
      fetch: deps.fetch, pause: deps.pause, now: deps.now,
      stopped: () => halted() || deps.now() - started > RUN_LIMIT_MS,
    };
    let state: RunState = 'failed';
    let result: RunResult | null = null;
    try {
      result = await search(owner, getProfile(owner), deps, net);
      const asked = result.sources.filter((s) => s.state !== 'skipped');
      state = halted() ? 'stopped' : asked.length > 0 && asked.every((s) => s.state === 'failed') ? 'failed' : 'done';
    } catch (error) {
      console.warn(`[jobs] the search failed: ${(error as Error).message}`);
    }
    endRun(owner, id, state, result, deps.now());
    try { onDone(owner); } catch (error) { console.warn(`[jobs] after the search: ${(error as Error).message}`); }
  }

  const engine: SearchEngine = {
    start(owner, kind) {
      if (current !== null || disposed || deps.held()) return { started: false, done: Promise.resolve() };
      current = owner;
      const done = run(owner, kind)
        .catch((error: unknown) => console.warn(`[jobs] the search broke off: ${(error as Error).message}`))
        .finally(() => { current = null; });
      return { started: true, done };
    },
    runningFor: (owner) => current === owner,
    async tick() {
      for (const owner of ownersWithSearchOn()) {
        if (current !== null || disposed || deps.held()) return;
        // Any search of today counts, also one by hand or one that failed: once a day is once a day.
        const last = lastRun(owner);
        if (last && dayOf(last.startedAt) === dayOf(deps.now())) continue;
        await engine.start(owner, 'auto').done;
      }
    },
    dispose() { disposed = true; },
  };
  return engine;
}

const FIRST_LOOK_DELAY_MS = 10 * 60_000;
const BEAT_MS = 15 * 60_000;

/** The beat: first look ten minutes after the start's own work, then every quarter of an hour. */
export function startBeat(engine: SearchEngine): () => void {
  closeInterruptedRuns(Date.now());
  const beat = (): void => { void engine.tick().catch((error: unknown) => console.warn(`[jobs] beat failed: ${(error as Error).message}`)); };
  let first: NodeJS.Timeout | null = null;
  let timer: NodeJS.Timeout | null = null;
  const stopWait = whenBootWorkAllowed(() => {
    first = setTimeout(() => {
      beat();
      timer = setInterval(beat, BEAT_MS);
      timer.unref();
    }, FIRST_LOOK_DELAY_MS);
    first.unref();
  });
  return () => {
    stopWait();
    if (first) clearTimeout(first);
    if (timer) clearInterval(timer);
    engine.dispose();
  };
}
