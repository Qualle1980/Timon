/** Shapes shared by the job search: what a source returns, what is stored, what a person sets. */
import { z } from 'zod';

export const JOB_SOURCES = ['arbeitsagentur', 'himalayas', 'arbeitnow'] as const;
export type JobSourceId = (typeof JOB_SOURCES)[number];

/** `unknown` is a real answer: an advert that only says "home office possible" does not say how much. */
export type Remote = 'full' | 'partial' | 'unknown';
export type WorkTime = 'full' | 'part' | 'both' | 'unknown';

export const JOB_STATUSES = ['new', 'saved', 'applied', 'rejected', 'hidden'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** One advert as a source returns it, the same for every source. */
export type Listing = {
  source: JobSourceId;
  sourceId: string;
  title: string;
  company: string;
  /** Places as one readable line; empty when the source names none. */
  location: string;
  /** Country names or codes the source limits the job to; empty = no limit named. */
  countries: string[];
  /**
   * What the source itself says about working from home: `all` (the board lists remote jobs only),
   * `some` (marked as possible), `none` (not marked). The advert's text decides the rest.
   */
  remoteHint: 'all' | 'some' | 'none';
  workTime: WorkTime;
  /** The original advert, exactly as the source gave it. */
  url: string;
  /** Plain text; null while only the detail call has it. */
  text: string | null;
  postedAt: number | null;
  expiresAt: number | null;
};

const Term = z.string().trim().min(1).max(60);
const unique = (list: string[]): string[] => {
  const seen = new Set<string>();
  return list.filter((entry) => {
    const key = entry.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/** Every term is one request per source and day, hence the small limit. */
export const SEARCH_TERMS_MAX = 12;
/** Himalayas is asked once per term and country. */
export const COUNTRIES_MAX = 3;

export const DEFAULT_SEARCH_TERMS: readonly string[] = [
  'KI-Agenten', 'Agentic', 'AI Engineer', 'AI Automation', 'KI Automatisierung', 'n8n', 'Claude Code', 'Prompt Engineer',
];

export const ProfileSchema = z.strictObject({
  enabled: z.boolean(),
  searchTerms: z.array(Term).max(SEARCH_TERMS_MAX).transform(unique),
  /** Looked for in the title and the firm's name only: a word in the long text excludes nothing. */
  excludeTerms: z.array(Term).max(40).transform(unique),
  remoteOnly: z.boolean(),
  workTime: z.enum(['any', 'full', 'part']),
  /** Languages of the adverts; empty = any. */
  languages: z.array(z.enum(['de', 'en'])).max(2).transform((l) => [...new Set(l)]),
  /** Countries of residence, two letters (ISO 3166); empty = any. */
  countries: z.array(z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/)).max(COUNTRIES_MAX).transform(unique),
  about: z.string().max(6000),
});
export type Profile = z.infer<typeof ProfileSchema>;

export function defaultProfile(): Profile {
  return {
    enabled: false, searchTerms: [...DEFAULT_SEARCH_TERMS], excludeTerms: [], remoteOnly: true,
    workTime: 'any', languages: [], countries: [], about: '',
  };
}

export type SourceOutcome = { id: JobSourceId; state: 'ok' | 'partial' | 'failed' | 'skipped'; found: number; error?: string };
/** Why new adverts carry no points, or that they do. `incomplete`: the answer left some out. */
export type ScoringState = 'done' | 'incomplete' | 'nothing_new' | 'not_allowed' | 'no_profile' | 'failed' | 'stopped';
export type RunResult = {
  sources: SourceOutcome[];
  /** Adverts kept in this run, left out by the filters, and those whose text waits for the next run. */
  added: number;
  filtered: number;
  deferred: number;
  expired: number;
  scoring: { state: ScoringState; scored: number };
};
export type RunState = 'running' | 'done' | 'failed' | 'stopped';
export type RunRow = { id: number; kind: 'auto' | 'manual'; startedAt: number; endedAt: number | null; state: RunState; result: RunResult | null };
