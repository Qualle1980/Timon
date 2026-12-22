/**
 * The short text the morning briefing card reads aloud: a few sentences built
 * only from counts and the most important facts. No model call, and never a
 * file name, path, URL, commit subject or long list: the full content stays on
 * the card.
 */
import { t } from '@/lib/i18n';
import type { BriefingSection, BriefingStructuredItem } from '@/lib/briefing';
import { STEP_LABEL, type WorkdayStepId } from '@/lib/workday-end';

type DeleteItem = Extract<BriefingStructuredItem, { type: 'workday_to_delete' }>;

/** Project names read aloud in the "unsaved work" clause before the rest is only counted. */
const MAX_PROJECTS = 3;

/** A project slug is spoken only when it is a plain short name, never a path. */
function plainName(slug: string): string | null {
  return /^\w[\w .-]{0,29}$/.test(slug) && !slug.includes('..') ? slug : null;
}

function allItems(sections: readonly BriefingSection[]): BriefingStructuredItem[] {
  const items: BriefingStructuredItem[] = [];
  for (const section of sections) {
    // Items waiting to be deleted come in separately; do not count them twice.
    if (section.key === 'to_delete') continue;
    if (section.structuredItems) items.push(...section.structuredItems);
  }
  return items;
}

export function briefingSpokenSummary(
  sections: readonly BriefingSection[],
  deleteItems: readonly DeleteItem[],
): string {
  const items = allItems(sections);
  const parts: string[] = [t('cockpit.briefing.spoken.greeting')];

  const only = sections.find((s) => s.key === 'only_you')?.count ?? 0;
  if (only > 0) parts.push(t('cockpit.briefing.spoken.onlyYou', { count: only }));

  // Timon itself: only when something is wrong.
  const unwell = items.filter((i) => i.type === 'health_check').length;
  if (unwell > 0) parts.push(t('cockpit.briefing.spoken.health', { count: unwell }));

  // A leftover that is gone without a trace in the Recycle Bin comes before everything else of
  // the evening: counts only, the paths stay on the card.
  const lost = items.filter((i) => i.type === 'workday_lost').length;
  if (lost > 0) parts.push(t('cockpit.briefing.spoken.lost', { count: lost }));

  // Evening run.
  const steps = items.filter((i): i is Extract<BriefingStructuredItem, { type: 'workday_step' }> => i.type === 'workday_step');
  const failed = steps.filter((s) => s.state === 'failed' || s.state === 'timeout');
  const failedNames = [...new Set(failed.map((s) => {
    const key = STEP_LABEL[s.id as WorkdayStepId];
    return key ? t(key) : '';
  }).filter((n) => n.length > 0))];
  if (failed.length > 0) {
    parts.push(t('cockpit.briefing.spoken.eveningFailed', {
      steps: failedNames.length > 0 ? failedNames.join(', ') : t('cockpit.briefing.spoken.someSteps'),
    }));
  } else if (steps.length > 0) {
    parts.push(t('cockpit.briefing.spoken.eveningDone'));
  }

  // Recycle bin.
  const trashed = items.filter((i) => i.type === 'workday_trashed').length;
  if (trashed > 0) parts.push(t('cockpit.briefing.spoken.trashed', { count: trashed }));
  let noBin = 0;
  for (const i of items) if (i.type === 'workday_no_bin') noBin += i.count;
  if (noBin > 0) parts.push(t('cockpit.briefing.spoken.noBin', { count: noBin }));

  // Open: unsaved work per project, blocked tasks, approvals.
  const open: string[] = [];
  const unsaved = new Map<string, number>();
  for (const i of items) {
    if ((i.type !== 'unsaved_project' && i.type !== 'workday_unsaved') || i.unreadable) continue;
    const count = i.uncommitted + (i.unpushed ?? 0);
    if (count <= 0) continue;
    const key = plainName(i.slug) ?? '';
    unsaved.set(key, Math.max(unsaved.get(key) ?? 0, count));
  }
  const projects = [...unsaved.entries()];
  for (const [slug, count] of projects.slice(0, MAX_PROJECTS)) {
    open.push(slug
      ? t('cockpit.briefing.spoken.unsavedProject', { project: slug, count })
      : t('cockpit.briefing.spoken.unsavedSomeProject', { count }));
  }
  if (projects.length > MAX_PROJECTS) {
    open.push(t('cockpit.briefing.spoken.unsavedMore', { count: projects.length - MAX_PROJECTS }));
  }
  const blocked = items.filter((i) => i.type === 'blocked_task').length;
  if (blocked > 0) open.push(t('cockpit.briefing.spoken.blocked', { count: blocked }));
  const approvals = items.filter((i) => i.type === 'approval').length;
  if (approvals > 0) open.push(t('cockpit.briefing.spoken.approvals', { count: approvals }));
  if (open.length > 0) parts.push(t('cockpit.briefing.spoken.open', { items: open.join(', ') }));
  if (deleteItems.length > 0) parts.push(t('cockpit.briefing.spoken.toDelete', { count: deleteItems.length }));

  // News and dream proposals: counts only.
  const newsKeys = new Set<string>();
  for (const i of items) {
    if (i.type === 'news_proposal' || i.type === 'workday_news') newsKeys.add(`${i.repo}|${i.tag}|${i.title}`);
  }
  if (newsKeys.size > 0) parts.push(t('cockpit.briefing.spoken.news', { count: newsKeys.size }));
  const jobs = items.filter((i) => i.type === 'job_match').length;
  if (jobs > 0) parts.push(t('cockpit.briefing.spoken.jobs', { count: jobs }));
  const mails = items.filter((i) => i.type === 'mail_important').length;
  if (mails > 0) parts.push(t('cockpit.briefing.spoken.mail', { count: mails }));
  const dreams = items.filter((i) => i.type === 'workday_dream').length;
  if (dreams > 0) parts.push(t('cockpit.briefing.spoken.dreams', { count: dreams }));

  // Backup: only when it failed.
  const backupFailed = items.some((i) => i.type === 'workday_backup' && (i.state === 'failed' || i.state === 'timeout'));
  if (backupFailed) parts.push(t('cockpit.briefing.spoken.backupFailed'));

  if (open.length === 0 && deleteItems.length === 0) parts.push(t('cockpit.briefing.spoken.nothingOpen'));
  return parts.join(' ');
}
