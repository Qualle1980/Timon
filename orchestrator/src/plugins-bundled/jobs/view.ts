/** What leaves the store: entries for the page and the General, and the few that are good enough for the briefing. */
import { seatOwner, type JobsBriefing } from '../../jobs-briefing.js';
import { dayOf, getProfile, groupJobs, lastRun, listJobs, markBriefed, type JobGroup } from './store.js';

/** From these points on an advert is worth the person's morning. Fewer good ones stay fewer: nothing fills up. */
export const GOOD_SCORE = 70;
export const BEST_MAX = 3;

export function jobView(g: JobGroup) {
  const j = g.job;
  return {
    id: j.id, source: j.source, title: j.title, company: j.company, location: j.location, remote: j.remote, workTime: j.work_time,
    url: j.url, postedAt: j.posted_at, foundAt: j.found_at, expired: j.expired_at !== null, status: j.status, note: j.note,
    appliedOn: j.applied_on, score: j.score, fit: j.fit, drawback: j.drawback, years: j.years,
    also: g.also.map((a) => ({ id: a.id, source: a.source, url: a.url })),
  };
}
export type JobView = ReturnType<typeof jobView>;

export function bestGroups(groups: readonly JobGroup[]): JobGroup[] {
  return groups
    .filter((g) => g.job.status === 'new' && g.job.expired_at === null && (g.job.score ?? -1) >= GOOD_SCORE)
    .sort((a, b) => b.job.score! - a.job.score!);
}

/** At most three adverts no earlier briefing showed; the ones shown are remembered for the day. */
export function briefingPart(now: number): JobsBriefing | null {
  const ownerUserId = seatOwner();
  if (!ownerUserId || !getProfile(ownerUserId).enabled) return null;
  const last = lastRun(ownerUserId);
  const today = dayOf(now);
  const ranToday = last !== null && dayOf(last.startedAt) === today && last.state !== 'running';
  if (ranToday && last.state === 'failed') {
    throw new Error(last.result?.sources.map((s) => `${s.id}: ${s.error ?? s.state}`).join('; ') || 'the job search failed');
  }
  const groups = groupJobs(listJobs(ownerUserId, 'new'));
  const best = bestGroups(groups).filter((g) => g.job.briefed_day === null || g.job.briefed_day === today).slice(0, BEST_MAX);
  markBriefed(ownerUserId, best.flatMap((g) => [g.job.id, ...g.also.map((a) => a.id)]), today);
  const noPoints = ['not_allowed', 'no_profile', 'failed'].includes(last?.result?.scoring.state ?? '');
  return {
    ownerUserId,
    jobs: best.map(({ job: j }) => ({ title: j.title, company: j.company, remote: j.remote, score: j.score!, fit: j.fit ?? '' })),
    reason: best.length > 0 ? null : !ranToday ? 'pending' : noPoints ? 'unscored' : 'none',
  };
}
