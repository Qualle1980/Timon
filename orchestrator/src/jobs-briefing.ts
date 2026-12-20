/**
 * The job search's part of the daily briefing. The module `@timon/jobs` sets the source while it runs, so the
 * briefing names it without importing a plugin, and a switched-off module leaves no section behind.
 *
 * The briefing belongs to the installation, a job search to one account: the part is the first superadmin's, and
 * the briefing's routes show it to that account only (`ownerUserId` on the section).
 */
import { dbApi } from './db.js';

export type JobsBriefing = {
  ownerUserId: string;
  jobs: Array<{ title: string; company: string; remote: 'full' | 'partial' | 'unknown'; score: number; fit: string }>;
  /** Why there is no job: nothing fits, today's search has not ended yet, or new adverts carry no points. */
  reason: 'none' | 'pending' | 'unscored' | null;
};

let source: ((now: number) => JobsBriefing | null) | null = null;

export function setJobsBriefingSource(next: ((now: number) => JobsBriefing | null) | null): void {
  source = next;
}

/** Null when the search is off; throws when today's search could not read any board. */
export function jobsBriefing(now: number): JobsBriefing | null {
  return source ? source(now) : null;
}

/** The account the General works for when nothing names one: the first active superadmin. */
export function seatOwner(): string | null {
  return dbApi.listUsers().find((u) => u.is_superadmin && u.status === 'active')?.id ?? null;
}
