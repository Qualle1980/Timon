/** The job search as `GET /api/jobs` answers it (`orchestrator/src/plugins-bundled/jobs/`), and its wording. */
import { t } from '@/lib/i18n';

export const JOB_STATUSES = ['new', 'saved', 'applied', 'rejected', 'hidden'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export type JobSource = 'arbeitsagentur' | 'himalayas' | 'arbeitnow';

export type Job = {
  id: number;
  source: JobSource;
  title: string;
  company: string;
  location: string;
  remote: 'full' | 'partial' | 'unknown';
  workTime: 'full' | 'part' | 'both' | 'unknown';
  url: string;
  postedAt: number | null;
  foundAt: number;
  expired: boolean;
  status: JobStatus;
  note: string;
  appliedOn: string | null;
  score: number | null;
  fit: string | null;
  drawback: string | null;
  years: number | null;
  /** The same firm and title on another board. */
  also: Array<{ id: number; source: JobSource; url: string }>;
};

export type JobProfile = {
  enabled: boolean;
  searchTerms: string[];
  excludeTerms: string[];
  remoteOnly: boolean;
  workTime: 'any' | 'full' | 'part';
  languages: Array<'de' | 'en'>;
  countries: string[];
  about: string;
};

export type JobRun = {
  startedAt: number;
  endedAt: number | null;
  state: 'running' | 'done' | 'failed' | 'stopped';
  result: {
    sources: Array<{ id: JobSource; state: 'ok' | 'partial' | 'failed' | 'skipped'; found: number; error?: string }>;
    added: number;
    deferred: number;
    scoring: { state: string; scored: number };
  } | null;
};

export type JobsReply = {
  profile: JobProfile;
  running: boolean;
  lastRun: JobRun | null;
  scoringAllowed: boolean;
  goodScore: number;
  best: Job[];
  jobs: Job[];
};

/** Proper names, the same in every language; the boards ask to be named. */
export const SOURCE_NAME: Readonly<Record<JobSource, string>> = {
  arbeitsagentur: 'Arbeitsagentur',
  himalayas: 'Himalayas',
  arbeitnow: 'Arbeitnow',
};

/** A list the person types, one entry per line or comma. */
export function parseTerms(text: string): string[] {
  return text.split(/[\n,;]+/).map((term) => term.trim()).filter(Boolean);
}

/** Only an https address becomes a link: the address comes from a job board. */
export function safeJobUrl(url: string): string | null {
  try { return new URL(url).protocol === 'https:' ? url : null; } catch { return null; }
}

/** The steps offered from each status; every one can be taken back. */
export const NEXT_STATUSES: Readonly<Record<JobStatus, readonly JobStatus[]>> = {
  new: ['saved', 'applied', 'hidden'],
  saved: ['applied', 'hidden', 'new'],
  applied: ['rejected', 'saved'],
  rejected: ['applied', 'hidden'],
  hidden: ['new'],
};

/** One source of the last run in the person's words; the daemon's reasons are English. */
export function sourceLine(source: NonNullable<JobRun['result']>['sources'][number]): string {
  const name = SOURCE_NAME[source.id];
  if (source.state === 'ok') return t('jobsPage.source.ok', { name, count: source.found });
  if (source.state === 'skipped') return t('jobsPage.source.skipped', { name });
  const reason = source.error === 'not reachable' ? t('jobsPage.source.notReachable')
    : source.error === 'no answer in time' ? t('jobsPage.source.timeout') : source.error ?? '';
  return source.state === 'partial'
    ? t('jobsPage.source.partial', { name, count: source.found, reason })
    : t('jobsPage.source.failed', { name, reason });
}

/** Why new adverts carry no points; null when they do, or when there was nothing to judge. */
export function noPointsReason(reply: JobsReply): 'notAllowed' | 'noProfile' | 'failed' | null {
  if (!reply.profile.about.trim()) return 'noProfile';
  if (!reply.scoringAllowed) return 'notAllowed';
  return reply.lastRun?.result?.scoring.state === 'failed' ? 'failed' : null;
}

/** What stands in place of the best entries; null when there are some. */
export function bestNotice(reply: JobsReply): 'off' | 'searching' | 'notYet' | 'noPoints' | 'failed' | 'none' | null {
  if (reply.best.length > 0) return null;
  if (reply.running) return 'searching';
  if (!reply.lastRun) return reply.profile.enabled ? 'notYet' : 'off';
  if (reply.lastRun.state === 'failed') return 'failed';
  return noPointsReason(reply) && reply.jobs.some((job) => job.status === 'new' && job.score === null) ? 'noPoints' : 'none';
}
